import { Hono } from 'hono'
import type { D1Database } from '@cloudflare/workers-types'
import type { AppEnv, ApiKey, Category, CodeBatch, NavCounts, Post, Product, RedeemCode, User } from '../lib/core'
import {
  DEFAULT_SETTINGS,
  fmtDate,
  fmtDateTime,
  genRedeemCode,
  genSlug,
  getSettings,
  nowIso,
  parseTags,
  randomString,
  safeNext,
  saveSettings,
  sha256Hex,
  slugClean,
  str,
  toInt,
  truncate,
  plainText,
  csvCell,
} from '../lib/core'
import { originOk } from '../lib/auth'
import { AdminLayout, Icon, noticeFrom, withMsg } from '../lib/layout'
import { recomputeCardStock } from '../lib/shop'

/** 侧栏计数徽标：文章总数 / 在售商品 / 未用兑换码 / 订单总数 */
async function navCounts(db: D1Database): Promise<NavCounts> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM posts) AS posts,
         (SELECT COUNT(*) FROM products WHERE status = 'active') AS products,
         (SELECT COUNT(*) FROM redeem_codes WHERE status = 'unused') AS codes,
         (SELECT COUNT(*) FROM orders) AS orders`,
    )
    .first<NavCounts>()
  return {
    posts: row?.posts ?? 0,
    products: row?.products ?? 0,
    codes: row?.codes ?? 0,
    orders: row?.orders ?? 0,
  }
}

/** 北京时间（UTC+8）的日期字符串与星期 */
function beijingToday(): { date: string; weekday: string } {
  const bj = new Date(Date.now() + 8 * 3600 * 1000)
  const date = `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`
  const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][bj.getUTCDay()]
  return { date, weekday }
}

async function uniqueSlug(db: D1Database, table: 'posts' | 'products' | 'categories', desired: string, excludeId?: number): Promise<string> {
  let base = slugClean(desired) || genSlug(table === 'posts' ? 'post' : table === 'products' ? 'product' : 'category')
  let candidate = base
  for (let i = 0; i < 30; i++) {
    const row = excludeId
      ? await db.prepare(`SELECT id FROM ${table} WHERE slug = ? AND id != ?`).bind(candidate, excludeId).first()
      : await db.prepare(`SELECT id FROM ${table} WHERE slug = ?`).bind(candidate).first()
    if (!row) return candidate
    candidate = `${base}-${i + 2}`
  }
  return `${base}-${Date.now().toString(36)}`
}

function safeBack(v: string, fallback: string): string {
  return v.startsWith('/admin/') && !v.startsWith('//') ? v : fallback
}

function endOfDay(dateStr: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null
  const d = new Date(`${dateStr}T23:59:59+08:00`)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export function registerAdmin(app: Hono<AppEnv>): void {
  const guard = async (c: any, next: () => Promise<void>) => {
    const user = c.get('user') as User | null
    if (!user) return c.redirect(`/login?next=${encodeURIComponent(c.req.path)}`)
    if (user.role !== 'admin') return c.text('需要管理员权限', 403)
    try {
      c.set('nav', await navCounts(c.env.DB))
    } catch {
      // 导航计数失败不影响页面本身
    }
    await next()
  }
  app.use('/admin', guard)
  app.use('/admin/*', guard)

  // ---------- Image upload (Cloudflare R2) ----------
  app.post('/admin/upload', async (c) => {
    if (!originOk(c)) return c.json({ ok: false, error: 'Forbidden' }, 403)
    const bucket = c.env.IMAGES
    if (!bucket) {
      return c.json({ ok: false, error: '图片存储未启用：请先在 Cloudflare 控制台启用 R2 并绑定 IMAGES 存储桶' }, 503)
    }
    let form: FormData
    try {
      form = await c.req.formData()
    } catch {
      return c.json({ ok: false, error: '上传数据格式不正确' }, 400)
    }
    const entry = form.get('file')
    const blob = entry && typeof entry !== 'string' && typeof (entry as any).arrayBuffer === 'function' ? (entry as unknown as { size: number; type: string; arrayBuffer: () => Promise<ArrayBuffer> }) : null
    if (!blob) return c.json({ ok: false, error: '请选择图片文件' }, 400)
    if (!blob.size) return c.json({ ok: false, error: '文件为空' }, 400)
    if (blob.size > 5 * 1024 * 1024) return c.json({ ok: false, error: '图片不能超过 5MB' }, 400)
    const MIME_EXT: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/avif': 'avif',
    }
    const mime = (blob.type || '').toLowerCase()
    const ext = MIME_EXT[mime]
    if (!ext) return c.json({ ok: false, error: '只支持 JPG / PNG / WebP / GIF / AVIF 图片' }, 400)
    const d = new Date()
    const yyyy = d.getUTCFullYear()
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
    const key = `img/${yyyy}/${mm}/${randomString('abcdefghijklmnopqrstuvwxyz0123456789', 20)}.${ext}`
    try {
      await bucket.put(key, await blob.arrayBuffer(), {
        httpMetadata: { contentType: mime, cacheControl: 'public, max-age=31536000, immutable' },
      })
    } catch (e) {
      return c.json({ ok: false, error: `上传到 R2 失败：${e instanceof Error ? e.message : String(e)}` }, 500)
    }
    return c.json({ ok: true, url: `/${key}`, key, size: blob.size, type: mime })
  })

  // ---------- Image library (Cloudflare R2) ----------
  app.get('/admin/images', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const bucket = c.env.IMAGES
    const monthRaw = c.req.query('month') || ''
    const month = /^\d{4}-\d{2}$/.test(monthRaw) ? monthRaw : ''
    const cursor = c.req.query('cursor') || ''
    type ImgItem = { key: string; name: string; url: string; size: number; uploaded: string }
    let items: ImgItem[] = []
    let cursorNext = ''
    let months: Array<{ key: string; count: number }> = []
    let totalCount = 0
    let totalSize = 0
    let truncatedAll = false
    if (bucket) {
      const all = await bucket.list({ prefix: 'img/', limit: 1000 })
      truncatedAll = !!all.truncated
      const monthCount = new Map<string, number>()
      for (const o of all.objects ?? []) {
        totalCount++
        totalSize += Number(o.size || 0)
        const m = o.key.split('/').slice(1, 3).join('-')
        if (/^\d{4}-\d{2}$/.test(m)) monthCount.set(m, (monthCount.get(m) || 0) + 1)
      }
      months = [...monthCount.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.key.localeCompare(a.key))
      const prefix = month ? `img/${month.replace('-', '/')}/` : 'img/'
      const page = await bucket.list({ prefix, limit: 60, cursor: cursor || undefined })
      cursorNext = page.truncated ? page.cursor || '' : ''
      items = (page.objects ?? []).map((o) => ({
        key: o.key,
        name: o.key.split('/').pop() || o.key,
        url: `/${o.key}`,
        size: Number(o.size || 0),
        uploaded: o.uploaded instanceof Date ? o.uploaded.toISOString() : String(o.uploaded || ''),
      }))
    }
    return c.html(
      <ImagesPage
        settings={settings}
        user={c.get('user')}
        items={items}
        months={months}
        month={month}
        cursor={cursor}
        cursorNext={cursorNext}
        totalCount={totalCount}
        totalSize={totalSize}
        truncatedAll={truncatedAll}
        bucketReady={!!bucket}
        counts={c.get('nav')}
        ok={ok}
        err={err}
      />,
    )
  })

  app.post('/admin/images/delete', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const bucket = c.env.IMAGES
    const form = await c.req.parseBody()
    const key = str(form.key)
    const back = str(form.back)
    const safeBack = back.startsWith('/admin/images') && !back.startsWith('//') ? back : '/admin/images'
    if (!bucket) return c.redirect(withMsg(safeBack, 'err', '图片存储未启用'))
    if (!/^img\/[A-Za-z0-9/_.-]+$/.test(key) || key.includes('..')) return c.redirect(withMsg(safeBack, 'err', '图片路径不合法'))
    await bucket.delete(key)
    return c.redirect(withMsg(safeBack, 'ok', '图片已删除'))
  })

  // ---------- Dashboard ----------
  app.get('/admin', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const weekAgo = new Date(Date.now() - 7 * 86400 * 1000).toISOString()
    const bj = new Date(Date.now() + 8 * 3600 * 1000)
    const todayStart = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - 8 * 3600 * 1000).toISOString()
    const s =
      (await db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM posts WHERE status = 'published') AS posts,
             (SELECT COUNT(*) FROM posts WHERE status = 'draft') AS drafts,
             (SELECT COUNT(*) FROM posts WHERE status = 'published' AND published_at >= ?) AS posts_week,
             (SELECT COUNT(*) FROM products WHERE status = 'active') AS products,
             (SELECT COUNT(*) FROM products WHERE status = 'active' AND delivery_type = 'card') AS products_card,
             (SELECT COUNT(*) FROM products WHERE status = 'active' AND delivery_type = 'text') AS products_text,
             (SELECT COUNT(*) FROM products WHERE status = 'active' AND stock = 0) AS soldout,
             (SELECT COUNT(*) FROM product_cards WHERE status = 'available') AS cards,
             (SELECT COUNT(*) FROM product_cards WHERE status = 'sold') AS cards_sold,
             (SELECT COUNT(*) FROM product_cards WHERE status = 'disabled') AS cards_off,
             (SELECT COUNT(*) FROM redeem_codes WHERE status = 'unused') AS codes,
             (SELECT COUNT(*) FROM code_batches) AS batches,
             (SELECT COUNT(*) FROM orders) AS orders,
             (SELECT COUNT(*) FROM orders WHERE created_at >= ?) AS orders_today,
             (SELECT COUNT(*) FROM orders WHERE status != 'delivered') AS pending_orders,
             (SELECT COUNT(*) FROM users) AS users,
             (SELECT COUNT(*) FROM users WHERE created_at >= ?) AS users_week`,
        )
        .bind(weekAgo, todayStart, weekAgo)
        .first<Record<string, number>>()) ?? {}
    const n = (k: string) => Number(s[k] ?? 0)
    const { results: recentOrders } = await db
      .prepare('SELECT o.*, u.email FROM orders o LEFT JOIN users u ON u.id = o.user_id ORDER BY o.id DESC LIMIT 8')
      .all<any>()
    const today = beijingToday()
    return c.html(
      <AdminLayout title="概览" settings={settings} user={c.get('user')} tab="dashboard" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head row-between">
          <div>
            <h1>概览</h1>
            <p>站点今天的运行情况，一眼看完。</p>
          </div>
          <span class="date">{today.date} · {today.weekday}</span>
        </div>

        <section class="adm-stats" aria-label="核心数据">
          <div class="adm-stat">
            <div class="s-top"><Icon name="posts" class="ic ic-sm" />已发布文章</div>
            <b>{n('posts')}</b>
            <small>草稿 {n('drafts')} 篇 · <em>本周 +{n('posts_week')}</em></small>
          </div>
          <div class="adm-stat">
            <div class="s-top"><Icon name="products" class="ic ic-sm" />在售商品</div>
            <b>{n('products')}</b>
            <small>{n('products_card')} 个卡密类 · {n('products_text')} 个内容类</small>
          </div>
          <div class="adm-stat">
            <div class="s-top"><Icon name="cards" class="ic ic-sm" />可用卡密</div>
            <b>{n('cards')}</b>
            <small>已售 {n('cards_sold')} · 停用 {n('cards_off')}</small>
          </div>
          <div class="adm-stat">
            <div class="s-top"><Icon name="codes" class="ic ic-sm" />未用兑换码</div>
            <b>{n('codes')}</b>
            <small>{n('batches')} 个批次</small>
          </div>
          <div class="adm-stat">
            <div class="s-top"><Icon name="orders" class="ic ic-sm" />订单总数</div>
            <b>{n('orders')}</b>
            <small><em>今日 +{n('orders_today')}</em></small>
          </div>
          <div class="adm-stat">
            <div class="s-top"><Icon name="users" class="ic ic-sm" />注册用户</div>
            <b>{n('users')}</b>
            <small><em>本周 +{n('users_week')}</em></small>
          </div>
        </section>

        <div class="adm-cols">
          <section class="adm-card">
            <div class="adm-card-head">
              <h2>最近订单</h2>
              <a href="/admin/orders">全部订单 →</a>
            </div>
            {recentOrders.length === 0 ? (
              <p class="empty adm-empty">还没有订单。</p>
            ) : (
              <div class="table-wrap">
                <table class="table">
                  <thead><tr><th>时间</th><th>订单号</th><th>用户</th><th>商品</th><th>积分</th><th>状态</th></tr></thead>
                  <tbody>
                    {recentOrders.map((o: any) => (
                      <tr>
                        <td>{fmtDateTime(o.created_at)}</td>
                        <td><code>{o.order_no}</code></td>
                        <td>{o.email || `#${o.user_id}`}</td>
                        <td>{o.product_title}</td>
                        <td>{o.points_cost}</td>
                        <td>
                          <span class={`badge ${o.status === 'delivered' ? 'ok' : ''}`}>{o.status === 'delivered' ? '已发货' : '处理中'}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div class="adm-side-col">
            <section class="adm-card">
              <div class="adm-card-head"><h2>快捷操作</h2></div>
              <div class="adm-quick">
                <a href="/admin/posts/new"><Icon name="plus" class="ic ic-sm" /><span>写文章<small>新建博客</small></span></a>
                <a href="/admin/products/new"><Icon name="products" class="ic ic-sm" /><span>上架商品<small>卡密 / 内容</small></span></a>
                <a href="/admin/codes"><Icon name="codes" class="ic ic-sm" /><span>生成兑换码<small>按批次导出</small></span></a>
                <a href="/admin/images"><Icon name="images" class="ic ic-sm" /><span>上传图片<small>进图片库</small></span></a>
              </div>
            </section>
            <section class="adm-card">
              <div class="adm-card-head"><h2>待处理</h2></div>
              <ul class="adm-todo">
                <li><a href="/admin/orders">待处理订单</a><b class={n('pending_orders') === 0 ? 'zero' : ''}>{n('pending_orders')}</b></li>
                <li><a href="/admin/products?status=soldout">库存不足商品</a><b class={n('soldout') === 0 ? 'zero' : ''}>{n('soldout')}</b></li>
                <li><a href="/admin/posts?status=draft">草稿未发布</a><b class={n('drafts') === 0 ? 'zero' : ''}>{n('drafts')} 篇</b></li>
                <li><a href="/admin/codes">未使用兑换码</a><b class={n('codes') === 0 ? 'zero' : ''}>{n('codes')}</b></li>
              </ul>
            </section>
          </div>
        </div>
      </AdminLayout>,
    )
  })

  // ---------- Posts ----------
  app.get('/admin/posts', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const statusFilter = c.req.query('status') === 'published' || c.req.query('status') === 'draft' ? (c.req.query('status') as string) : ''
    const q = (c.req.query('q') || '').trim()
    const { results: cats } = await db.prepare('SELECT * FROM categories ORDER BY sort DESC, id ASC').all<Category>()
    const categoryList = cats ?? []
    const catSlug = (c.req.query('category') || '').trim()
    const activeCat = catSlug ? categoryList.find((x) => x.slug === catSlug) || null : null
    const where: string[] = ['1 = 1']
    const binds: Array<string | number> = []
    if (statusFilter) { where.push('p.status = ?'); binds.push(statusFilter) }
    if (activeCat) { where.push('p.category_id = ?'); binds.push(activeCat.id) }
    if (q) { where.push('(p.title LIKE ? OR p.slug LIKE ? OR p.tags LIKE ? OR c.name LIKE ?)'); binds.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`) }
    const { results: posts } = await db
      .prepare(
        `SELECT p.*, c.name AS category_name, c.slug AS category_slug
         FROM posts p LEFT JOIN categories c ON c.id = p.category_id
         WHERE ${where.join(' AND ')}
         ORDER BY p.pinned DESC, p.id DESC LIMIT 200`,
      )
      .bind(...binds)
      .all<Post>()
    const counts = { all: 0, published: 0, draft: 0 }
    const { results: countRows } = await db.prepare('SELECT status, COUNT(*) AS n FROM posts GROUP BY status').all<{ status: string; n: number }>()
    for (const r of countRows ?? []) {
      counts.all += r.n
      if (r.status === 'published') counts.published = r.n
      if (r.status === 'draft') counts.draft = r.n
    }
    const tabHref = (st: string) => {
      const params = new URLSearchParams()
      if (st) params.set('status', st)
      if (catSlug) params.set('category', catSlug)
      if (q) params.set('q', q)
      const qs = params.toString()
      return `/admin/posts${qs ? `?${qs}` : ''}`
    }
    const here = new URLSearchParams()
    if (statusFilter) here.set('status', statusFilter)
    if (catSlug) here.set('category', catSlug)
    if (q) here.set('q', q)
    const back = `/admin/posts${here.toString() ? `?${here.toString()}` : ''}`
    return c.html(
      <AdminLayout title="文章管理" settings={settings} user={c.get('user')} tab="posts" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head row-between">
          <div>
            <h1>文章管理</h1>
            <p>共 {counts.all} 篇 · 已发布 {counts.published} · 草稿 {counts.draft}。置顶文章会排在首页和博客列表最前。</p>
          </div>
          <a class="btn" href="/admin/posts/new"><Icon name="plus" class="ic ic-sm" />写文章</a>
        </div>
        <div class="toolbar">
          <div class="tabs">
            <a class={`tab ${!statusFilter ? 'active' : ''}`} href={tabHref('')}>全部 <span class="count">{counts.all}</span></a>
            <a class={`tab ${statusFilter === 'published' ? 'active' : ''}`} href={tabHref('published')}>已发布 <span class="count">{counts.published}</span></a>
            <a class={`tab ${statusFilter === 'draft' ? 'active' : ''}`} href={tabHref('draft')}>草稿 <span class="count">{counts.draft}</span></a>
          </div>
          <form method="get" action="/admin/posts" class="search-form" role="search">
            {statusFilter ? <input type="hidden" name="status" value={statusFilter} /> : null}
            <select name="category" aria-label="按分类筛选">
              <option value="">全部分类</option>
              {categoryList.map((ct) => (
                <option value={ct.slug} selected={ct.slug === catSlug}>{ct.name}</option>
              ))}
            </select>
            <input type="search" name="q" value={q} placeholder="搜索标题 / slug / 标签 / 分类…" aria-label="搜索文章" autocomplete="off" enterkeyhint="search" />
            <button class="btn btn-sm ghost" type="submit">筛选</button>
          </form>
        </div>
        {activeCat ? (
          <p class="muted small">
            当前分类：<strong>{activeCat.name}</strong> · <a href={`/admin/posts${statusFilter ? `?status=${statusFilter}` : ''}`}>清除分类筛选</a>
          </p>
        ) : null}
        {posts.length === 0 ? <p class="empty">{q || statusFilter || activeCat ? '没有符合条件的文章。' : '还没有文章。'}</p> : (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>标题</th><th>分类</th><th>状态</th><th>标签</th><th>阅读</th><th>发布时间</th><th>操作</th></tr></thead>
              <tbody>
                {posts.map((p) => (
                  <tr>
                    <td>
                      {p.pinned ? <span class="badge ok">置顶</span> : null}{' '}
                      <a href={`/blog/${encodeURIComponent(p.slug)}`} target="_blank">{p.title}</a>
                      <div class="muted small">/{p.slug}</div>
                    </td>
                    <td>{p.category_name ? <a class="tag" href={`/admin/posts?category=${encodeURIComponent(p.category_slug || '')}`}>{p.category_name}</a> : <span class="muted">未分类</span>}</td>
                    <td><span class={`badge ${p.status === 'published' ? 'ok' : ''}`}>{p.status === 'published' ? '已发布' : '草稿'}</span></td>
                    <td>{p.tags}</td>
                    <td>{p.views}</td>
                    <td>{fmtDate(p.published_at || p.created_at)}</td>
                    <td class="actions">
                      <a class="btn btn-sm ghost" href={`/admin/posts/${p.id}/edit`}>编辑</a>
                      <form method="post" action={`/admin/posts/${p.id}/pin`} class="inline-form">
                        <input type="hidden" name="back" value={back} />
                        <button class="btn btn-sm ghost" type="submit">{p.pinned ? '取消置顶' : '置顶'}</button>
                      </form>
                      <form method="post" action={`/admin/posts/${p.id}/status`} class="inline-form">
                        <input type="hidden" name="back" value={back} />
                        <input type="hidden" name="status" value={p.status === 'published' ? 'draft' : 'published'} />
                        <button class="btn btn-sm ghost" type="submit">{p.status === 'published' ? '转草稿' : '发布'}</button>
                      </form>
                      <form method="post" action={`/admin/posts/${p.id}/delete`} class="inline-form" data-confirm="确定删除这篇文章？删除后不可恢复。">
                        <input type="hidden" name="back" value={back} />
                        <button class="btn btn-sm danger" type="submit">删除</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AdminLayout>,
    )
  })

  app.get('/admin/posts/new', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: cats } = await db.prepare('SELECT * FROM categories ORDER BY sort DESC, id ASC').all<Category>()
    return c.html(<PostFormPage settings={settings} user={c.get('user')} post={null} categories={cats ?? []} counts={c.get('nav')} ok={ok} err={err} />)
  })

  app.get('/admin/posts/:id/edit', async (c) => {
    const db = c.env.DB
    const post = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(toInt(c.req.param('id'))).first<Post>()
    if (!post) return c.notFound()
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: cats } = await db.prepare('SELECT * FROM categories ORDER BY sort DESC, id ASC').all<Category>()
    return c.html(<PostFormPage settings={settings} user={c.get('user')} post={post} categories={cats ?? []} counts={c.get('nav')} ok={ok} err={err} />)
  })

  app.post('/admin/posts/save', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const id = toInt(form.id)
    const title = str(form.title).trim()
    const content = str(form.content)
    if (!title) return c.redirect(withMsg(id ? `/admin/posts/${id}/edit` : '/admin/posts/new', 'err', '标题不能为空'))
    const status = str(form.status) === 'published' ? 'published' : 'draft'
    const tags = parseTags(str(form.tags)).join(',')
    const excerpt = str(form.excerpt).trim() || truncate(plainText(content), 120)
    const cover = str(form.cover).trim()
    const pinned = str(form.pinned) === '1' ? 1 : 0
    const catRaw = toInt(form.category_id)
    const catRow = catRaw > 0 ? await db.prepare('SELECT id FROM categories WHERE id = ?').bind(catRaw).first<{ id: number }>() : null
    const categoryId = catRow ? catRow.id : null
    const now = nowIso()
    const slugInput = str(form.slug).trim() || title
    if (id) {
      const existing = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(id).first<Post>()
      if (!existing) return c.notFound()
      const slug = await uniqueSlug(db, 'posts', slugInput || existing.slug, id)
      const publishedAt = status === 'published' ? existing.published_at || now : existing.published_at
      await db
        .prepare('UPDATE posts SET title = ?, slug = ?, excerpt = ?, content = ?, cover = ?, tags = ?, status = ?, pinned = ?, category_id = ?, published_at = ?, updated_at = ? WHERE id = ?')
        .bind(title, slug, excerpt, content, cover, tags, status, pinned, categoryId, publishedAt, now, id)
        .run()
      return c.redirect(withMsg('/admin/posts', 'ok', '文章已更新'))
    }
    const slug = await uniqueSlug(db, 'posts', slugInput || genSlug('post'))
    await db
      .prepare('INSERT INTO posts (slug, title, excerpt, content, cover, tags, status, pinned, category_id, published_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(slug, title, excerpt, content, cover, tags, status, pinned, categoryId, status === 'published' ? now : null, now, now)
      .run()
    return c.redirect(withMsg('/admin/posts', 'ok', '文章已创建'))
  })

  app.post('/admin/posts/:id/delete', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const form = await c.req.parseBody()
    await c.env.DB.prepare('DELETE FROM posts WHERE id = ?').bind(toInt(c.req.param('id'))).run()
    return c.redirect(withMsg(safeBack(str(form.back), '/admin/posts'), 'ok', '文章已删除'))
  })

  app.post('/admin/posts/:id/pin', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const form = await c.req.parseBody()
    const post = await db.prepare('SELECT id, pinned FROM posts WHERE id = ?').bind(id).first<{ id: number; pinned: number }>()
    if (!post) return c.notFound()
    const next = post.pinned ? 0 : 1
    await db.prepare('UPDATE posts SET pinned = ?, updated_at = ? WHERE id = ?').bind(next, nowIso(), id).run()
    return c.redirect(withMsg(safeBack(str(form.back), '/admin/posts'), 'ok', next ? '文章已置顶' : '已取消置顶'))
  })

  app.post('/admin/posts/:id/status', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const form = await c.req.parseBody()
    const post = await db.prepare('SELECT id, status, published_at FROM posts WHERE id = ?').bind(id).first<Post>()
    if (!post) return c.notFound()
    const next = str(form.status) === 'published' ? 'published' : 'draft'
    const now = nowIso()
    const publishedAt = next === 'published' ? post.published_at || now : post.published_at
    await db.prepare('UPDATE posts SET status = ?, published_at = ?, updated_at = ? WHERE id = ?').bind(next, publishedAt, now, id).run()
    return c.redirect(withMsg(safeBack(str(form.back), '/admin/posts'), 'ok', next === 'published' ? '文章已发布' : '文章已转为草稿'))
  })

  // ---------- Categories ----------
  app.get('/admin/categories', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: cats } = await db
      .prepare(
        `SELECT c.*,
           (SELECT COUNT(*) FROM posts p WHERE p.category_id = c.id) AS total,
           (SELECT COUNT(*) FROM posts p WHERE p.category_id = c.id AND p.status = 'published') AS published
         FROM categories c ORDER BY c.sort DESC, c.id ASC`,
      )
      .all<Category & { total: number; published: number }>()
    return c.html(
      <AdminLayout title="分类管理" settings={settings} user={c.get('user')} tab="categories" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head row-between">
          <div>
            <h1>分类管理</h1>
            <p>给文章归类，前台博客页会显示分类筛选。删除分类不会删除文章，只会让文章变为「未分类」。</p>
          </div>
          <a class="btn" href="/admin/categories/new"><Icon name="plus" class="ic ic-sm" />新建分类</a>
        </div>
        {cats.length === 0 ? <p class="empty">还没有分类。新建一个，例如「AI 实战」「工具折腾」「思考随笔」。</p> : (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>分类名称</th><th>别名</th><th>描述</th><th>排序</th><th>文章数</th><th>操作</th></tr></thead>
              <tbody>
                {cats.map((ct) => (
                  <tr>
                    <td><strong>{ct.name}</strong></td>
                    <td><code>{ct.slug}</code></td>
                    <td>{ct.description || <span class="muted">—</span>}</td>
                    <td>{ct.sort}</td>
                    <td>{ct.published} 已发布 / {ct.total} 篇</td>
                    <td class="actions">
                      <a class="btn btn-sm ghost" href={`/admin/categories/${ct.id}/edit`}>编辑</a>
                      <a class="btn btn-sm ghost" href={`/blog?category=${encodeURIComponent(ct.slug)}`} target="_blank">前台</a>
                      <form method="post" action={`/admin/categories/${ct.id}/delete`} class="inline-form" data-confirm="确定删除该分类？该分类下的文章会变为未分类，文章本身不会删除。">
                        <button class="btn btn-sm danger" type="submit">删除</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AdminLayout>,
    )
  })

  app.get('/admin/categories/new', async (c) => {
    const settings = await getSettings(c.env.DB)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    return c.html(<CategoryFormPage settings={settings} user={c.get('user')} category={null} counts={c.get('nav')} ok={ok} err={err} />)
  })

  app.get('/admin/categories/:id/edit', async (c) => {
    const db = c.env.DB
    const category = await db.prepare('SELECT * FROM categories WHERE id = ?').bind(toInt(c.req.param('id'))).first<Category>()
    if (!category) return c.notFound()
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    return c.html(<CategoryFormPage settings={settings} user={c.get('user')} category={category} counts={c.get('nav')} ok={ok} err={err} />)
  })

  app.post('/admin/categories/save', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const id = toInt(form.id)
    const name = str(form.name).trim().slice(0, 40)
    if (!name) return c.redirect(withMsg(id ? `/admin/categories/${id}/edit` : '/admin/categories/new', 'err', '分类名称不能为空'))
    const slugInput = str(form.slug).trim() || name
    const description = str(form.description).trim().slice(0, 200)
    const sort = toInt(form.sort, 0)
    const now = nowIso()
    if (id) {
      const existing = await db.prepare('SELECT * FROM categories WHERE id = ?').bind(id).first<Category>()
      if (!existing) return c.notFound()
      const slug = await uniqueSlug(db, 'categories', slugInput || existing.slug, id)
      await db
        .prepare('UPDATE categories SET name = ?, slug = ?, description = ?, sort = ?, updated_at = ? WHERE id = ?')
        .bind(name, slug, description, sort, now, id)
        .run()
      return c.redirect(withMsg('/admin/categories', 'ok', '分类已更新'))
    }
    const slug = await uniqueSlug(db, 'categories', slugInput || genSlug('category'))
    await db
      .prepare('INSERT INTO categories (name, slug, description, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(name, slug, description, sort, now, now)
      .run()
    return c.redirect(withMsg('/admin/categories', 'ok', '分类已创建'))
  })

  app.post('/admin/categories/:id/delete', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const category = await db.prepare('SELECT id FROM categories WHERE id = ?').bind(id).first<{ id: number }>()
    if (!category) return c.notFound()
    await db.batch([
      db.prepare('UPDATE posts SET category_id = NULL, updated_at = ? WHERE category_id = ?').bind(nowIso(), id),
      db.prepare('DELETE FROM categories WHERE id = ?').bind(id),
    ])
    return c.redirect(withMsg('/admin/categories', 'ok', '分类已删除，原文章已转为未分类'))
  })

  // ---------- Products ----------
  app.get('/admin/products', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const rawStatus = c.req.query('status') || ''
    const statusFilter = ['active', 'hidden', 'soldout'].includes(rawStatus) ? rawStatus : ''
    const q = (c.req.query('q') || '').trim()
    const where: string[] = ['1 = 1']
    const binds: string[] = []
    if (statusFilter === 'active') where.push("status = 'active'")
    else if (statusFilter === 'hidden') where.push("status = 'hidden'")
    else if (statusFilter === 'soldout') where.push("status = 'active' AND stock = 0")
    if (q) { where.push('(title LIKE ? OR slug LIKE ? OR summary LIKE ?)'); binds.push(`%${q}%`, `%${q}%`, `%${q}%`) }
    const { results: products } = await db
      .prepare(`SELECT * FROM products WHERE ${where.join(' AND ')} ORDER BY status = 'hidden', sort DESC, id DESC LIMIT 200`)
      .bind(...binds)
      .all<Product>()
    const cnt = await db
      .prepare(
        "SELECT SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN status = 'hidden' THEN 1 ELSE 0 END) AS hidden, SUM(CASE WHEN status = 'active' AND stock = 0 THEN 1 ELSE 0 END) AS soldout, COUNT(*) AS total FROM products",
      )
      .first<{ active: number | null; hidden: number | null; soldout: number | null; total: number }>()
    const counts = { all: cnt?.total ?? 0, active: cnt?.active ?? 0, hidden: cnt?.hidden ?? 0, soldout: cnt?.soldout ?? 0 }
    const tabHref = (st: string) => {
      const params = new URLSearchParams()
      if (st) params.set('status', st)
      if (q) params.set('q', q)
      const qs = params.toString()
      return `/admin/products${qs ? `?${qs}` : ''}`
    }
    const here = new URLSearchParams()
    if (statusFilter) here.set('status', statusFilter)
    if (q) here.set('q', q)
    const back = `/admin/products${here.toString() ? `?${here.toString()}` : ''}`
    return c.html(
      <AdminLayout title="商品管理" settings={settings} user={c.get('user')} tab="products" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head row-between">
          <div><h1>商品管理</h1><p>共 {counts.all} 个商品 · 在售 {counts.active} · 已售罄 {counts.soldout} · 下架 {counts.hidden}。卡密类商品库存由可用卡密数量自动计算。</p></div>
          <a class="btn" href="/admin/products/new"><Icon name="plus" class="ic ic-sm" />新建商品</a>
        </div>
        <div class="toolbar">
          <div class="tabs">
            <a class={`tab ${!statusFilter ? 'active' : ''}`} href={tabHref('')}>全部 <span class="count">{counts.all}</span></a>
            <a class={`tab ${statusFilter === 'active' ? 'active' : ''}`} href={tabHref('active')}>在售 <span class="count">{counts.active}</span></a>
            <a class={`tab ${statusFilter === 'soldout' ? 'active' : ''}`} href={tabHref('soldout')}>已售罄 <span class="count">{counts.soldout}</span></a>
            <a class={`tab ${statusFilter === 'hidden' ? 'active' : ''}`} href={tabHref('hidden')}>下架 <span class="count">{counts.hidden}</span></a>
          </div>
          <form method="get" action="/admin/products" class="search-form" role="search">
            {statusFilter ? <input type="hidden" name="status" value={statusFilter} /> : null}
            <input type="search" name="q" value={q} placeholder="搜索商品名称 / slug…" aria-label="搜索商品" autocomplete="off" enterkeyhint="search" />
            <button class="btn btn-sm ghost" type="submit">搜索</button>
          </form>
        </div>
        {products.length === 0 ? <p class="empty">{q || statusFilter ? '没有符合条件的商品。' : '还没有商品。'}</p> : (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>商品</th><th>积分</th><th>交付</th><th>库存</th><th>状态</th><th>操作</th></tr></thead>
              <tbody>
                {products.map((p) => (
                  <tr>
                    <td><a href={`/shop/${encodeURIComponent(p.slug)}`} target="_blank">{p.title}</a><div class="muted small">/{p.slug}</div></td>
                    <td>{p.price_points}</td>
                    <td>{p.delivery_type === 'card' ? '卡密' : '固定内容'}</td>
                    <td>{p.delivery_type === 'card' ? `${p.stock} 张` : p.stock === -1 ? '不限' : p.stock}</td>
                    <td><span class={`badge ${p.status === 'active' ? (p.stock === 0 ? 'bad' : 'ok') : ''}`}>{p.status === 'active' ? (p.stock === 0 ? '已售罄' : '在售') : '下架'}</span></td>
                    <td class="actions">
                      <a class="btn btn-sm ghost" href={`/admin/products/${p.id}/edit`}>编辑</a>
                      {p.delivery_type === 'card' ? <a class="btn btn-sm ghost" href={`/admin/products/${p.id}/cards`}>卡密</a> : null}
                      <form method="post" action={`/admin/products/${p.id}/status`} class="inline-form">
                        <input type="hidden" name="back" value={back} />
                        <input type="hidden" name="status" value={p.status === 'active' ? 'hidden' : 'active'} />
                        <button class="btn btn-sm ghost" type="submit">{p.status === 'active' ? '下架' : '上架'}</button>
                      </form>
                      <form method="post" action={`/admin/products/${p.id}/delete`} class="inline-form" data-confirm="确定删除该商品及其全部卡密？删除后不可恢复。">
                        <button class="btn btn-sm danger" type="submit">删除</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AdminLayout>,
    )
  })

  app.get('/admin/products/new', async (c) => {
    const settings = await getSettings(c.env.DB)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    return c.html(<ProductFormPage settings={settings} user={c.get('user')} product={null} counts={c.get('nav')} ok={ok} err={err} />)
  })

  app.get('/admin/products/:id/edit', async (c) => {
    const db = c.env.DB
    const product = await db.prepare('SELECT * FROM products WHERE id = ?').bind(toInt(c.req.param('id'))).first<Product>()
    if (!product) return c.notFound()
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    return c.html(<ProductFormPage settings={settings} user={c.get('user')} product={product} counts={c.get('nav')} ok={ok} err={err} />)
  })

  app.post('/admin/products/save', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const id = toInt(form.id)
    const title = str(form.title).trim()
    if (!title) return c.redirect(withMsg(id ? `/admin/products/${id}/edit` : '/admin/products/new', 'err', '商品名称不能为空'))
    const deliveryType = str(form.delivery_type) === 'text' ? 'text' : 'card'
    const price = Math.max(0, toInt(form.price_points))
    const status = str(form.status) === 'hidden' ? 'hidden' : 'active'
    const summary = str(form.summary).trim()
    const description = str(form.description)
    const cover = str(form.cover).trim()
    const deliveryText = str(form.delivery_text)
    const sort = toInt(form.sort)
    const stockInput = toInt(form.stock, -1)
    const now = nowIso()
    const slugInput = str(form.slug).trim() || title
    if (id) {
      const existing = await db.prepare('SELECT * FROM products WHERE id = ?').bind(id).first<Product>()
      if (!existing) return c.notFound()
      const slug = await uniqueSlug(db, 'products', slugInput || existing.slug, id)
      await db
        .prepare('UPDATE products SET title = ?, slug = ?, summary = ?, description = ?, cover = ?, price_points = ?, delivery_type = ?, delivery_text = ?, stock = ?, status = ?, sort = ?, updated_at = ? WHERE id = ?')
        .bind(title, slug, summary, description, cover, price, deliveryType, deliveryText, stockInput, status, sort, now, id)
        .run()
      await recomputeCardStock(db, id)
      return c.redirect(withMsg('/admin/products', 'ok', '商品已更新'))
    }
    const slug = await uniqueSlug(db, 'products', slugInput || genSlug('product'))
    await db
      .prepare('INSERT INTO products (slug, title, summary, description, cover, price_points, stock, delivery_type, delivery_text, status, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(slug, title, summary, description, cover, price, stockInput, deliveryType, deliveryText, status, sort, now, now)
      .run()
    return c.redirect(withMsg('/admin/products', 'ok', '商品已创建，可继续添加卡密'))
  })

  app.post('/admin/products/:id/status', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const form = await c.req.parseBody()
    const product = await db.prepare('SELECT id FROM products WHERE id = ?').bind(id).first<{ id: number }>()
    if (!product) return c.notFound()
    const next = str(form.status) === 'hidden' ? 'hidden' : 'active'
    await db.prepare('UPDATE products SET status = ?, updated_at = ? WHERE id = ?').bind(next, nowIso(), id).run()
    return c.redirect(withMsg(safeBack(str(form.back), '/admin/products'), 'ok', next === 'active' ? '商品已上架' : '商品已下架'))
  })

  app.post('/admin/products/:id/delete', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    await db.batch([
      db.prepare('DELETE FROM product_cards WHERE product_id = ?').bind(id),
      db.prepare('DELETE FROM products WHERE id = ?').bind(id),
    ])
    return c.redirect(withMsg('/admin/products', 'ok', '商品已删除'))
  })

  app.get('/admin/products/:id/cards', async (c) => {
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const product = await db.prepare('SELECT * FROM products WHERE id = ?').bind(id).first<Product>()
    if (!product) return c.notFound()
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: cards } = await db
      .prepare("SELECT * FROM product_cards WHERE product_id = ? ORDER BY CASE status WHEN 'available' THEN 0 WHEN 'sold' THEN 1 ELSE 2 END, id DESC LIMIT 300")
      .bind(id)
      .all<{ id: number; content: string; status: string; order_id: number | null; sold_at: string | null; created_at: string }>()
    const cardCnt = await db
      .prepare("SELECT SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) AS available, SUM(CASE WHEN status = 'sold' THEN 1 ELSE 0 END) AS sold, SUM(CASE WHEN status = 'disabled' THEN 1 ELSE 0 END) AS disabled FROM product_cards WHERE product_id = ?")
      .bind(id)
      .first<{ available: number | null; sold: number | null; disabled: number | null }>()
    return c.html(
      <AdminLayout title={`卡密 · ${product.title}`} settings={settings} user={c.get('user')} tab="products" ok={ok} err={err} counts={c.get('nav')}>
        <a class="back" href="/admin/products">← 返回商品管理</a>
        <div class="page-head row-between">
          <div>
            <h1>卡密库存：{product.title}</h1>
            <p>每行一条卡密/账号，批量导入后用户兑换自动发放。可用 {cardCnt?.available ?? 0} 张 · 已售 {cardCnt?.sold ?? 0} 张 · 停用 {cardCnt?.disabled ?? 0} 张。</p>
          </div>
          <a class="btn ghost" href={`/admin/products/${id}/cards/export.csv`}>导出全部卡密 CSV</a>
        </div>
        <section class="section card">
          <h2>批量导入卡密</h2>
          <form method="post" action={`/admin/products/${id}/cards`} class="form">
            <label>卡密内容（每行一条）
              <textarea name="cards" rows={8} placeholder="账号----密码&#10;XXXX-XXXX-XXXX-XXXX" autocomplete="off" spellcheck={false} required />
            </label>
            <button class="btn" type="submit">导入</button>
          </form>
        </section>
        <section class="section">
          <h2>卡密列表（最近 300 条）</h2>
          {cards.length === 0 ? <p class="empty">还没有卡密。</p> : (
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>ID</th><th>内容</th><th>状态</th><th>售出时间</th><th>操作</th></tr></thead>
                <tbody>
                  {cards.map((cd) => (
                    <tr>
                      <td>{cd.id}</td>
                      <td><code>{cd.content}</code></td>
                      <td><span class={`badge ${cd.status === 'available' ? 'ok' : cd.status === 'sold' ? '' : 'bad'}`}>{cd.status === 'available' ? '可用' : cd.status === 'sold' ? '已售' : '停用'}</span></td>
                      <td>{fmtDateTime(cd.sold_at)}</td>
                      <td>{cd.status === 'available' ? (
                        <form method="post" action={`/admin/cards/${cd.id}/delete`} class="inline-form" data-confirm="确定删除这张卡密？">
                          <button class="btn btn-sm danger" type="submit">删除</button>
                        </form>
                      ) : null}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </AdminLayout>,
    )
  })

  app.post('/admin/products/:id/cards', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const product = await db.prepare('SELECT * FROM products WHERE id = ?').bind(id).first<Product>()
    if (!product) return c.notFound()
    const form = await c.req.parseBody()
    const lines = Array.from(new Set(str(form.cards).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)))
    if (lines.length === 0) return c.redirect(withMsg(`/admin/products/${id}/cards`, 'err', '没有可导入的卡密'))
    if (lines.length > 1000) return c.redirect(withMsg(`/admin/products/${id}/cards`, 'err', '单次最多导入 1000 条'))
    const { results: existing } = await db.prepare('SELECT content FROM product_cards WHERE product_id = ?').bind(id).all<{ content: string }>()
    const seen = new Set((existing ?? []).map((r) => r.content))
    const fresh = lines.filter((l) => !seen.has(l))
    const now = nowIso()
    if (fresh.length) {
      const stmts = fresh.map((content) =>
        db.prepare("INSERT INTO product_cards (product_id, content, status, created_at) VALUES (?, ?, 'available', ?)").bind(id, content, now),
      )
      await db.batch(stmts)
    }
    await recomputeCardStock(db, id)
    return c.redirect(withMsg(`/admin/products/${id}/cards`, 'ok', `导入成功 ${fresh.length} 条${lines.length > fresh.length ? `，跳过重复 ${lines.length - fresh.length} 条` : ''}`))
  })

  app.get('/admin/products/:id/cards/export.csv', async (c) => {
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const product = await db.prepare('SELECT * FROM products WHERE id = ?').bind(id).first<Product>()
    if (!product) return c.notFound()
    const { results: cards } = await db
      .prepare('SELECT content, status, order_id, sold_at, created_at FROM product_cards WHERE product_id = ? ORDER BY id ASC')
      .bind(id)
      .all<{ content: string; status: string; order_id: number | null; sold_at: string | null; created_at: string }>()
    const label = (st: string) => (st === 'available' ? '可用' : st === 'sold' ? '已售' : '停用')
    const rows = [
      '卡密内容,状态,关联订单ID,售出时间,导入时间',
      ...(cards ?? []).map((r) => [csvCell(r.content), csvCell(label(r.status)), csvCell(r.order_id ?? ''), csvCell(r.sold_at || ''), csvCell(r.created_at)].join(',')),
    ]
    const csv = '\uFEFF' + rows.join('\r\n')
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="cards-product-${id}.csv"`,
        'Cache-Control': 'no-store',
      },
    })
  })

  app.post('/admin/cards/:id/delete', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const card = await db.prepare('SELECT * FROM product_cards WHERE id = ?').bind(toInt(c.req.param('id'))).first<{ id: number; product_id: number; status: string }>()
    if (!card) return c.notFound()
    if (card.status === 'sold') return c.redirect(withMsg(`/admin/products/${card.product_id}/cards`, 'err', '已售出的卡密不能删除'))
    await db.prepare('DELETE FROM product_cards WHERE id = ?').bind(card.id).run()
    await recomputeCardStock(db, card.product_id)
    return c.redirect(withMsg(`/admin/products/${card.product_id}/cards`, 'ok', '卡密已删除'))
  })

  // ---------- Redeem codes ----------
  app.get('/admin/codes', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: batches } = await db
      .prepare(
        `SELECT b.*, 
           (SELECT COUNT(*) FROM redeem_codes r WHERE r.batch_id = b.id) AS total,
           (SELECT COUNT(*) FROM redeem_codes r WHERE r.batch_id = b.id AND r.status = 'used') AS used,
           (SELECT MIN(expires_at) FROM redeem_codes r WHERE r.batch_id = b.id) AS expires_at
         FROM code_batches b ORDER BY b.id DESC LIMIT 100`,
      )
      .all<CodeBatch & { total: number; used: number; expires_at: string | null }>()
    return c.html(
      <AdminLayout title="兑换码" settings={settings} user={c.get('user')} tab="codes" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head">
          <h1>兑换码管理</h1>
          <p>生成积分兑换码 → 导出 CSV → 在闲鱼等渠道售卖 → 用户到个人中心兑换积分。</p>
        </div>
        <section class="section card">
          <h2>生成兑换码批次</h2>
          <form method="post" action="/admin/codes/batches" class="form grid-form">
            <label>批次名称<input type="text" name="name" required placeholder="例如：50积分-闲鱼批次A" maxlength={60} autocomplete="off" /></label>
            <label>单码积分<input type="number" name="points" required min="1" value="50" inputmode="numeric" autocomplete="off" /></label>
            <label>数量（1-500）<input type="number" name="quantity" required min="1" max="500" value="20" inputmode="numeric" autocomplete="off" /></label>
            <label>有效期至（可选）<input type="date" name="expires_at" autocomplete="off" /></label>
            <label>备注<input type="text" name="note" maxlength={100} placeholder="可选" autocomplete="off" /></label>
            <button class="btn" type="submit">生成</button>
          </form>
        </section>
        <section class="section">
          <h2>兑换码批次</h2>
          {batches.length === 0 ? <p class="empty">还没有生成过兑换码。</p> : (
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>批次</th><th>积分/码</th><th>已用/总数</th><th>有效期</th><th>备注</th><th>创建时间</th><th>操作</th></tr></thead>
                <tbody>
                  {batches.map((b) => (
                    <tr>
                      <td><a href={`/admin/codes/batch/${b.id}`}>{b.name}</a></td>
                      <td>{b.points}</td>
                      <td>{b.used}/{b.total}</td>
                      <td>{fmtDate(b.expires_at)}</td>
                      <td>{b.note}</td>
                      <td>{fmtDateTime(b.created_at)}</td>
                      <td class="actions">
                        <a class="btn btn-sm ghost" href={`/admin/codes/batch/${b.id}`}>查看</a>
                        <a class="btn btn-sm ghost" href={`/admin/codes/batch/${b.id}/export.csv`}>导出 CSV</a>
                        <form method="post" action={`/admin/codes/batch/${b.id}/revoke`} class="inline-form" data-confirm="将停用该批次所有未使用的兑换码？">
                          <button class="btn btn-sm danger" type="submit">停用未用</button>
                        </form>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </AdminLayout>,
    )
  })

  app.post('/admin/codes/batches', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const name = str(form.name).trim() || '兑换码批次'
    const points = Math.max(1, toInt(form.points, 1))
    const quantity = Math.min(500, Math.max(1, toInt(form.quantity, 1)))
    const note = str(form.note).trim().slice(0, 100)
    const expiresAt = endOfDay(str(form.expires_at))
    const now = nowIso()
    const user = c.get('user') as User
    const batch = await db
      .prepare('INSERT INTO code_batches (name, points, quantity, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(name, points, quantity, note, user.id, now)
      .first<{ id: number }>()
    const batchId = batch?.id ?? 0
    const codes = new Set<string>()
    while (codes.size < quantity) codes.add(genRedeemCode())
    const stmts = Array.from(codes).map((code) =>
      db.prepare('INSERT INTO redeem_codes (code, batch_id, points, status, expires_at, created_at) VALUES (?, ?, ?, \'unused\', ?, ?)').bind(code, batchId, points, expiresAt, now),
    )
    await db.batch(stmts)
    return c.redirect(withMsg(`/admin/codes/batch/${batchId}`, 'ok', `已生成 ${quantity} 个兑换码`))
  })

  app.get('/admin/codes/batch/:id', async (c) => {
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const batch = await db.prepare('SELECT * FROM code_batches WHERE id = ?').bind(id).first<CodeBatch>()
    if (!batch) return c.notFound()
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: codes } = await db
      .prepare('SELECT r.*, u.email AS used_email FROM redeem_codes r LEFT JOIN users u ON u.id = r.used_by WHERE r.batch_id = ? ORDER BY r.id ASC')
      .bind(id)
      .all<RedeemCode & { used_email: string | null }>()
    return c.html(
      <AdminLayout title={`兑换码 · ${batch.name}`} settings={settings} user={c.get('user')} tab="codes" ok={ok} err={err} counts={c.get('nav')}>
        <a class="back" href="/admin/codes">← 返回兑换码管理</a>
        <div class="page-head row-between">
          <div>
            <h1>{batch.name}</h1>
            <p>{batch.points} 积分/码 · 共 {codes.length} 个 · 备注：{batch.note || '无'}</p>
          </div>
          <a class="btn" href={`/admin/codes/batch/${id}/export.csv`}>导出 CSV</a>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>兑换码</th><th>积分</th><th>状态</th><th>使用者</th><th>使用时间</th><th>操作</th></tr></thead>
            <tbody>
              {codes.map((r) => (
                <tr>
                  <td><code>{r.code}</code></td>
                  <td>{r.points}</td>
                  <td><span class={`badge ${r.status === 'unused' ? 'ok' : r.status === 'used' ? '' : 'bad'}`}>{r.status === 'unused' ? '未使用' : r.status === 'used' ? '已使用' : '已停用'}</span></td>
                  <td>{r.used_email || ''}</td>
                  <td>{fmtDateTime(r.used_at)}</td>
                  <td>{r.status === 'unused' ? (
                    <form method="post" action={`/admin/codes/${r.id}/disable`} class="inline-form">
                      <button class="btn btn-sm danger" type="submit">停用</button>
                    </form>
                  ) : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </AdminLayout>,
    )
  })

  app.get('/admin/codes/batch/:id/export.csv', async (c) => {
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const batch = await db.prepare('SELECT * FROM code_batches WHERE id = ?').bind(id).first<CodeBatch>()
    if (!batch) return c.notFound()
    const { results: codes } = await db.prepare('SELECT code, points, status FROM redeem_codes WHERE batch_id = ? ORDER BY id ASC').bind(id).all<RedeemCode>()
    const rows = ['兑换码,积分,状态', ...(codes ?? []).map((r) => [csvCell(r.code), csvCell(r.points), csvCell(r.status === 'unused' ? '未使用' : r.status === 'used' ? '已使用' : '已停用')].join(','))]
    const csv = '\uFEFF' + rows.join('\r\n')
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="codes-batch-${id}.csv"`,
        'Cache-Control': 'no-store',
      },
    })
  })

  app.post('/admin/codes/:id/disable', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const row = await db.prepare('SELECT * FROM redeem_codes WHERE id = ?').bind(toInt(c.req.param('id'))).first<RedeemCode>()
    if (!row) return c.notFound()
    await db.prepare("UPDATE redeem_codes SET status = 'disabled' WHERE id = ? AND status = 'unused'").bind(row.id).run()
    return c.redirect(withMsg(`/admin/codes/batch/${row.batch_id}`, 'ok', '兑换码已停用'))
  })

  app.post('/admin/codes/batch/:id/revoke', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const res = await db.prepare("UPDATE redeem_codes SET status = 'disabled' WHERE batch_id = ? AND status = 'unused'").bind(id).run()
    return c.redirect(withMsg('/admin/codes', 'ok', `已停用 ${res.meta.changes ?? 0} 个未使用兑换码`))
  })

  // ---------- Orders ----------
  app.get('/admin/orders', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: orders } = await db
      .prepare('SELECT o.*, u.email FROM orders o LEFT JOIN users u ON u.id = o.user_id ORDER BY o.id DESC LIMIT 300')
      .all<any>()
    return c.html(
      <AdminLayout title="订单管理" settings={settings} user={c.get('user')} tab="orders" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head"><h1>订单管理</h1><p>最近 300 笔订单。</p></div>
        {orders.length === 0 ? <p class="empty">还没有订单。</p> : (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>时间</th><th>订单号</th><th>用户</th><th>商品</th><th>积分</th><th>交付内容</th></tr></thead>
              <tbody>
                {orders.map((o: any) => (
                  <tr>
                    <td>{fmtDateTime(o.created_at)}</td>
                    <td><code>{o.order_no}</code></td>
                    <td>{o.email || `#${o.user_id}`}</td>
                    <td>{o.product_title}</td>
                    <td>{o.points_cost}</td>
                    <td><code class="small">{truncate(o.delivery_content, 60)}</code></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AdminLayout>,
    )
  })

  // ---------- Users ----------
  app.get('/admin/users', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: users } = await db
      .prepare('SELECT id, email, nickname, role, points, created_at, last_login_at FROM users ORDER BY id DESC LIMIT 300')
      .all<User>()
    return c.html(
      <AdminLayout title="用户管理" settings={settings} user={c.get('user')} tab="users" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head"><h1>用户管理</h1><p>手动调整用户积分（例如线下转账后补发）。</p></div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>ID</th><th>邮箱</th><th>昵称</th><th>角色</th><th>积分</th><th>注册时间</th><th>调整积分</th></tr></thead>
            <tbody>
              {users.map((u) => (
                <tr>
                  <td>{u.id}</td>
                  <td>{u.email}</td>
                  <td>{u.nickname}</td>
                  <td>{u.role === 'admin' ? '管理员' : '用户'}</td>
                  <td><strong>{u.points}</strong></td>
                  <td>{fmtDate(u.created_at)}</td>
                  <td>
                    <form method="post" action={`/admin/users/${u.id}/points`} class="inline-form adjust-form">
                      <input type="number" name="delta" placeholder="+/-积分" aria-label={`为用户 ${u.email} 调整积分`} required inputmode="numeric" autocomplete="off" />
                      <input type="text" name="note" placeholder="原因" aria-label="调整原因" maxlength={60} autocomplete="off" />
                      <button class="btn btn-sm" type="submit">调整</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </AdminLayout>,
    )
  })

  app.post('/admin/users/:id/points', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const admin = c.get('user') as User
    const form = await c.req.parseBody()
    const delta = toInt(form.delta)
    const note = str(form.note).trim().slice(0, 60) || '管理员调整'
    if (!delta) return c.redirect(withMsg('/admin/users', 'err', '调整值不能为 0'))
    const target = await db.prepare('SELECT id, points FROM users WHERE id = ?').bind(id).first<User>()
    if (!target) return c.notFound()
    const res = await db.prepare('UPDATE users SET points = points + ? WHERE id = ? AND points + ? >= 0').bind(delta, id, delta).run()
    if ((res.meta.changes ?? 0) !== 1) return c.redirect(withMsg('/admin/users', 'err', '积分余额不足，不能扣成负数'))
    const fresh = await db.prepare('SELECT points FROM users WHERE id = ?').bind(id).first<{ points: number }>()
    await db
      .prepare("INSERT INTO point_logs (user_id, delta, balance_after, type, ref, note, created_at) VALUES (?, ?, ?, 'admin_adjust', ?, ?, ?)")
      .bind(id, delta, fresh?.points ?? 0, `admin:${admin.id}`, note, nowIso())
      .run()
    return c.redirect(withMsg('/admin/users', 'ok', `已为用户 #${id} ${delta > 0 ? '增加' : '扣除'} ${Math.abs(delta)} 积分`))
  })

  // ---------- API keys (MCP) ----------
  app.get('/admin/keys', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: keys } = await db.prepare('SELECT * FROM api_keys ORDER BY id DESC LIMIT 100').all<ApiKey>()
    return c.html(<KeysPage settings={settings} user={c.get('user')} keys={keys} newKey="" counts={c.get('nav')} ok={ok} err={err} />)
  })

  app.post('/admin/keys', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const name = str(form.name).trim().slice(0, 60) || 'MCP 密钥'
    const raw = `nxz_${randomString('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 40)}`
    const prefix = raw.slice(0, 12)
    const hash = await sha256Hex(raw)
    const user = c.get('user') as User
    await db
      .prepare('INSERT INTO api_keys (name, prefix, key_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(name, prefix, hash, user.id, nowIso())
      .run()
    const settings = await getSettings(db)
    const { results: keys } = await db.prepare('SELECT * FROM api_keys ORDER BY id DESC LIMIT 100').all<ApiKey>()
    return c.html(<KeysPage settings={settings} user={c.get('user')} keys={keys} newKey={raw} counts={c.get('nav')} />)
  })

  app.post('/admin/keys/:id/revoke', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    await c.env.DB.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').bind(nowIso(), toInt(c.req.param('id'))).run()
    return c.redirect(withMsg('/admin/keys', 'ok', '密钥已吊销'))
  })

  // ---------- Settings ----------
  app.get('/admin/settings', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const modeLabel: Record<string, string> = { light: '浅色', dark: '深色', auto: '跟随系统' }
    return c.html(
      <AdminLayout title="站点设置" settings={settings} user={c.get('user')} tab="settings" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head row-between">
          <div>
            <h1>站点设置</h1>
            <p>
              基础信息、首页文案、主题外观与 SEO。当前主题：{modeLabel[settings.theme_mode] || '浅色'} · 强调色 {ACCENT_LABEL[settings.accent_preset] || '活力橙'} · {settings.layout_width === 'wide' ? '宽屏' : '标准'}布局。
            </p>
          </div>
          <a class="btn ghost" href="/" target="_blank" rel="noopener">预览前台 <span aria-hidden="true">↗</span></a>
        </div>
        <form method="post" action="/admin/settings" class="form settings-form">
          {SETTING_GROUPS.map((g) => (
            <section class="card settings-section">
              <h2>{g.title}</h2>
              {g.desc ? <p class="muted small">{g.desc}</p> : null}
              <div class="settings-grid">
                {g.fields.map((f) => (
                  <label class={f.wide || f.type === 'textarea' ? 'span-2' : ''}>
                    {f.label}
                    {f.type === 'textarea' ? (
                      <textarea name={f.key} rows={f.rows || 2} placeholder={f.placeholder || ''} autocomplete="off">{settings[f.key] || ''}</textarea>
                    ) : f.type === 'select' ? (
                      <select name={f.key}>
                        {(f.options || []).map(([val, text]) => (
                          <option value={val} selected={settings[f.key] === val}>{text}</option>
                        ))}
                      </select>
                    ) : (
                      <input type={f.type === 'url' ? 'url' : 'text'} name={f.key} value={settings[f.key] || ''} placeholder={f.placeholder || ''} autocomplete="off" />
                    )}
                    {f.hint ? <span class="hint">{f.hint}</span> : null}
                    {f.key === 'accent_preset' ? (
                      <span class="preset-row" aria-hidden="true">
                        <span class="preset-chip"><i class="preset-dot" style="background:#ea580c" />活力橙</span>
                        <span class="preset-chip"><i class="preset-dot" style="background:#2563eb" />科技蓝</span>
                        <span class="preset-chip"><i class="preset-dot" style="background:#059669" />清新绿</span>
                        <span class="preset-chip"><i class="preset-dot" style="background:#7c3aed" />梦幻紫</span>
                        <span class="preset-chip"><i class="preset-dot" style="background:#e11d48" />玫瑰红</span>
                      </span>
                    ) : null}
                  </label>
                ))}
              </div>
            </section>
          ))}
          <div>
            <button class="btn" type="submit">保存全部设置</button>
            <span class="muted small" style="margin-left:0.6rem">保存后立即在整站生效（主题、强调色、布局宽度无需重新部署）。</span>
          </div>
        </form>
      </AdminLayout>,
    )
  })

  app.post('/admin/settings', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const form = await c.req.parseBody()
    const values: Record<string, string> = {}
    const trimKeys = new Set(['site_name', 'site_subtitle', 'logo_mark', 'site_url', 'hero_badge', 'contact', 'footer_text', 'icp'])
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (!(key in form)) continue
      let v = str(form[key]).slice(0, 2000)
      const allowed = SETTING_CHOICES[key]
      if (allowed) {
        if (!allowed.includes(v)) continue
      } else if (trimKeys.has(key)) {
        v = v.trim()
      }
      values[key] = v
    }
    await saveSettings(c.env.DB, values)
    return c.redirect(withMsg('/admin/settings', 'ok', '设置已保存，已即时生效'))
  })
}

