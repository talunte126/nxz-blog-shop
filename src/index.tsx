import { Hono } from 'hono'
import { secureHeaders, NONCE } from 'hono/secure-headers'
import type { ExecutionContext } from 'hono'
import type { AppEnv, User } from './lib/core'
import { getSettings, nowIso, randomString, str, weakPasswordReason } from './lib/core'
import { hashPassword, getSessionUser, sessionToken, originOk, SESSION_COOKIE } from './lib/auth'
import { Layout, noticeFrom, withMsg } from './lib/layout'
import { cacheVersion, runMaintenance, trackPageView, clientIp } from './lib/ops'
import { ASSET_VERSION } from './lib/asset-version'
import { registerPages } from './routes/pages'
import { registerAdmin } from './routes/admin'
import { registerMcp } from './routes/mcp'

const app = new Hono<AppEnv>()

// 每个请求一个 CSP nonce：内联脚本（主题启动、JSON-LD）必须带 nonce，去掉 unsafe-inline。
app.use('*', async (c, next) => {
  const nonce = randomString('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 20)
  c.set('nonce', nonce)
  c.set('secureHeadersNonce' as never, nonce as never)
  await next()
})

// 安全响应头（页面 + 接口统一）：防点击劫持、限制来源、收敛权限、CSP（nonce 制，无 unsafe-inline）。
app.use(
  '*',
  secureHeaders({
    xFrameOptions: 'DENY',
    referrerPolicy: 'strict-origin-when-cross-origin',
    permissionsPolicy: { camera: [], microphone: [], geolocation: [], payment: [] },
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      scriptSrc: ["'self'", NONCE, (c) => (c.env.TURNSTILE_SITE_KEY ? 'https://challenges.cloudflare.com' : '')],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      fontSrc: ["'self'"],
      connectSrc: ["'self'", (c) => (c.env.TURNSTILE_SITE_KEY ? 'https://challenges.cloudflare.com' : '')],
      frameSrc: [(c) => (c.env.TURNSTILE_SITE_KEY ? 'https://challenges.cloudflare.com' : "'self'")],
      objectSrc: ["'none'"],
    },
  }),
)

app.use('*', async (c, next) => {
  c.set('user', null)
  try {
    const user = await getSessionUser(c.env.DB, sessionToken(c))
    if (user) c.set('user', user)
  } catch {
    // DB not migrated yet — keep anonymous.
  }
  await next()
})

// ---------- Maintenance mode（后台可开；管理员仍可访问，访客看到维护页 503） ----------
const MAINT_ALLOW = /^\/(?:admin(?:\/|$)|login(?:\/|$)|logout$|setup(?:\/|$)|api\/health$|mcp(?:\/|$)|assets\/|img\/|fonts\/|favicon|manifest|robots\.txt$|apple-touch)/
app.use('*', async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next()
  const path = new URL(c.req.url).pathname
  if (MAINT_ALLOW.test(path)) return next()
  let settings: Record<string, string>
  try {
    settings = await getSettings(c.env.DB)
  } catch {
    return next()
  }
  if (settings.maintenance_mode !== '1') return next()
  const user = c.get('user')
  if (user && user.role === 'admin') return next()
  c.header('cache-control', 'no-store')
  return c.html(
    <Layout title="维护中" settings={settings} user={null} nonce={c.get('nonce')}>
      <div class="auth-box">
        <h1>站点维护中</h1>
        <p class="muted">站长正在对站点做维护升级，请稍后再来。给你带来不便，非常抱歉。</p>
        <p class="muted small"><a href="/login">站长登录 →</a></p>
      </div>
    </Layout>,
    503,
  )
})

// ---------- 轻量访问统计（PV/UV）：公开页面 200 响应后记录 ----------
const TRACK_SKIP = /^\/(?:admin|api|assets|img|fonts|mcp|login|register|forgot|reset|logout|setup|search|me|img)|\/(?:favicon|manifest|robots|sitemap|rss|apple-touch)/i
app.use('*', async (c, next) => {
  await next()
  if (c.req.method !== 'GET' || c.res.status !== 200) return
  const path = new URL(c.req.url).pathname
  if (TRACK_SKIP.test(path)) return
  if (!/text\/html/.test(c.res.headers.get('content-type') || '')) return
  try {
    await trackPageView(c.env.DB, path, clientIp(c), c.req.header('user-agent') || '')
  } catch {
    // 统计失败不影响页面
  }
})

