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

/** 登录 / 注册错误码 → 文案 + 需要标红的字段（URL 里只传短码，文案在服务端映射） */
const AUTH_ERRORS: Record<string, { msg: string; fields: Array<'email' | 'password'> }> = {
  credentials: { msg: '邮箱或密码不正确，请重新输入。', fields: ['email', 'password'] },
  rate: { msg: '尝试过于频繁，请 15 分钟后再试。', fields: [] },
  bad_email: { msg: '邮箱格式不正确，请检查后重试。', fields: ['email'] },
  weak_password: { msg: '密码至少 8 位，请换一个更长一点的密码。', fields: ['password'] },
  email_exists: { msg: '该邮箱已注册，请直接登录。', fields: ['email'] },
  register_failed: { msg: '注册失败，请重试。', fields: [] },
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

    return c.html(
      <Layout
        settings={settings}
        user={user}
        active="home"
        chrome="home"
        homeMeta={{ posts: totalPosts, topics: categories.map((ct) => ct.name) }}
        seo={{ path: '/', description: settings.hero_desc }}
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
    let posts: Post[] = []
    let products: Product[] = []
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
      const { results: pr } = await db
        .prepare(
          `SELECT p.*, c.name AS category_name, c.slug AS category_slug
           FROM posts p LEFT JOIN categories c ON c.id = p.category_id
           WHERE p.status = 'published'
             AND (p.title LIKE ? ESCAPE '\\' OR p.excerpt LIKE ? ESCAPE '\\' OR p.content LIKE ? ESCAPE '\\' OR p.tags LIKE ? ESCAPE '\\' OR COALESCE(c.name, '') LIKE ? ESCAPE '\\')
           ORDER BY p.pinned DESC, p.published_at DESC, p.id DESC LIMIT 20`,
        )
        .bind(like, like, like, like, like)
        .all<Post>()
      posts = pr ?? []
      const { results: pd } = await db
        .prepare(
          `SELECT * FROM products WHERE status = 'active'
             AND (title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')
           ORDER BY sort DESC, id DESC LIMIT 12`,
        )
        .bind(like, like, like)
        .all<Product>()
      products = pd ?? []
    }
    const total = posts.length + products.length
    return c.html(
      <Layout title={q ? `搜索：${q}` : '搜索'} settings={settings} user={c.get('user')} active="search" seo={{ path: q ? `/search?q=${encodeURIComponent(q)}` : '/search', noindex: true }}>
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
            <p class="search-summary muted small">关键词「{q}」共找到 {total} 条结果</p>
            {posts.length > 0 ? (
              <section class="section">
                <div class="section-head">
                  <h2>文章 <span class="count">{posts.length}</span></h2>
                </div>
                <div class="post-grid">
                  {posts.map((p) => (
                    <PostCard post={p} />
                  ))}
                </div>
              </section>
            ) : null}
            {products.length > 0 ? (
              <section class="section">
                <div class="section-head">
                  <h2>商品 <span class="count">{products.length}</span></h2>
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
          '    </item>',
        ].filter(Boolean).join('\n')
      })
      .join('\n')
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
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
    const url = (loc: string, lastmod?: string | null) => `  <url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod.slice(0, 10)}</lastmod>` : ''}</url>`
    const rows = [
      url(`${origin}/`),
      url(`${origin}/blog`),
      url(`${origin}/shop`),
      ...(posts ?? []).map((p) => url(`${origin}/blog/${encodeURIComponent(p.slug)}`, p.published_at || p.updated_at)),
      ...(products ?? []).map((p) => url(`${origin}/shop/${encodeURIComponent(p.slug)}`, p.updated_at)),
    ].join('\n')
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows}\n</urlset>`
    return c.body(xml, 200, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' })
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
           AND ((? IS NOT NULL AND p.category_id = ?) OR (? != '' AND p.tags LIKE ?))
         ORDER BY p.published_at DESC, p.id DESC LIMIT 3`,
      )
      .bind(post.id, post.category_id ?? null, post.category_id ?? null, firstTag, `%${firstTag}%`)
      .all<Post>()
    const related = relatedRows ?? []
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
          {post.cover ? <img class="article-cover" src={post.cover} alt={post.title} width="1200" height="675" fetchpriority="high" decoding="async" /> : null}
          <div class="prose" dangerouslySetInnerHTML={{ __html: html }} />
        </article>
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
          <p class="empty">商城正在上新，暂时还没有可兑换的商品。可以先<a href="/me">用兑换码攒点积分</a>，等商品上架直接来换。</p>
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
            {user ? (
              <form method="post" action={`/shop/${encodeURIComponent(product.slug)}/buy`} class="buy-form">
                <button class="btn btn-lg" type="submit" disabled={soldOut}>
                  {soldOut ? '暂时售罄' : `用 ${product.price_points} 积分兑换`}
                </button>
                <p class="muted small">
                  当前积分：<strong>{user.points}</strong>
                  {!soldOut && !affordable ? (
                    <>
                      （还差 {product.price_points - user.points} 积分，<a href="/me">去兑换积分</a>）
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
    const { ok, err, invalid } = authNotice((k) => c.req.query(k))
    return c.html(
      <Layout title="注册" settings={settings} user={null} active="register" ok={ok} err={err}>
        <div class="auth-box">
          <h1>注册账号</h1>
          <p class="muted">注册后即可用积分兑换商品。首个注册的用户自动成为管理员。</p>
          <form method="post" action="/register" class="form">
            <input type="hidden" name="next" value={next} />
            <label>
              邮箱
              <input type="email" name="email" required placeholder="you@example.com" autocomplete="email" aria-invalid={invalid.includes('email') ? 'true' : undefined} aria-describedby={err ? 'form-error' : undefined} />
            </label>
            <label>
              昵称（可选）
              <input type="text" name="nickname" maxlength={30} placeholder="怎么称呼你" autocomplete="nickname" />
            </label>
            <label>
              密码（至少 8 位）
              <input type="password" name="password" required minlength={8} autocomplete="new-password" aria-invalid={invalid.includes('password') ? 'true' : undefined} aria-describedby={err ? 'form-error' : undefined} />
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
    const back = `/register?next=${encodeURIComponent(next)}`
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) {
      return c.redirect(withMsg(back, 'err', 'bad_email'))
    }
    if (password.length < 8) return c.redirect(withMsg(back, 'err', 'weak_password'))
    const exists = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first()
    if (exists) return c.redirect(withMsg(back, 'err', 'email_exists'))
    const countRow = await db.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>()
    const role = (countRow?.n ?? 0) === 0 ? 'admin' : 'user'
    const hash = await hashPassword(password)
    const now = nowIso()
    const created = await db
      .prepare('INSERT INTO users (email, password_hash, nickname, role, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(email, hash, nickname || email.split('@')[0], role, now, now)
      .first<{ id: number }>()
    if (!created) return c.redirect(withMsg(back, 'err', 'register_failed'))
    const session = await createSession(db, created.id, c.req.header('user-agent') || '')
    setSessionCookie(c, session.token, 30 * 24 * 3600)
    return c.redirect(next === '/' ? (role === 'admin' ? '/admin' : '/me') : next)
  })

  app.get('/login', async (c) => {
    if (c.get('user')) return c.redirect('/me')
    const settings = await getSettings(c.env.DB)
    const next = safeNext(c.req.query('next'))
    const { ok, err, invalid } = authNotice((k) => c.req.query(k))
    return c.html(
      <Layout title="登录" settings={settings} user={null} active="login" ok={ok} err={err}>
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
            <label class="sr-only" for="redeem-code">兑换码</label>
            <input id="redeem-code" type="text" name="code" placeholder="NZ-XXXX-XXXX-XXXX" required autocomplete="off" autocapitalize="characters" spellcheck={false} enterkeyhint="done" />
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

function PostCard({ post }: { post: Post }) {
  const tags = parseTags(post.tags || '')
  const excerpt = post.excerpt || truncate(plainText(post.content || ''), 90)
  return (
    <a class="post-card" href={`/blog/${encodeURIComponent(post.slug)}`}>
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