const ACCENT_LABEL: Record<string, string> = { orange: '活力橙', blue: '科技蓝', emerald: '清新绿', violet: '梦幻紫', rose: '玫瑰红' }

const SETTING_CHOICES: Record<string, string[]> = {
  theme_mode: ['light', 'dark', 'auto'],
  accent_preset: ['orange', 'blue', 'emerald', 'violet', 'rose'],
  layout_width: ['standard', 'wide'],
}

interface SettingField {
  key: string
  label: string
  type?: 'text' | 'textarea' | 'select' | 'url'
  rows?: number
  wide?: boolean
  placeholder?: string
  hint?: string
  options?: Array<[string, string]>
}

interface SettingGroup {
  title: string
  desc?: string
  fields: SettingField[]
}

const SETTING_GROUPS: SettingGroup[] = [
  {
    title: '基础信息',
    desc: '站点名称、导航栏字标与公开访问地址。',
    fields: [
      { key: 'site_name', label: '站点名称' },
      { key: 'site_subtitle', label: '副标题' },
      { key: 'logo_mark', label: 'Logo 字标', placeholder: '逆', hint: '导航栏左侧方块里的字，建议 1~2 个字' },
      { key: 'site_url', label: '站点公开地址', type: 'url', placeholder: 'https://shop.example.com', hint: '用于 canonical / 社交分享链接，留空不输出' },
    ],
  },
  {
    title: '首页与文案',
    desc: '首页 Hero、顶部公告与商城介绍。',
    fields: [
      { key: 'hero_badge', label: '首页小标签', wide: true },
      { key: 'hero_title', label: '首页大标题', wide: true },
      { key: 'hero_desc', label: '首页介绍', type: 'textarea', rows: 3 },
      { key: 'shop_intro', label: '商城介绍', type: 'textarea', rows: 2, hint: '显示在 /shop 标题下方' },
      { key: 'announcement', label: '顶部公告', type: 'textarea', rows: 2, hint: '留空则不显示' },
    ],
  },
  {
    title: '主题外观',
    desc: '默认主题模式、强调色与页面宽度；访客也可以用导航栏右侧按钮临时切换浅色 / 深色 / 跟随系统。',
    fields: [
      { key: 'theme_mode', label: '默认主题模式', type: 'select', options: [['light', '浅色'], ['dark', '深色'], ['auto', '跟随系统']] },
      { key: 'accent_preset', label: '强调色', type: 'select', options: [['orange', '活力橙'], ['blue', '科技蓝'], ['emerald', '清新绿'], ['violet', '梦幻紫'], ['rose', '玫瑰红']] },
      { key: 'layout_width', label: '页面宽度', type: 'select', options: [['standard', '标准（1080px）'], ['wide', '宽屏（1280px）']] },
    ],
  },
  {
    title: '页脚与 SEO',
    desc: '页脚版权、联系方式与搜索引擎关键词。',
    fields: [
      { key: 'footer_text', label: '页脚版权文字' },
      { key: 'contact', label: '联系方式' },
      { key: 'icp', label: '备案号', placeholder: '可选' },
      { key: 'seo_keywords', label: 'SEO 关键词 / 描述', type: 'textarea', rows: 2 },
    ],
  },
]