// ---------- Anonymous public page edge cache (Cloudflare Cache API) ----------
const CACHEABLE = /^\/(?:$|blog(?:\/[^/]+)?$|shop(?:\/[^/]+)?$|tags$|tag\/[^/]+$|category\/[^/]+$|about$|privacy$|terms$|shipping$|rss\.xml$|sitemap\.xml$|robots\.txt$)/
const NONCE_PLACEHOLDER = '__CSP_NONCE__'

app.use('*', async (c, next) => {
  const cacheStore = (globalThis as { caches?: { default?: Cache } }).caches?.default
  if (!cacheStore || c.req.method !== 'GET' || (c.req.header('cookie') || '').includes(`${SESSION_COOKIE}=`)) return next()
  const url = new URL(c.req.url)
  if (!CACHEABLE.test(url.pathname)) return next()
  if (['ok', 'err', 'preview', 'ref', 'coupon'].some((k) => url.searchParams.has(k))) return next()
  const nonce = c.get('nonce')
  let key: Request
  try {
    // 缓存 key 必须带上查询串（?tag= / ?category= / ?page= / ?cat= 等），否则不同筛选会互相串页
    const qs = url.search ? `${url.search}&` : '?'
    // key 里同时带内容版本与静态资源版本：部署新代码/新样式后旧 HTML 缓存自然失效，不必手动清缓存
    key = new Request(`https://nxz-cache.internal${url.pathname}${qs}v=${encodeURIComponent(await cacheVersion(c.env.DB))}&a=${ASSET_VERSION}`, { method: 'GET' })
    const hit = await cacheStore.match(key)
    if (hit) {
      const body = (await hit.text()).replaceAll(NONCE_PLACEHOLDER, nonce)
      const headers = new Headers(hit.headers)
      headers.delete('content-length')
      // 旧响应的 CSP 里是旧 nonce，删掉让 secureHeaders 按当前请求重新生成
      headers.delete('content-security-policy')
      headers.set('x-cache', 'HIT')
      return new Response(body, { status: hit.status, headers })
    }
  } catch {
    return next()
  }
  await next()
  try {
    if (c.res.status !== 200) return
    const ct = c.res.headers.get('content-type') || ''
    if (!/text\/html|application\/xml|text\/plain/.test(ct)) return
    const body = (await c.res.clone().text()).replaceAll(nonce, NONCE_PLACEHOLDER)
    const headers = new Headers(c.res.headers)
    headers.delete('content-length')
    headers.set('x-cache', 'MISS')
    const store = new Response(body, { status: 200, headers })
    c.header('x-cache', 'MISS')
    try {
      c.executionCtx.waitUntil(cacheStore.put(key, store))
    } catch {
      await cacheStore.put(key, store)
    }
  } catch {
    // caching is best-effort
  }
})

// ---------- One-time setup ----------
app.get('/setup', async (c) => {
  let settings: Record<string, string>
  let adminReady = false
  try {
    settings = await getSettings(c.env.DB)
    adminReady = !!(await c.env.DB.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").first())
  } catch {
    settings = {}
  }
  const { ok, err } = noticeFrom((k) => c.req.query(k))
  const configured = !!c.env.SETUP_KEY
  return c.html(
    <Layout title="初始化站点" settings={settings} user={null} ok={ok} err={err} nonce={c.get('nonce')}>
      <div class="auth-box">
        <h1>{adminReady ? '站点已完成初始化' : '初始化管理员'}</h1>
        {adminReady ? (
          <>
            <p class="muted">检测到已存在管理员账号，初始化入口已自动关闭（即使持有 SETUP_KEY 也不能在此重置管理员）。</p>
            <p class="muted">如需找回管理员密码，请登录后在「个人中心 → 账号安全」修改，或由已有管理员在后台重置。</p>
            <p class="muted small"><a href="/login">去登录 →</a></p>
          </>
        ) : (
          <>
            <p class="muted">
              {configured
                ? '填写部署时设置的 SETUP_KEY 和管理员账号。若该邮箱已注册，会被提升为管理员并重置密码。'
                : '尚未配置 SETUP_KEY 环境变量（wrangler secret put SETUP_KEY）。也可以先直接注册，首个注册用户会自动成为管理员。'}
            </p>
            <form method="post" action="/setup" class="form">
              <label>SETUP_KEY<input type="password" name="key" required autocomplete="off" /></label>
              <label>管理员邮箱<input type="email" name="email" required autocomplete="email" /></label>
              <label>昵称<input type="text" name="nickname" maxlength={30} value="逆行者" autocomplete="nickname" /></label>
              <label>管理员密码（至少 8 位）<input type="password" name="password" required minlength={8} autocomplete="new-password" /></label>
              <button class="btn btn-lg" type="submit">创建管理员</button>
            </form>
            <p class="muted small"><a href="/">← 返回首页</a></p>
          </>
        )}
      </div>
    </Layout>,
  )
})

app.post('/setup', async (c) => {
  if (!originOk(c)) return c.text('Forbidden', 403)
  if (!c.env.SETUP_KEY) return c.redirect(withMsg('/setup', 'err', '未配置 SETUP_KEY，无法初始化'))
  const db = c.env.DB
  const adminExists = await db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").first().catch(() => null)
  if (adminExists) return c.redirect(withMsg('/setup', 'err', '站点已完成初始化，入口已关闭'))
  const form = await c.req.parseBody()
  if (str(form.key) !== c.env.SETUP_KEY) return c.redirect(withMsg('/setup', 'err', 'SETUP_KEY 不正确'))
  const email = str(form.email).trim().toLowerCase()
  const nickname = str(form.nickname).trim().slice(0, 30) || '逆行者'
  const password = str(form.password)
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return c.redirect(withMsg('/setup', 'err', '邮箱格式不正确'))
  const weak = weakPasswordReason(password)
  if (weak) return c.redirect(withMsg('/setup', 'err', weak))
  const hash = await hashPassword(password)
  const existing = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: number }>()
  if (existing) {
    await db.prepare("UPDATE users SET password_hash = ?, role = 'admin', nickname = ? WHERE id = ?").bind(hash, nickname, existing.id).run()
  } else {
    await db.prepare("INSERT INTO users (email, password_hash, nickname, role, created_at) VALUES (?, ?, ?, 'admin', ?)").bind(email, hash, nickname, nowIso()).run()
  }
  return c.redirect(withMsg('/login', 'ok', '管理员已就绪，请登录'))
})

