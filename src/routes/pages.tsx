import { Hono } from 'hono'
import type { Context } from 'hono'
import type { D1Database } from '@cloudflare/workers-types'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import type { AppEnv, Category, Order, Post, Product, User } from '../lib/core'
import {
  bjDay,
  csvCell,
  fmtDate,
  fmtDateTime,
  getSettings,
  normalizeSkin,
  nowIso,
  parseTags,
  plainText,
  randomString,
  safeNext,
  sha256Hex,
  slugClean,
  str,
  toInt,
  truncate,
  weakPasswordReason,
} from '../lib/core'
import { hashPassword, verifyPassword, createSession, destroySession, sessionToken, setSessionCookie, clearSessionCookie, tooManyLoginAttempts, recordLoginFailure, clearLoginFailures, originOk } from '../lib/auth'
import { Layout, noticeFrom, withMsg } from '../lib/layout'
import { renderMarkdown, renderMarkdownWithToc } from '../lib/markdown'
import { checkCoupon, purchaseProduct, redeemPointsCode } from '../lib/shop'
import {
  audit,
  bumpCacheVersion,
  clearEmailCodes,
  clientIp,
  consumeAuthToken,
  createAuthToken,
  createEmailCode,
  notifyAdmin,
  overLimit,
  peekAuthToken,
  peekAuthTokenAny,
  markTokenUsed,
  recordAttempt,
  clearAttempts,
  mailConfig,
  notifyCommentPublished,
  deliverOrderMail,
  orderMailLabel,
  sendEmailCodeMail,
  sendMailNow,
  verifyEmailCode,
  verifyTurnstile,
  visitorHash,
  deleteKeys,
} from '../lib/ops'
import { consumeRecoveryCode, generateRecoveryCodes, generateTotpSecret, otpauthUri, verifyTotp } from '../lib/totp'

/** 登录 / 注册错误码 → 文案 + 需要标红的字段（URL 里只传短码，文案在服务端映射） */
const AUTH_ERRORS: Record<string, { msg: string; fields: Array<'email' | 'password'> }> = {
  credentials: { msg: '邮箱或密码不正确，请重新输入。', fields: ['email', 'password'] },
  rate: { msg: '尝试过于频繁，请 15 分钟后再试。', fields: [] },
  bad_email: { msg: '邮箱格式不正确，请检查后重试。', fields: ['email'] },
  weak_password: { msg: '密码至少 8 位，请换一个更长一点的密码。', fields: ['password'] },
  email_exists: { msg: '该邮箱已注册，请直接登录。', fields: ['email'] },
  register_failed: { msg: '注册失败，请重试。', fields: [] },
  captcha: { msg: '人机验证未通过，请重新验证后再试。', fields: [] },
  twofa: { msg: '两步验证码不正确或已过期，请重新输入。', fields: [] },
  token: { msg: '链接无效或已过期，请重新发起。', fields: [] },
  bad_code: { msg: '验证码不正确或已过期，请重新获取。', fields: [] },
  code_rate: { msg: '验证码发送过于频繁，请稍后再试。', fields: [] },
  banned: { msg: '该账号已被封禁，如有疑问请联系站长。', fields: [] },
  closed: { msg: '本站暂未开放注册，请稍后再来。', fields: [] },
}

/** 6 位邮箱验证码有效期（后台可设 5–30 分钟，默认 10）。 */
function codeTtl(settings: Record<string, string>): { ms: number; minutes: number } {
  const minutes = Math.min(30, Math.max(5, toInt(settings.code_ttl_minutes, 10) || 10))
  return { ms: minutes * 60 * 1000, minutes }
}

/** 页面展示用：隐藏邮箱中间部分，例如 user@test.com → u***@test.com。 */
function maskEmail(email: string): string {
  const at = email.indexOf('@')
  if (at <= 0) return email
  const name = email.slice(0, at)
  const domain = email.slice(at + 1)
  return `${name.slice(0, 1)}${name.length > 2 ? '***' : '*'}@${domain}`
}

function authNotice(query: (k: string) => string | undefined): {
  ok?: string
  err?: string
  invalid: Array<'email' | 'password'>
} {
  const { ok, err } = noticeFrom(query)
  const hit = err ? AUTH_ERRORS[err] : undefined
  return { ok, err: err ? (hit ? hit.msg : err) : undefined, invalid: hit ? hit.fields : [] }
}

const TWOFA_COOKIE = 'nxz_2fa'
const EMAIL_CODE_COOKIE = 'nxz_ec'
const PAGE_SIZE = 9
const SEARCH_PAGE_SIZE = 20

function pageOf(c: Context<AppEnv>): number {
  const n = toInt(c.req.query('page'), 1)
  return Math.min(1000, Math.max(1, n))
}

function pagerHref(basePath: string, params: Record<string, string | undefined>, page: number, param = 'page'): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v) sp.set(k, v)
  if (page > 1) sp.set(param, String(page))
  const qs = sp.toString()
  return `${basePath}${qs ? `?${qs}` : ''}`
}

function Pager({ page, totalPages, basePath, params, param }: { page: number; totalPages: number; basePath: string; params?: Record<string, string | undefined>; param?: string }) {
  if (totalPages <= 1) return null
  const prev = page > 1 ? pagerHref(basePath, params || {}, page - 1, param) : ''
  const next = page < totalPages ? pagerHref(basePath, params || {}, page + 1, param) : ''
  const pages: number[] = []
  for (let i = 1; i <= totalPages; i++) {
    if (i === 1 || i === totalPages || Math.abs(i - page) <= 2) pages.push(i)
  }
  return (
    <nav class="pager" aria-label="分页导航">
      {prev ? <a class="btn ghost btn-sm" href={prev} rel="prev">← 上一页</a> : <span class="btn ghost btn-sm disabled" aria-disabled="true">← 上一页</span>}
      <span class="pager-nums">
        {pages.map((n, idx) => (
          <>
            {idx > 0 && n - pages[idx - 1] > 1 ? <span class="muted" aria-hidden="true">…</span> : null}
            {n === page ? (
              <span class="btn btn-sm current" aria-current="page">{n}</span>
            ) : (
              <a class="btn ghost btn-sm" href={pagerHref(basePath, params || {}, n, param)} aria-label={`第 ${n} 页`}>{n}</a>
            )}
          </>
        ))}
      </span>
      {next ? <a class="btn ghost btn-sm" href={next} rel="next">下一页 →</a> : <span class="btn ghost btn-sm disabled" aria-disabled="true">下一页 →</span>}
      <span class="pager-info muted small">第 {page} / {totalPages} 页</span>
    </nav>
  )
}

/** Turnstile widget: only rendered when TURNSTILE_SITE_KEY is configured. */
function TurnstileBox({ env }: { env: AppEnv['Bindings'] }) {
  if (!env.TURNSTILE_SITE_KEY) return null
  return (
    <div class="turnstile-box">
      <div class="cf-turnstile" data-sitekey={env.TURNSTILE_SITE_KEY} />
      <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer />
    </div>
  )
}