// ---------- Admin form pages ----------
interface FormPageBase {
  settings: Record<string, string>
  user: User | null
  counts?: NavCounts
  ok?: string
  err?: string
}

function CategoryFormPage({ settings, user, category, counts, ok, err }: FormPageBase & { category: Category | null }) {
  const isEdit = !!category
  return (
    <AdminLayout title={isEdit ? '编辑分类' : '新建分类'} settings={settings} user={user} tab="categories" counts={counts} ok={ok} err={err}>
      <a class="back" href="/admin/categories">← 返回分类管理</a>
      <div class="page-head"><h1>{isEdit ? '编辑分类' : '新建分类'}</h1></div>
      <form method="post" action="/admin/categories/save" class="form card">
        {isEdit ? <input type="hidden" name="id" value={category!.id} /> : null}
        <div class="grid-2">
          <label>分类名称<input type="text" name="name" required value={category?.name || ''} placeholder="例如：AI 实战" maxlength={40} autocomplete="off" /></label>
          <label>别名（URL，留空自动生成）<input type="text" name="slug" value={category?.slug || ''} placeholder="ai-practice" autocomplete="off" spellcheck={false} autocapitalize="none" /></label>
        </div>
        <label>分类描述（可选）<textarea name="description" rows={2} maxlength={200} placeholder="一句话说明这个分类收什么文章…">{category?.description || ''}</textarea></label>
        <label>排序（越大越靠前）<input type="number" name="sort" value={category?.sort ?? 0} inputmode="numeric" /></label>
        <button class="btn" type="submit">保存</button>
      </form>
    </AdminLayout>
  )
}

