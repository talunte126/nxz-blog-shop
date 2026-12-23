import { Hono } from 'hono'
import { secureHeaders } from 'hono/secure-headers'
import type { AppEnv, User } from './lib/core'
import { fmtDate, getSettings, nowIso, str } from './lib/core'
import { hashPassword, getSessionUser, sessionToken, originOk } from './lib/auth'
import { Layout, noticeFrom, withMsg } from './lib/layout'
import { registerPages } from './routes/pages'
import { registerAdmin } from './routes/admin'
import { registerMcp } from './routes/mcp'

const app = new Hono<AppEnv>()

// 安全响应头（页面 + 接口统一）：防点击劫持、限制来源、收敛权限、CSP。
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
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      fontSrc: ["'self'"],
      connectSrc: ["'self'"],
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

// ---------- One-time setup ----------
app.get('/setup', async (c) => {
  let settings: Record<string, string>
  try {
    settings = await getSettings(c.env.DB)
  } catch {
    settings = {}
  }
  const { ok, err } = noticeFrom((k) => c.req.query(k))
  const configured = !!c.env.SETUP_KEY
  return c.html(
    <Layout title="初始化站点" settings={settings} user={null} ok={ok} err={err}>
      <div class="auth-box">
        <h1>初始化管理员</h1>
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
      </div>
    </Layout>,
  )
})

app.post('/setup', async (c) => {
  if (!originOk(c)) return c.text('Forbidden', 403)
  if (!c.env.SETUP_KEY) return c.redirect(withMsg('/setup', 'err', '未配置 SETUP_KEY，无法初始化'))
  const form = await c.req.parseBody()
  if (str(form.key) !== c.env.SETUP_KEY) return c.redirect(withMsg('/setup', 'err', 'SETUP_KEY 不正确'))
  const email = str(form.email).trim().toLowerCase()
  const nickname = str(form.nickname).trim().slice(0, 30) || '逆行者'
  const password = str(form.password)
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return c.redirect(withMsg('/setup', 'err', '邮箱格式不正确'))
  if (password.length < 8) return c.redirect(withMsg('/setup', 'err', '密码至少 8 位'))
  const db = c.env.DB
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

// ---------- 404 ----------
app.notFound(async (c) => {
  let settings: Record<string, string>
  try {
    settings = await getSettings(c.env.DB)
  } catch {
    settings = {}
  }
  return c.html(
    <Layout title="页面不存在" settings={settings} user={c.get('user')}>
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
  console.error('[nxz-blog-shop]', err)
  return c.text(`服务器开小差了：${err.message}`, 500)
})

export default app