// ---------- Routes ----------
registerMcp(app)
registerPages(app)
registerAdmin(app)

// ---------- 404（先查旧链接 301 重定向表） ----------
app.notFound(async (c) => {
  let settings: Record<string, string>
  try {
    settings = await getSettings(c.env.DB)
  } catch {
    settings = {}
  }
  if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    try {
      const path = new URL(c.req.url).pathname
      const hit = await c.env.DB.prepare('SELECT to_path FROM redirects WHERE from_path = ?').bind(path).first<{ to_path: string }>()
      if (hit && hit.to_path && hit.to_path !== path) return c.redirect(hit.to_path, 301)
    } catch {
      // ignore
    }
  }
  return c.html(
    <Layout title="页面不存在" settings={settings} user={c.get('user')} nonce={c.get('nonce')}>
      <div class="empty-state">
        <h1>404</h1>
        <p class="muted">这个页面不存在，或者已经被删掉了。</p>
        <form method="get" action="/search" class="search-box" role="search">
          <input type="search" name="q" placeholder="搜文章或商品…" aria-label="搜索关键词" autocomplete="off" enterkeyhint="search" />
          <button class="btn" type="submit">搜索</button>
        </form>
        <div class="cat-bar">
          <a class="cat-chip" href="/">回首页</a>
          <a class="cat-chip" href="/blog">去博客</a>
          <a class="cat-chip" href="/shop">去积分商城</a>
        </div>
      </div>
    </Layout>,
    404,
  )
})

app.onError((err, c) => {
  const errId = randomString('abcdefghijklmnopqrstuvwxyz0123456789', 8)
  // 结构化错误日志：方便在 Cloudflare Observability 里按 errId / path 检索。
  console.error(
    JSON.stringify({
      level: 'error',
      errId,
      method: c.req.method,
      path: new URL(c.req.url).pathname,
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? (err.stack || '').split('\n').slice(0, 5).join(' | ') : undefined,
    }),
  )
  const wantsJson = (c.req.header('accept') || '').includes('application/json') || c.req.path.startsWith('/api/')
  if (wantsJson) return c.json({ ok: false, error: '服务器内部错误', errId }, 500)
  return c.text(`服务器开小差了，请稍后再试（错误编号：${errId}）`, 500)
})

/** Cron / 手动维护入口：定时发布、过期清理、每日备份、孤儿图清理、兑换码临期提醒。 */
export async function scheduled(event: { cron?: string }, env: AppEnv['Bindings'], ctx?: ExecutionContext): Promise<void> {
  try {
    const result = await runMaintenance(env, { ctx })
    console.log(JSON.stringify({ level: 'info', job: 'maintenance', cron: event?.cron || 'manual', ...result }))
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', job: 'maintenance', message: e instanceof Error ? e.message : String(e) }))
  }
}

export default {
  fetch: app.fetch,
  scheduled,
}