function PostFormPage({ settings, user, post, categories, counts, ok, err }: FormPageBase & { post: Post | null; categories: Category[] }) {
  const isEdit = !!post
  return (
    <AdminLayout title={isEdit ? '编辑文章' : '写文章'} settings={settings} user={user} tab="posts" counts={counts} ok={ok} err={err}>
      <a class="back" href="/admin/posts">← 返回文章管理</a>
      <div class="page-head"><h1>{isEdit ? '编辑文章' : '写文章'}</h1></div>
      <form method="post" action="/admin/posts/save" class="form card">
        {isEdit ? <input type="hidden" name="id" value={post!.id} /> : null}
        <label>标题<input type="text" name="title" required value={post?.title || ''} maxlength={120} placeholder="文章标题" autocomplete="off" /></label>
        <div class="grid-2">
          <label>Slug（URL，留空自动生成）<input type="text" name="slug" value={post?.slug || ''} placeholder="my-first-post" autocomplete="off" spellcheck={false} autocapitalize="none" /></label>
          <label>文章分类
            <select name="category_id">
              <option value="0" selected={!post?.category_id}>未分类</option>
              {categories.map((ct) => (
                <option value={ct.id} selected={post?.category_id === ct.id}>{ct.name}</option>
              ))}
            </select>
            {categories.length === 0 ? <span class="hint">暂无分类，可到 <a href="/admin/categories">分类管理</a> 新建。</span> : null}
          </label>
        </div>
        <label>标签（逗号分隔）<input type="text" name="tags" value={post?.tags || ''} placeholder="AI, 教程" autocomplete="off" /></label>
        <div class="field">
          <label class="field-label" for="post-cover">封面图（可选）</label>
          <div class="upload-row">
            <input type="text" id="post-cover" name="cover" value={post?.cover || ''} placeholder="https://… 或点击右侧上传图片" autocomplete="off" spellcheck={false} inputmode="url" />
            <label class="btn btn-sm ghost upload-btn">上传图片<input type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" data-upload-target="post-cover" hidden /></label>
          </div>
          <img id="post-cover-preview" class="upload-preview" src={post?.cover || ''} alt="封面预览" width="640" height="180" hidden={!post?.cover} />
          <span class="hint">图片上传到 Cloudflare R2（单张 ≤ 5MB），也可以直接填外部图片链接</span>
        </div>
        <label>摘要（留空自动从正文提取）<textarea name="excerpt" rows={2} placeholder="一两句话概括这篇文章…">{post?.excerpt || ''}</textarea></label>
        <div class="field">
          <div class="editor-tools">
            <label class="field-label" for="post-content">正文（Markdown）</label>
            <label class="btn btn-sm ghost upload-btn">插入图片<input type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" data-insert-into="post-content" hidden /></label>
          </div>
          <textarea id="post-content" name="content" rows={18} required placeholder="# 标题&#10;&#10;正文内容…" autocomplete="off" autocapitalize="off" spellcheck={false}>{post?.content || ''}</textarea>
          <span class="hint">点「插入图片」上传到 R2 并自动写入 Markdown 图片语法（光标位置）</span>
        </div>
        <label>状态
          <select name="status">
            <option value="draft" selected={post?.status !== 'published'}>草稿</option>
            <option value="published" selected={post?.status === 'published'}>发布</option>
          </select>
        </label>
        <label class="check-label"><input type="checkbox" name="pinned" value="1" checked={!!post?.pinned} /> 置顶这篇文章（排在首页和博客列表最前）</label>
        <button class="btn" type="submit">{isEdit ? '保存修改' : '保存文章'}</button>
      </form>
    </AdminLayout>
  )
}

