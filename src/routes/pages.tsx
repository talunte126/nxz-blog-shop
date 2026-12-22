import { Hono } from 'hono'
import type { AppEnv, Category, Post, Product, User } from '../lib/core'
import {
  fmtDate,
  fmtDateTime,
  getSettings,
  nowIso,
  parseTags,
  plainText,
  safeNext,
  slugClean,
  str,
  truncate,
} from '../lib/core'
import { hashPassword, verifyPassword, createSession, destroySession, sessionToken, setSessionCookie, clearSessionCookie, tooManyLoginAttempts, recordLoginFailure, clearLoginFailures, originOk } from '../lib/auth'
import { Layout, noticeFrom, withMsg } from '../lib/layout'
import { renderMarkdown } from '../lib/markdown'
import { purchaseProduct, redeemPointsCode } from '../lib/shop'

export function registerPages(app: Hono<AppEnv>): void {
  // ---------- Uploaded images (served from R2) ----------
  app.get('/img/*', async (c) => {
    const bucket = c.env.IMAGES
    if (!bucket) return c.text('图片存储未启用', 404)
    const key = c.req.path.replace(/^\/img\//, '')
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

  // ---------- Home ----------
  app.get('/', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const user = c.get('user')
    const { results: posts } = await db
      .prepare(
        `SELECT p.*, c.name AS category_name, c.slug AS category_slug
         FROM posts p LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.status = 'published'
         ORDER BY p.pinned DESC, p.published_at DESC, p.id DESC LIMIT 4`,
      )
      .all<Post>()
    const { results: products } = await db
      .prepare("SELECT * FROM products WHERE status = 'active' ORDER BY sort DESC, id DESC LIMIT 6")
      .all<Product>()
    return c.html(
      <Layout settings={settings} user={user} active="home" seo={{ path: '/', description: settings.hero_desc }}>
        <section class="hero">
          <span class="pill">{settings.hero_badge || '逆行者AI · 博客 + 积分商城'}</span>
          <h1>{settings.hero_title}</h1>
          <p class="hero-desc">{settings.hero_desc}</p>
          <div class="hero-actions">
            <a class="btn" href="/shop">逛积分商城</a>
            <a class="btn ghost" href="/blog">读博客文章</a>
          </div>
        </section>

        <section class="section">
          <div class="section-head">
            <h2>最新文章</h2>
            <a class="more" href="/blog">全部文章 →</a>
          </div>
          {posts.length === 0 ? (
            <p class="empty">还没有文章，登录管理后台或用 MCP 发布第一篇吧。</p>
          ) : (
            <div class="post-grid">
              {posts.map((p) => (
                <PostCard post={p} />
              ))}
            </div>
          )}
        </section>

        <section class="section">
          <div class="section-head">
            <h2>积分好物</h2>
            <a class="more" href="/shop">进入商城 →</a>
          </div>
          {products.length === 0 ? (
            <p class="empty">商城正在上架中。</p>
          ) : (
            <div class="product-grid">
              {products.map((p) => (
                <ProductCard product={p} />
              ))}
            </div>
          )}
        </section>
      </Layout>,
    )
  })

  // ---------- Blog ----------
  app.get('/blog', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const tag = c.req.query('tag')?.trim() || ''
    const catSlug = c.req.query('category')?.trim() || ''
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
    if (tag) { where.push("(',' || p.tags || ',') LIKE ?"); binds.push(`%${tag}%`) }
    const { results: posts } = await db
      .prepare(
        `SELECT p.*, c.name AS category_name, c.slug AS category_slug
         FROM posts p LEFT JOIN categories c ON c.id = p.category_id
         WHERE ${where.join(' AND ')}
         ORDER BY p.pinned DESC, p.published_at DESC, p.id DESC`,
      )
      .bind(...binds)
      .all<Post>()
    const totalPublished = categoryList.reduce((n, ct) => n + (ct.post_count || 0), 0)
    const linkFor = (params: { category?: string; tag?: string }) => {
      const sp = new URLSearchParams()
      if (params.category) sp.set('category', params.category)
      if (params.tag) sp.set('tag', params.tag)
      const qs = sp.toString()
      return `/blog${qs ? `?${qs}` : ''}`
    }
    const seoPath = linkFor({ category: activeCat?.slug, tag })
    const pageTitle = tag ? `标签：${tag}` : activeCat ? `分类：${activeCat.name}` : '博客'
    const seoDesc = tag ? `标签 #${tag} 下的全部文章` : activeCat ? activeCat.description || `${activeCat.name} 分类下的全部文章` : undefined
    return c.html(
      <Layout title={pageTitle} settings={settings} user={c.get('user')} active="blog" seo={{ path: seoPath, description: seoDesc }}>
        <div class="page-head">
          <h1>{activeCat ? activeCat.name : '博客'}</h1>
          <p class="muted">{activeCat ? activeCat.description || `「${activeCat.name}」分类下的文章。` : 'AI 实战、工具折腾与思考记录。'}</p>
        </div>
        {categoryList.length > 0 ? (
          <div class="cat-bar">
            <a class={`cat-chip ${!activeCat ? 'active' : ''}`} href={linkFor({ tag })}>全部 <span class="count">{totalPublished}</span></a>
            {categoryList.map((ct) => (
              <a class={`cat-chip ${activeCat?.id === ct.id ? 'active' : ''}`} href={linkFor({ category: ct.slug, tag })}>
                {ct.name} <span class="count">{ct.post_count}</span>
              </a>
            ))}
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
          <div class="post-grid">
            {posts.map((p) => (
              <PostCard post={p} />
            ))}
          </div>
        )}
      </Layout>,
    )
  })

  app.get('/blog/:slug', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const post = await db
      .prepare(
        `SELECT p.*, c.name AS category_name, c.slug AS category_slug
         FROM posts p LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.slug = ? AND p.status = 'published'`,
      )
      .bind(c.req.param('slug'))
      .first<Post>()
    if (!post) return c.notFound()
    await db.prepare('UPDATE posts SET views = views + 1 WHERE id = ?').bind(post.id).run()
    const tags = parseTags(post.tags || '')
    const html = renderMarkdown(post.content || '')
    return c.html(
      <Layout
        title={post.title}
        settings={settings}
        user={c.get('user')}
        active="blog"
        seo={{ path: `/blog/${encodeURIComponent(post.slug)}`, description: post.excerpt || truncate(plainText(post.content || ''), 120), image: post.cover || undefined, type: 'article' }}
      >
        <article class="article">
          <a class="back" href="/blog">← 返回博客</a>
          <h1>{post.title}</h1>
          <div class="meta">
            {post.category_name ? <a class="tag cat-tag" href={`/blog?category=${encodeURIComponent(post.category_slug || '')}`}>{post.category_name}</a> : null}
            <span>{fmtDate(post.published_at || post.created_at)}</span>
            <span>· 阅读 {post.views + 1}</span>
            {post.pinned ? <span class="badge ok">置顶</span> : null}
            {tags.map((t) => (
              <a class="tag" href={`/blog?tag=${encodeURIComponent(t)}`}>#{t}</a>
            ))}
          </div>
          {post.cover ? <img class="article-cover" src={post.cover} alt={post.title} /> : null}
          <div class="prose" dangerouslySetInnerHTML={{ __html: html }} />
        </article>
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

  // ---------- Shop ----------
  app.get('/shop', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { results: products } = await db
      .prepare("SELECT * FROM products WHERE status = 'active' ORDER BY sort DESC, id DESC")
      .all<Product>()
    return c.html(
      <Layout title="积分商城" settings={settings} user={c.get('user')} active="shop" seo={{ path: '/shop', description: settings.shop_intro }}>
        <div class="page-head">
          <h1>积分商城</h1>
          <p class="muted">{settings.shop_intro}</p>
        </div>
        {products.length === 0 ? (
          <p class="empty">商品正在上架中。</p>
        ) : (
          <div class="product-grid">
            {products.map((p) => (
              <ProductCard product={p} />
            ))}
          </div>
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
    const soldOut = product.delivery_type === 'card' ? product.stock <= 0 : product.stock !== -1 && product.stock <= 0
    const affordable = user ? user.points >= product.price_points : false
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const descHtml = renderMarkdown(product.description || '')
    return c.html(
      <Layout title={product.title} settings={settings} user={user} active="shop" ok={ok} err={err} seo={{ path: `/shop/${encodeURIComponent(product.slug)}`, description: product.summary || truncate(plainText(product.description || ''), 120), image: product.cover || undefined }}>
        <a class="back" href="/shop">← 返回商城</a>
        <div class="detail-grid">
          <div class="detail-cover">
            {product.cover ? (
              <img src={product.cover} alt={product.title} />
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
            {user ? (
              <form method="post" action={`/shop/${encodeURIComponent(product.slug)}/buy`} class="buy-form">
                <button class="btn btn-lg" type="submit" disabled={soldOut}>
                  {soldOut ? '暂时售罄' : `用 ${product.price_points} 积分兑换`}
                </button>
                <p class="muted small">
                  当前积分：<strong>{user.points}</strong>
                  {!soldOut && !affordable ? `（还差 ${product.price_points - user.points} 积分，先去个人中心兑换积分）` : ''}
                </p>
              </form>
            ) : (
              <div class="buy-form">
                <a class="btn btn-lg" href={`/login?next=${encodeURIComponent(`/shop/${product.slug}`)}`}>登录后兑换</a>
                <p class="muted small">还没有账号？<a href={`/register?next=${encodeURIComponent(`/shop/${product.slug}`)}`}>立即注册</a></p>
              </div>
            )}
            <ul class="facts">
              <li>交付方式：{product.delivery_type === 'card' ? '自动发卡密' : '积分兑换后直接展示内容'}</li>
              <li>兑换后可在「个人中心 → 我的订单」随时查看</li>
              <li>积分通过兑换码充值，联系站长购买兑换码</li>
            </ul>
          </div>
        </div>
        <section class="section">
          <h2>商品说明</h2>
          <div class="prose" dangerouslySetInnerHTML={{ __html: descHtml || '<p class="muted">暂无说明</p>' }} />
        </section>
      </Layout>,
    )
  })

  app.post('/shop/:slug/buy', async (c) => {
    const user = c.get('user')
    const slug = c.req.param('slug')
    const back = `/shop/${encodeURIComponent(slug)}`
    if (!originOk(c)) return c.text('Forbidden', 403)
    if (!user) return c.redirect(`/login?next=${encodeURIComponent(back)}`)
    const db = c.env.DB
    const product = await db
      .prepare("SELECT * FROM products WHERE slug = ? AND status = 'active'")
      .bind(slug)
      .first<Product>()
    if (!product) return c.redirect(withMsg('/shop', 'err', '商品不存在或已下架'))
    const result = await purchaseProduct(db, user.id, product)
    if (!result.ok) return c.redirect(withMsg(back, 'err', result.error))
    return c.redirect(withMsg('/me', 'ok', `兑换成功！订单号 ${result.orderNo}，卡密/内容已放到「我的订单」`))
  })

  // ---------- Auth ----------
  app.get('/register', async (c) => {
    if (c.get('user')) return c.redirect('/me')
    const settings = await getSettings(c.env.DB)
    const next = safeNext(c.req.query('next'))
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    return c.html(
      <Layout title="注册" settings={settings} user={null} active="register" ok={ok} err={err}>
        <div class="auth-box">
          <h1>注册账号</h1>
          <p class="muted">注册后即可用积分兑换商品。首个注册的用户自动成为管理员。</p>
          <form method="post" action="/register" class="form">
            <input type="hidden" name="next" value={next} />
            <label>
              邮箱
              <input type="email" name="email" required placeholder="you@example.com" autocomplete="email" />
            </label>
            <label>
              昵称（可选）
              <input type="text" name="nickname" maxlength={30} placeholder="怎么称呼你" />
            </label>
            <label>
              密码（至少 8 位）
              <input type="password" name="password" required minlength={8} autocomplete="new-password" />
            </label>
            <button class="btn btn-lg" type="submit">注册</button>
          </form>
          <p class="muted small">
            已有账号？<a href={`/login?next=${encodeURIComponent(next)}`}>去登录</a>
          </p>
        </div>
      </Layout>,
    )
  })

  app.post('/register', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const email = str(form.email).trim().toLowerCase()
    const nickname = str(form.nickname).trim().slice(0, 30)
    const password = str(form.password)
    const next = safeNext(str(form.next))
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) {
      return c.redirect(withMsg('/register', 'err', '邮箱格式不正确'))
    }
    if (password.length < 8) return c.redirect(withMsg('/register', 'err', '密码至少 8 位'))
    const exists = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first()
    if (exists) return c.redirect(withMsg('/register', 'err', '该邮箱已注册，请直接登录'))
    const countRow = await db.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>()
    const role = (countRow?.n ?? 0) === 0 ? 'admin' : 'user'
    const hash = await hashPassword(password)
    const now = nowIso()
    const created = await db
      .prepare('INSERT INTO users (email, password_hash, nickname, role, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(email, hash, nickname || email.split('@')[0], role, now, now)
      .first<{ id: number }>()
    if (!created) return c.redirect(withMsg('/register', 'err', '注册失败，请重试'))
    const session = await createSession(db, created.id, c.req.header('user-agent') || '')
    setSessionCookie(c, session.token, 30 * 24 * 3600)
    return c.redirect(next === '/' ? (role === 'admin' ? '/admin' : '/me') : next)
  })

  app.get('/login', async (c) => {
    if (c.get('user')) return c.redirect('/me')
    const settings = await getSettings(c.env.DB)
    const next = safeNext(c.req.query('next'))
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    return c.html(
      <Layout title="登录" settings={settings} user={null} active="login" ok={ok} err={err}>
        <div class="auth-box">
          <h1>登录</h1>
          <form method="post" action="/login" class="form">
            <input type="hidden" name="next" value={next} />
            <label>
              邮箱
              <input type="email" name="email" required autocomplete="email" />
            </label>
            <label>
              密码
              <input type="password" name="password" required autocomplete="current-password" />
            </label>
            <button class="btn btn-lg" type="submit">登录</button>
          </form>
          <p class="muted small">
            还没有账号？<a href={`/register?next=${encodeURIComponent(next)}`}>注册一个</a>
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
    const ip = c.req.header('cf-connecting-ip') || 'local'
    const attemptKey = `login:${email}|${ip}`
    if (await tooManyLoginAttempts(db, attemptKey)) {
      return c.redirect(withMsg('/login', 'err', '尝试过于频繁，请 15 分钟后再试'))
    }
    const user = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<User>()
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      await recordLoginFailure(db, attemptKey)
      return c.redirect(`/login?err=${encodeURIComponent('邮箱或密码不正确')}&next=${encodeURIComponent(next)}`)
    }
    await clearLoginFailures(db, attemptKey)
    await db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(nowIso(), user.id).run()
    const session = await createSession(db, user.id, c.req.header('user-agent') || '')
    setSessionCookie(c, session.token, 30 * 24 * 3600)
    return c.redirect(next)
  })

  app.post('/logout', async (c) => {
    if (originOk(c)) {
      await destroySession(c.env.DB, sessionToken(c))
    }
    clearSessionCookie(c)
    return c.redirect('/')
  })

  // ---------- Me ----------
  app.get('/me', async (c) => {
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: orders } = await db
      .prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 50')
      .bind(user.id)
      .all<{ id: number; order_no: string; product_title: string; points_cost: number; delivery_type: string; delivery_content: string; status: string; created_at: string }>()
    const { results: logs } = await db
      .prepare('SELECT * FROM point_logs WHERE user_id = ? ORDER BY id DESC LIMIT 50')
      .bind(user.id)
      .all<{ id: number; delta: number; balance_after: number; type: string; note: string; created_at: string }>()
    return c.html(
      <Layout title="个人中心" settings={settings} user={user} active="me" ok={ok} err={err}>
        <div class="page-head">
          <h1>个人中心</h1>
          <p class="muted">{user.nickname || user.email} · {user.email}</p>
        </div>
        <div class="stat-row">
          <div class="stat-card">
            <span class="stat-label">可用积分</span>
            <strong class="stat-value">{user.points}</strong>
          </div>
          <div class="stat-card">
            <span class="stat-label">已兑换订单</span>
            <strong class="stat-value">{orders.length}</strong>
          </div>
        </div>

        <section class="section card">
          <h2>兑换码充值积分</h2>
          <p class="muted">输入你购买的兑换码，积分立即到账。</p>
          <form method="post" action="/me/redeem" class="redeem-form">
            <input type="text" name="code" placeholder="NZ-XXXX-XXXX-XXXX" required autocomplete="off" />
            <button class="btn" type="submit">兑换积分</button>
          </form>
        </section>

        <section class="section">
          <h2>我的订单</h2>
          {orders.length === 0 ? (
            <p class="empty">还没有兑换记录，去<a href="/shop">积分商城</a>看看。</p>
          ) : (
            <div class="order-list">
              {orders.map((o) => (
                <div class="order-card">
                  <div class="order-head">
                    <div>
                      <strong>{o.product_title}</strong>
                      <div class="muted small">订单号：{o.order_no} · {fmtDateTime(o.created_at)}</div>
                    </div>
                    <span class="price-tag">-{o.points_cost} 积分</span>
                  </div>
                  <div class="order-body">
                    <span class="muted small">{o.delivery_type === 'card' ? '卡密 / 账号内容：' : '交付内容：'}</span>
                    <pre class="code-box">{o.delivery_content}</pre>
                    <button type="button" class="btn btn-sm ghost copy-btn" data-copy={o.delivery_content}>复制内容</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section class="section">
          <h2>积分流水</h2>
          {logs.length === 0 ? (
            <p class="empty">暂无积分记录。</p>
          ) : (
            <div class="table-wrap">
              <table class="table">
                <thead>
                  <tr><th>时间</th><th>类型</th><th>变动</th><th>余额</th><th>说明</th></tr>
                </thead>
                <tbody>
                  {logs.map((l) => (
                    <tr>
                      <td>{fmtDateTime(l.created_at)}</td>
                      <td>{l.type === 'redeem_code' ? '兑换码' : l.type === 'purchase' ? '兑换商品' : l.type === 'admin_adjust' ? '管理员调整' : l.type}</td>
                      <td class={l.delta >= 0 ? 'plus' : 'minus'}>{l.delta >= 0 ? `+${l.delta}` : l.delta}</td>
                      <td>{l.balance_after}</td>
                      <td>{l.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </Layout>,
    )
  })

  app.post('/me/redeem', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const user = c.get('user')
    if (!user) return c.redirect(`/login?next=${encodeURIComponent('/me')}`)
    const form = await c.req.parseBody()
    const result = await redeemPointsCode(c.env.DB, user.id, str(form.code))
    if (!result.ok) return c.redirect(withMsg('/me', 'err', result.error))
    return c.redirect(withMsg('/me', 'ok', `兑换成功！+${result.points} 积分，当前余额 ${result.balance}`))
  })
}

// ---------- Shared card components ----------
function PostCard({ post }: { post: Post }) {
  const tags = parseTags(post.tags || '')
  const excerpt = post.excerpt || truncate(plainText(post.content || ''), 90)
  return (
    <a class="post-card" href={`/blog/${encodeURIComponent(post.slug)}`}>
      <div class="card-cover">
        {post.pinned ? <span class="card-pin">置顶</span> : null}
        {post.cover ? <img src={post.cover} alt={post.title} loading="lazy" /> : <div class="cover-pattern" />}
      </div>
      <div class="card-body">
        {post.category_name ? <span class="card-cat">{post.category_name}</span> : null}
        <h3>{post.title}</h3>
        <p class="muted">{excerpt}</p>
        <div class="card-foot">
          <span>{fmtDate(post.published_at || post.created_at)}</span>
          <span class="tags">{tags.slice(0, 2).map((t) => `#${t}`).join(' ')}</span>
        </div>
      </div>
    </a>
  )
}

function ProductCard({ product }: { product: Product }) {
  const soldOut = product.delivery_type === 'card' ? product.stock <= 0 : product.stock !== -1 && product.stock <= 0
  return (
    <a class="product-card" href={`/shop/${encodeURIComponent(product.slug)}`}>
      <div class="card-cover">
        {product.cover ? <img src={product.cover} alt={product.title} loading="lazy" /> : <div class="cover-placeholder">{product.delivery_type === 'card' ? '卡密' : '数字内容'}</div>}
      </div>
      <div class="card-body">
        <h3>{product.title}</h3>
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
