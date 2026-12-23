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
         ORDER BY p.pinned DESC, p.published_at DESC, p.id DESC LIMIT 5`,
      )
      .all<Post>()
    const { results: products } = await db
      .prepare("SELECT * FROM products WHERE status = 'active' ORDER BY sort DESC, id DESC LIMIT 6")
      .all<Product>()
    const { results: cats } = await db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM posts p WHERE p.category_id = c.id AND p.status = 'published') AS post_count
         FROM categories c ORDER BY c.sort DESC, c.id ASC`,
      )
      .all<Category & { post_count: number }>()
    const countOf = async (sql: string) => (await db.prepare(sql).first<{ n: number }>())?.n ?? 0
    const stats = {
      posts: await countOf("SELECT COUNT(*) AS n FROM posts WHERE status = 'published'"),
      products: await countOf("SELECT COUNT(*) AS n FROM products WHERE status = 'active'"),
      orders: await countOf('SELECT COUNT(*) AS n FROM orders'),
    }
    const allPosts = posts ?? []
    const [featured, ...restPosts] = allPosts
    const categories = (cats ?? []).filter((ct) => (ct.post_count || 0) > 0)
    return c.html(
      <Layout settings={settings} user={user} active="home" seo={{ path: '/', description: settings.hero_desc }}>
        <section class="home-hero">
          <div class="hero-copy">
            <span class="eyebrow">{settings.hero_badge || '逆行者AI · 博客 + 积分商城'}</span>
            <h1 class="hero-title">{settings.hero_title}</h1>
            <p class="hero-desc">{settings.hero_desc}</p>
            <div class="hero-actions">
              <a class="btn btn-lg" href="/shop">逛积分商城 <span aria-hidden="true">→</span></a>
              <a class="btn ghost btn-lg" href="/blog">读博客文章</a>
            </div>
            <dl class="hero-stats">
              <div>
                <dt>实战文章</dt>
                <dd>{stats.posts}</dd>
              </div>
              <div>
                <dt>积分好物</dt>
                <dd>{stats.products}</dd>
              </div>
              <div>
                <dt>已兑换</dt>
                <dd>{stats.orders}</dd>
              </div>
            </dl>
          </div>
          <aside class="hero-ticket" aria-label="积分玩法示意">
            <div class="ticket">
              <div class="ticket-head">
                <span class="ticket-kicker">积分兑换券</span>
                <span class="ticket-serial">NO.{String(stats.orders + 1).padStart(4, '0')}</span>
              </div>
              <div class="ticket-body">
                <div class="ticket-words">
                  <span>读文章</span>
                  <span>攒积分</span>
                  <span class="accent">换好物</span>
                </div>
                <div class="ticket-barcode" aria-hidden="true" />
              </div>
              <div class="ticket-perf" aria-hidden="true" />
              <div class="ticket-stub">
                <span>兑换码</span>
                <span>积分到账</span>
                <span>自动发卡</span>
              </div>
            </div>
            <p class="ticket-note muted small">不接支付 · 兑换码充值 · 卡密自动发货</p>
          </aside>
        </section>

        <ol class="flow" aria-label="积分怎么用">
          <li>
            <span class="flow-no">01</span>
            <div>
              <strong>拿兑换码</strong>
              <p class="muted">购买一枚 NZ 开头的兑换码，联系方式见页脚。</p>
            </div>
          </li>
          <li>
            <span class="flow-no">02</span>
            <div>
              <strong>换成积分</strong>
              <p class="muted">登录后在「个人中心」输入兑换码，积分即时到账。</p>
            </div>
          </li>
          <li>
            <span class="flow-no">03</span>
            <div>
              <strong>换走好物</strong>
              <p class="muted">在积分商城兑换，卡密或内容自动发到「我的订单」。</p>
            </div>
          </li>
        </ol>

        <section class="section">
          <div class="section-head">
            <h2>最新文章</h2>
            <a class="more" href="/blog">全部 {stats.posts} 篇 →</a>
          </div>
          {categories.length > 0 ? (
            <nav class="topic-bar" aria-label="文章分类">
              <span class="topic-label">按主题逛</span>
              {categories.map((ct) => (
                <a class="cat-chip" href={`/blog?category=${encodeURIComponent(ct.slug)}`}>
                  {ct.name} <span class="count">{ct.post_count}</span>
                </a>
              ))}
            </nav>
          ) : null}
          {!featured ? (
            <p class="empty">还没有文章。登录管理后台或用 MCP 发布第一篇吧。</p>
          ) : (
            <div class={`editorial ${restPosts.length > 0 ? 'has-side' : 'solo'}`}>
              <FeaturedPost post={featured} />
              {restPosts.length > 0 ? (
                <ul class="post-index">
                  {restPosts.map((p) => (
                    <li>
                      <a href={`/blog/${encodeURIComponent(p.slug)}`}>
                        <span class="post-index-date">{fmtDate(p.published_at || p.created_at)}</span>
                        <span class="post-index-main">
                          <strong>{p.title}</strong>
                          <span class="muted small">{p.category_name || '未分类'}{p.pinned ? ' · 置顶' : ''}</span>
                        </span>
                        <span class="post-index-arrow" aria-hidden="true">→</span>
                      </a>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          )}
        </section>

        <section class="section">
          <div class="section-head">
            <h2>积分好物</h2>
            <a class="more" href="/shop">进入商城 →</a>
          </div>
          {products.length === 0 ? (
            <div class="shop-empty">
              <div>
                <strong>好物正在上架</strong>
                <p class="muted small">商品还没上架。先去博客读两篇，过几天再来逛。</p>
              </div>
              <a class="btn ghost" href="/blog">去读文章 →</a>
            </div>
          ) : (
            <div class="product-grid">
              {products.map((p) => (
                <ProductCard product={p} />
              ))}
            </div>
          )}
        </section>

        <section class="contact-strip">
          <div class="contact-copy">
            <span class="contact-kicker">想要积分？</span>
            <h2>先拿一枚兑换码</h2>
            <p>每枚兑换码对应一笔积分。充值到账后，就能在积分商城兑换好物。</p>
          </div>
          <div class="contact-actions">
            {settings.contact ? <code class="contact-line">{settings.contact}</code> : null}
            {settings.contact ? (
              <button type="button" class="btn ghost copy-btn" data-copy={settings.contact}>复制联系方式</button>
            ) : null}
            <a class="btn" href={user ? '/me' : '/register'}>{user ? '去兑换积分 →' : '注册后兑换 →'}</a>
          </div>
        </section>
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
          <input type="text" name="q" value={q} placeholder="搜文章标题、标签，或商品名称…" aria-label="搜索关键词" autofocus />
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
          {post.cover ? <img class="article-cover" src={post.cover} alt={post.title} /> : null}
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
function FeaturedPost({ post }: { post: Post }) {
  const tags = parseTags(post.tags || '')
  const excerpt = post.excerpt || truncate(plainText(post.content || ''), 110)
  return (
    <a class="featured" href={`/blog/${encodeURIComponent(post.slug)}`}>
      <div class="featured-copy">
        <div class="featured-kicker">
          {post.pinned ? <span class="badge pin">置顶</span> : null}
          {post.category_name ? <span class="card-cat">{post.category_name}</span> : null}
          <span class="muted small">{fmtDate(post.published_at || post.created_at)}</span>
        </div>
        <h3>{post.title}</h3>
        <p>{excerpt}</p>
        <div class="featured-foot">
          <span class="tags">{tags.slice(0, 3).map((t) => `#${t}`).join('  ')}</span>
          <span class="read-more">阅读全文 <span aria-hidden="true">→</span></span>
        </div>
      </div>
      <div class="featured-cover">
        {post.cover ? (
          <img src={post.cover} alt={post.title} />
        ) : (
          <div class="cover-plate" aria-hidden="true">
            <span class="cover-plate-mark">{post.category_name || post.title.slice(0, 2)}</span>
          </div>
        )}
      </div>
    </a>
  )
}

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