function ProductFormPage({ settings, user, product, counts, ok, err }: FormPageBase & { product: Product | null }) {
  const isEdit = !!product
  const deliveryType = product?.delivery_type || 'card'
  return (
    <AdminLayout title={isEdit ? '编辑商品' : '新建商品'} settings={settings} user={user} tab="products" counts={counts} ok={ok} err={err}>
      <a class="back" href="/admin/products">← 返回商品管理</a>
      <div class="page-head"><h1>{isEdit ? '编辑商品' : '新建商品'}</h1></div>
      <form method="post" action="/admin/products/save" class="form card">
        {isEdit ? <input type="hidden" name="id" value={product!.id} /> : null}
        <label>商品名称<input type="text" name="title" required value={product?.title || ''} maxlength={120} placeholder="商品名称" autocomplete="off" /></label>
        <div class="grid-2">
          <label>Slug（留空自动生成）<input type="text" name="slug" value={product?.slug || ''} autocomplete="off" spellcheck={false} autocapitalize="none" /></label>
          <label>所需积分<input type="number" name="price_points" required min="1" value={product?.price_points || 100} inputmode="numeric" /></label>
        </div>
        <label>一句话卖点<input type="text" name="summary" value={product?.summary || ''} maxlength={200} placeholder="一句话说明这个商品…" autocomplete="off" /></label>
        <div class="field">
          <label class="field-label" for="product-cover">封面图（可选）</label>
          <div class="upload-row">
            <input type="text" id="product-cover" name="cover" value={product?.cover || ''} placeholder="https://… 或点击右侧上传图片" autocomplete="off" spellcheck={false} inputmode="url" />
            <label class="btn btn-sm ghost upload-btn">上传图片<input type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" data-upload-target="product-cover" hidden /></label>
          </div>
          <img id="product-cover-preview" class="upload-preview" src={product?.cover || ''} alt="封面预览" width="640" height="180" hidden={!product?.cover} />
          <span class="hint">图片上传到 Cloudflare R2（单张 ≤ 5MB），也可以直接填外部图片链接</span>
        </div>
        <label>商品详情（Markdown）<textarea name="description" rows={8} placeholder="## 包含内容&#10;&#10;- …" autocomplete="off">{product?.description || ''}</textarea></label>
        <div class="grid-2">
          <label>交付方式
            <select name="delivery_type">
              <option value="card" selected={deliveryType === 'card'}>卡密自动发货（需导入卡密）</option>
              <option value="text" selected={deliveryType === 'text'}>固定内容（兑换后展示 delivery_text）</option>
            </select>
          </label>
          <label>库存（卡密类自动计算；固定内容填 -1 表示不限）<input type="number" name="stock" value={product ? product.stock : 0} inputmode="numeric" /></label>
        </div>
        <label>固定交付内容（卡密类忽略此项）<textarea name="delivery_text" rows={4} autocomplete="off" spellcheck={false}>{product?.delivery_text || ''}</textarea></label>
        <div class="grid-2">
          <label>状态
            <select name="status">
              <option value="active" selected={product?.status !== 'hidden'}>在售</option>
              <option value="hidden" selected={product?.status === 'hidden'}>下架</option>
            </select>
          </label>
          <label>排序（越大越靠前）<input type="number" name="sort" value={product?.sort ?? 0} inputmode="numeric" /></label>
        </div>
        <button class="btn" type="submit">{isEdit ? '保存修改' : '保存商品'}</button>
      </form>
      {isEdit && product?.delivery_type === 'card' ? (
        <p class="muted"><a href={`/admin/products/${product.id}/cards`}>→ 去导入 / 管理该商品的卡密</a></p>
      ) : null}
    </AdminLayout>
  )
}