async function ensureInviteCode(db: AppEnv['Bindings']['DB'], user: User): Promise<string> {
  if (user.invite_code) return user.invite_code
  for (let i = 0; i < 5; i++) {
    const code = randomString('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 8)
    const exists = await db.prepare('SELECT id FROM users WHERE invite_code = ?').bind(code).first()
    if (exists) continue
    await db.prepare('UPDATE users SET invite_code = ? WHERE id = ?').bind(code, user.id).run()
    return code
  }
  return ''
}

export function registerPages(app: Hono<AppEnv>): void {
  // ---------- Uploaded images (served from R2) ----------
  app.get('/img/*', async (c) => {
    const bucket = c.env.IMAGES
    if (!bucket) return c.text('图片存储未启用', 404)
    const key = c.req.path.replace(/^\//, '') // /img/2026/12/x.png -> key img/2026/12/x.png
    if (!/^img\/[A-Za-z0-9/_.-]+$/.test(key) || key.includes('..')) return c.notFound()
    const obj = await bucket.get(key)
    if (!obj) return c.notFound()
    const headers = new Headers()
    obj.writeHttpMetadata(headers)
    const type = (headers.get('content-type') || 'application/octet-stream').toLowerCase()
    if (!type.startsWith('image/')) return c.notFound()
    headers.set('content-type', type)
    headers.set('x-content-type-options', 'nosniff')
    headers.set('etag', obj.httpEtag)
    headers.set('Cache-Control', 'public, max-age=31536000, immutable')
    return new Response(obj.body, { status: 200, headers })
  })

  // ---------- Home（方案 A：技术刊物报头 + 头版 + 左文右栏） ----------
  app.get('/', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const user = c.get('user')
    const { results: posts } = await db
      .prepare(
        `SELECT p.*, c.name AS category_name, c.slug AS category_slug
         FROM posts p LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.status = 'published'
         ORDER BY p.pinned DESC, p.published_at DESC, p.id DESC LIMIT 7`,
      )
      .all<Post>()
    const { results: products } = await db
      .prepare("SELECT * FROM products WHERE status = 'active' ORDER BY sort DESC, id DESC LIMIT 3")
      .all<Product>()
    const { results: cats } = await db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM posts p WHERE p.category_id = c.id AND p.status = 'published') AS post_count
         FROM categories c ORDER BY c.sort DESC, c.id ASC`,
      )
      .all<Category & { post_count: number }>()
    const { results: tagRows } = await db
      .prepare("SELECT tags FROM posts WHERE status = 'published' AND tags IS NOT NULL AND tags != ''")
      .all<{ tags: string }>()
    const countOf = async (sql: string) => (await db.prepare(sql).first<{ n: number }>())?.n ?? 0
    const totalPosts = await countOf("SELECT COUNT(*) AS n FROM posts WHERE status = 'published'")
    const { results: hotRows } = await db
      .prepare("SELECT slug, title, views FROM posts WHERE status = 'published' ORDER BY views DESC, id DESC LIMIT 5")
      .all<{ slug: string; title: string; views: number }>()
    const hotPosts = hotRows ?? []
    const siteOrigin = (settings.site_url || c.env.SITE_URL || new URL(c.req.url).origin).replace(/\/+$/, '')
    const homeJsonLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: settings.site_name || '逆行者AI',
      url: `${siteOrigin}/`,
      potentialAction: {
        '@type': 'SearchAction',
        target: { '@type': 'EntryPoint', urlTemplate: `${siteOrigin}/search?q={search_term_string}` },
        'query-input': 'required name=search_term_string',
      },
    })

    const tagCount = new Map<string, number>()
    for (const row of tagRows ?? []) {
      for (const t of parseTags(row.tags)) tagCount.set(t, (tagCount.get(t) || 0) + 1)
    }
    const hotTags = [...tagCount.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([t]) => t)

    const allPosts = posts ?? []
    const [featured, ...restPosts] = allPosts
    const cards = restPosts.slice(0, 6)
    const productList = products ?? []
    const categories = (cats ?? []).filter((ct) => (ct.post_count || 0) > 0)
    const siteName = settings.site_name || '逆行者AI'
    const heroTitle = splitHeroTitle(settings.hero_title || '把 AI 用明白，把好用的方法留下来')
    const heroDesc =
      settings.hero_desc ||
      '记录我在 AI 应用、独立开发与 Cloudflare 全家桶里的实战：能跑通的代码、踩过的坑，以及值得你花时间的工具。'
    const kicker = settings.hero_badge || "编辑的话 / EDITOR'S NOTE"
    const shopIntro = truncate(settings.shop_intro || '兑换码换积分，积分换卡密。自动发货，不接支付。', 56)
    const skin = normalizeSkin(settings.theme_skin)

    return c.html(
      <Layout nonce={c.get('nonce')}
        settings={settings}
        user={user}
        active="home"
        chrome="home"
        homeMeta={{ posts: totalPosts, topics: categories.map((ct) => ct.name) }}
        seo={{ path: '/', description: settings.hero_desc, jsonLd: homeJsonLd }}
      >
        {/* 头版 */}
        <section class="lead" aria-labelledby="home-h1">
          <div class="lead-copy">
            <p class="kicker">{kicker}</p>
            <h1 id="home-h1">
              {heroTitle.head}
              {heroTitle.em ? (
                <>
                  <br />
                  <em>{heroTitle.em}</em>
                </>
              ) : null}
            </h1>
            <p class="lead-desc">{heroDesc}</p>
            <form class="lead-search" method="get" action="/search" role="search">
              <label class="sr-only" for="home-q">搜索文章、标签或关键词</label>
              <input id="home-q" type="search" name="q" placeholder="搜索文章、标签或关键词…" autocomplete="off" enterkeyhint="search" />
              <button class="btn" type="submit">搜索</button>
            </form>
            <p class="lead-stats">
              <span><b>{totalPosts}</b> 篇长文</span>
              <span><b>{categories.length}</b> 个主题</span>
              <span><b>每周</b> 更新</span>
            </p>
          </div>

          {featured ? (
            <article class="lead-feature">
              <div class="plate">
                <i>本期头条</i>
                {featured.category_name ? <i class="r">{featured.category_name}</i> : null}
                {featured.cover ? (
                  <img src={featured.cover} alt="" width="640" height="360" fetchpriority="high" decoding="async" />
                ) : (
                  <b aria-hidden="true">{plateMark(featured)}</b>
                )}
              </div>
              <div class="feat-body">
                <span class="feat-cat">{featured.category_name || '未分类'}{featured.pinned ? ' · 置顶' : ''}</span>
                <h2><a href={`/blog/${encodeURIComponent(featured.slug)}`}>{featured.title}</a></h2>
                <p>{featured.excerpt || truncate(plainText(featured.content || ''), 110)}</p>
                <div class="feat-meta">
                  <span>{fmtDate(featured.published_at || featured.created_at)}</span>
                  <span>{readMinutes(featured.content || featured.excerpt || '')} 分钟阅读</span>
                  <span>{siteName}</span>
                </div>
              </div>
            </article>
          ) : (
            <article class="lead-feature">
              <div class="plate">
                <i>本期头条</i>
                <b aria-hidden="true">AI</b>
              </div>
              <div class="feat-body">
                <span class="feat-cat">还没发文</span>
                <h2>第一篇长文正在路上</h2>
                <p>登录后台或用 MCP 发布第一篇文章，这里会自动出现本期头条。</p>
                <div class="feat-meta"><span>等待第一篇</span></div>
              </div>
            </article>
          )}
        </section>

        {/* 皮肤专属的方向表达：雾蓝手帖三栏 / 沙绿工作室清单 / 淡紫小铺兑换三步与商品 */}
        {skin === 'mist' ? (
          <section class="pillars" aria-label="本站的三个部分">
            <div class="pillar">
              <h2 class="p-t">实战笔记</h2>
              <p>AI 应用、独立开发与 Cloudflare 全家桶的踩坑记录，能跑通的代码都写在正文里。</p>
            </div>
            <div class="pillar">
              <h2 class="p-t">整套源码</h2>
              <p>把文章里验证过的做法整理成可部署的完整项目，环境、数据库与部署脚本一并交付。</p>
            </div>
            <div class="pillar">
              <h2 class="p-t">兑换方式</h2>
              <p>联系站长购买兑换码换成积分，在商城自助兑换源码授权或卡密，不接在线支付。</p>
            </div>
          </section>
        ) : null}
        {skin === 'sage' ? (
          <section class="dir-card" aria-labelledby="dir-heading">
            <h2 class="d-t" id="dir-heading">这里在做什么</h2>
            <div class="dir-row">
              <span class="dir-ico s" aria-hidden="true">写</span>
              <div>
                <b>实战笔记</b>
                <span>把 AI 应用和独立开发的过程写下来，踩过的坑、能跑的代码都留在文章里。</span>
              </div>
            </div>
            <div class="dir-row">
              <span class="dir-ico c" aria-hidden="true">做</span>
              <div>
                <b>整套源码</b>
                <span>文章里的做法整理成能直接部署的项目，不是片段，是完整可跑的一套。</span>
              </div>
            </div>
            <div class="dir-row">
              <span class="dir-ico d" aria-hidden="true">换</span>
              <div>
                <b>积分兑换</b>
                <span>兑换码换积分，积分换源码授权或卡密，下单后自动发货，不接在线支付。</span>
              </div>
            </div>
          </section>
        ) : null}
        {skin === 'lilac' ? (
          <>
            <section class="steps" aria-label="兑换流程">
              <div class="step">
                <span class="n" aria-hidden="true">01</span>
                <div>
                  <b>拿到兑换码</b>
                  <span>联系站长购买兑换码，一个码对应固定面额积分。</span>
                </div>
              </div>
              <div class="step">
                <span class="n" aria-hidden="true">02</span>
                <div>
                  <b>换成积分</b>
                  <span>在个人中心输入兑换码，积分即时到账。</span>
                </div>
              </div>
              <div class="step">
                <span class="n" aria-hidden="true">03</span>
                <div>
                  <b>兑换源码或卡密</b>
                  <span>自助下单，卡密与交付内容自动出现在我的订单。</span>
                </div>
              </div>
            </section>
            {productList.length > 0 ? (
              <section class="home-shop" aria-labelledby="home-shop-heading">
                <div class="sec-head">
                  <h2 id="home-shop-heading">积分好物</h2>
                  <a class="more" href="/shop">全部商品 <span aria-hidden="true">→</span></a>
                </div>
                <div class="products">
                  {productList.slice(0, 2).map((p) => (
                    <ProductCard product={p} />
                  ))}
                </div>
              </section>
            ) : null}
          </>
        ) : null}

        {/* 正文两栏 */}
        <div class="home-cols">
          <section class="posts-col" aria-labelledby="latest-heading">
            <div class="sec-head">
              <h2 id="latest-heading">最新文章</h2>
              {categories.length > 0 ? (
                <nav class="cats" aria-label="文章分类">
                  <a class="on" href="/blog">全部</a>
                  {categories.map((ct) => (
                    <a href={`/blog?category=${encodeURIComponent(ct.slug)}`}>{ct.name}</a>
                  ))}
                </nav>
              ) : null}
            </div>
            {cards.length === 0 ? (
              <p class="empty">
                {featured ? '目前只有一篇头条文章，更多文章正在写。' : '还没有文章。登录管理后台或用 MCP 发布第一篇吧。'}
              </p>
            ) : (
              <div class="home-cards">
                {cards.map((p) => {
                  const tags = parseTags(p.tags || '')
                  return (
                    <article class="hcard">
                      <div class="hcard-top">
                        <span class="hcard-cat">{p.category_name || '未分类'}{p.pinned ? ' · 置顶' : ''}</span>
                        <span class="hcard-date">{fmtDate(p.published_at || p.created_at).slice(5)}</span>
                      </div>
                      <h2><a href={`/blog/${encodeURIComponent(p.slug)}`}>{p.title}</a></h2>
                      <p>{p.excerpt || truncate(plainText(p.content || ''), 90)}</p>
                      <div class="hcard-foot">
                        <span class="hcard-tags">{tags.slice(0, 2).map((t) => `#${t}`).join(' ')}</span>
                        <span>{readMinutes(p.content || p.excerpt || '')} 分钟</span>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
            <a class="all-link" href="/blog">查看全部 {totalPosts} 篇文章 <span aria-hidden="true">→</span></a>
          </section>

          <aside class="rail" aria-label="侧栏">
            <div class="rail-box">
              <h3>关于作者</h3>
              <p class="about-txt"><b>{siteName}</b>，独立开发者。喜欢把复杂的工具拆开看清楚，再用最简单的方式跑通。</p>
            </div>

            {hotPosts.length > 0 ? (
              <div class="rail-box">
                <h3>热门文章</h3>
                <ol class="rail-rank">
                  {hotPosts.map((hp) => (
                    <li>
                      <a href={`/blog/${encodeURIComponent(hp.slug)}`}>
                        <span>{hp.title}</span>
                        <b>{hp.views} 阅读</b>
                      </a>
                    </li>
                  ))}
                </ol>
              </div>
            ) : null}

            {hotTags.length > 0 ? (
              <div class="rail-box">
                <h3>热门标签</h3>
                <div class="rail-tags">
                  {hotTags.map((t) => (
                    <a href={`/blog?tag=${encodeURIComponent(t)}`}>#{t}</a>
                  ))}
                </div>
              </div>
            ) : null}

            {productList.length > 0 ? (
              <div class="rail-box">
                <h3>积分好物</h3>
                <ul class="rail-goods">
                  {productList.map((p) => (
                    <li>
                      <a href={`/shop/${encodeURIComponent(p.slug)}`}>
                        <span>{p.title}</span>
                        <b>{p.price_points} 积分</b>
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <a class="rail-shop" href="/shop">
              <span class="stamp">积分商城</span>
              <strong>读文章之外，顺手换点好物</strong>
              <p>{shopIntro}</p>
              <span class="go">进入商城 <span aria-hidden="true">→</span></span>
            </a>

            {settings.contact ? (
              <div class="rail-box rail-contact">
                <h3>获取兑换码</h3>
                <p class="about-txt">联系站长购买兑换码，充值积分后即可兑换好物。</p>
                <div class="rail-contact-row">
                  <code class="rail-contact-code">{settings.contact}</code>
                  <button type="button" class="btn btn-sm ghost copy-btn" data-copy={settings.contact}>复制</button>
                </div>
              </div>
            ) : null}
          </aside>
        </div>
      </Layout>,
    )
  })

  // ---------- Search ----------
  app.get('/search', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const q = (c.req.query('q') || '').trim().slice(0, 60)
    const page = pageOf(c)
    let posts: Post[] = []
    let products: Product[] = []
    let postsTotal = 0
    let productsTotal = 0
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
      const from = `FROM posts p LEFT JOIN categories c ON c.id = p.category_id
           WHERE p.status = 'published'
             AND (p.title LIKE ? ESCAPE '\\' OR p.excerpt LIKE ? ESCAPE '\\' OR p.content LIKE ? ESCAPE '\\' OR p.tags LIKE ? ESCAPE '\\' OR COALESCE(c.name, '') LIKE ? ESCAPE '\\')`
      postsTotal = (await db.prepare(`SELECT COUNT(*) AS n ${from}`).bind(like, like, like, like, like).first<{ n: number }>())?.n ?? 0
      const { results: pr } = await db
        .prepare(
          `SELECT p.*, c.name AS category_name, c.slug AS category_slug ${from}
           ORDER BY p.pinned DESC, p.published_at DESC, p.id DESC LIMIT ? OFFSET ?`,
        )
        .bind(like, like, like, like, like, SEARCH_PAGE_SIZE, (page - 1) * SEARCH_PAGE_SIZE)
        .all<Post>()
      posts = pr ?? []
      const pWhere = `FROM products WHERE status = 'active'
             AND (title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')`
      productsTotal = (await db.prepare(`SELECT COUNT(*) AS n ${pWhere}`).bind(like, like, like, like).first<{ n: number }>())?.n ?? 0
      const { results: pd } = await db
        .prepare(`SELECT * ${pWhere} ORDER BY sort DESC, id DESC LIMIT 12`)
        .bind(like, like, like, like)
        .all<Product>()
      products = pd ?? []
    }
    const total = postsTotal + productsTotal
    const totalPages = Math.max(1, Math.ceil(postsTotal / SEARCH_PAGE_SIZE))
    return c.html(
      <Layout nonce={c.get('nonce')} title={q ? `搜索：${q}` : '搜索'} settings={settings} user={c.get('user')} active="search" seo={{ path: q ? `/search?q=${encodeURIComponent(q)}` : '/search', noindex: true }}>
        <div class="page-head">
          <h1>搜索</h1>
          <p class="muted">在文章和商品里找找看。</p>
        </div>
        <form method="get" action="/search" class="search-box" role="search">
          <input type="search" name="q" value={q} placeholder="搜文章标题、标签，或商品名称…" aria-label="搜索关键词" autocomplete="off" enterkeyhint="search" />
          <button class="btn" type="submit">搜索</button>
        </form>
        {!q ? (
          <div class="search-hint">
            <p class="muted">输入关键词开始搜索。也可以直接逛：</p>
            <div class="cat-bar">
              <a class="cat-chip" href="/blog">全部文章</a>
              <a class="cat-chip" href="/shop">积分商城</a>
              <a class="cat-chip" href="/tags">全部标签</a>
              <a class="cat-chip" href="/blog?tag=AI">#AI</a>
            </div>
          </div>
        ) : total === 0 ? (
          <div class="search-empty">
            <strong>没找到「{q}」相关的内容</strong>
            <p class="muted small">换个关键词试试，比如更短一点的词；或者直接去博客与商城逛逛。</p>
            <div class="cat-bar">
              <a class="cat-chip" href="/blog">去博客</a>
              <a class="cat-chip" href="/shop">去商城</a>
            </div>
          </div>
        ) : (
          <>
            <p class="search-summary muted small">关键词「{q}」共找到 {total} 条结果（文章 {postsTotal} · 商品 {productsTotal}）</p>
            {posts.length > 0 ? (
              <section class="section">
                <div class="section-head">
                  <h2>文章 <span class="count">{postsTotal}</span></h2>
                </div>
                <div class="post-grid">
                  {posts.map((p) => (
                    <PostCard post={p} />
                  ))}
                </div>
                <Pager page={page} totalPages={totalPages} basePath="/search" params={{ q }} />
              </section>
            ) : null}
            {products.length > 0 ? (
              <section class="section">
                <div class="section-head">
                  <h2>商品 <span class="count">{productsTotal}</span></h2>
                </div>
                <div class="product-grid">
                  {products.map((p) => (
                    <ProductCard product={p} />
                  ))}
                </div>
              </section>
            ) : null}
          </>
        )}
      </Layout>,
    )
  })

  // ---------- RSS & sitemap ----------
  app.get('/rss.xml', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { results: posts } = await db
      .prepare(
        `SELECT p.*, c.name AS category_name FROM posts p LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.status = 'published' ORDER BY p.published_at DESC, p.id DESC LIMIT 30`,
      )
      .all<Post>()
    const origin = (settings.site_url || c.env.SITE_URL || new URL(c.req.url).origin).replace(/\/+$/, '')
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const items = (posts ?? [])
      .map((p) => {
        const link = `${origin}/blog/${encodeURIComponent(p.slug)}`
        const desc = p.excerpt || truncate(plainText(p.content || ''), 160)
        const date = new Date(p.published_at || p.created_at)
        return [
          '    <item>',
          `      <title>${esc(p.title)}</title>`,
          `      <link>${esc(link)}</link>`,
          `      <guid isPermaLink="true">${esc(link)}</guid>`,
          `      <pubDate>${Number.isNaN(date.getTime()) ? new Date().toUTCString() : date.toUTCString()}</pubDate>`,
          p.category_name ? `      <category>${esc(p.category_name)}</category>` : '',
          `      <description>${esc(desc)}</description>`,
          // 全文输出：在阅读器里可直接读完，无需跳转
          `      <content:encoded><![CDATA[${renderMarkdown(p.content || '').replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></content:encoded>`,
          '    </item>',
        ].filter(Boolean).join('\n')
      })
      .join('\n')
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>${esc(settings.site_name || '逆行者AI')}</title>
    <link>${esc(origin)}/</link>
    <atom:link href="${esc(origin)}/rss.xml" rel="self" type="application/rss+xml" />
    <description>${esc(settings.site_subtitle || settings.hero_desc || '')}</description>
    <language>zh-CN</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${items}
  </channel>
</rss>`
    return c.body(xml, 200, { 'content-type': 'application/rss+xml; charset=utf-8', 'cache-control': 'public, max-age=600' })
  })

  app.get('/sitemap.xml', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const origin = (settings.site_url || c.env.SITE_URL || new URL(c.req.url).origin).replace(/\/+$/, '')
    const { results: posts } = await db.prepare("SELECT slug, published_at, updated_at FROM posts WHERE status = 'published' ORDER BY published_at DESC").all<{ slug: string; published_at: string | null; updated_at: string }>()
    const { results: products } = await db.prepare("SELECT slug, updated_at FROM products WHERE status = 'active' ORDER BY id DESC").all<{ slug: string; updated_at: string }>()
    const { results: cats } = await db
      .prepare("SELECT c.slug, MAX(p.updated_at) AS updated_at FROM categories c JOIN posts p ON p.category_id = c.id AND p.status = 'published' GROUP BY c.id, c.slug")
      .all<{ slug: string; updated_at: string }>()
    const { results: tagRows } = await db.prepare("SELECT tags FROM posts WHERE status = 'published' AND tags != ''").all<{ tags: string }>()
    const tagSet = new Set<string>()
    for (const row of tagRows ?? []) for (const t of parseTags(row.tags)) tagSet.add(t)
    const url = (loc: string, lastmod?: string | null) => `  <url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod.slice(0, 10)}</lastmod>` : ''}</url>`
    const rows = [
      url(`${origin}/`),
      url(`${origin}/blog`),
      url(`${origin}/shop`),
      url(`${origin}/tags`),
      url(`${origin}/archive`),
      url(`${origin}/about`),
      url(`${origin}/shipping`),
      url(`${origin}/pickup`),
      url(`${origin}/privacy`),
      url(`${origin}/terms`),
      ...(posts ?? []).map((p) => url(`${origin}/blog/${encodeURIComponent(p.slug)}`, p.published_at || p.updated_at)),
      ...(cats ?? []).map((ct) => url(`${origin}/category/${encodeURIComponent(ct.slug)}`, ct.updated_at)),
      ...[...tagSet].sort().map((t) => url(`${origin}/tag/${encodeURIComponent(t)}`)),
      ...(products ?? []).map((p) => url(`${origin}/shop/${encodeURIComponent(p.slug)}`, p.updated_at)),
    ].join('\n')
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows}\n</urlset>`
    return c.body(xml, 200, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' })
  })

  app.get('/manifest.json', async (c) => {
    const settings = await getSettings(c.env.DB)
    const siteName = settings.site_name || '逆行者AI'
    const skin = normalizeSkin(settings.theme_skin)
    const themeColor = skin === 'mist' ? '#edf1f2' : skin === 'sage' ? '#f4efe7' : skin === 'lilac' ? '#f2f0f8' : '#f3f0e8'
    return c.json({
      name: siteName,
      short_name: siteName.slice(0, 12),
      description: settings.site_subtitle || settings.hero_desc || '',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: themeColor,
      theme_color: themeColor,
      icons: [
        { src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
        { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' },
      ],
    }, 200, { 'cache-control': 'public, max-age=3600' })
  })

  app.get('/robots.txt', async (c) => {
    const settings = await getSettings(c.env.DB)
    const origin = (settings.site_url || c.env.SITE_URL || new URL(c.req.url).origin).replace(/\/+$/, '')
    const body = [
      'User-agent: *',
      'Allow: /',
      'Disallow: /admin',
      'Disallow: /me',
      'Disallow: /login',
      'Disallow: /register',
      'Disallow: /forgot',
      'Disallow: /reset',
      'Disallow: /setup',
      'Disallow: /api/',
      'Disallow: /mcp',
      'Disallow: /search',
      '',
      `Sitemap: ${origin}/sitemap.xml`,
      '',
    ].join('\n')
    return c.body(body, 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' })
  })

  // ---------- Static / compliance pages ----------
  const STATIC_PAGES: Array<{ path: string; key: string; title: string; desc: string }> = [
    { path: '/about', key: 'about_text', title: '关于本站', desc: '关于逆行者AI 博客与积分商城' },
    { path: '/shipping', key: 'shipping_text', title: '发货与兑换说明', desc: '积分、兑换码与数字商品的发货说明' },
    { path: '/privacy', key: 'privacy_text', title: '隐私政策', desc: '我们如何收集与保护你的信息' },
    { path: '/terms', key: 'terms_text', title: '服务条款', desc: '使用本站服务的约定' },
  ]
  for (const pg of STATIC_PAGES) {
    app.get(pg.path, async (c) => {
      const settings = await getSettings(c.env.DB)
      const html = renderMarkdown(settings[pg.key] || '')
      return c.html(
        <Layout nonce={c.get('nonce')} title={pg.title} settings={settings} user={c.get('user')} seo={{ path: pg.path, description: pg.desc }}>
          <div class="page-head">
            <h1>{pg.title}</h1>
            <p class="muted">{pg.desc}</p>
          </div>
          <article class="article static-page">
            <div class="prose" dangerouslySetInnerHTML={{ __html: html }} />
          </article>
        </Layout>,
      )
    })
  }

  // ---------- Tags index ----------
  app.get('/tags', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { results: tagRows } = await db.prepare("SELECT tags FROM posts WHERE status = 'published' AND tags IS NOT NULL AND tags != ''").all<{ tags: string }>()
    const counts = new Map<string, number>()
    for (const row of tagRows ?? []) for (const t of parseTags(row.tags)) counts.set(t, (counts.get(t) || 0) + 1)
    const tags = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    return c.html(
      <Layout nonce={c.get('nonce')} title="全部标签" settings={settings} user={c.get('user')} active="blog" seo={{ path: '/tags', description: '按标签浏览全部文章' }}>
        <div class="page-head">
          <h1>全部标签</h1>
          <p class="muted">共 {tags.length} 个标签，点击查看对应文章。</p>
        </div>
        {tags.length === 0 ? (
          <p class="empty">还没有标签。</p>
        ) : (
          <div class="tag-cloud">
            {tags.map(([t, n]) => (
              <a class="tag-chip" href={`/tag/${encodeURIComponent(t)}`}>#{t} <span class="count">{n}</span></a>
            ))}
          </div>
        )}
        <p class="muted small"><a href="/blog">← 返回博客</a></p>
      </Layout>,
    )
  })

  // ---------- Archive（按月归档） ----------
  app.get('/archive', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { results: rows } = await db
      .prepare("SELECT title, slug, published_at, created_at FROM posts WHERE status = 'published' ORDER BY published_at DESC, id DESC LIMIT 500")
      .all<{ title: string; slug: string; published_at: string | null; created_at: string }>()
    const groups: Array<{ month: string; items: Array<{ title: string; slug: string; day: string }> }> = []
    for (const r of rows ?? []) {
      const day = fmtDate(r.published_at || r.created_at)
      const month = day.slice(0, 7)
      let g = groups[groups.length - 1]
      if (!g || g.month !== month) {
        g = { month, items: [] }
        groups.push(g)
      }
      g.items.push({ title: r.title, slug: r.slug, day })
    }
    const total = (rows ?? []).length
    return c.html(
      <Layout nonce={c.get('nonce')} title="文章归档" settings={settings} user={c.get('user')} active="blog" seo={{ path: '/archive', description: '按发布时间浏览全部文章' }}>
        <div class="page-head">
          <h1>文章归档</h1>
          <p class="muted">按月份浏览全部 {total} 篇文章。</p>
        </div>
        {groups.length === 0 ? (
          <p class="empty">还没有文章。</p>
        ) : (
          <div class="archive">
            {groups.map((g) => (
              <section class="archive-month">
                <h2>
                  {g.month.replace('-', ' 年 ')} 月 <span class="count">{g.items.length}</span>
                </h2>
                <ul class="archive-list">
                  {g.items.map((it) => (
                    <li>
                      <span class="archive-day muted small">{it.day.slice(5)}</span>
                      <a href={`/blog/${encodeURIComponent(it.slug)}`}>{it.title}</a>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
        <p class="muted small"><a href="/blog">← 返回博客</a></p>
      </Layout>,
    )
  })

  // ---------- Blog ----------
  async function renderBlogIndex(c: Context<AppEnv>, opts: { tag: string; catSlug: string; basePath: string; dedicated?: boolean }) {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { tag, catSlug, basePath, dedicated } = opts
    const page = pageOf(c)
    const { results: catRows } = await db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM posts p WHERE p.category_id = c.id AND p.status = 'published') AS post_count
         FROM categories c ORDER BY c.sort DESC, c.id ASC`,
      )
      .all<Category & { post_count: number }>()
    const categoryList = catRows ?? []
    const activeCat = catSlug ? categoryList.find((x) => x.slug === catSlug) || null : null
    const where: string[] = ["p.status = 'published'"]
    const binds: Array<string | number> = []
    if (activeCat) { where.push('p.category_id = ?'); binds.push(activeCat.id) }
    if (tag) { where.push("(',' || p.tags || ',') LIKE ?"); binds.push(`%,${tag},%`) }
    const whereSql = where.join(' AND ')
    const total = (await db.prepare(`SELECT COUNT(*) AS n FROM posts p LEFT JOIN categories c ON c.id = p.category_id WHERE ${whereSql}`).bind(...binds).first<{ n: number }>())?.n ?? 0
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
    const safePage = Math.min(page, totalPages)
    const { results: posts } = await db
      .prepare(
        `SELECT p.*, c.name AS category_name, c.slug AS category_slug
         FROM posts p LEFT JOIN categories c ON c.id = p.category_id
         WHERE ${whereSql}
         ORDER BY p.pinned DESC, p.published_at DESC, p.id DESC LIMIT ? OFFSET ?`,
      )
      .bind(...binds, PAGE_SIZE, (safePage - 1) * PAGE_SIZE)
      .all<Post>()
    const totalPublished = categoryList.reduce((n, ct) => n + (ct.post_count || 0), 0)
    const linkFor = (params: { category?: string; tag?: string }) => {
      const sp = new URLSearchParams()
      if (params.category) sp.set('category', params.category)
      if (params.tag) sp.set('tag', params.tag)
      const qs = sp.toString()
      return `/blog${qs ? `?${qs}` : ''}`
    }
    const seoPath = dedicated ? basePath : linkFor({ category: activeCat?.slug, tag })
    const pageTitle = tag ? `标签：${tag}` : activeCat ? `分类：${activeCat.name}` : '博客'
    const seoDesc = tag ? `标签 #${tag} 下的全部文章` : activeCat ? activeCat.description || `${activeCat.name} 分类下的全部文章` : undefined
    const pagerParams = dedicated ? {} : { category: activeCat?.slug, tag }
    const layout: 'a' | 'c' = settings.blog_layout === 'c' ? 'c' : 'a'
    return c.html(
      <Layout nonce={c.get('nonce')} title={pageTitle} settings={settings} user={c.get('user')} active="blog" seo={{ path: seoPath, description: seoDesc }}>
        <div class="page-head">
          <h1>{tag ? `#${tag}` : activeCat ? activeCat.name : '博客'}</h1>
          <p class="muted">{tag ? `标签「${tag}」下的文章，共 ${total} 篇。` : activeCat ? activeCat.description || `「${activeCat.name}」分类下的文章。` : 'AI 实战、工具折腾与思考记录。'}</p>
        </div>
        {categoryList.length > 0 ? (
          <div class="cat-bar">
            <a class={`cat-chip ${!activeCat ? 'active' : ''}`} href={linkFor({ tag })}>全部 <span class="count">{totalPublished}</span></a>
            {categoryList.map((ct) => (
              <a class={`cat-chip ${activeCat?.id === ct.id ? 'active' : ''}`} href={linkFor({ category: ct.slug, tag })}>
                {ct.name} <span class="count">{ct.post_count}</span>
              </a>
            ))}
            <a class="cat-chip" href="/tags">全部标签 →</a>
          </div>
        ) : null}
        {tag || activeCat ? (
          <p class="muted small filter-note">
            当前筛选：
            {activeCat ? <span>分类 <strong>{activeCat.name}</strong> · <a href={linkFor({ tag })}>清除分类</a></span> : null}
            {activeCat && tag ? <span>　</span> : null}
            {tag ? <span>标签 <strong>#{tag}</strong> · <a href={linkFor({ category: activeCat?.slug })}>清除标签</a></span> : null}
            <span>　<a href="/blog">查看全部文章</a></span>
          </p>
        ) : null}
        {posts.length === 0 ? (
          <p class="empty">{tag || activeCat ? '当前筛选下暂无文章。' : '暂时没有文章。'}</p>
        ) : (
          <>
            <BlogFeed posts={posts} layout={layout} />
            <Pager page={safePage} totalPages={totalPages} basePath={basePath} params={pagerParams} />
          </>
        )}
      </Layout>,
    )
  }

  app.get('/blog', (c) =>
    renderBlogIndex(c, { tag: (c.req.query('tag') || '').trim(), catSlug: (c.req.query('category') || '').trim(), basePath: '/blog' }),
  )
  app.get('/tag/:tag', (c) => {
    const tag = c.req.param('tag').trim()
    return renderBlogIndex(c, { tag, catSlug: '', basePath: `/tag/${encodeURIComponent(tag)}`, dedicated: true })
  })
  app.get('/category/:slug', (c) => {
    const slug = c.req.param('slug').trim()
    return renderBlogIndex(c, { tag: '', catSlug: slug, basePath: `/category/${encodeURIComponent(slug)}`, dedicated: true })
  })

  app.get('/blog/:slug', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const post = await db
      .prepare(
        `SELECT p.*, c.name AS category_name, c.slug AS category_slug
         FROM posts p LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.slug = ?`,
      )
      .bind(c.req.param('slug'))
      .first<Post>()
    if (!post) return c.notFound()
    const previewToken = (c.req.query('preview') || '').trim()
    const isPreview = post.status !== 'published' && !!post.preview_token && previewToken === post.preview_token
    if (post.status !== 'published' && !isPreview) return c.notFound()

    // 阅读量按「访客 + 自然日」去重，避免刷新刷量
    let counted = false
    if (!isPreview) {
      const day = bjDay()
      const vh = await visitorHash(clientIp(c), c.req.header('user-agent') || '', day)
      const ins = await db
        .prepare('INSERT OR IGNORE INTO post_views (post_id, day, visitor_hash, created_at) VALUES (?, ?, ?, ?)')
        .bind(post.id, day, vh, nowIso())
        .run()
      if ((ins.meta.changes ?? 0) === 1) {
        await db.prepare('UPDATE posts SET views = views + 1 WHERE id = ?').bind(post.id).run()
        counted = true
      }
    }
    const views = post.views + (counted ? 1 : 0)
    const tags = parseTags(post.tags || '')
    const { html, toc } = renderMarkdownWithToc(post.content || '')
    const dateRef = post.published_at || post.created_at
    const newerRow = await db
      .prepare("SELECT title, slug FROM posts WHERE status = 'published' AND (published_at > ? OR (published_at = ? AND id > ?)) ORDER BY published_at ASC, id ASC LIMIT 1")
      .bind(dateRef, dateRef, post.id)
      .first<{ title: string; slug: string }>()
    const olderRow = await db
      .prepare("SELECT title, slug FROM posts WHERE status = 'published' AND (published_at < ? OR (published_at = ? AND id < ?)) ORDER BY published_at DESC, id DESC LIMIT 1")
      .bind(dateRef, dateRef, post.id)
      .first<{ title: string; slug: string }>()
    const firstTag = tags[0] || ''
    const { results: relatedRows } = await db
      .prepare(
        `SELECT p.*, c.name AS category_name, c.slug AS category_slug
         FROM posts p LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.status = 'published' AND p.id != ?
           AND ((? IS NOT NULL AND p.category_id = ?) OR (? != '' AND (',' || p.tags || ',') LIKE ?))
         ORDER BY p.published_at DESC, p.id DESC LIMIT 3`,
      )
      .bind(post.id, post.category_id ?? null, post.category_id ?? null, firstTag, `%,${firstTag},%`)
      .all<Post>()
    const related = relatedRows ?? []

    const commentsEnabled = settings.comments_enabled === '1'
    type CommentRow = { id: number; user_id: number | null; author_name: string; content: string; created_at: string; parent_id: number | null }
    const comments: CommentRow[] = commentsEnabled
      ? ((await db.prepare("SELECT id, user_id, author_name, content, created_at, parent_id FROM comments WHERE post_id = ? AND status = 'approved' ORDER BY id ASC LIMIT 200").bind(post.id).all<CommentRow>()).results ?? [])
      : []
    const commenter = c.get('user')
    const commentMap = new Map(comments.map((cm) => [cm.id, cm] as const))
    const topComments = comments.filter((cm) => !cm.parent_id || !commentMap.has(cm.parent_id)).reverse()
    const repliesOf = (id: number) => comments.filter((cm) => cm.parent_id === id && cm.id !== id)
    const replyToId = toInt(c.req.query('reply'), 0)
    const replyTo = replyToId ? commentMap.get(replyToId) : undefined
    // 文章点赞 / 收藏（登录用户）
    const likeCount = (await db.prepare('SELECT COUNT(*) AS n FROM post_likes WHERE post_id = ?').bind(post.id).first<{ n: number }>())?.n ?? 0
    let liked = false
    let faved = false
    if (commenter) {
      liked = !!(await db.prepare('SELECT 1 AS x FROM post_likes WHERE user_id = ? AND post_id = ?').bind(commenter.id, post.id).first())
      faved = !!(await db.prepare('SELECT 1 AS x FROM post_favs WHERE user_id = ? AND post_id = ?').bind(commenter.id, post.id).first())
    }
    const myPostPath = `/blog/${encodeURIComponent(post.slug)}`

    const origin = (settings.site_url || c.env.SITE_URL || new URL(c.req.url).origin).replace(/\/+$/, '')
    const postUrl = `${origin}/blog/${encodeURIComponent(post.slug)}`
    const absCover = post.cover ? (/^https?:\/\//.test(post.cover) ? post.cover : `${origin}${post.cover}`) : ''
    const jsonLd = isPreview
      ? undefined
      : JSON.stringify({
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'Article',
              headline: post.title,
              description: post.excerpt || truncate(plainText(post.content || ''), 120),
              image: absCover ? [absCover] : undefined,
              datePublished: post.published_at || post.created_at,
              dateModified: post.updated_at || post.published_at || post.created_at,
              mainEntityOfPage: { '@type': 'WebPage', '@id': postUrl },
              articleSection: post.category_name || undefined,
              keywords: tags.length ? tags.join(',') : undefined,
              author: { '@type': 'Person', name: settings.site_name || '逆行者' },
              publisher: { '@type': 'Organization', name: settings.site_name || '逆行者AI' },
            },
            {
              '@type': 'BreadcrumbList',
              itemListElement: [
                { '@type': 'ListItem', position: 1, name: '首页', item: `${origin}/` },
                { '@type': 'ListItem', position: 2, name: '博客', item: `${origin}/blog` },
                ...(post.category_name && post.category_slug
                  ? [{ '@type': 'ListItem', position: 3, name: post.category_name, item: `${origin}/category/${encodeURIComponent(post.category_slug)}` }]
                  : []),
                { '@type': 'ListItem', position: post.category_name ? 4 : 3, name: post.title, item: postUrl },
              ],
            },
          ],
        })

    const notice = noticeFrom((k) => c.req.query(k))
    return c.html(
      <Layout
        nonce={c.get('nonce')}
        title={post.title}
        settings={settings}
        user={c.get('user')}
        active="blog"
        ok={notice.ok}
        err={notice.err}
        seo={{
          path: `/blog/${encodeURIComponent(post.slug)}`,
          description: post.excerpt || truncate(plainText(post.content || ''), 120),
          image: post.cover || undefined,
          type: 'article',
          noindex: isPreview,
          jsonLd,
        }}
        mainClass="article-main"
      >
        <div class="article-layout">
          <article class="article">
            <a class="back" href="/blog">← 返回博客</a>
            {isPreview ? <div class="flash err preview-banner" role="status">草稿预览模式：访客访问此链接需带预览 token，发布后才会公开。</div> : null}
            <h1>{post.title}</h1>
            <div class="meta">
              {post.category_name ? <a class="tag cat-tag" href={`/blog?category=${encodeURIComponent(post.category_slug || '')}`}>{post.category_name}</a> : null}
              <span>{fmtDate(post.published_at || post.created_at)}</span>
              <span>· 阅读 {views}</span>
              <span>· 约 {readMinutes(post.content || '')} 分钟</span>
              {post.pinned ? <span class="badge ok">置顶</span> : null}
              {post.status !== 'published' ? <span class="badge">草稿</span> : null}
              {tags.map((t) => (
                <a class="tag" href={`/blog?tag=${encodeURIComponent(t)}`}>#{t}</a>
              ))}
            </div>
            {post.cover ? <img class="article-cover" src={post.cover} alt={post.title} width="1200" height="675" fetchpriority="high" decoding="async" /> : null}
            {toc.length >= 3 ? (
              <details class="toc toc-mobile">
                <summary>本文目录 <span class="toc-count">· {toc.length} 节</span></summary>
                <ol>
                  {toc.map((it) => (
                    <li class={`toc-l${it.level}`}><a href={`#${it.id}`}>{it.text}</a></li>
                  ))}
                </ol>
              </details>
            ) : null}
            <div class="prose" dangerouslySetInnerHTML={{ __html: html }} />
          </article>
          {toc.length >= 3 ? (
            <aside class="toc-rail" aria-label="文章目录">
              <nav class="toc-rail-in">
                <strong class="toc-title">本文目录</strong>
                <ol>
                  {toc.map((it) => (
                    <li class={`toc-l${it.level}`}><a href={`#${it.id}`}>{it.text}</a></li>
                  ))}
                </ol>
              </nav>
            </aside>
          ) : null}
        </div>
        {newerRow || olderRow ? (
          <nav class="post-nav" aria-label="上一篇与下一篇">
            {newerRow ? (
              <a class="prev" href={`/blog/${encodeURIComponent(newerRow.slug)}`}>
                <span class="muted small">← 上一篇</span>
                <strong>{newerRow.title}</strong>
              </a>
            ) : <span />}
            {olderRow ? (
              <a class="next" href={`/blog/${encodeURIComponent(olderRow.slug)}`}>
                <span class="muted small">下一篇 →</span>
                <strong>{olderRow.title}</strong>
              </a>
            ) : null}
          </nav>
        ) : null}

        {!isPreview ? (
          <div class="post-actions">
            <form method="post" action={`${myPostPath}/like`} class="inline-form">
              <input type="hidden" name="next" value={myPostPath} />
              <button class={`btn btn-sm ${liked ? '' : 'ghost'}`} type="submit">
                {liked ? '♥ 已赞' : '♡ 点赞'} <span class="count">{likeCount}</span>
              </button>
            </form>
            <form method="post" action={`${myPostPath}/fav`} class="inline-form">
              <input type="hidden" name="next" value={myPostPath} />
              <button class={`btn btn-sm ${faved ? '' : 'ghost'}`} type="submit">
                {faved ? '★ 已收藏' : '☆ 收藏'}
              </button>
            </form>
            {!commenter ? <span class="muted small">登录后可点赞、收藏，方便回头再看</span> : null}
          </div>
        ) : null}

        <section class="section comments" id="comments" aria-label="评论区">
          <div class="section-head">
            <h2>评论 <span class="count">{comments.length}</span></h2>
            <span class="muted small">先审后发，文明交流</span>
          </div>
          {topComments.length === 0 ? (
            <p class="empty">还没有评论，来说两句。</p>
          ) : (
            <ul class="comment-list">
              {topComments.map((cm) => (
                <li class="comment" id={`comment-${cm.id}`}>
                  <div class="comment-head">
                    <strong>{cm.author_name}</strong>
                    <span class="muted small">{fmtDateTime(cm.created_at)}</span>
                  </div>
                  <p class="comment-body">{cm.content}</p>
                  {commentsEnabled && !isPreview ? (
                    <a class="reply-link muted small" href={`${myPostPath}?reply=${cm.id}#comments`}>
                      回复
                    </a>
                  ) : null}
                  {repliesOf(cm.id).length > 0 ? (
                    <ul class="comment-replies">
                      {repliesOf(cm.id).map((rp) => (
                        <li class="comment comment-reply" id={`comment-${rp.id}`}>
                          <div class="comment-head">
                            <strong>{rp.author_name}</strong>
                            <span class="muted small">{fmtDateTime(rp.created_at)}</span>
                          </div>
                          <p class="comment-body">{rp.content}</p>
                          {commentsEnabled && !isPreview ? (
                            <a class="reply-link muted small" href={`${myPostPath}?reply=${cm.id}#comments`}>
                              回复
                            </a>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {!commentsEnabled ? (
            <p class="muted small">评论已关闭。</p>
          ) : isPreview ? (
            <p class="muted small">草稿预览模式下不能提交评论。</p>
          ) : (
            <form method="post" action={`${myPostPath}/comments#comments`} class="form card comment-form">
              {commenter ? (
                <p class="muted small">以 <strong>{commenter.nickname || commenter.email.split('@')[0]}</strong> 的身份评论</p>
              ) : (
                <div class="grid-2">
                  <label>昵称<input type="text" name="name" required maxlength={30} placeholder="怎么称呼你" autocomplete="nickname" /></label>
                  <label>邮箱（可选，不公开）<input type="email" name="email" maxlength={120} placeholder="you@example.com" autocomplete="email" /></label>
                </div>
              )}
              {replyTo ? (
                <p class="notice small">
                  正在回复 <strong>{replyTo.author_name}</strong>：{truncate(replyTo.content, 40)}{' '}
                  <a href={`${myPostPath}#comments`}>取消回复</a>
                </p>
              ) : null}
              {replyTo ? <input type="hidden" name="parent" value={replyTo.id} /> : null}
              <label>评论内容
                <textarea name="content" rows={4} required maxlength={1000} placeholder="说点什么…（最多 1000 字）" autocomplete="off" />
              </label>
              <label class="hp-field" aria-hidden="true">网站（不要填写）<input type="text" name="website" tabIndex={-1} autocomplete="off" /></label>
              <div class="form-actions">
                <button class="btn" type="submit">提交评论</button>
                <span class="muted small">提交后需审核通过才会展示。</span>
              </div>
            </form>
          )}
        </section>

        {related.length > 0 ? (
          <section class="section related">
            <div class="section-head">
              <h2>相关阅读</h2>
              <a class="more" href="/blog">更多文章 →</a>
            </div>
            <div class="post-grid">
              {related.map((p) => (
                <PostCard post={p} />
              ))}
            </div>
          </section>
        ) : null}
        <div class="cta-box">
          <div>
            <strong>觉得有用？</strong>
            <p class="muted">积分商城里有精选数字好物，用兑换码换积分即可兑换。</p>
          </div>
          <a class="btn" href="/shop">去商城看看</a>
        </div>
      </Layout>,
    )
  })

  app.post('/blog/:slug/comments', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const slug = c.req.param('slug')
    const back = `/blog/${encodeURIComponent(slug)}`
    const settings = await getSettings(db)
    if (settings.comments_enabled !== '1') return c.redirect(withMsg(back, 'err', '评论已关闭'))
    const post = await db.prepare("SELECT id, title FROM posts WHERE slug = ? AND status = 'published'").bind(slug).first<{ id: number; title: string }>()
    if (!post) return c.notFound()
    const form = await c.req.parseBody()
    // Honeypot: bots fill every field; pretend success but drop it.
    if (str(form.website).trim()) return c.redirect(withMsg(back, 'ok', '评论已提交，审核后展示') + '#comments')
    const ip = clientIp(c)
    const key = `comment:${ip}`
    if (await overLimit(db, key, 6, 10 * 60 * 1000)) return c.redirect(withMsg(back, 'err', '评论过于频繁，请稍后再试') + '#comments')
    const user = c.get('user')
    const name = (str(form.name).trim() || user?.nickname || (user ? user.email.split('@')[0] : '')).slice(0, 30)
    const email = (str(form.email).trim() || user?.email || '').slice(0, 120)
    const content = str(form.content).trim()
    if (!name) return c.redirect(withMsg(back, 'err', '请填写昵称') + '#comments')
    if (content.length < 2) return c.redirect(withMsg(back, 'err', '评论内容至少 2 个字') + '#comments')
    if (content.length > 1000) return c.redirect(withMsg(back, 'err', '评论内容不能超过 1000 字') + '#comments')
    const parentRaw = toInt(form.parent, 0)
    let parentId: number | null = null
    let parentLabel = ''
    if (parentRaw > 0) {
      const parent = await db
        .prepare("SELECT id, author_name FROM comments WHERE id = ? AND post_id = ? AND status = 'approved'")
        .bind(parentRaw, post.id)
        .first<{ id: number; author_name: string }>()
      if (parent) {
        parentId = parent.id
        parentLabel = parent.author_name
      }
    }
    const status = settings.comments_auto_approve === '1' ? 'approved' : 'pending'
    const ipHash = (await sha256Hex(ip)).slice(0, 16)
    const inserted = await db
      .prepare('INSERT INTO comments (post_id, user_id, author_name, author_email, content, status, ip_hash, created_at, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(post.id, user?.id ?? null, name, email, content, status, ipHash, nowIso(), parentId)
      .first<{ id: number }>()
    await recordAttempt(db, key)
    await bumpCacheVersion(db)
    const origin = (settings.site_url || c.env.SITE_URL || new URL(c.req.url).origin).replace(/\/+$/, '')
    if (inserted && status === 'approved') {
      await notifyCommentPublished(c.env, db, { id: inserted.id, post_id: post.id, parent_id: parentId, author_name: name, author_email: email, content }, origin, waitCtx(c))
    }
    if (status === 'pending') {
      await notifyAdmin(c.env, `[新评论待审核] ${name}`, `「${name}」在《${post.title || slug}》发表了一条评论${parentLabel ? `（回复 ${parentLabel}）` : ''}：\n\n${content}\n\n审核：${origin}/admin/comments`, waitCtx(c))
    }
    return c.redirect(withMsg(back, 'ok', status === 'approved' ? (parentId ? `回复 ${parentLabel} 已发布` : '评论已发布') : '评论已提交，审核通过后会邮件通知你') + '#comments')
  })

  // 文章点赞 / 收藏（登录用户，toggle）
  const postToggle = (table: 'post_likes' | 'post_favs', label: string) => async (c: Context<AppEnv>) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const slug = c.req.param('slug') || ''
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent(`/blog/${slug}`)}`)
    const db = c.env.DB
    const post = await db.prepare("SELECT id FROM posts WHERE slug = ? AND status = 'published'").bind(slug).first<{ id: number }>()
    if (!post) return c.notFound()
    const form = await c.req.parseBody()
    const next = safeNext(str(form.next)) || `/blog/${encodeURIComponent(slug)}`
    const existing = await db.prepare(`SELECT 1 AS x FROM ${table} WHERE user_id = ? AND post_id = ?`).bind(user.id, post.id).first()
    if (existing) {
      await db.prepare(`DELETE FROM ${table} WHERE user_id = ? AND post_id = ?`).bind(user.id, post.id).run()
      return c.redirect(withMsg(next, 'ok', `已取消${label}`))
    }
    await db.prepare(`INSERT OR IGNORE INTO ${table} (user_id, post_id, created_at) VALUES (?, ?, ?)`).bind(user.id, post.id, nowIso()).run()
    await bumpCacheVersion(db)
    return c.redirect(withMsg(next, 'ok', label === '收藏' ? '已收藏，可在个人中心「我的收藏」查看' : `已${label}`))
  }
  app.post('/blog/:slug/like', postToggle('post_likes', '点赞'))
  app.post('/blog/:slug/fav', postToggle('post_favs', '收藏'))

  // ---------- Shop ----------
  const SHOP_PAGE_SIZE = 12
  app.get('/shop', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const user = c.get('user')
    if (settings.shop_enabled !== '1' && !(user && user.role === 'admin')) {
      return c.html(
        <Layout nonce={c.get('nonce')} title="商城暂停营业" settings={settings} user={null} active="shop">
          <div class="auth-box">
            <h1>商城暂停营业</h1>
            <p class="muted">积分商城暂时停止兑换，已兑换的订单仍可在「个人中心」查看。请稍后再来。</p>
            <p class="muted small"><a href="/">← 返回首页</a></p>
          </div>
        </Layout>,
        200,
      )
    }
    const cat = str(c.req.query('cat')).trim().slice(0, 40)
    const sort = str(c.req.query('sort')).trim()
    const q = str(c.req.query('q')).trim().slice(0, 60)
    const minRaw = str(c.req.query('min')).trim()
    const maxRaw = str(c.req.query('max')).trim()
    const minP = /^\d{1,9}$/.test(minRaw) ? Number.parseInt(minRaw, 10) : null
    const maxP = /^\d{1,9}$/.test(maxRaw) ? Number.parseInt(maxRaw, 10) : null
    const affordOnly = c.req.query('afford') === '1'
    const page = pageOf(c)
    const orderBy =
      sort === 'price_asc'
        ? 'price_points ASC, id DESC'
        : sort === 'price_desc'
          ? 'price_points DESC, id DESC'
          : sort === 'old'
            ? 'id ASC'
            : 'sort DESC, id DESC'
    const conds: string[] = ["status = 'active'"]
    const binds: Array<string | number> = []
    if (cat) {
      conds.push('category = ?')
      binds.push(cat)
    }
    if (q) {
      conds.push("(title LIKE ? OR summary LIKE ? OR description LIKE ?)")
      const like = `%${q.replace(/[%_]/g, ' ')}%`
      binds.push(like, like, like)
    }
    if (minP !== null) {
      conds.push('price_points >= ?')
      binds.push(minP)
    }
    if (maxP !== null) {
      conds.push('price_points <= ?')
      binds.push(maxP)
    }
    if (affordOnly && user) {
      conds.push("price_points <= ? AND (CASE WHEN delivery_type = 'card' THEN stock > 0 ELSE (stock = -1 OR stock > 0) END)")
      binds.push(user.points)
    }
    const where = conds.join(' AND ')
    const total = (await db.prepare(`SELECT COUNT(*) AS n FROM products WHERE ${where}`).bind(...binds).first<{ n: number }>())?.n ?? 0
    const totalPages = Math.max(1, Math.ceil(total / SHOP_PAGE_SIZE))
    const safePage = Math.min(page, totalPages)
    const { results: products } = await db
      .prepare(`SELECT * FROM products WHERE ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
      .bind(...binds, SHOP_PAGE_SIZE, (safePage - 1) * SHOP_PAGE_SIZE)
      .all<Product>()
    const { results: catRows } = await db
      .prepare("SELECT category, COUNT(*) AS n FROM products WHERE status = 'active' AND category IS NOT NULL AND category != '' GROUP BY category ORDER BY category")
      .all<{ category: string; n: number }>()
    let managedCats: string[] = []
    try {
      const r = await db.prepare('SELECT name FROM product_categories ORDER BY sort DESC, id ASC').all<{ name: string }>()
      managedCats = (r.results ?? []).map((x) => x.name)
    } catch {
      managedCats = []
    }
    const countMap = new Map((catRows ?? []).map((x) => [x.category, x.n] as const))
    const catNames: string[] = []
    for (const name of managedCats) if (!catNames.includes(name)) catNames.push(name)
    for (const row of catRows ?? []) if (!catNames.includes(row.category)) catNames.push(row.category)
    const cats = catNames.map((name) => ({ category: name, n: countMap.get(name) ?? 0 }))
    const activeTotal = (await db.prepare("SELECT COUNT(*) AS n FROM products WHERE status = 'active'").first<{ n: number }>())?.n ?? 0
    const link = (nextCat: string, nextSort: string, extra?: Record<string, string | undefined>) => {
      const sp = new URLSearchParams()
      if (nextCat) sp.set('cat', nextCat)
      if (nextSort) sp.set('sort', nextSort)
      if (q) sp.set('q', q)
      if (minP !== null) sp.set('min', String(minP))
      if (maxP !== null) sp.set('max', String(maxP))
      if (affordOnly) sp.set('afford', '1')
      for (const [k, v] of Object.entries(extra || {})) {
        if (v) sp.set(k, v)
        else sp.delete(k)
      }
      const qs = sp.toString()
      return `/shop${qs ? `?${qs}` : ''}`
    }
    const seoPath = cat ? `/shop?cat=${encodeURIComponent(cat)}` : '/shop'
    const filtered = !!(q || minP !== null || maxP !== null || affordOnly)
    return c.html(
      <Layout nonce={c.get('nonce')} title={cat ? `${cat} · 积分商城` : '积分商城'} settings={settings} user={user} active="shop" seo={{ path: seoPath, description: settings.shop_intro }}>
        <div class="page-head">
          <h1>积分商城</h1>
          <p class="muted">
            {settings.shop_intro} 已兑换过？<a href="/pickup">凭订单号自助提货 →</a>
          </p>
        </div>
        {settings.shop_enabled !== '1' ? <p class="notice err">商城已暂停营业，当前仅管理员可见。</p> : null}
        {cats.length > 0 ? (
          <div class="cat-bar">
            <a class={`cat-chip ${!cat ? 'active' : ''}`} href={link('', sort)} aria-current={!cat ? 'page' : undefined}>
              全部 <span class="count">{activeTotal}</span>
            </a>
            {cats.map((x) => (
              <a class={`cat-chip ${cat === x.category ? 'active' : ''}`} href={link(x.category, sort)} aria-current={cat === x.category ? 'page' : undefined}>
                {x.category} <span class="count">{x.n}</span>
              </a>
            ))}
          </div>
        ) : null}
        <form method="get" action="/shop" class="shop-filter" role="search">
          {cat ? <input type="hidden" name="cat" value={cat} /> : null}
          <label class="sr-only" for="shop-q">搜索商品</label>
          <input id="shop-q" type="search" name="q" value={q} placeholder="搜索商品名称或说明…" maxlength={60} />
          <label class="sr-only" for="shop-min">最低积分</label>
          <input id="shop-min" type="number" name="min" min="0" value={minP !== null ? String(minP) : ''} placeholder="最低积分" inputmode="numeric" />
          <span class="muted" aria-hidden="true">—</span>
          <label class="sr-only" for="shop-max">最高积分</label>
          <input id="shop-max" type="number" name="max" min="0" value={maxP !== null ? String(maxP) : ''} placeholder="最高积分" inputmode="numeric" />
          <label class="check-label">
            <input type="checkbox" name="afford" value="1" checked={affordOnly} disabled={!user} /> 只看我能兑的
          </label>
          <label class="sr-only" for="shop-sort">排序方式</label>
          <select id="shop-sort" name="sort" class="select-sm">
            <option value="new" selected={!sort || sort === 'new'}>默认排序</option>
            <option value="price_asc" selected={sort === 'price_asc'}>积分从低到高</option>
            <option value="price_desc" selected={sort === 'price_desc'}>积分从高到低</option>
            <option value="old" selected={sort === 'old'}>最早上架</option>
          </select>
          <button class="btn btn-sm ghost" type="submit">筛选</button>
          {filtered ? (
            <a class="btn btn-sm ghost" href="/shop">
              清空条件
            </a>
          ) : null}
        </form>
        <div class="list-tools">
          <span class="muted small">
            共 {total} 件商品{cat ? ` · 分类「${cat}」` : ''}{q ? ` · 搜索「${q}」` : ''}
            {affordOnly && !user ? ' · 登录后可按积分筛选' : ''}
          </span>
        </div>
        {products.length === 0 ? (
          filtered ? (
            <p class="empty">没有符合条件的商品，换一组筛选条件试试。</p>
          ) : (
            <p class="empty">商城正在上新，暂时还没有可兑换的商品。可以先<a href="/me">用兑换码攒点积分</a>，等商品上架直接来换。</p>
          )
        ) : (
          <>
            <div class="product-grid">
              {products.map((p) => (
                <ProductCard product={p} />
              ))}
            </div>
            <Pager page={safePage} totalPages={totalPages} basePath="/shop" params={{ cat, sort: sort || undefined, q: q || undefined, min: minP !== null ? String(minP) : undefined, max: maxP !== null ? String(maxP) : undefined, afford: affordOnly ? '1' : undefined }} />
          </>
        )}
      </Layout>,
    )
  })

  app.get('/shop/:slug', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const user = c.get('user')
    const product = await db
      .prepare("SELECT * FROM products WHERE slug = ? AND status = 'active'")
      .bind(c.req.param('slug'))
      .first<Product>()
    if (!product) return c.notFound()
    if (settings.shop_enabled !== '1' && !(user && user.role === 'admin')) {
      return c.html(
        <Layout nonce={c.get('nonce')} title="商城暂停营业" settings={settings} user={null} active="shop">
          <div class="auth-box">
            <h1>商城暂停营业</h1>
            <p class="muted">积分商城暂时停止兑换，已兑换的订单仍可在「个人中心」查看。请稍后再来。</p>
            <p class="muted small"><a href="/">← 返回首页</a></p>
          </div>
        </Layout>,
        200,
      )
    }
    const soldOut = product.delivery_type === 'card' ? product.stock <= 0 : product.stock !== -1 && product.stock <= 0
    const lowThreshold = Math.max(0, Number.parseInt(settings.low_stock_threshold || '3', 10) || 0)
    const lowStock = !soldOut && product.stock > 0 && lowThreshold > 0 && product.stock <= lowThreshold
    const { results: relatedRows } = await db
      .prepare("SELECT * FROM products WHERE status = 'active' AND id != ? AND category = ? AND category != '' ORDER BY sort DESC, id DESC LIMIT 3")
      .bind(product.id, product.category || '')
      .all<Product>()
    const relatedProducts = relatedRows ?? []
    const origin = (settings.site_url || c.env.SITE_URL || new URL(c.req.url).origin).replace(/\/+$/, '')
    const productUrl = `${origin}/shop/${encodeURIComponent(product.slug)}`
    const absCover = product.cover ? (/^https?:\/\//.test(product.cover) ? product.cover : `${origin}${product.cover}`) : ''
    const productJsonLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'Product',
          name: product.title,
          description: product.summary || truncate(plainText(product.description || ''), 160),
          image: absCover ? [absCover] : undefined,
          category: product.category || undefined,
          sku: `P-${product.id}`,
          offers: {
            '@type': 'Offer',
            url: productUrl,
            price: product.price_points,
            priceCurrency: 'POINTS',
            availability: soldOut ? 'https://schema.org/OutOfStock' : 'https://schema.org/InStock',
            seller: { '@type': 'Organization', name: settings.site_name || '逆行者AI' },
          },
        },
        {
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: '首页', item: `${origin}/` },
            { '@type': 'ListItem', position: 2, name: '积分商城', item: `${origin}/shop` },
            ...(product.category ? [{ '@type': 'ListItem', position: 3, name: product.category, item: `${origin}/shop?cat=${encodeURIComponent(product.category)}` }] : []),
            { '@type': 'ListItem', position: product.category ? 4 : 3, name: product.title, item: productUrl },
          ],
        },
      ],
    })
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const descHtml = renderMarkdown(product.description || '')
    const couponPrefill = str(c.req.query('coupon')).trim().slice(0, 40)
    const limit = Number(product.limit_per_user || 0)
    let bought = 0
    if (user && limit > 0) {
      const row = await db
        .prepare("SELECT COUNT(*) AS n FROM orders WHERE user_id = ? AND product_id = ? AND status != 'refunded'")
        .bind(user.id, product.id)
        .first<{ n: number }>()
      bought = row?.n ?? 0
    }
    const limitReached = limit > 0 && bought >= limit
    const couponCheck = user && couponPrefill && !soldOut && !limitReached ? await checkCoupon(db, user.id, product, couponPrefill) : null
    const couponDiscount = couponCheck?.ok ? Math.max(0, Number(couponCheck.discount) || 0) : 0
    const payable = Math.max(0, product.price_points - couponDiscount)
    const affordable = user ? user.points >= payable : false
    // 一次性请求令牌：防止双击 / 双标签页重复提交造成重复扣分
    const buyToken = user && !soldOut && !limitReached ? await createAuthToken(db, user.id, 'buy', 30 * 60 * 1000) : ''
    const canBuy = !!user && !soldOut && !limitReached
    const btnText = soldOut ? '暂时售罄' : limitReached ? '已达限购上限' : `用 ${payable} 积分兑换`
    return c.html(
      <Layout nonce={c.get('nonce')} title={product.title} settings={settings} user={user} active="shop" ok={ok} err={err} seo={{ path: `/shop/${encodeURIComponent(product.slug)}`, description: product.summary || truncate(plainText(product.description || ''), 120), image: product.cover || undefined, jsonLd: productJsonLd }}>
        <nav class="crumbs" aria-label="面包屑导航">
          <a href="/">首页</a>
          <span aria-hidden="true">/</span>
          <a href="/shop">积分商城</a>
          {product.category ? (
            <>
              <span aria-hidden="true">/</span>
              <a href={`/shop?cat=${encodeURIComponent(product.category)}`}>{product.category}</a>
            </>
          ) : null}
          <span aria-hidden="true">/</span>
          <span aria-current="page">{product.title}</span>
        </nav>
        {settings.shop_enabled !== '1' ? <p class="notice err">商城已暂停营业，当前仅管理员可见，用户无法下单。</p> : null}
        <div class="detail-grid">
          <div class="detail-cover">
            {product.cover ? (
              <img src={product.cover} alt={product.title} width="800" height="600" decoding="async" />
            ) : (
              <div class="cover-placeholder">{product.delivery_type === 'card' ? '卡密' : '数字内容'}</div>
            )}
          </div>
          <div class="detail-info">
            <h1>{product.title}</h1>
            <p class="muted">{product.summary}</p>
            <div class="price-row">
              <span class="price">{product.price_points}</span>
              <span class="unit">积分</span>
              <span class={`badge ${soldOut ? 'bad' : 'ok'}`}>{soldOut ? '已售罄' : `库存 ${product.stock === -1 ? '充足' : product.stock}`}</span>
            </div>
            {lowStock ? <p class="notice warn small">库存紧张，仅剩 {product.stock} 件，兑完即止。</p> : null}
            {product.category ? <p class="muted small">分类：<a href={`/shop?cat=${encodeURIComponent(product.category)}`}>{product.category}</a></p> : null}
            <div id="coupon-preview" aria-live="polite">
              {couponCheck ? (
                couponCheck.ok ? (
                  <p class="notice ok small">优惠券可用：立减 {couponCheck.discount} 积分，实付 {payable} 积分</p>
                ) : (
                  <p class="notice err small">优惠券不可用：{couponCheck.error}</p>
                )
              ) : null}
            </div>
            {user ? (
              <form method="post" action={`/shop/${encodeURIComponent(product.slug)}/buy`} class="buy-form" data-buy-form data-slug={product.slug}>
                {limitReached ? <p class="notice err small">该商品每人限兑 {limit} 件，你已兑换 {bought} 件，无法再次兑换。</p> : null}
                {canBuy ? (
                  <>
                    <label class="coupon-field">
                      优惠券码（可选）
                      <input type="text" name="coupon" value={couponPrefill} maxlength={40} placeholder="没有就留空" autocomplete="off" autocapitalize="characters" spellcheck={false} data-coupon-input />
                    </label>
                    <TurnstileBox env={c.env} />
                    <input type="hidden" name="req_token" value={buyToken} />
                  </>
                ) : null}
                <button class="btn btn-lg" type="submit" data-buy-btn disabled={!canBuy || (!!user && !affordable)}>
                  {btnText}
                </button>
                <p class="muted small" id="buy-hint">
                  当前积分：<strong>{user.points}</strong>
                  {canBuy && !affordable ? (
                    <>
                      （还差 {payable - user.points} 积分，<a href="/me">去兑换积分</a>）
                    </>
                  ) : null}
                </p>
              </form>
            ) : (
              <div class="buy-form">
                <a class="btn btn-lg" href={`/login?next=${encodeURIComponent(`/shop/${product.slug}`)}`}>登录后兑换</a>
                <p class="muted small">还没有账号？<a href={`/register?next=${encodeURIComponent(`/shop/${product.slug}`)}`}>立即注册</a></p>
              </div>
            )}
            {soldOut ? (
              <form method="post" action={`/shop/${encodeURIComponent(product.slug)}/alert`} class="alert-form">
                <strong>到货提醒</strong>
                <p class="muted small">补货后我们会发邮件通知你，同一邮箱不用重复订阅。</p>
                <label>
                  邮箱
                  <input type="email" name="email" required value={user ? user.email : ''} placeholder="you@example.com" autocomplete="email" />
                </label>
                <button class="btn ghost" type="submit">到货后提醒我</button>
              </form>
            ) : null}
            <ul class="facts">
              <li>交付方式：{product.delivery_type === 'card' ? '自动发卡密' : '积分兑换后直接展示内容'}</li>
              {limit > 0 ? (
                <li>
                  每人限兑 {limit} 件
                  {user && bought > 0 ? `（你已兑换 ${bought} 件）` : ''}
                </li>
              ) : null}
              <li>有优惠券可在上方填写券码，兑换时直接抵扣积分</li>
              <li>兑换后可在「个人中心 → 我的订单」随时查看</li>
            </ul>
          </div>
        </div>
        <section class="section">
          <h2>商品说明</h2>
          <div class="prose" dangerouslySetInnerHTML={{ __html: descHtml || '<p class="muted">暂无说明</p>' }} />
          <div class="share-row">
            <span class="muted small">分享这件商品：</span>
            <button type="button" class="btn btn-sm ghost copy-btn" data-copy={productUrl}>
              复制链接
            </button>
          </div>
        </section>
        {relatedProducts.length > 0 ? (
          <section class="section">
            <h2>相关商品</h2>
            <div class="product-grid">
              {relatedProducts.map((p) => (
                <ProductCard product={p} />
              ))}
            </div>
          </section>
        ) : null}
      </Layout>,
    )
  })

  app.post('/shop/:slug/alert', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const settings = await getSettings(db)
    const slug = c.req.param('slug')
    const back = `/shop/${encodeURIComponent(slug)}`
    if (settings.shop_enabled !== '1') return c.redirect(withMsg('/shop', 'err', '商城暂停营业中，暂时无法订阅到货提醒'))
    const product = await db.prepare("SELECT id FROM products WHERE slug = ? AND status = 'active'").bind(slug).first<{ id: number }>()
    if (!product) return c.redirect(withMsg('/shop', 'err', '商品不存在或已下架'))
    const form = await c.req.parseBody()
    const user = c.get('user')
    const email = (str(form.email).trim() || (user ? user.email : '')).toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) return c.redirect(withMsg(back, 'err', '邮箱格式不正确，请检查后重试'))
    const ip = clientIp(c)
    if (await overLimit(db, `alert:${ip}`, 8, 10 * 60 * 1000)) return c.redirect(withMsg(back, 'err', '操作过于频繁，请稍后再试。'))
    const token = randomString('abcdefghjkmnpqrstuvwxyz23456789', 24)
    const res = await db.prepare('INSERT OR IGNORE INTO stock_alerts (product_id, email, created_at, unsub_token) VALUES (?, ?, ?, ?)').bind(product.id, email, nowIso(), token).run()
    await recordAttempt(db, `alert:${ip}`)
    if ((res.meta.changes ?? 0) === 1) return c.redirect(withMsg(back, 'ok', '已订阅到货提醒，补货后会发邮件通知你（邮件底部可一键退订）'))
    // 之前订阅过但还没有退订 token 的，顺手补上
    const row = await db.prepare('SELECT id, unsub_token FROM stock_alerts WHERE product_id = ? AND email = ?').bind(product.id, email).first<{ id: number; unsub_token: string }>()
    if (row && !row.unsub_token) await db.prepare('UPDATE stock_alerts SET unsub_token = ? WHERE id = ?').bind(token, row.id).run()
    return c.redirect(withMsg(back, 'ok', '你已经订阅过这件商品的到货提醒了'))
  })

  // 到货提醒退订：邮件里的链接先打开确认页（防止邮箱安全扫描器预取链接误退订），提交后再删除订阅
  app.get('/shop/alerts/unsubscribe', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const token = str(c.req.query('token')).trim().slice(0, 64)
    const row = token
      ? await db
          .prepare('SELECT a.id, a.email, a.product_id, p.title FROM stock_alerts a LEFT JOIN products p ON p.id = a.product_id WHERE a.unsub_token = ?')
          .bind(token)
          .first<{ id: number; email: string; product_id: number; title: string | null }>()
      : null
    const done = c.req.query('done') === '1'
    if (!row) {
      return c.html(
        <Layout nonce={c.get('nonce')} title="退订到货提醒" settings={settings} user={c.get('user')}>
          <div class="auth-box">
            <h1>退订链接无效</h1>
            <p class="muted">{done ? '该邮箱已退订这件商品的到货提醒。' : '这个退订链接不存在或已经使用过，可能已经退订成功。'}</p>
            <p class="muted small"><a href="/shop">← 返回积分商城</a></p>
          </div>
        </Layout>,
        200,
      )
    }
    return c.html(
      <Layout nonce={c.get('nonce')} title="退订到货提醒" settings={settings} user={c.get('user')}>
        <div class="auth-box">
          <h1>退订到货提醒</h1>
          <p class="muted">
            确定不再接收「{row.title || `商品 #${row.product_id}`}」的补货邮件吗？退订后将不再向 <strong>{maskEmail(row.email)}</strong> 发送这件商品的到货提醒。
          </p>
          <form method="post" action="/shop/alerts/unsubscribe" class="form">
            <input type="hidden" name="token" value={token} />
            <button class="btn" type="submit">确认退订</button>
          </form>
          <p class="muted small"><a href="/shop">暂不退订，返回商城</a></p>
        </div>
      </Layout>,
    )
  })

  app.post('/shop/alerts/unsubscribe', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const token = str(form.token).trim().slice(0, 64)
    if (!token) return c.redirect('/shop')
    const row = await db.prepare('SELECT id, email, product_id FROM stock_alerts WHERE unsub_token = ?').bind(token).first<{ id: number; email: string; product_id: number }>()
    if (row) {
      await db.prepare('DELETE FROM stock_alerts WHERE id = ?').bind(row.id).run()
      await audit(db, null, 'alert_unsubscribe', `product:${row.product_id}`, maskEmail(row.email), clientIp(c))
    }
    return c.redirect(`/shop/alerts/unsubscribe?token=${encodeURIComponent(token)}&done=1`)
  })

  app.post('/shop/:slug/buy', async (c) => {
    const user = c.get('user')
    const slug = c.req.param('slug')
    const back = `/shop/${encodeURIComponent(slug)}`
    if (!originOk(c)) return c.text('Forbidden', 403)
    if (!user) return c.redirect(`/login?next=${encodeURIComponent(back)}`)
    const db = c.env.DB
    const shopSettings = await getSettings(db)
    if (shopSettings.shop_enabled !== '1') return c.redirect(withMsg('/shop', 'err', '商城暂停营业中，暂时无法兑换'))
    const form = await c.req.parseBody()
    const coupon = str(form.coupon).trim().slice(0, 40)
    const redirectBack = (key: 'ok' | 'err', msg: string) =>
      c.redirect(withMsg(coupon ? `${back}?coupon=${encodeURIComponent(coupon)}` : back, key, msg))
    // 幂等：同一份表单令牌只能提交一次，拦截双击 / 多标签页重复扣分
    const rawBuyToken = str(form.req_token).trim()
    if (rawBuyToken) {
      const tk = await peekAuthToken(db, 'buy', rawBuyToken)
      if (!tk || tk.user_id !== user.id || !(await markTokenUsed(db, tk.id))) {
        return redirectBack('err', '这次兑换请求已处理或已失效，请勿重复提交；如未成功请刷新页面重试。')
      }
    }
    const product = await db.prepare("SELECT * FROM products WHERE slug = ? AND status = 'active'").bind(slug).first<Product>()
    if (!product) return c.redirect(withMsg('/shop', 'err', '商品不存在或已下架'))
    const ip = clientIp(c)
    if (await overLimit(db, `buy:${user.id}`, 15, 5 * 60 * 1000)) return redirectBack('err', '操作过于频繁，请稍后再试。')
    if (!(await verifyTurnstile(c.env, str(form['cf-turnstile-response']), ip))) return redirectBack('err', '人机验证未通过，请重新验证后再试。')
    await recordAttempt(db, `buy:${user.id}`)
    const result = await purchaseProduct(db, user.id, product, { couponCode: coupon })
    if (!result.ok) return redirectBack('err', result.error)
    const settings = await getSettings(db)
    await bumpCacheVersion(db)
    const detail = `${product.title} 实付 ${result.paid} 积分${result.discount > 0 ? `（优惠券 ${result.couponCode} 抵扣 ${result.discount}）` : ''}`
    await audit(db, user, 'shop_buy', result.orderNo, detail, ip)
    const ctx = waitCtx(c)
    await notifyAdmin(c.env, `[新订单] ${product.title}`, `用户 ${user.email} 兑换了「${product.title}」，订单号 ${result.orderNo}，${detail}。`, ctx)
    // 按订单号自动发货：把交付内容邮件发到买家邮箱，并记录发送状态（失败可由定时任务/后台/买家自助重发）
    let mailNote = ''
    try {
      const orderRow = await db.prepare('SELECT * FROM orders WHERE order_no = ?').bind(result.orderNo).first<Order>()
      if (orderRow) {
        const cfg = await mailConfig(c.env)
        const origin = settings.site_url || new URL(c.req.url).origin
        const mailTask = deliverOrderMail(c.env, orderRow, user.email || '', settings, { origin, cfg })
        if (cfg.ready && user.email) {
          if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(mailTask)
          else await mailTask
          mailNote = `，交付内容已自动发送到 ${maskEmail(user.email)}`
        } else {
          await mailTask
        }
      }
    } catch {
      // 发信失败不影响下单
    }
    try {
      const freshProduct = await db.prepare('SELECT stock FROM products WHERE id = ?').bind(product.id).first<{ stock: number }>()
      const stock = freshProduct?.stock ?? product.stock
      const threshold = Math.max(0, Number.parseInt(settings.low_stock_threshold || '3', 10) || 0)
      if (stock !== -1 && stock >= 0 && stock <= threshold) {
        await notifyAdmin(c.env, `[低库存提醒] ${product.title} 仅剩 ${stock} 件`, `商品「${product.title}」当前可售库存 ${stock}，请及时补货：/admin/products`, ctx)
      }
    } catch {
      // ignore
    }
    return c.redirect(withMsg('/me', 'ok', `兑换成功！订单号 ${result.orderNo}${mailNote}；卡密/内容已放到「我的订单」，也可凭订单号到「订单提货」页提取`))
  })

  // ---------- 订单提货（按订单号免登录提取交付内容） ----------
  const PICKUP_NO_RE = /^NX\d{8}[0-9A-Z]{8}$/
  const normalizeOrderNo = (raw: unknown) => str(raw).trim().toUpperCase().replace(/[\s-]+/g, '').slice(0, 32)
  const pickupUrl = (orderNo: string, key?: 'ok' | 'err', msg?: string) => {
    const sp = new URLSearchParams()
    if (orderNo) sp.set('order', orderNo)
    if (key && msg) sp.set(key, msg)
    const qs = sp.toString()
    return `/pickup${qs ? `?${qs}` : ''}`
  }
  type PickupOrder = Order & { buyer_email: string | null }
  const findPickupOrder = (db: D1Database, orderNo: string) =>
    db
      .prepare('SELECT o.*, u.email AS buyer_email FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE o.order_no = ?')
      .bind(orderNo)
      .first<PickupOrder>()
  const pickupHint = (orderNo: string) => pickupUrl(orderNo) + '#pickup-ticket'

  app.get('/pickup', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const orderNo = normalizeOrderNo(c.req.query('order'))
    let order: PickupOrder | null = null
    let notice = err
    if (orderNo && !notice) {
      if (!PICKUP_NO_RE.test(orderNo)) notice = '订单号格式不正确：应为 NX 开头 + 8 位日期 + 8 位字符，例如 NX20261225ABCDEFGH。'
      else order = await findPickupOrder(db, orderNo)
      if (!order && !notice) notice = '没有找到这个订单号，请核对邮件或「我的订单」里的订单号是否输入正确。'
    }
    const buyerEmail = order?.buyer_email && !order.buyer_email.endsWith('@deleted.invalid') ? order.buyer_email : ''
    return c.html(
      <Layout nonce={c.get('nonce')} title="订单提货" settings={settings} user={c.get('user')} active="pickup" seo={{ path: '/pickup', description: '凭订单号免登录提取数字商品交付内容，或重新发送到下单邮箱。' }}>
        <div class="pickup-wrap" id="pickup-ticket">
          <div class="page-head pickup-head">
            <span class="pickup-kicker">DIGITAL PICKUP · 按订单号发货</span>
            <h1>订单提货</h1>
            <p class="muted">输入下单后收到的订单号，即可提取数字商品的交付内容。无需登录，订单号就是你的提货凭证。</p>
          </div>
          <section class="section card pickup-card">
            <form method="post" action="/pickup" class="pickup-form">
              <label for="pickup-no">订单号</label>
              <div class="pickup-row">
                <input id="pickup-no" type="text" name="order_no" value={orderNo} required maxlength={40} placeholder="NX20261225ABCDEFGH" autocomplete="off" autocapitalize="characters" spellcheck={false} aria-invalid={notice ? 'true' : undefined} aria-describedby={notice ? 'pickup-error' : 'pickup-tip'} />
                <button class="btn" type="submit">提货</button>
              </div>
              <p class="muted small" id="pickup-tip">订单号形如 NX + 8 位日期 + 8 位字母数字，可在订单邮件或「我的订单」里找到。</p>
            </form>
            {ok ? <p class="notice ok small" role="status">{ok}</p> : null}
            {notice ? <p class="notice err small" id="pickup-error" role="alert" tabIndex={-1}>{notice}</p> : null}
          </section>
          {order ? (
            order.status === 'refunded' ? (
              <section class="pickup-ticket refunded" aria-label="订单状态">
                <div class="pickup-ticket-head">
                  <div>
                    <span class="pickup-kicker">ORDER · {order.order_no}</span>
                    <h2>{order.product_title}</h2>
                  </div>
                  <span class="pickup-seal bad">已退款</span>
                </div>
                <p class="notice err small">该订单已退款，交付内容已作废，无法提货{order.refund_note ? `（${order.refund_note}）` : ''}。</p>
                <dl class="order-dl">
                  <dt>下单时间</dt>
                  <dd>{fmtDateTime(order.created_at)}</dd>
                  <dt>退款时间</dt>
                  <dd>{fmtDateTime(order.refunded_at || order.updated_at || '')}</dd>
                </dl>
              </section>
            ) : (
              <section class="pickup-ticket" aria-label="交付凭证">
                <div class="pickup-ticket-head">
                  <div>
                    <span class="pickup-kicker">ORDER · {order.order_no}</span>
                    <h2>{order.product_title}</h2>
                  </div>
                  <span class="pickup-seal">已发货</span>
                </div>
                <dl class="order-dl">
                  <dt>下单时间</dt>
                  <dd>{fmtDateTime(order.created_at)}</dd>
                  <dt>实付积分</dt>
                  <dd>
                    {order.points_cost} 积分{order.discount_points && order.discount_points > 0 ? `（优惠券 ${order.coupon_code || ''} 抵扣 ${order.discount_points}）` : ''}
                  </dd>
                  <dt>交付方式</dt>
                  <dd>{order.delivery_type === 'card' ? '卡密 / 账号内容' : '固定内容'}</dd>
                  <dt>下单邮箱</dt>
                  <dd>{buyerEmail ? maskEmail(buyerEmail) : '—'}</dd>
                  <dt>邮件发货</dt>
                  <dd>{orderMailLabel(order)}{order.mail_status === 'sent' && order.mail_sent_at ? `（${fmtDateTime(order.mail_sent_at)}）` : ''}</dd>
                </dl>
                <div class="pickup-content">
                  <span class="muted small">{order.delivery_type === 'card' ? '卡密 / 账号内容：' : '交付内容：'}</span>
                  <pre class="code-box">{order.delivery_content}</pre>
                  <div class="pickup-actions">
                    <button type="button" class="btn btn-sm ghost copy-btn" data-copy={order.delivery_content}>
                      复制内容
                    </button>
                    {buyerEmail ? (
                      <form method="post" action="/pickup/mail" class="inline-form">
                        <input type="hidden" name="order_no" value={order.order_no} />
                        <button class="btn btn-sm ghost" type="submit">重新发送到邮箱（{maskEmail(buyerEmail)}）</button>
                      </form>
                    ) : null}
                  </div>
                </div>
                <p class="muted small pickup-foot-note">请妥善保管订单号：凭订单号即可再次提货，也可以把这个页面地址收藏起来（{pickupUrl(order.order_no)}）。</p>
              </section>
            )
          ) : null}
          <details class="pickup-help">
            <summary>订单号在哪里找？</summary>
            <ul class="muted small">
              <li>兑换成功后，订单邮件标题里就有订单号（形如 <code>NX20261225ABCDEFGH</code>）；</li>
              <li>登录后到「个人中心 → 我的订单」，每笔订单都显示订单号与提货入口；</li>
              <li>兑换成功的提示条里也会直接给出订单号。</li>
            </ul>
          </details>
        </div>
      </Layout>,
    )
  })

  app.post('/pickup', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const ip = clientIp(c)
    const form = await c.req.parseBody()
    const orderNo = normalizeOrderNo(form.order_no)
    if (!orderNo) return c.redirect(pickupUrl('', 'err', '请输入订单号'))
    if (!PICKUP_NO_RE.test(orderNo)) return c.redirect(pickupUrl(orderNo, 'err', '订单号格式不正确：应为 NX 开头 + 8 位日期 + 8 位字符，例如 NX20261225ABCDEFGH。'))
    if (await overLimit(db, `pickupfail:${ip}`, 10, 10 * 60 * 1000)) {
      return c.redirect(pickupUrl(orderNo, 'err', '订单号输错次数过多，请 10 分钟后再试。'))
    }
    const order = await findPickupOrder(db, orderNo)
    if (!order) {
      await recordAttempt(db, `pickupfail:${ip}`)
      return c.redirect(pickupUrl(orderNo, 'err', '没有找到这个订单号，请核对邮件或「我的订单」里的订单号是否输入正确。'))
    }
    await audit(db, null, 'order_pickup', order.order_no, order.status === 'refunded' ? 'refunded' : 'ok', ip)
    return c.redirect(pickupHint(order.order_no))
  })

  app.post('/pickup/mail', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const ip = clientIp(c)
    const form = await c.req.parseBody()
    const orderNo = normalizeOrderNo(form.order_no)
    const order = orderNo && PICKUP_NO_RE.test(orderNo) ? await findPickupOrder(db, orderNo) : null
    if (!order) return c.redirect(pickupUrl(orderNo, 'err', '没有找到这个订单号。'))
    if (order.status === 'refunded') return c.redirect(pickupUrl(order.order_no, 'err', '该订单已退款，交付内容已作废，无法重发邮件。'))
    const email = (order.buyer_email || '').trim()
    if (!email || email.endsWith('@deleted.invalid')) {
      return c.redirect(pickupUrl(order.order_no, 'err', '该订单的下单账号已注销或没有邮箱，无法发送邮件，请直接复制交付内容。'))
    }
    if (await overLimit(db, `pickupmail:${order.order_no}`, 3, 10 * 60 * 1000)) {
      return c.redirect(pickupUrl(order.order_no, 'err', '该订单的邮件发送过于频繁，请 10 分钟后再试（也可以直接复制交付内容）。'))
    }
    await recordAttempt(db, `pickupmail:${order.order_no}`)
    const cfg = await mailConfig(c.env)
    if (!cfg.ready) return c.redirect(pickupUrl(order.order_no, 'err', '站点暂未配置邮件服务，无法重发邮件，请直接复制交付内容。'))
    const settings = await getSettings(db)
    const res = await deliverOrderMail(c.env, order, email, settings, { origin: settings.site_url || new URL(c.req.url).origin, cfg })
    await audit(db, null, 'order_pickup_mail', order.order_no, maskEmail(email), ip)
    if (!res.ok) return c.redirect(pickupUrl(order.order_no, 'err', `邮件发送失败：${res.error}；请直接复制交付内容。`))
    return c.redirect(pickupUrl(order.order_no, 'ok', `已发送到 ${maskEmail(email)}，请查收（没收到可以看看垃圾箱）。`))
  })

  // ---------- Auth ----------
  app.get('/register', async (c) => {
    if (c.get('user')) return c.redirect('/me')
    const db = c.env.DB
    const settings = await getSettings(db)
    const cfg = await mailConfig(c.env)
    const next = safeNext(c.req.query('next'))
    const ref = (c.req.query('ref') || c.req.query('invite') || '').trim().toUpperCase().slice(0, 12)
    const email = str(c.req.query('email')).trim().toLowerCase().slice(0, 120)
    const { ok, err, invalid } = authNotice((k) => c.req.query(k))
    const inviteeReward = Math.max(0, Number.parseInt(settings.invitee_reward || '0', 10) || 0)
    const codeOn = settings.code_register === '1' && cfg.ready
    const ttl = codeTtl(settings)
    if (settings.registration_open !== '1') {
      return c.html(
        <Layout nonce={c.get('nonce')} title="暂停注册" settings={settings} user={null} active="register">
          <div class="auth-box">
            <h1>暂停注册</h1>
            <p class="muted">本站目前暂停新用户注册，已有账号仍可正常登录。给你带来不便，敬请谅解。</p>
            <p class="muted small">
              已有账号？<a href={`/login?next=${encodeURIComponent(next)}`}>去登录</a>
            </p>
          </div>
        </Layout>,
        200,
      )
    }
    return c.html(
      <Layout nonce={c.get('nonce')} title="注册" settings={settings} user={null} active="register" ok={ok} err={err}>
        <div class="auth-box">
          <h1>注册账号</h1>
          <p class="muted">注册后即可用积分兑换商品。首个注册的用户自动成为管理员。</p>
          <form method="post" action="/register" class="form">
            <input type="hidden" name="next" value={next} />
            <label>
              邮箱
              <input type="email" name="email" value={email} required placeholder="you@example.com" autocomplete="email" aria-invalid={invalid.includes('email') ? 'true' : undefined} aria-describedby={err ? 'form-error' : undefined} />
            </label>
            <label>
              昵称（可选）
              <input type="text" name="nickname" maxlength={30} placeholder="怎么称呼你" autocomplete="nickname" />
            </label>
            <label>
              密码（至少 8 位）
              <input type="password" name="password" required minlength={8} autocomplete="new-password" aria-invalid={invalid.includes('password') ? 'true' : undefined} aria-describedby={err ? 'form-error' : undefined} />
            </label>
            <label>
              邀请码（选填{inviteeReward > 0 ? `，填写可得 ${inviteeReward} 积分` : ''}）
              <input type="text" name="ref" value={ref} maxlength={12} placeholder="好友的邀请码" autocomplete="off" autocapitalize="characters" spellcheck={false} />
            </label>
            {codeOn ? (
              <div class="field">
                <label for="reg-code">邮箱验证码</label>
                <div class="code-row">
                  <input id="reg-code" type="text" name="code" required inputmode="numeric" pattern="[0-9]{6}" maxlength={6} placeholder="6 位数字" autocomplete="one-time-code" spellcheck={false} />
                  <button class="btn ghost" type="submit" formaction="/register/code" formmethod="post" formnovalidate>发送验证码</button>
                </div>
                <span class="hint">点击「发送验证码」后 6 位验证码会发到上面的邮箱，{ttl.minutes} 分钟内有效；未收到可检查垃圾箱或稍后重发。</span>
              </div>
            ) : null}
            <TurnstileBox env={c.env} />
            <button class="btn btn-lg" type="submit">{codeOn ? '验证并注册' : '注册'}</button>
          </form>
          <p class="muted small">
            已有账号？<a href={`/login?next=${encodeURIComponent(next)}`}>去登录</a>
          </p>
        </div>
      </Layout>,
    )
  })

  app.post('/register/code', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const settings = await getSettings(db)
    const form = await c.req.parseBody()
    const email = str(form.email).trim().toLowerCase()
    const next = safeNext(str(form.next))
    const refRaw = (str(form.ref).trim() || str(c.req.query('ref')).trim()).toUpperCase().slice(0, 12)
    const back = `/register?next=${encodeURIComponent(next)}${refRaw ? `&ref=${encodeURIComponent(refRaw)}` : ''}${email ? `&email=${encodeURIComponent(email)}` : ''}`
    const ip = clientIp(c)
    if (settings.registration_open !== '1') return c.redirect(withMsg(back, 'err', 'closed'))
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) return c.redirect(withMsg(back, 'err', 'bad_email'))
    if (settings.code_register !== '1') return c.redirect(withMsg(back, 'err', '当前未开启注册邮箱验证，直接填写信息注册即可。'))
    const cfg = await mailConfig(c.env)
    if (!cfg.ready) return c.redirect(withMsg(back, 'err', '邮件服务尚未配置，无法发送验证码；可直接注册或联系站长。'))
    if (await overLimit(db, `regcode:${ip}`, 10, 10 * 60 * 1000)) return c.redirect(withMsg(back, 'err', 'code_rate'))
    if (await overLimit(db, `regcode:${email}`, 5, 10 * 60 * 1000)) return c.redirect(withMsg(back, 'err', 'code_rate'))
    if (await overLimit(db, `regcode-cd:${email}`, 1, 60 * 1000)) return c.redirect(withMsg(back, 'err', 'code_rate'))
    const exists = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first()
    if (exists) return c.redirect(withMsg(back, 'err', 'email_exists'))
    await recordAttempt(db, `regcode:${ip}`)
    await recordAttempt(db, `regcode:${email}`)
    await recordAttempt(db, `regcode-cd:${email}`)
    const { ms, minutes } = codeTtl(settings)
    const code = await createEmailCode(db, email, 'register', null, ms)
    const r = await sendEmailCodeMail(c.env, cfg, email, 'register', code, minutes, settings.site_name || '逆行者AI')
    await audit(db, null, 'email_code_send', `register:${email}`, r.ok ? 'ok' : r.error, ip)
    if (!r.ok) return c.redirect(withMsg(back, 'err', `验证码发送失败：${r.error}`))
    return c.redirect(withMsg(back, 'ok', `验证码已发送到 ${email}，${minutes} 分钟内有效。`))
  })

  app.post('/register', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const settings = await getSettings(db)
    const form = await c.req.parseBody()
    const email = str(form.email).trim().toLowerCase()
    const nickname = str(form.nickname).trim().slice(0, 30)
    const password = str(form.password)
    const refRaw = (str(form.ref).trim() || str(c.req.query('ref')).trim()).toUpperCase().slice(0, 12)
    const next = safeNext(str(form.next))
    const back = `/register?next=${encodeURIComponent(next)}${refRaw ? `&ref=${encodeURIComponent(refRaw)}` : ''}`
    const ip = clientIp(c)
    if (settings.registration_open !== '1') return c.redirect(withMsg(back, 'err', 'closed'))
    if (await overLimit(db, `register:${ip}`, 8, 10 * 60 * 1000)) return c.redirect(withMsg(back, 'err', '操作过于频繁，请稍后再试。'))
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) {
      await recordAttempt(db, `register:${ip}`)
      return c.redirect(withMsg(back, 'err', 'bad_email'))
    }
    const weak = weakPasswordReason(password)
    if (weak) {
      await recordAttempt(db, `register:${ip}`)
      return c.redirect(withMsg(back, 'err', weak))
    }
    if (!(await verifyTurnstile(c.env, str(form['cf-turnstile-response']), ip))) {
      await recordAttempt(db, `register:${ip}`)
      return c.redirect(withMsg(back, 'err', 'captcha'))
    }
    const exists = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first()
    if (exists) return c.redirect(withMsg(back, 'err', 'email_exists'))
    const cfg = await mailConfig(c.env)
    const codeOn = settings.code_register === '1' && cfg.ready
    if (codeOn) {
      const code = str(form.code).trim()
      const check = code ? await verifyEmailCode(db, email, 'register', code) : 'invalid'
      if (check !== 'ok') {
        await recordAttempt(db, `register:${ip}`)
        const msg = !code ? '请填写邮箱验证码。' : check === 'expired' ? '验证码已过期或尝试次数过多，请重新获取。' : '验证码不正确，请检查后重试或重新获取。'
        return c.redirect(withMsg(back, 'err', msg))
      }
    }
    const countRow = await db.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>()
    const role = (countRow?.n ?? 0) === 0 ? 'admin' : 'user'
    const hash = await hashPassword(password)
    const now = nowIso()

    let inviter: User | null = null
    if (refRaw) inviter = await db.prepare('SELECT * FROM users WHERE invite_code = ?').bind(refRaw).first<User>()
    const inviteeReward = inviter ? Math.max(0, Number.parseInt(settings.invitee_reward || '0', 10) || 0) : 0
    const inviterReward = inviter ? Math.max(0, Number.parseInt(settings.invite_reward || '0', 10) || 0) : 0
    const inviteCode = await newInviteCode(db)

    const created = await db
      .prepare('INSERT INTO users (email, password_hash, nickname, role, points, invite_code, invited_by, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(email, hash, nickname || email.split('@')[0], role, inviteeReward, inviteCode, inviter?.id ?? null, now, now)
      .first<{ id: number }>()
    if (!created) return c.redirect(withMsg(back, 'err', 'register_failed'))
    if (codeOn) await clearEmailCodes(db, email, 'register')

    if (inviter) {
      if (inviteeReward > 0) {
        await db
          .prepare("INSERT INTO point_logs (user_id, delta, balance_after, type, ref, note, created_at) VALUES (?, ?, ?, 'invite', ?, ?, ?)")
          .bind(created.id, inviteeReward, inviteeReward, refRaw, `受邀注册奖励（邀请码 ${refRaw}）`, now)
          .run()
      }
      if (inviterReward > 0) {
        let rewardThisTime = inviterReward
        const dailyCap = Math.max(0, Number.parseInt(settings.invite_daily_cap || '0', 10) || 0)
        if (dailyCap > 0) {
          const dayStart = new Date(`${bjDay()}T00:00:00+08:00`).toISOString()
          const got =
            (await db
              .prepare("SELECT COUNT(*) AS n FROM point_logs WHERE user_id = ? AND type = 'invite' AND note LIKE '邀请好友%' AND created_at >= ?")
              .bind(inviter.id, dayStart)
              .first<{ n: number }>())?.n ?? 0
          if (got >= dailyCap) rewardThisTime = 0
        }
        if (rewardThisTime > 0) {
          await db.prepare('UPDATE users SET points = points + ? WHERE id = ?').bind(rewardThisTime, inviter.id).run()
          const freshInviter = await db.prepare('SELECT points FROM users WHERE id = ?').bind(inviter.id).first<{ points: number }>()
          await db
            .prepare("INSERT INTO point_logs (user_id, delta, balance_after, type, ref, note, created_at) VALUES (?, ?, ?, 'invite', ?, ?, ?)")
            .bind(inviter.id, rewardThisTime, freshInviter?.points ?? 0, String(created.id), `邀请好友 ${email} 注册奖励`, now)
            .run()
        }
      }
    }
    await recordAttempt(db, `register:${ip}`)
    await audit(db, { id: created.id, email }, 'register', `user:${created.id}`, inviter ? `invited_by=${inviter.id}` : '', ip)
    const session = await createSession(db, created.id, c.req.header('user-agent') || '')
    setSessionCookie(c, session.token, 30 * 24 * 3600)
    const dest = next === '/' ? (role === 'admin' ? '/admin' : '/me') : next
    return c.redirect(withMsg(dest, 'ok', inviter && inviteeReward > 0 ? `注册成功，欢迎加入！受邀奖励 ${inviteeReward} 积分已到账。` : '注册成功，欢迎加入！'))
  })

  app.get('/login', async (c) => {
    if (c.get('user')) return c.redirect('/me')
    const settings = await getSettings(c.env.DB)
    const next = safeNext(c.req.query('next'))
    const { ok, err, invalid } = authNotice((k) => c.req.query(k))
    return c.html(
      <Layout nonce={c.get('nonce')} title="登录" settings={settings} user={null} active="login" ok={ok} err={err}>
        <div class="auth-box">
          <h1>登录</h1>
          <form method="post" action="/login" class="form">
            <input type="hidden" name="next" value={next} />
            <label>
              邮箱
              <input type="email" name="email" required autocomplete="email" aria-invalid={invalid.includes('email') ? 'true' : undefined} aria-describedby={err ? 'form-error' : undefined} />
            </label>
            <label>
              密码
              <input type="password" name="password" required autocomplete="current-password" aria-invalid={invalid.includes('password') ? 'true' : undefined} aria-describedby={err ? 'form-error' : undefined} />
            </label>
            <button class="btn btn-lg" type="submit">登录</button>
          </form>
          <p class="muted small">
            还没有账号？<a href={`/register?next=${encodeURIComponent(next)}`}>注册一个</a> · <a href="/forgot">忘记密码？</a>
          </p>
        </div>
      </Layout>,
    )
  })

  app.post('/login', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const email = str(form.email).trim().toLowerCase()
    const password = str(form.password)
    const next = safeNext(str(form.next))
    const back = `/login?next=${encodeURIComponent(next)}`
    const ip = c.req.header('cf-connecting-ip') || 'local'
    const attemptKey = `login:${email}|${ip}`
    if (await tooManyLoginAttempts(db, attemptKey)) {
      return c.redirect(withMsg(back, 'err', 'rate'))
    }
    const user = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<User>()
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      await recordLoginFailure(db, attemptKey)
      return c.redirect(withMsg(back, 'err', 'credentials'))
    }
    if (user.status === 'banned') {
      await audit(db, user, 'login_blocked', `user:${user.id}`, '账号已封禁', ip)
      return c.redirect(withMsg(back, 'err', 'banned'))
    }
    await clearLoginFailures(db, attemptKey)
    const settings = await getSettings(db)
    const cfg = await mailConfig(c.env)
    if (settings.code_login === '1' && cfg.ready && !user.totp_enabled) {
      if (await overLimit(db, `logincode:${user.id}`, 5, 15 * 60 * 1000)) return c.redirect(withMsg(back, 'err', 'code_rate'))
      if (await overLimit(db, `logincode-cd:${user.id}`, 1, 60 * 1000)) return c.redirect(withMsg(back, 'err', 'code_rate'))
      await recordAttempt(db, `logincode:${user.id}`)
      await recordAttempt(db, `logincode-cd:${user.id}`)
      const { ms, minutes } = codeTtl(settings)
      const code = await createEmailCode(db, user.email, 'login', user.id, ms)
      const mail = await sendEmailCodeMail(c.env, cfg, user.email, 'login', code, minutes, settings.site_name || '逆行者AI')
      await audit(db, user, 'email_code_send', `login:${user.id}`, mail.ok ? 'ok' : mail.error, ip)
      if (!mail.ok) return c.redirect(withMsg(back, 'err', `验证码邮件发送失败：${mail.error}`))
      const raw = await createAuthToken(db, user.id, 'email2fa', 10 * 60 * 1000)
      const secure = new URL(c.req.url).protocol === 'https:'
      setCookie(c, EMAIL_CODE_COOKIE, raw, { httpOnly: true, sameSite: 'Lax', secure, path: '/', maxAge: 600 })
      return c.redirect(`/login/email-code?next=${encodeURIComponent(next)}`)
    }
    if (user.totp_enabled) {
      const raw = await createAuthToken(db, user.id, 'twofa', 10 * 60 * 1000)
      const secure = new URL(c.req.url).protocol === 'https:'
      setCookie(c, TWOFA_COOKIE, raw, { httpOnly: true, sameSite: 'Lax', secure, path: '/', maxAge: 600 })
      return c.redirect(`/login/2fa?next=${encodeURIComponent(next)}`)
    }
    await db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(nowIso(), user.id).run()
    const session = await createSession(db, user.id, c.req.header('user-agent') || '')
    setSessionCookie(c, session.token, 30 * 24 * 3600)
    return c.redirect(next === '/' ? (user.role === 'admin' ? '/admin' : '/me') : next)
  })

  app.get('/login/email-code', async (c) => {
    if (c.get('user')) return c.redirect('/me')
    const db = c.env.DB
    const settings = await getSettings(db)
    const token = getCookie(c, EMAIL_CODE_COOKIE) || ''
    const row = token ? await peekAuthToken(db, 'email2fa', token) : null
    if (!row) {
      if (token) deleteCookie(c, EMAIL_CODE_COOKIE, { path: '/' })
      return c.redirect(withMsg('/login', 'err', 'token'))
    }
    const user = await db.prepare('SELECT id, email FROM users WHERE id = ?').bind(row.user_id).first<{ id: number; email: string }>()
    if (!user) {
      deleteCookie(c, EMAIL_CODE_COOKIE, { path: '/' })
      return c.redirect(withMsg('/login', 'err', 'token'))
    }
    const next = safeNext(c.req.query('next'))
    const { ok, err } = authNotice((k) => c.req.query(k))
    const ttl = codeTtl(settings)
    return c.html(
      <Layout nonce={c.get('nonce')} title="邮箱验证码" settings={settings} user={null} active="login" ok={ok} err={err}>
        <div class="auth-box">
          <h1>邮箱验证码</h1>
          <p class="muted">为保护账号安全，请输入发送到 <strong>{maskEmail(user.email)}</strong> 的 6 位验证码，{ttl.minutes} 分钟内有效。</p>
          <form method="post" action={`/login/email-code?next=${encodeURIComponent(next)}`} class="form">
            <input type="hidden" name="next" value={next} />
            <label>
              邮箱验证码
              <input type="text" name="code" required inputmode="numeric" pattern="[0-9]{6}" maxlength={6} autocomplete="one-time-code" placeholder="6 位数字" spellcheck={false} />
            </label>
            <button class="btn btn-lg" type="submit">验证并登录</button>
            <button class="btn ghost" type="submit" formaction="/login/email-code/resend" formmethod="post" formnovalidate>重新发送验证码</button>
          </form>
          <p class="muted small">
            <a href="/login">← 返回登录</a>
          </p>
        </div>
      </Layout>,
    )
  })

  app.post('/login/email-code', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const next = safeNext(str(form.next) || c.req.query('next'))
    const token = getCookie(c, EMAIL_CODE_COOKIE) || ''
    const back = `/login/email-code?next=${encodeURIComponent(next)}`
    const row = token ? await peekAuthToken(db, 'email2fa', token) : null
    if (!row) {
      if (token) deleteCookie(c, EMAIL_CODE_COOKIE, { path: '/' })
      return c.redirect(withMsg('/login', 'err', 'token'))
    }
    const ip = clientIp(c)
    if (await overLimit(db, `emailcode:${row.user_id}`, 10, 15 * 60 * 1000)) return c.redirect(withMsg('/login', 'err', 'code_rate'))
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(row.user_id).first<User>()
    if (!user) {
      deleteCookie(c, EMAIL_CODE_COOKIE, { path: '/' })
      return c.redirect(withMsg('/login', 'err', 'token'))
    }
    const cfg = await mailConfig(c.env)
    if (cfg.ready) {
      const check = await verifyEmailCode(db, user.email, 'login', str(form.code))
      if (check !== 'ok') {
        await recordAttempt(db, `emailcode:${user.id}`)
        return c.redirect(withMsg(back, 'err', check === 'expired' ? '验证码已过期或尝试次数过多，请重新发送。' : '验证码不正确，请检查后重试。'))
      }
    }
    const consumed = await consumeAuthToken(db, 'email2fa', token)
    if (!consumed) return c.redirect(withMsg('/login', 'err', 'token'))
    deleteCookie(c, EMAIL_CODE_COOKIE, { path: '/' })
    await clearAttempts(db, `emailcode:${user.id}`)
    await db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(nowIso(), user.id).run()
    await audit(db, user, 'login_email_code', `user:${user.id}`, '', ip)
    const session = await createSession(db, user.id, c.req.header('user-agent') || '')
    setSessionCookie(c, session.token, 30 * 24 * 3600)
    return c.redirect(next === '/' ? (user.role === 'admin' ? '/admin' : '/me') : next)
  })

  app.post('/login/email-code/resend', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const settings = await getSettings(db)
    const form = await c.req.parseBody()
    const next = safeNext(str(form.next) || c.req.query('next'))
    const back = `/login/email-code?next=${encodeURIComponent(next)}`
    const token = getCookie(c, EMAIL_CODE_COOKIE) || ''
    const row = token ? await peekAuthToken(db, 'email2fa', token) : null
    if (!row) {
      if (token) deleteCookie(c, EMAIL_CODE_COOKIE, { path: '/' })
      return c.redirect(withMsg('/login', 'err', 'token'))
    }
    const cfg = await mailConfig(c.env)
    if (!cfg.ready) return c.redirect(withMsg(back, 'err', '邮件服务尚未配置，暂时无法发送验证码。'))
    if (await overLimit(db, `logincode:${row.user_id}`, 5, 15 * 60 * 1000)) return c.redirect(withMsg('/login', 'err', 'code_rate'))
    if (await overLimit(db, `logincode-cd:${row.user_id}`, 1, 60 * 1000)) return c.redirect(withMsg(back, 'err', 'code_rate'))
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(row.user_id).first<User>()
    if (!user) {
      deleteCookie(c, EMAIL_CODE_COOKIE, { path: '/' })
      return c.redirect(withMsg('/login', 'err', 'token'))
    }
    await recordAttempt(db, `logincode:${user.id}`)
    await recordAttempt(db, `logincode-cd:${user.id}`)
    const { ms, minutes } = codeTtl(settings)
    const code = await createEmailCode(db, user.email, 'login', user.id, ms)
    const r = await sendEmailCodeMail(c.env, cfg, user.email, 'login', code, minutes, settings.site_name || '逆行者AI')
    await audit(db, user, 'email_code_send', `login:${user.id}`, r.ok ? 'ok' : r.error, clientIp(c))
    if (!r.ok) return c.redirect(withMsg(back, 'err', `验证码发送失败：${r.error}`))
    return c.redirect(withMsg(back, 'ok', `新的验证码已发送到 ${maskEmail(user.email)}，${minutes} 分钟内有效。`))
  })

  app.get('/login/2fa', async (c) => {
    if (c.get('user')) return c.redirect('/me')
    const db = c.env.DB
    const settings = await getSettings(db)
    const token = getCookie(c, TWOFA_COOKIE) || ''
    const row = token ? await peekAuthToken(db, 'twofa', token) : null
    if (!row) {
      if (token) deleteCookie(c, TWOFA_COOKIE, { path: '/' })
      return c.redirect(withMsg('/login', 'err', 'twofa'))
    }
    const next = safeNext(c.req.query('next'))
    const { ok, err } = authNotice((k) => c.req.query(k))
    return c.html(
      <Layout nonce={c.get('nonce')} title="两步验证" settings={settings} user={null} active="login" ok={ok} err={err}>
        <div class="auth-box">
          <h1>两步验证</h1>
          <p class="muted">请输入身份验证器中的 6 位动态验证码；如果手机不在身边，也可以输入一个恢复码。</p>
          <form method="post" action={`/login/2fa?next=${encodeURIComponent(next)}`} class="form">
            <label>
              验证码 / 恢复码
              <input type="text" name="code" required autocomplete="one-time-code" placeholder="6 位数字，或 xxxxx-xxxxx" spellcheck={false} />
            </label>
            <button class="btn btn-lg" type="submit">验证并登录</button>
          </form>
          <p class="muted small">
            <a href="/login">← 返回登录</a>
          </p>
        </div>
      </Layout>,
    )
  })

  app.post('/login/2fa', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const next = safeNext(str(form.next) || c.req.query('next'))
    const token = getCookie(c, TWOFA_COOKIE) || ''
    const back = `/login/2fa?next=${encodeURIComponent(next)}`
    const row = token ? await peekAuthToken(db, 'twofa', token) : null
    if (!row) {
      if (token) deleteCookie(c, TWOFA_COOKIE, { path: '/' })
      return c.redirect(withMsg('/login', 'err', 'twofa'))
    }
    if (await overLimit(db, `twofa:${row.user_id}`, 10, 15 * 60 * 1000)) return c.redirect(withMsg('/login', 'err', 'rate'))
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(row.user_id).first<User>()
    if (!user) {
      deleteCookie(c, TWOFA_COOKIE, { path: '/' })
      return c.redirect('/login')
    }
    const code = str(form.code).trim()
    const digits = code.replace(/\s+/g, '')
    let verified = false
    if (/^\d{6}$/.test(digits) && user.totp_secret && (await verifyTotp(user.totp_secret, digits, 1))) {
      verified = true
    } else if (user.totp_recovery) {
      const remaining = await consumeRecoveryCode(user.totp_recovery, code)
      if (remaining !== null) {
        await db.prepare('UPDATE users SET totp_recovery = ? WHERE id = ?').bind(remaining, user.id).run()
        verified = true
      }
    }
    if (!verified) {
      await recordAttempt(db, `twofa:${row.user_id}`)
      return c.redirect(withMsg(back, 'err', 'twofa'))
    }
    const consumed = await consumeAuthToken(db, 'twofa', token)
    if (!consumed) return c.redirect(withMsg('/login', 'err', 'twofa'))
    deleteCookie(c, TWOFA_COOKIE, { path: '/' })
    await clearAttempts(db, `twofa:${user.id}`)
    await db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(nowIso(), user.id).run()
    await audit(db, user, 'login_2fa', `user:${user.id}`, '', clientIp(c))
    const session = await createSession(db, user.id, c.req.header('user-agent') || '')
    setSessionCookie(c, session.token, 30 * 24 * 3600)
    return c.redirect(next === '/' ? (user.role === 'admin' ? '/admin' : '/me') : next)
  })

  app.post('/logout', async (c) => {
    if (originOk(c)) {
      await destroySession(c.env.DB, sessionToken(c))
    }
    clearSessionCookie(c)
    return c.redirect('/')
  })

  // ---------- Password reset ----------
  app.get('/forgot', async (c) => {
    if (c.get('user')) return c.redirect('/me')
    const settings = await getSettings(c.env.DB)
    const mail = await mailConfig(c.env)
    const { ok, err } = authNotice((k) => c.req.query(k))
    const email = str(c.req.query('email')).trim().toLowerCase().slice(0, 120)
    const codeMode = settings.forgot_mode !== 'link'
    const ttl = codeTtl(settings)
    return c.html(
      <Layout nonce={c.get('nonce')} title="找回密码" settings={settings} user={null} active="login" ok={ok} err={err}>
        <div class="auth-box">
          <h1>找回密码</h1>
          {!mail.ready ? (
            <p class="notice-warn" role="status">站点尚未配置邮件服务（Resend 或 SMTP），自助找回暂不可用。请联系站长在后台「用户」里为你生成一次性重置链接。</p>
          ) : codeMode ? (
            <p class="muted">输入注册邮箱获取 6 位验证码，验证通过后即可设置新密码（验证码 {ttl.minutes} 分钟内有效）。</p>
          ) : (
            <p class="muted">输入注册邮箱，我们会发送一封包含重置链接的邮件，链接 30 分钟内有效。</p>
          )}
          <form method="post" action="/forgot" class="form">
            <label>
              邮箱
              <input type="email" name="email" value={email} required autocomplete="email" placeholder="you@example.com" />
            </label>
            {mail.ready && codeMode ? (
              <div class="field">
                <label for="forgot-code">邮箱验证码</label>
                <div class="code-row">
                  <input id="forgot-code" type="text" name="code" required inputmode="numeric" pattern="[0-9]{6}" maxlength={6} placeholder="6 位数字" autocomplete="one-time-code" spellcheck={false} />
                  <button class="btn ghost" type="submit" formaction="/forgot/code" formmethod="post" formnovalidate>发送验证码</button>
                </div>
                <span class="hint">点击「发送验证码」后 6 位验证码会发到上面的邮箱；没收到可检查垃圾箱，60 秒后可重发。</span>
              </div>
            ) : null}
            <button class="btn btn-lg" type="submit">{mail.ready && codeMode ? '验证并重置密码' : '发送重置链接'}</button>
          </form>
          <p class="muted small">
            没收到邮件？如果站点尚未配置邮件服务，请联系站长在后台「用户」里为你生成重置链接。<a href="/login">← 返回登录</a>
          </p>
        </div>
      </Layout>,
    )
  })

  app.post('/forgot/code', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const settings = await getSettings(db)
    const form = await c.req.parseBody()
    const email = str(form.email).trim().toLowerCase()
    const ip = clientIp(c)
    const back = `/forgot${email ? `?email=${encodeURIComponent(email)}` : ''}`
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) return c.redirect(withMsg(back, 'err', 'bad_email'))
    const cfg = await mailConfig(c.env)
    if (!cfg.ready) return c.redirect(withMsg('/forgot', 'err', '邮件服务尚未配置，暂时无法发送验证码；请联系站长在后台「用户」里为你生成重置链接。'))
    if (settings.forgot_mode === 'link') return c.redirect(withMsg(back, 'err', '当前找回密码方式为「重置链接」，请直接点击发送重置链接。'))
    if (await overLimit(db, `forgot:${ip}`, 10, 15 * 60 * 1000)) return c.redirect(withMsg(back, 'err', '操作过于频繁，请稍后再试。'))
    if (await overLimit(db, `forgot-cd:${email}`, 1, 60 * 1000)) return c.redirect(withMsg(back, 'err', 'code_rate'))
    await recordAttempt(db, `forgot:${ip}`)
    await recordAttempt(db, `forgot-cd:${email}`)
    const user = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<User>()
    const { ms, minutes } = codeTtl(settings)
    if (user) {
      const code = await createEmailCode(db, email, 'reset', user.id, ms)
      const r = await sendEmailCodeMail(c.env, cfg, email, 'reset', code, minutes, settings.site_name || '逆行者AI')
      await audit(db, user, 'email_code_send', `reset:${user.id}`, r.ok ? 'ok' : r.error, ip)
      if (!r.ok) return c.redirect(withMsg(back, 'err', `验证码发送失败：${r.error}`))
    } else {
      await audit(db, null, 'email_code_send', `reset:${email}`, 'skipped: unknown email', ip)
    }
    // 无论邮箱是否存在都给出相同提示（防枚举）
    return c.redirect(withMsg(back, 'ok', `如果该邮箱已注册，我们已发送 6 位验证码，请查收邮件（${minutes} 分钟内有效）。`))
  })

  app.post('/forgot', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const settings = await getSettings(db)
    const form = await c.req.parseBody()
    const email = str(form.email).trim().toLowerCase()
    const ip = clientIp(c)
    const cfg = await mailConfig(c.env)
    // 邮件服务未配置时，自助找回发不出邮件：直接告知（与邮箱是否注册无关，不泄露账号是否存在）
    if (!cfg.ready) return c.redirect(withMsg('/forgot', 'err', '邮件服务尚未配置，暂时无法自助找回密码；请联系站长在后台「用户」里为你生成重置链接。'))
    const codeMode = settings.forgot_mode !== 'link'
    const back = `/forgot${email ? `?email=${encodeURIComponent(email)}` : ''}`
    if (codeMode) {
      // 邮箱验证码模式：校验通过后一次性换取 15 分钟重置令牌，再跳到 /reset 设置新密码
      if (await overLimit(db, `forgotverify:${ip}`, 10, 15 * 60 * 1000)) return c.redirect(withMsg(back, 'err', '操作过于频繁，请稍后再试。'))
      await recordAttempt(db, `forgotverify:${ip}`)
      const user = email ? await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<User>() : null
      const code = str(form.code).trim()
      if (!user) return c.redirect(withMsg(back, 'err', 'bad_code'))
      if (await overLimit(db, `forgotverify:${user.id}`, 10, 15 * 60 * 1000)) return c.redirect(withMsg(back, 'err', '操作过于频繁，请稍后再试。'))
      if (!code) return c.redirect(withMsg(back, 'err', '请填写邮箱验证码。'))
      const check = await verifyEmailCode(db, email, 'reset', code)
      if (check !== 'ok') {
        await recordAttempt(db, `forgotverify:${user.id}`)
        if (check === 'expired') return c.redirect(withMsg(back, 'err', '验证码已过期或尝试次数过多，请重新获取。'))
        return c.redirect(withMsg(back, 'err', 'bad_code'))
      }
      await clearAttempts(db, `forgotverify:${user.id}`)
      const raw = await createAuthToken(db, user.id, 'reset', 15 * 60 * 1000)
      await audit(db, user, 'password_reset_code', `user:${user.id}`, 'email code verified', ip)
      return c.redirect(`/reset?token=${encodeURIComponent(raw)}`)
    }
    if (await overLimit(db, `forgot:${ip}`, 5, 15 * 60 * 1000)) return c.redirect(withMsg('/forgot', 'err', '操作过于频繁，请稍后再试。'))
    await recordAttempt(db, `forgot:${ip}`)
    const user = email ? await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<User>() : null
    if (user) {
      const raw = await createAuthToken(db, user.id, 'reset', 30 * 60 * 1000)
      const origin = new URL(c.req.url).origin
      const link = `${origin}/reset?token=${encodeURIComponent(raw)}`
      const text = `你好，${user.nickname || user.email}：\n\n我们收到了重置「${settings.site_name || '逆行者AI'}」账号密码的请求。\n请在 30 分钟内打开以下链接设置新密码：\n\n${link}\n\n如果这不是你本人操作，请忽略此邮件，你的密码不会被修改。`
      const mail = await sendMailNow(c.env, user.email, `[${settings.site_name || '逆行者AI'}] 重置密码`, text, cfg)
      await audit(db, user, 'password_reset_request', `user:${user.id}`, mail.ok ? `mail sent to ${user.email}` : `mail failed: ${mail.error}`, ip)
    }
    return c.redirect(withMsg('/forgot', 'ok', '如果该邮箱已注册，我们已发送重置链接，请查收邮件（30 分钟内有效）。'))
  })

  app.get('/reset', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const token = (c.req.query('token') || '').trim()
    const row = token ? await peekAuthTokenAny(db, ['reset', 'reset_link'], token) : null
    const { ok, err } = authNotice((k) => c.req.query(k))
    return c.html(
      <Layout nonce={c.get('nonce')} title="重置密码" settings={settings} user={null} active="login" ok={ok} err={err}>
        <div class="auth-box">
          <h1>重置密码</h1>
          {row ? (
            <>
              <p class="muted">请设置一个新密码（至少 8 位）。重置成功后其他设备上的登录会全部失效。</p>
              <form method="post" action="/reset" class="form">
                <input type="hidden" name="token" value={token} />
                <label>
                  新密码（至少 8 位）
                  <input type="password" name="password" required minlength={8} autocomplete="new-password" />
                </label>
                <label>
                  确认新密码
                  <input type="password" name="confirm" required minlength={8} autocomplete="new-password" />
                </label>
                <button class="btn btn-lg" type="submit">保存新密码</button>
              </form>
            </>
          ) : (
            <>
              <p class="muted">重置链接无效或已过期。</p>
              <p>
                <a class="btn" href="/forgot">重新发送重置链接</a>
              </p>
            </>
          )}
          <p class="muted small">
            <a href="/login">← 返回登录</a>
          </p>
        </div>
      </Layout>,
    )
  })

  app.post('/reset', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const token = str(form.token).trim()
    const password = str(form.password)
    const confirm = str(form.confirm)
    const back = `/reset?token=${encodeURIComponent(token)}`
    const weakReset = weakPasswordReason(password)
    if (weakReset) return c.redirect(withMsg(back, 'err', weakReset))
    if (confirm && confirm !== password) return c.redirect(withMsg(back, 'err', '两次输入的密码不一致'))
    const row = token ? await peekAuthTokenAny(db, ['reset', 'reset_link'], token) : null
    if (!row) return c.redirect(withMsg('/reset', 'err', 'token'))
    const consumed = await markTokenUsed(db, row.id)
    if (!consumed) return c.redirect(withMsg('/reset', 'err', 'token'))
    const userId = row.user_id
    const hash = await hashPassword(password)
    await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(hash, userId).run()
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run()
    await db.prepare("UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND type IN ('reset','reset_link') AND used_at IS NULL").bind(nowIso(), userId).run()
    await audit(db, { id: userId, email: '' }, 'password_reset', `user:${userId}`, '', clientIp(c))
    return c.redirect(withMsg('/login', 'ok', '密码已重置，请使用新密码登录'))
  })

  // ---------- Me ----------
  app.get('/me', async (c) => {
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const today = bjDay()
    const checkinPoints = Math.max(0, Number.parseInt(settings.checkin_points || '0', 10) || 0)
    const ORDER_PAGE = 10
    const orderPage = pageOf(c)
    const totalOrders = (await db.prepare('SELECT COUNT(*) AS n FROM orders WHERE user_id = ?').bind(user.id).first<{ n: number }>())?.n ?? 0
    const orderPages = Math.max(1, Math.ceil(totalOrders / ORDER_PAGE))
    const safeOrderPage = Math.min(orderPage, orderPages)
    const { results: orders } = await db
      .prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?')
      .bind(user.id, ORDER_PAGE, (safeOrderPage - 1) * ORDER_PAGE)
      .all<Order>()
    const LOG_PAGE = 20
    const logPage = Math.max(1, Math.min(1000, toInt(c.req.query('logpage'), 1)))
    const totalLogs = (await db.prepare('SELECT COUNT(*) AS n FROM point_logs WHERE user_id = ?').bind(user.id).first<{ n: number }>())?.n ?? 0
    const logPages = Math.max(1, Math.ceil(totalLogs / LOG_PAGE))
    const safeLogPage = Math.min(logPage, logPages)
    const { results: logs } = await db
      .prepare('SELECT * FROM point_logs WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?')
      .bind(user.id, LOG_PAGE, (safeLogPage - 1) * LOG_PAGE)
      .all<{ id: number; delta: number; balance_after: number; type: string; note: string; created_at: string }>()

    // 签到状态与连续天数（北京时间自然日）
    const { results: dayRows } = await db
      .prepare('SELECT day FROM checkins WHERE user_id = ? ORDER BY day DESC LIMIT 400')
      .bind(user.id)
      .all<{ day: string }>()
    const daySet = new Set((dayRows ?? []).map((r) => r.day))
    const checkedToday = daySet.has(today)
    let streak = 0
    let cursor = Date.parse(`${today}T00:00:00Z`)
    if (!checkedToday) cursor -= 86400000
    while (daySet.has(new Date(cursor).toISOString().slice(0, 10))) {
      streak++
      cursor -= 86400000
    }

    // 邀请信息
    const inviteCode = await ensureInviteCode(db, user)
    const origin = new URL(c.req.url).origin
    const inviteLink = `${origin}/register?ref=${encodeURIComponent(inviteCode)}`
    const invitedCount = (await db.prepare('SELECT COUNT(*) AS n FROM users WHERE invited_by = ?').bind(user.id).first<{ n: number }>())?.n ?? 0
    const inviteEarned =
      (await db.prepare("SELECT COALESCE(SUM(delta), 0) AS s FROM point_logs WHERE user_id = ? AND type = 'invite'").bind(user.id).first<{ s: number }>())?.s ?? 0
    const inviteReward = Math.max(0, Number.parseInt(settings.invite_reward || '0', 10) || 0)
    const inviteeReward = Math.max(0, Number.parseInt(settings.invitee_reward || '0', 10) || 0)

    // 可用优惠券
    const { results: coupons } = await db
      .prepare(
        `SELECT c.* FROM coupons c
         WHERE c.status = 'active' AND (c.expires_at IS NULL OR c.expires_at > ?)
           AND NOT EXISTS (SELECT 1 FROM coupon_redemptions r WHERE r.coupon_id = c.id AND r.user_id = ?)
         ORDER BY c.id DESC LIMIT 20`,
      )
      .bind(nowIso(), user.id)
      .all<{ id: number; code: string; name: string; discount_points: number; min_points: number; expires_at: string | null }>()
    // 已使用 / 已过期的优惠券
    const { results: usedCoupons } = await db
      .prepare(
        `SELECT c.code, c.name, c.discount_points, c.expires_at, r.created_at AS used_at, o.order_no, o.status AS order_status
         FROM coupon_redemptions r JOIN coupons c ON c.id = r.coupon_id LEFT JOIN orders o ON o.id = r.order_id
         WHERE r.user_id = ? ORDER BY r.id DESC LIMIT 20`,
      )
      .bind(user.id)
      .all<{ code: string; name: string; discount_points: number; expires_at: string | null; used_at: string; order_no: string | null; order_status: string | null }>()
    const { results: expiredCoupons } = await db
      .prepare(
        `SELECT c.code, c.name, c.discount_points, c.expires_at FROM coupons c
         WHERE c.status = 'active' AND c.expires_at IS NOT NULL AND c.expires_at <= ?
           AND NOT EXISTS (SELECT 1 FROM coupon_redemptions r WHERE r.coupon_id = c.id AND r.user_id = ?)
         ORDER BY c.id DESC LIMIT 20`,
      )
      .bind(nowIso(), user.id)
      .all<{ code: string; name: string; discount_points: number; expires_at: string }>()
    // 我的收藏（文章）
    const { results: favs } = await db
      .prepare(
        `SELECT p.title, p.slug, p.published_at, p.created_at, f.created_at AS fav_at
         FROM post_favs f JOIN posts p ON p.id = f.post_id AND p.status = 'published'
         WHERE f.user_id = ? ORDER BY f.created_at DESC LIMIT 50`,
      )
      .bind(user.id)
      .all<{ title: string; slug: string; published_at: string | null; created_at: string; fav_at: string }>()
    // 登录设备（当前浏览器会话标记）
    const currentHash = await sha256Hex(sessionToken(c) || '')
    const { results: sessRows } = await db
      .prepare('SELECT token_hash, created_at, expires_at, user_agent FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 20')
      .bind(user.id, nowIso())
      .all<{ token_hash: string; created_at: string; expires_at: string; user_agent: string | null }>()
    const sessions = sessRows ?? []

    return c.html(
      <Layout nonce={c.get('nonce')} title="个人中心" settings={settings} user={user} active="me" ok={ok} err={err}>
        <div class="page-head">
          <h1>个人中心</h1>
          <p class="muted">
            {user.nickname || user.email} · {user.email}
          </p>
        </div>
        <div class="stat-row">
          <div class="stat-card">
            <span class="stat-label">可用积分</span>
            <strong class="stat-value">{user.points}</strong>
          </div>
          <div class="stat-card">
            <span class="stat-label">已兑换订单</span>
            <strong class="stat-value">{totalOrders}</strong>
          </div>
          <div class="stat-card">
            <span class="stat-label">连续签到</span>
            <strong class="stat-value">
              {streak}
              <small> 天</small>
            </strong>
          </div>
        </div>

        <section class="section card">
          <h2>每日签到</h2>
          <p class="muted">
            每天签到可领 {checkinPoints} 积分。连续签到 {streak} 天{checkedToday ? '，今天已签到。' : '，今天还没签到。'}
          </p>
          {checkedToday ? (
            <button class="btn" type="button" disabled>
              今日已签到
            </button>
          ) : (
            <form method="post" action="/me/checkin" class="inline-form">
              <button class="btn" type="submit">签到 +{checkinPoints} 积分</button>
            </form>
          )}
        </section>

        <section class="section card">
          <h2>兑换码充值积分</h2>
          <p class="muted">输入你购买的兑换码，积分立即到账。</p>
          <form method="post" action="/me/redeem" class="redeem-form">
            <label class="sr-only" for="redeem-code">
              兑换码
            </label>
            <input id="redeem-code" type="text" name="code" placeholder="NZ-XXXX-XXXX-XXXX" required autocomplete="off" autocapitalize="characters" spellcheck={false} enterkeyhint="done" />
            <button class="btn" type="submit">
              兑换积分
            </button>
          </form>
        </section>

        <section class="section card">
          <h2>邀请好友</h2>
          <p class="muted small">
            好友通过你的邀请链接注册，你得 {inviteReward} 积分{inviteeReward > 0 ? `，好友得 ${inviteeReward} 积分` : ''}。已邀请 <strong>{invitedCount}</strong> 人，累计获得 <strong>{inviteEarned}</strong> 积分。
          </p>
          <div class="copy-row">
            <label class="sr-only" for="invite-link">
              邀请链接
            </label>
            <input id="invite-link" type="text" value={inviteLink} readonly autocomplete="off" />
            <button type="button" class="btn ghost copy-btn" data-copy={inviteLink}>
              复制链接
            </button>
          </div>
        </section>

        {coupons.length > 0 || usedCoupons.length > 0 || expiredCoupons.length > 0 ? (
          <section class="section">
            <h2>我的优惠券</h2>
            {coupons.length > 0 ? (
              <>
                <div class="coupon-list">
                  {coupons.map((cp) => (
                    <div class="coupon-card">
                      <div>
                        <strong>{cp.name || cp.code}</strong>
                        <div class="muted small">
                          券码：<code>{cp.code}</code>
                          {cp.min_points > 0 ? ` · 满 ${cp.min_points} 积分可用` : ''}
                          {cp.expires_at ? ` · ${fmtDate(cp.expires_at)} 到期` : ''}
                        </div>
                      </div>
                      <div class="coupon-value">
                        -{cp.discount_points}
                        <small> 积分</small>
                      </div>
                    </div>
                  ))}
                </div>
                <p class="muted small">在商品详情页兑换时填写券码即可抵扣。</p>
              </>
            ) : (
              <p class="muted small">当前没有可用的优惠券。</p>
            )}
            {usedCoupons.length > 0 ? (
              <>
                <h3 class="sub-head">已使用</h3>
                <div class="coupon-list coupon-list-muted">
                  {usedCoupons.map((cp) => (
                    <div class="coupon-card used">
                      <div>
                        <strong>{cp.name || cp.code}</strong>
                        <div class="muted small">
                          券码：<code>{cp.code}</code> · {fmtDate(cp.used_at)} 使用{cp.order_no ? ` · 订单 ${cp.order_no}` : ''}
                          {cp.order_status === 'refunded' ? '（订单已退款）' : ''}
                        </div>
                      </div>
                      <div class="coupon-value">
                        -{cp.discount_points}
                        <small> 积分</small>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            ) : null}
            {expiredCoupons.length > 0 ? (
              <>
                <h3 class="sub-head">已过期</h3>
                <div class="coupon-list coupon-list-muted">
                  {expiredCoupons.map((cp) => (
                    <div class="coupon-card expired">
                      <div>
                        <strong>{cp.name || cp.code}</strong>
                        <div class="muted small">
                          券码：<code>{cp.code}</code> · {fmtDate(cp.expires_at)} 已过期
                        </div>
                      </div>
                      <div class="coupon-value">
                        -{cp.discount_points}
                        <small> 积分</small>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </section>
        ) : null}

        {favs.length > 0 ? (
          <section class="section">
            <h2>我的收藏</h2>
            <ul class="fav-list">
              {favs.map((f) => (
                <li>
                  <a href={`/blog/${encodeURIComponent(f.slug)}`}>{f.title}</a>
                  <span class="muted small">收藏于 {fmtDate(f.fav_at)}</span>
                  <form method="post" action={`/blog/${encodeURIComponent(f.slug)}/fav`} class="inline-form">
                    <input type="hidden" name="next" value="/me" />
                    <button class="btn btn-sm ghost" type="submit">取消收藏</button>
                  </form>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section class="section">
          <div class="section-head">
            <h2>我的订单</h2>
            <span class="muted small">
              共 {totalOrders} 单 · <a href="/pickup">凭订单号提货</a>
            </span>
          </div>
          {orders.length === 0 ? (
            <p class="empty">
              还没有兑换记录，去<a href="/shop">积分商城</a>看看。
            </p>
          ) : (
            <>
              <div class="order-list">
                {orders.map((o) => (
                  <div class="order-card">
                    <div class="order-head">
                      <div>
                        <strong>{o.product_title}</strong>
                        {o.status === 'refunded' ? <span class="badge bad">已退款</span> : null}
                        <div class="muted small">
                          订单号：{o.order_no} · {fmtDateTime(o.created_at)}
                          {o.discount_points && o.discount_points > 0 ? ` · 优惠券 ${o.coupon_code} 抵扣 ${o.discount_points}` : ''}
                        </div>
                      </div>
                      <div class="order-actions">
                        <span class="price-tag">-{o.points_cost} 积分</span>
                        <a class="btn btn-sm ghost" href={`/me/orders/${o.id}`}>
                          详情
                        </a>
                      </div>
                    </div>
                    <div class="order-body">
                      <span class="muted small">{o.delivery_type === 'card' ? '卡密 / 账号内容：' : '交付内容：'}</span>
                      {o.status === 'refunded' ? (
                        <p class="notice err small">该订单已退款，交付内容已作废{o.refund_note ? `（${o.refund_note}）` : ''}。</p>
                      ) : (
                        <>
                          <pre class="code-box">{o.delivery_content}</pre>
                          <button type="button" class="btn btn-sm ghost copy-btn" data-copy={o.delivery_content}>
                            复制内容
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              <Pager page={safeOrderPage} totalPages={orderPages} basePath="/me" params={{ logpage: safeLogPage > 1 ? String(safeLogPage) : undefined }} />
            </>
          )}
        </section>

        <section class="section">
          <div class="section-head">
            <h2>积分流水</h2>
            <a class="btn btn-sm ghost" href="/me/points.csv">
              导出 CSV
            </a>
          </div>
          {logs.length === 0 ? (
            <p class="empty">暂无积分记录。</p>
          ) : (
            <div class="table-wrap">
              <table class="table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>类型</th>
                    <th>变动</th>
                    <th>余额</th>
                    <th>说明</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map((l) => (
                    <tr>
                      <td>{fmtDateTime(l.created_at)}</td>
                      <td>{pointTypeLabel(l.type)}</td>
                      <td class={l.delta >= 0 ? 'plus' : 'minus'}>{l.delta >= 0 ? `+${l.delta}` : l.delta}</td>
                      <td>{l.balance_after}</td>
                      <td>{l.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <Pager page={safeLogPage} totalPages={logPages} basePath="/me" param="logpage" params={{ page: safeOrderPage > 1 ? String(safeOrderPage) : undefined }} />
        </section>

        <section class="section card" id="security">
          <h2>个人资料</h2>
          <form method="post" action="/me/profile" class="form">
            <div class="grid-2">
              <label>
                昵称
                <input type="text" name="nickname" value={user.nickname || ''} maxlength={30} placeholder="怎么称呼你" autocomplete="nickname" />
              </label>
              <label>
                头像地址（可选）
                <input type="text" name="avatar" value={user.avatar || ''} maxlength={300} placeholder="/img/2026/12/xxx.png 或 https://…" autocomplete="off" spellcheck={false} />
              </label>
            </div>
            <span class="hint">头像填图片地址：可先上传到图床或后台图片库，再粘贴链接；留空则不显示头像。</span>
            <button class="btn" type="submit">保存资料</button>
          </form>
          <hr class="sep" />
          <h2>修改邮箱</h2>
          <p class="muted small">
            当前邮箱：<strong>{user.email}</strong>。修改后请用新邮箱登录，验证码与通知也会发到新邮箱。
          </p>
          <form method="post" action="/me/email" class="form">
            <div class="grid-2">
              <label>
                新邮箱
                <input type="email" name="email" required maxlength={120} placeholder="new@example.com" autocomplete="email" />
              </label>
              <label>
                当前密码
                <input type="password" name="password" required autocomplete="current-password" />
              </label>
            </div>
            <button class="btn" type="submit">更新邮箱</button>
          </form>
          <hr class="sep" />
          <h2>账号安全</h2>
          <p class="muted small">
            两步验证：<strong>{user.totp_enabled ? '已开启' : '未开启'}</strong> ·{' '}
            <a href="/me/security">{user.totp_enabled ? '管理两步验证' : '开启两步验证'}</a>
          </p>
          <form method="post" action="/me/password" class="form">
            <label>
              当前密码
              <input type="password" name="current" required autocomplete="current-password" />
            </label>
            <label>
              新密码（至少 8 位，不能纯数字或过于常见）
              <input type="password" name="password" required minlength={8} autocomplete="new-password" />
            </label>
            <button class="btn" type="submit">
              修改密码
            </button>
          </form>
          <h3 class="sub-head">登录设备</h3>
          <ul class="sess-list">
            {sessions.map((s) => (
              <li>
                <div>
                  <strong>{s.token_hash === currentHash ? '当前设备' : '其他设备'}</strong>
                  <div class="muted small">
                    {fmtDateTime(s.created_at)} 登录 · 有效期至 {fmtDate(s.expires_at)} · {(s.user_agent || '未知浏览器').slice(0, 80)}
                  </div>
                </div>
                {s.token_hash === currentHash ? (
                  <span class="badge ok">本机</span>
                ) : (
                  <form method="post" action="/me/sessions/revoke" class="inline-form">
                    <input type="hidden" name="token_hash" value={s.token_hash} />
                    <button class="btn btn-sm ghost" type="submit">
                      退出该设备
                    </button>
                  </form>
                )}
              </li>
            ))}
          </ul>
          <form method="post" action="/me/logout-all" class="inline-form">
            <button class="btn ghost" type="submit">
              退出所有设备
            </button>
            <span class="muted small">修改密码或退出所有设备后，其他设备上的登录会立即失效。</span>
          </form>
          <hr class="sep" />
          <h2>注销账号</h2>
          <p class="muted small">
            注销后当前账号将无法登录：邮箱、昵称、头像与密码会被清除，评论显示为「已注销用户」；已兑换的订单与积分流水按合规要求保留，但不再与你的登录信息关联。此操作不可撤销。
          </p>
          <details class="danger-zone">
            <summary>我要注销账号</summary>
            <form method="post" action="/me/delete" class="form">
              <label>
                当前密码
                <input type="password" name="password" required autocomplete="current-password" />
              </label>
              <label>
                输入「注销」确认
                <input type="text" name="confirm" required placeholder="注销" autocomplete="off" />
              </label>
              <button class="btn danger" type="submit" data-confirm="确定要注销账号吗？此操作不可撤销。">
                确认注销账号
              </button>
            </form>
          </details>
        </section>
      </Layout>,
    )
  })

  app.post('/me/redeem', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    const db = c.env.DB
    const ip = clientIp(c)
    if (await overLimit(db, `redeem:${user.id}`, 10, 10 * 60 * 1000)) return c.redirect(withMsg('/me', 'err', '操作过于频繁，请稍后再试。'))
    const form = await c.req.parseBody()
    await recordAttempt(db, `redeem:${user.id}`)
    const result = await redeemPointsCode(db, user.id, str(form.code))
    if (!result.ok) return c.redirect(withMsg('/me', 'err', result.error))
    await audit(db, user, 'redeem_code', `user:${user.id}`, `+${result.points}`, ip)
    return c.redirect(withMsg('/me', 'ok', `兑换成功！+${result.points} 积分，当前余额 ${result.balance}`))
  })

  app.get('/me/points.csv', async (c) => {
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    const { results } = await c.env.DB.prepare('SELECT * FROM point_logs WHERE user_id = ? ORDER BY id DESC LIMIT 5000')
      .bind(user.id)
      .all<{ created_at: string; type: string; delta: number; balance_after: number; note: string; ref: string }>()
    const lines = ['时间,类型,变动,余额,说明,关联单号']
    for (const r of results ?? []) lines.push([fmtDateTime(r.created_at), pointTypeLabel(r.type), r.delta, r.balance_after, r.note, r.ref].map(csvCell).join(','))
    return c.body(`\uFEFF${lines.join('\r\n')}\r\n`, 200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="points-${user.id}.csv"`,
      'cache-control': 'private, no-store',
    })
  })

  app.post('/me/checkin', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    const db = c.env.DB
    const settings = await getSettings(db)
    const reward = Math.max(0, Number.parseInt(settings.checkin_points || '0', 10) || 0)
    const day = bjDay()
    const now = nowIso()
    const res = await db.prepare('INSERT OR IGNORE INTO checkins (user_id, day, points, created_at) VALUES (?, ?, ?, ?)').bind(user.id, day, reward, now).run()
    if ((res.meta.changes ?? 0) !== 1) return c.redirect(withMsg('/me', 'err', '今天已经签到过了，明天再来吧'))
    if (reward > 0) {
      await db.prepare('UPDATE users SET points = points + ? WHERE id = ?').bind(reward, user.id).run()
      const fresh = await db.prepare('SELECT points FROM users WHERE id = ?').bind(user.id).first<{ points: number }>()
      await db
        .prepare("INSERT INTO point_logs (user_id, delta, balance_after, type, ref, note, created_at) VALUES (?, ?, ?, 'checkin', ?, ?, ?)")
        .bind(user.id, reward, fresh?.points ?? 0, day, `每日签到 ${day}`, now)
        .run()
    }
    return c.redirect(withMsg('/me', 'ok', reward > 0 ? `签到成功，+${reward} 积分` : '签到成功'))
  })

  app.post('/me/password', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    const form = await c.req.parseBody()
    const current = str(form.current)
    const nextPw = str(form.password)
    const db = c.env.DB
    const fresh = await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first<User>()
    if (!fresh || !(await verifyPassword(current, fresh.password_hash))) return c.redirect(withMsg('/me', 'err', '当前密码不正确'))
    const weak = weakPasswordReason(nextPw)
    if (weak) return c.redirect(withMsg('/me', 'err', weak))
    const hash = await hashPassword(nextPw)
    await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(hash, user.id).run()
    // 其他设备强制下线，当前设备换发新会话
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run()
    const session = await createSession(db, user.id, c.req.header('user-agent') || '')
    setSessionCookie(c, session.token, 30 * 24 * 3600)
    await audit(db, user, 'password_change', `user:${user.id}`, '', clientIp(c))
    return c.redirect(withMsg('/me', 'ok', '密码已修改，其他设备上的登录已失效'))
  })

  app.post('/me/logout-all', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const user = c.get('user')
    if (user) {
      await c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run()
      await audit(c.env.DB, user, 'logout_all', `user:${user.id}`, '', clientIp(c))
    }
    clearSessionCookie(c)
    return c.redirect(withMsg('/login', 'ok', '已退出所有设备，请重新登录'))
  })

  app.post('/me/profile', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const nickname = str(form.nickname).trim().slice(0, 30)
    const avatar = str(form.avatar).trim().slice(0, 300)
    if (avatar && !/^(https?:\/\/|\/img\/)/i.test(avatar)) return c.redirect(withMsg('/me', 'err', '头像地址需以 http(s):// 或 /img/ 开头'))
    await db.prepare('UPDATE users SET nickname = ?, avatar = ? WHERE id = ?').bind(nickname || user.email.split('@')[0], avatar, user.id).run()
    await audit(db, user, 'profile_update', `user:${user.id}`, avatar ? 'with avatar' : '', clientIp(c))
    return c.redirect(withMsg('/me', 'ok', '资料已保存'))
  })

  app.post('/me/email', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const email = str(form.email).trim().toLowerCase()
    const password = str(form.password)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) return c.redirect(withMsg('/me', 'err', '邮箱格式不正确，请检查后重试'))
    const fresh = await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first<User>()
    if (!fresh || !(await verifyPassword(password, fresh.password_hash))) return c.redirect(withMsg('/me', 'err', '当前密码不正确'))
    if (email === fresh.email.toLowerCase()) return c.redirect(withMsg('/me', 'err', '新邮箱与当前邮箱相同'))
    const exists = await db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').bind(email, user.id).first()
    if (exists) return c.redirect(withMsg('/me', 'err', '该邮箱已被其他账号使用'))
    await db.prepare('UPDATE users SET email = ? WHERE id = ?').bind(email, user.id).run()
    await audit(db, user, 'email_change', `user:${user.id}`, `${maskEmail(fresh.email)} → ${maskEmail(email)}`, clientIp(c))
    return c.redirect(withMsg('/me', 'ok', `邮箱已更新为 ${email}，下次请用新邮箱登录`))
  })

  app.post('/me/sessions/revoke', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const tokenHash = str(form.token_hash).trim().slice(0, 100)
    const current = await sha256Hex(sessionToken(c) || '')
    if (!tokenHash) return c.redirect(withMsg('/me', 'err', '参数缺失'))
    if (tokenHash === current) return c.redirect(withMsg('/me', 'err', '不能在这里撤销当前设备，请直接退出登录'))
    const r = await db.prepare('DELETE FROM sessions WHERE token_hash = ? AND user_id = ?').bind(tokenHash, user.id).run()
    await audit(db, user, 'session_revoke', `user:${user.id}`, (r.meta.changes ?? 0) === 1 ? 'ok' : 'not_found', clientIp(c))
    return c.redirect(withMsg('/me', 'ok', (r.meta.changes ?? 0) === 1 ? '已退出该设备' : '该设备会话已失效'))
  })

  app.post('/me/delete', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const password = str(form.password)
    const confirm = str(form.confirm).trim()
    if (confirm !== '注销') return c.redirect(withMsg('/me', 'err', '请输入「注销」两个字确认'))
    const fresh = await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first<User>()
    if (!fresh || !(await verifyPassword(password, fresh.password_hash))) return c.redirect(withMsg('/me', 'err', '当前密码不正确'))
    if (fresh.role === 'admin') {
      const others = (await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND id != ? AND COALESCE(status, 'active') != 'deleted'").bind(user.id).first<{ n: number }>())?.n ?? 0
      if (others === 0) return c.redirect(withMsg('/me', 'err', '你是唯一的管理员，请先在后台把其他账号设为管理员后再注销'))
    }
    const anonEmail = `deleted-${fresh.id}@deleted.invalid`
    const anonInvite = `DEL-${fresh.id}-${randomString('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 4)}`
    await db
      .prepare("UPDATE users SET email = ?, password_hash = '', nickname = '已注销用户', avatar = '', totp_enabled = 0, totp_secret = NULL, totp_recovery = NULL, invite_code = ?, status = 'deleted' WHERE id = ?")
      .bind(anonEmail, anonInvite, user.id)
      .run()
    await db.prepare("UPDATE comments SET author_name = '已注销用户', author_email = '' WHERE user_id = ?").bind(user.id).run()
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run()
    await db.prepare('DELETE FROM auth_tokens WHERE user_id = ?').bind(user.id).run()
    await db.prepare('DELETE FROM email_codes WHERE email = ?').bind(fresh.email.toLowerCase()).run()
    await db.prepare('DELETE FROM stock_alerts WHERE email = ?').bind(fresh.email.toLowerCase()).run()
    await db.prepare('DELETE FROM post_likes WHERE user_id = ?').bind(user.id).run()
    await db.prepare('DELETE FROM post_favs WHERE user_id = ?').bind(user.id).run()
    await audit(db, user, 'account_delete', `user:${user.id}`, maskEmail(fresh.email), clientIp(c))
    clearSessionCookie(c)
    return c.redirect(withMsg('/', 'ok', '账号已注销，感谢曾经来过'))
  })

  app.get('/me/orders/:id', async (c) => {
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    const db = c.env.DB
    const settings = await getSettings(db)
    const id = toInt(c.req.param('id'), 0)
    const order = await db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').bind(id, user.id).first<Order>()
    if (!order) return c.notFound()
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const product = order.product_id ? await db.prepare('SELECT slug FROM products WHERE id = ?').bind(order.product_id).first<{ slug: string }>() : null
    return c.html(
      <Layout nonce={c.get('nonce')} title={`订单 ${order.order_no}`} settings={settings} user={user} active="me" ok={ok} err={err} seo={{ noindex: true }}>
        <a class="back" href="/me">
          ← 返回个人中心
        </a>
        <div class="page-head">
          <h1>订单详情</h1>
          <p class="muted">订单号 {order.order_no}</p>
        </div>
        <section class="section card">
          <dl class="order-dl">
            <dt>商品</dt>
            <dd>{order.product_title}</dd>
            <dt>状态</dt>
            <dd>{order.status === 'refunded' ? <span class="badge bad">已退款</span> : <span class="badge ok">已完成</span>}</dd>
            <dt>下单时间</dt>
            <dd>{fmtDateTime(order.created_at)}</dd>
            <dt>实付积分</dt>
            <dd>
              {order.points_cost} 积分{order.discount_points && order.discount_points > 0 ? `（优惠券 ${order.coupon_code || ''} 抵扣 ${order.discount_points}）` : ''}
            </dd>
            <dt>交付方式</dt>
            <dd>{order.delivery_type === 'card' ? '卡密 / 账号内容' : '固定内容'}</dd>
            <dt>邮件发货</dt>
            <dd>
              {orderMailLabel(order)}
              {order.mail_status === 'sent' && order.mail_sent_at ? `（${fmtDateTime(order.mail_sent_at)}）` : ''}
            </dd>
            {order.status === 'refunded' ? (
              <>
                <dt>退款时间</dt>
                <dd>{fmtDateTime(order.refunded_at || order.updated_at || '')}</dd>
                <dt>退款说明</dt>
                <dd>{order.refund_note || '—'}</dd>
              </>
            ) : null}
          </dl>
          <h2>交付内容</h2>
          {order.status === 'refunded' ? (
            <p class="notice err small">该订单已退款，交付内容已作废。</p>
          ) : (
            <>
              <pre class="code-box">{order.delivery_content}</pre>
              <div class="order-detail-actions">
                <button type="button" class="btn btn-sm ghost copy-btn" data-copy={order.delivery_content}>
                  复制内容
                </button>
                <form method="post" action={`/me/orders/${order.id}/mail`} class="inline-form">
                  <button class="btn btn-sm ghost" type="submit">
                    重新发送到邮箱
                  </button>
                </form>
                <a class="btn btn-sm ghost" href={pickupUrl(order.order_no)}>
                  打开提货页（免登录）
                </a>
              </div>
              <p class="muted small">提货链接：<code>{pickupUrl(order.order_no)}</code> —— 凭订单号即可提取，无需登录，请妥善保管。</p>
            </>
          )}
          {product ? (
            <p class="muted small">
              <a href={`/shop/${encodeURIComponent(product.slug)}`}>查看商品页 →</a>
            </p>
          ) : null}
        </section>
      </Layout>,
    )
  })

  // 买家自助重发订单交付邮件（限本人订单；已退款不重发；频率限制）
  app.post('/me/orders/:id/mail', async (c) => {
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'), 0)
    const back = `/me/orders/${id}`
    const order = await db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').bind(id, user.id).first<Order>()
    if (!order) return c.notFound()
    if (order.status === 'refunded') return c.redirect(withMsg(back, 'err', '该订单已退款，交付内容已作废，不再发送邮件。'))
    const email = (user.email || '').trim()
    if (!email) return c.redirect(withMsg(back, 'err', '账号没有可用邮箱，无法发送。'))
    const ip = clientIp(c)
    if (await overLimit(db, `ordermail:${user.id}`, 5, 10 * 60 * 1000)) return c.redirect(withMsg(back, 'err', '发送过于频繁，请 10 分钟后再试。'))
    await recordAttempt(db, `ordermail:${user.id}`)
    const cfg = await mailConfig(c.env)
    if (!cfg.ready) return c.redirect(withMsg(back, 'err', '站点暂未配置邮件服务，无法发送邮件。'))
    const settings = await getSettings(db)
    const res = await deliverOrderMail(c.env, order, email, settings, { origin: settings.site_url || new URL(c.req.url).origin, cfg })
    await audit(db, user, 'order_mail_self', order.order_no, maskEmail(email), ip)
    if (!res.ok) return c.redirect(withMsg(back, 'err', `发送失败：${res.error}`))
    return c.redirect(withMsg(back, 'ok', `已发送到 ${maskEmail(email)}，请查收（没收到可以看看垃圾箱）。`))
  })

  // ---------- 2FA management ----------
  app.get('/me/security', async (c) => {
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me/security')}`)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    return renderSecurityPage(c, user, { ok, err })
  })

  app.post('/me/security/2fa/enable', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me/security')}`)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const code = str(form.code).replace(/\s+/g, '')
    const fresh = await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first<User>()
    if (!fresh?.totp_secret) return c.redirect(withMsg('/me/security', 'err', '请刷新页面生成密钥后再试'))
    if (fresh.totp_enabled) return c.redirect(withMsg('/me/security', 'err', '两步验证已经开启了'))
    if (!/^\d{6}$/.test(code) || !(await verifyTotp(fresh.totp_secret, code, 1))) {
      return c.redirect(withMsg('/me/security', 'err', '验证码不正确，请确认手机时间准确后重试'))
    }
    const { plain, hashedJson } = await generateRecoveryCodes()
    await db.prepare('UPDATE users SET totp_enabled = 1, totp_recovery = ? WHERE id = ?').bind(hashedJson, user.id).run()
    await audit(db, user, '2fa_enable', `user:${user.id}`, '', clientIp(c))
    return renderSecurityPage(c, user, { ok: '两步验证已开启，请立即保存下面的恢复码', recoveryCodes: plain })
  })

  app.post('/me/security/2fa/disable', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me/security')}`)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const password = str(form.password)
    const code = str(form.code).trim()
    const fresh = await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first<User>()
    if (!fresh) return c.redirect('/login')
    if (!fresh.totp_enabled) return c.redirect(withMsg('/me/security', 'err', '两步验证尚未开启'))
    if (!(await verifyPassword(password, fresh.password_hash))) return c.redirect(withMsg('/me/security', 'err', '密码不正确'))
    const digits = code.replace(/\s+/g, '')
    let okCode = !!(fresh.totp_secret && /^\d{6}$/.test(digits) && (await verifyTotp(fresh.totp_secret, digits, 1)))
    if (!okCode && fresh.totp_recovery) okCode = (await consumeRecoveryCode(fresh.totp_recovery, code)) !== null
    if (!okCode) return c.redirect(withMsg('/me/security', 'err', '验证码不正确'))
    await db.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_recovery = NULL WHERE id = ?').bind(user.id).run()
    await audit(db, user, '2fa_disable', `user:${user.id}`, '', clientIp(c))
    return c.redirect(withMsg('/me/security', 'ok', '已关闭两步验证'))
  })

  app.post('/me/security/2fa/recovery', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me/security')}`)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const code = str(form.code).replace(/\s+/g, '')
    const fresh = await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first<User>()
    if (!fresh?.totp_enabled || !fresh.totp_secret) return c.redirect(withMsg('/me/security', 'err', '两步验证尚未开启'))
    if (!/^\d{6}$/.test(code) || !(await verifyTotp(fresh.totp_secret, code, 1))) return c.redirect(withMsg('/me/security', 'err', '验证码不正确'))
    const { plain, hashedJson } = await generateRecoveryCodes()
    await db.prepare('UPDATE users SET totp_recovery = ? WHERE id = ?').bind(hashedJson, user.id).run()
    await audit(db, user, '2fa_recovery_regenerate', `user:${user.id}`, '', clientIp(c))
    return renderSecurityPage(c, user, { ok: '已生成新的恢复码，旧恢复码全部作废', recoveryCodes: plain })
  })
}

// ---------- Shared card components ----------
/** 粗略估算阅读时长（中文按约 380 字/分钟） */
function readMinutes(text: string): number {
  const len = plainText(text).length
  return Math.max(1, Math.round(len / 380))
}

/** 把首页大标题拆成两段：前半句 + 需要高亮强调的后半句 */
function splitHeroTitle(raw: string): { head: string; em: string } {
  const text = (raw || '').trim()
  const m = text.match(/^(.+?[，,：:|｜\n])(.+)$/)
  if (!m) return { head: text, em: '' }
  return { head: m[1], em: m[2].trim() }
}

/** 头版「铅字」装饰：分类名或标题的前两个字 */
function plateMark(post: Post): string {
  const src = (post.category_name || plainText(post.title || '')).trim()
  return src.slice(0, 2).toUpperCase() || 'AI'
}

type PostCardVariant = 'card' | 'lead' | 'duo' | 'wide' | 'hero'

function PostCard({ post, variant = 'card' }: { post: Post; variant?: PostCardVariant }) {
  const tags = parseTags(post.tags || '')
  const excerpt = post.excerpt || truncate(plainText(post.content || ''), 90)
  const cls = variant === 'card' ? 'post-card' : `post-card post-${variant}`
  return (
    <a class={cls} href={`/blog/${encodeURIComponent(post.slug)}`}>
      <div class="card-cover">
        {post.pinned ? <span class="card-pin">置顶</span> : null}
        {post.cover ? (
          <img src={post.cover} alt={post.title} width="640" height="360" loading="lazy" decoding="async" />
        ) : (
          <div class="cover-pattern" />
        )}
      </div>
      <div class="card-body">
        {post.category_name ? <span class="card-cat">{post.category_name}</span> : null}
        <h2>{post.title}</h2>
        <p class="muted">{excerpt}</p>
        <div class="card-foot">
          <span>{fmtDate(post.published_at || post.created_at)}</span>
          <span class="tags">{tags.slice(0, 2).map((t) => `#${t}`).join(' ')}</span>
        </div>
      </div>
    </a>
  )
}

/**
 * 博客列表版面编排：每行都必须排满，不出现孤卡。
 * A（对齐三列）：首篇横跨 2 列的横排主卡 + 三列等高卡片；余数用 1+2 或通栏补齐。
 * C（头条大图）：首篇通栏头条 + 两列大卡；单数时末篇通栏补齐。
 */
export function planBlogFeed(count: number, layout: 'a' | 'c'): PostCardVariant[] {
  if (count <= 0) return []
  if (layout === 'c') {
    if (count === 1) return ['hero']
    const rest = count - 1
    const out: PostCardVariant[] = ['hero']
    if (rest % 2 === 0) return out.concat(Array<PostCardVariant>(rest).fill('card'))
    return out.concat(Array<PostCardVariant>(rest - 1).fill('card'), ['duo'])
  }
  if (count === 1) return ['wide']
  if (count === 2) return ['lead', 'card']
  if (count === 3) return ['card', 'card', 'card']
  const rest = count - 2
  const out: PostCardVariant[] = ['lead', 'card']
  if (rest % 3 === 0) return out.concat(Array<PostCardVariant>(rest).fill('card'))
  if (rest % 3 === 2) return out.concat(Array<PostCardVariant>(rest - 2).fill('card'), ['card', 'duo'])
  return out.concat(Array<PostCardVariant>(rest - 1).fill('card'), ['wide'])
}

function BlogFeed({ posts, layout }: { posts: Post[]; layout: 'a' | 'c' }) {
  const plans = planBlogFeed(posts.length, layout)
  return (
    <div class={`blog-feed feed-${layout}`} data-blog-layout={layout}>
      {posts.map((p, i) => (
        <PostCard post={p} variant={plans[i] || 'card'} />
      ))}
    </div>
  )
}

function ProductCard({ product }: { product: Product }) {
  const soldOut = product.delivery_type === 'card' ? product.stock <= 0 : product.stock !== -1 && product.stock <= 0
  return (
    <a class="product-card" href={`/shop/${encodeURIComponent(product.slug)}`}>
      <div class="card-cover">
        {product.cover ? (
          <img src={product.cover} alt={product.title} width="640" height="360" loading="lazy" decoding="async" />
        ) : (
          <div class="cover-placeholder">{product.delivery_type === 'card' ? '卡密' : '数字内容'}</div>
        )}
      </div>
      <div class="card-body">
        <h2>{product.title}</h2>
        <p class="muted">{product.summary || truncate(plainText(product.description || ''), 60)}</p>
        <div class="card-foot">
          <span class="price">{product.price_points}<small> 积分</small></span>
          <span class={`badge ${soldOut ? 'bad' : 'ok'}`}>{soldOut ? '已售罄' : '可兑换'}</span>
        </div>
      </div>
    </a>
  )
}

export function slugify(title: string, fallbackPrefix: string): string {
  const cleaned = slugClean(title)
  return cleaned || `${fallbackPrefix}-${Date.now().toString(36)}`
}

/* ---------- Helpers shared by public routes ---------- */

function waitCtx(c: Context<AppEnv>): { waitUntil?: (p: Promise<unknown>) => void } | undefined {
  try {
    const x = c.executionCtx
    return x ? { waitUntil: (p: Promise<unknown>) => x.waitUntil(p) } : undefined
  } catch {
    return undefined
  }
}

function pointTypeLabel(type: string): string {
  switch (type) {
    case 'redeem_code':
      return '兑换码'
    case 'purchase':
      return '兑换商品'
    case 'admin_adjust':
      return '管理员调整'
    case 'checkin':
      return '每日签到'
    case 'invite':
      return '邀请奖励'
    case 'refund':
      return '订单退款'
    default:
      return type
  }
}

async function newInviteCode(db: AppEnv['Bindings']['DB']): Promise<string> {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  for (let i = 0; i < 8; i++) {
    const code = randomString(alphabet, 8)
    const row = await db.prepare('SELECT id FROM users WHERE invite_code = ?').bind(code).first()
    if (!row) return code
  }
  return randomString(alphabet, 12)
}

async function renderSecurityPage(
  c: Context<AppEnv>,
  user: User,
  opts: { ok?: string; err?: string; recoveryCodes?: string[] } = {},
) {
  const db = c.env.DB
  const settings = await getSettings(db)
  const fresh = (await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first<User>()) || user
  const enabled = !!fresh.totp_enabled
  let secret = fresh.totp_secret || ''
  if (!enabled && !secret) {
    secret = generateTotpSecret()
    await db.prepare('UPDATE users SET totp_secret = ? WHERE id = ?').bind(secret, user.id).run()
  }
  let recoveryLeft = 0
  if (enabled && fresh.totp_recovery) {
    try {
      recoveryLeft = (JSON.parse(fresh.totp_recovery) as unknown[]).length
    } catch {
      recoveryLeft = 0
    }
  }
  const sessions =
    (await db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?').bind(user.id, nowIso()).first<{ n: number }>())?.n ?? 0
  const uri = !enabled && secret ? otpauthUri(secret, fresh.email, settings.site_name || '逆行者AI') : ''
  const formattedSecret = secret.replace(/(.{4})/g, '$1 ').trim()
  return c.html(
    <Layout nonce={c.get('nonce')} title="账号安全" settings={settings} user={fresh} active="me" ok={opts.ok} err={opts.err}>
      <a class="back" href="/me">
        ← 返回个人中心
      </a>
      <div class="page-head">
        <h1>账号安全</h1>
        <p class="muted">管理两步验证与登录设备。</p>
      </div>

      {opts.recoveryCodes && opts.recoveryCodes.length > 0 ? (
        <section class="section card recovery-box">
          <h2>请立即保存你的恢复码</h2>
          <p class="muted small">以下恢复码只显示这一次，每个只能使用一次。手机丢失或验证器不可用时，可用恢复码登录或关闭两步验证。</p>
          <ul class="recovery-codes">
            {opts.recoveryCodes.map((rc) => (
              <li>
                <code>{rc}</code>
              </li>
            ))}
          </ul>
          <button type="button" class="btn btn-sm ghost copy-btn" data-copy={opts.recoveryCodes.join('\n')}>
            复制全部恢复码
          </button>
        </section>
      ) : null}

      <section class="section card">
        <h2>两步验证（TOTP）</h2>
        <p class="muted small">
          状态：<strong>{enabled ? '已开启' : '未开启'}</strong>
          {enabled ? ` · 剩余恢复码 ${recoveryLeft} 个` : ''}
        </p>
        {enabled ? (
          <>
            <form method="post" action="/me/security/2fa/recovery" class="form">
              <label>
                输入当前的 6 位动态验证码以生成新的恢复码
                <input type="text" name="code" required inputmode="numeric" autocomplete="one-time-code" maxlength={6} spellcheck={false} />
              </label>
              <button class="btn" type="submit">
                重新生成恢复码
              </button>
            </form>
            <hr class="sep" />
            <form method="post" action="/me/security/2fa/disable" class="form">
              <h3>关闭两步验证</h3>
              <label>
                登录密码
                <input type="password" name="password" required autocomplete="current-password" />
              </label>
              <label>
                当前动态验证码（或一个恢复码）
                <input type="text" name="code" required autocomplete="one-time-code" spellcheck={false} />
              </label>
              <button class="btn ghost danger" type="submit">
                关闭两步验证
              </button>
            </form>
          </>
        ) : (
          <>
            <ol class="steps">
              <li>在手机安装任意 TOTP 身份验证器（如 Google Authenticator、Microsoft Authenticator、1Password 等）。</li>
              <li>
                手动添加账号：账号填 <strong>{fresh.email}</strong>，密钥填下面这串，类型选「基于时间」。
              </li>
              <li>输入验证器显示的 6 位验证码完成开启。</li>
            </ol>
            <p>
              密钥：<code class="totp-secret">{formattedSecret}</code>{' '}
              <button type="button" class="btn btn-sm ghost copy-btn" data-copy={secret}>
                复制密钥
              </button>
            </p>
            {uri ? (
              <p class="muted small">
                支持链接的验证器可直接打开：<a href={uri}>otpauth:// 链接</a>
              </p>
            ) : null}
            <form method="post" action="/me/security/2fa/enable" class="form">
              <label>
                6 位验证码
                <input type="text" name="code" required inputmode="numeric" autocomplete="one-time-code" maxlength={6} placeholder="000000" spellcheck={false} />
              </label>
              <button class="btn" type="submit">
                验证并开启两步验证
              </button>
            </form>
          </>
        )}
      </section>

      <section class="section card">
        <h2>登录设备</h2>
        <p class="muted small">
          当前有 <strong>{sessions}</strong> 个有效登录会话（含本设备）。
        </p>
        <form method="post" action="/me/logout-all" class="inline-form">
          <button class="btn ghost" type="submit">
            退出所有设备
          </button>
        </form>
      </section>
    </Layout>,
  )
}