function KeysPage({ settings, user, keys, newKey, counts, ok, err }: FormPageBase & { keys: ApiKey[]; newKey: string }) {
  const origin = settings.site_url || ''
  return (
    <AdminLayout title="MCP 密钥" settings={settings} user={user} tab="keys" counts={counts} ok={ok} err={err}>
      <div class="page-head">
        <h1>MCP 密钥</h1>
        <p>用于让 AI（Claude / Cursor / 各类 MCP 客户端）调用本站 MCP 接口，自动发博客、上架商品、导入卡密。接口地址：<code>/mcp</code>（Authorization: Bearer 密钥）。</p>
      </div>
      {newKey ? (
        <div class="key-reveal card">
          <strong>密钥已生成，请立即复制保存（只显示这一次）：</strong>
          <pre class="code-box">{newKey}</pre>
          <p class="muted small">配置示例：MCP URL 填 <code>{origin || '<你的域名>'}/mcp</code>，Header 加 <code>Authorization: Bearer {newKey.slice(0, 12)}…</code></p>
        </div>
      ) : null}
      <section class="section card">
        <h2>生成新密钥</h2>
        <form method="post" action="/admin/keys" class="inline-form key-form">
          <label class="sr-only" for="key-name">密钥用途备注</label>
          <input type="text" id="key-name" name="name" placeholder="用途备注，如 Cursor 自动发博客" maxlength={60} autocomplete="off" />
          <button class="btn" type="submit">生成密钥</button>
        </form>
      </section>
      <section class="section">
        <h2>已有密钥</h2>
        {keys.length === 0 ? <p class="empty">还没有密钥。</p> : (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>名称</th><th>前缀</th><th>状态</th><th>最近使用</th><th>创建时间</th><th>操作</th></tr></thead>
              <tbody>
                {keys.map((k) => (
                  <tr>
                    <td>{k.name}</td>
                    <td><code>{k.prefix}…</code></td>
                    <td><span class={`badge ${k.revoked_at ? 'bad' : 'ok'}`}>{k.revoked_at ? '已吊销' : '有效'}</span></td>
                    <td>{fmtDateTime(k.last_used_at)}</td>
                    <td>{fmtDateTime(k.created_at)}</td>
                    <td>{!k.revoked_at ? (
                      <form method="post" action={`/admin/keys/${k.id}/revoke`} class="inline-form" data-confirm="吊销后使用该密钥的客户端将无法访问，确定？">
                        <button class="btn btn-sm danger" type="submit">吊销</button>
                      </form>
                    ) : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section class="section card">
        <h2>MCP 工具一览</h2>
        <p class="muted small">工具：<code>list_posts</code> / <code>get_post</code> / <code>create_post</code> / <code>update_post</code> / <code>delete_post</code> / <code>list_categories</code> / <code>create_category</code> / <code>list_products</code> / <code>create_product</code> / <code>update_product</code> / <code>add_product_cards</code> / <code>list_orders</code> / <code>list_redeem_batches</code> / <code>generate_redeem_codes</code> / <code>get_stats</code></p>
      </section>
    </AdminLayout>
  )
}

function fmtSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

interface ImagesPageProps {
  settings: Record<string, string>
  user: User | null
  items: Array<{ key: string; name: string; url: string; size: number; uploaded: string }>
  months: Array<{ key: string; count: number }>
  month: string
  cursor: string
  cursorNext: string
  totalCount: number
  totalSize: number
  truncatedAll: boolean
  bucketReady: boolean
  counts?: NavCounts
  ok?: string
  err?: string
}

function ImagesPage(props: ImagesPageProps) {
  const { settings, user, items, months, month, cursor, cursorNext, totalCount, totalSize, truncatedAll, bucketReady, counts, ok, err } = props
  const base = (settings.site_url || '').replace(/\/+$/, '')
  const pageLink = (p: { month?: string; cursor?: string }) => {
    const sp = new URLSearchParams()
    if (p.month) sp.set('month', p.month)
    if (p.cursor) sp.set('cursor', p.cursor)
    const qs = sp.toString()
    return `/admin/images${qs ? `?${qs}` : ''}`
  }
  const back = pageLink({ month, cursor })
  const monthLabel = (m: string) => `${m.slice(0, 4)} 年 ${Number(m.slice(5, 7))} 月`
  return (
    <AdminLayout title="图片管理" settings={settings} user={user} tab="images" ok={ok} err={err} counts={counts}>
      <div class="page-head row-between">
        <div>
          <h1>图片管理</h1>
          <p>
            存于 Cloudflare R2 的全部上传图片：{totalCount}{truncatedAll ? '+' : ''} 张 · 合计 {fmtSize(totalSize)}。文章封面、正文插图、商品封面都从这里取。
          </p>
        </div>
        {bucketReady ? (
          <label class="btn upload-btn">
            上传图片
            <input type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" multiple data-multi-upload hidden />
          </label>
        ) : null}
      </div>
      {!bucketReady ? (
        <p class="empty">图片存储未启用：请确认 Cloudflare R2 已开通并绑定 IMAGES 存储桶。</p>
      ) : (
        <>
          <div class="img-toolbar">
            <div class="cat-bar img-months">
              <a class={`cat-chip ${!month ? 'active' : ''}`} href="/admin/images">全部 <span class="count">{totalCount}</span></a>
              {months.map((m) => (
                <a class={`cat-chip ${month === m.key ? 'active' : ''}`} href={pageLink({ month: m.key })}>{monthLabel(m.key)} <span class="count">{m.count}</span></a>
              ))}
            </div>
            <div class="img-drop" data-dropzone>
              <span>把图片拖到这里也能上传</span>
              <span class="muted small">JPG / PNG / WebP / GIF / AVIF · 单张 ≤ 5MB</span>
            </div>
            <p class="upload-status muted small" data-upload-status hidden role="status" aria-live="polite" />
          </div>
          {items.length === 0 ? (
            <div class="img-empty">
              <span class="img-empty-mark" aria-hidden="true">+</span>
              <strong>{month ? '这个月份还没有图片' : '还没有上传过图片'}</strong>
              <p class="muted small">点击右上角「上传图片」，或在发文 / 编辑商品时直接上传封面与插图。</p>
            </div>
          ) : (
            <div class="img-grid">
              {items.map((it) => {
                const copyUrl = base ? `${base}${it.url}` : it.url
                return (
                  <figure class="img-card">
                    <a class="img-thumb" href={it.url} target="_blank" rel="noopener" title="在新窗口打开原图">
                      <img src={it.url} alt={it.name} width="480" height="360" loading="lazy" decoding="async" />
                    </a>
                    <figcaption class="img-meta">
                      <span class="img-name" title={it.key}>{it.name}</span>
                      <span class="img-sub muted small">{fmtSize(it.size)} · {fmtDate(it.uploaded)}</span>
                      <div class="img-actions">
                        <button type="button" class="btn btn-sm ghost copy-btn" data-copy={copyUrl}>复制链接</button>
                        <form method="post" action="/admin/images/delete" class="inline-form" data-confirm="确定删除这张图片？已在文章或商品里引用的地方会裂图。">
                          <input type="hidden" name="key" value={it.key} />
                          <input type="hidden" name="back" value={back} />
                          <button class="btn btn-sm danger" type="submit">删除</button>
                        </form>
                      </div>
                    </figcaption>
                  </figure>
                )
              })}
            </div>
          )}
          {cursorNext || cursor ? (
            <div class="pager">
              {cursor ? <a class="btn ghost btn-sm" href={pageLink({ month })}>← 第一页</a> : null}
              {cursorNext ? <a class="btn ghost btn-sm" href={pageLink({ month, cursor: cursorNext })}>下一页 →</a> : null}
            </div>
          ) : null}
        </>
      )}
    </AdminLayout>
  )
}
