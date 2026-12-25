import { Hono } from 'hono'
import type { D1Database } from '@cloudflare/workers-types'
import type { AppEnv, ApiKey, Category, CodeBatch, NavCounts, Order, Post, Product, RedeemCode, User } from '../lib/core'
import {
  DEFAULT_SETTINGS,
  bjDay,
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
import {
  audit,
  bumpCacheVersion,
  clientIp,
  createAuthToken,
  deleteKeys,
  findOrphanImages,
  fmtDatetimeLocal,
  imageSize,
  listBackups,
  notifyAdmin,
  notifyCommentPublished,
  notifyStockAlerts,
  deliverOrderMail,
  orderMailLabel,
  parseDatetimeLocal,
  refundMailText,
  restoreContent,
  runBackup,
  runMaintenance,
  mailConfig,
  sendMail,
  sendMailNow,
} from '../lib/ops'

/** Request-scoped helpers for admin routes. */
function ipOf(c: any): string {
  return clientIp(c)
}
function ctxOf(c: any): { waitUntil?: (p: Promise<unknown>) => void } | undefined {
  try {
    const x = c.executionCtx
    return x ? { waitUntil: (p: Promise<unknown>) => x.waitUntil(p) } : undefined
  } catch {
    return undefined
  }
}

/** 侧栏计数徽标：文章总数 / 在售商品 / 未用兑换码 / 订单总数 */
async function navCounts(db: D1Database): Promise<NavCounts> {
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM posts) AS posts,
         (SELECT COUNT(*) FROM products WHERE status = 'active') AS products,
         (SELECT COUNT(*) FROM redeem_codes WHERE status = 'unused') AS codes,
         (SELECT COUNT(*) FROM orders) AS orders,
         (SELECT COUNT(*) FROM comments WHERE status = 'pending') AS comments`,
    )
    .first<NavCounts>()
  return {
    posts: row?.posts ?? 0,
    products: row?.products ?? 0,
    codes: row?.codes ?? 0,
    orders: row?.orders ?? 0,
    comments: row?.comments ?? 0,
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
    let bytes: ArrayBuffer
    try {
      bytes = await blob.arrayBuffer()
    } catch {
      return c.json({ ok: false, error: '读取文件失败' }, 400)
    }
    try {
      await bucket.put(key, bytes, {
        httpMetadata: { contentType: mime, cacheControl: 'public, max-age=31536000, immutable' },
      })
    } catch (e) {
      return c.json({ ok: false, error: `上传到 R2 失败：${e instanceof Error ? e.message : String(e)}` }, 500)
    }
    const dim = imageSize(new Uint8Array(bytes), mime)
    try {
      const now = nowIso()
      await c.env.DB.prepare(
        `INSERT INTO image_meta (key, alt, width, height, size, mime, created_at, updated_at) VALUES (?, '', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET width = excluded.width, height = excluded.height, size = excluded.size, mime = excluded.mime, updated_at = excluded.updated_at`,
      )
        .bind(key, dim.width, dim.height, blob.size, mime, now, now)
        .run()
    } catch {
      // 元数据失败不影响上传
    }
    return c.json({ ok: true, url: `/${key}`, key, size: blob.size, type: mime, width: dim.width, height: dim.height })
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
    type ImgItem = { key: string; name: string; url: string; size: number; uploaded: string; alt?: string; width?: number; height?: number }
    let metaMap = new Map<string, { alt: string; width: number; height: number }>()
    try {
      const { results: metas } = await db.prepare('SELECT key, alt, width, height FROM image_meta').all<{ key: string; alt: string; width: number; height: number }>()
      metaMap = new Map((metas ?? []).map((m) => [m.key, m]))
    } catch {
      // ignore
    }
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
        alt: metaMap.get(o.key)?.alt || '',
        width: metaMap.get(o.key)?.width || 0,
        height: metaMap.get(o.key)?.height || 0,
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
        nonce={c.get('nonce')}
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
    try {
      await c.env.DB.prepare('DELETE FROM image_meta WHERE key = ?').bind(key).run()
    } catch {
      // ignore
    }
    await audit(c.env.DB, c.get('user') as User, 'image_delete', key, '', ipOf(c))
    return c.redirect(withMsg(safeBack, 'ok', '图片已删除'))
  })

  // 编辑图片 alt 文本（前台 <img alt> 与后台说明都读它）
  app.post('/admin/images/alt', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const form = await c.req.parseBody()
    const key = str(form.key)
    const alt = str(form.alt).trim().slice(0, 160)
    const back = safeBack(str(form.back), '/admin/images')
    if (!/^img\/[A-Za-z0-9/_.-]+$/.test(key) || key.includes('..')) return c.redirect(withMsg(back, 'err', '图片路径不合法'))
    const now = nowIso()
    await c.env.DB.prepare(
      `INSERT INTO image_meta (key, alt, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET alt = excluded.alt, updated_at = excluded.updated_at`,
    )
      .bind(key, alt, now, now)
      .run()
    return c.redirect(withMsg(back, 'ok', '已保存图片说明（alt）'))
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
             (SELECT COUNT(*) FROM orders WHERE status NOT IN ('delivered', 'refunded')) AS pending_orders,
             (SELECT COUNT(*) FROM posts WHERE status = 'scheduled') AS scheduled,
             (SELECT COUNT(*) FROM comments WHERE status = 'pending') AS pending_comments,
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
      <AdminLayout nonce={c.get('nonce')} title="概览" settings={settings} user={c.get('user')} tab="dashboard" ok={ok} err={err} counts={c.get('nav')}>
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
                          <span class={`badge ${o.status === 'delivered' ? 'ok' : o.status === 'refunded' ? 'bad' : ''}`}>{o.status === 'delivered' ? '已发货' : o.status === 'refunded' ? '已退款' : '处理中'}</span>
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
                <li><a href="/admin/posts?status=scheduled">定时待发布</a><b class={n('scheduled') === 0 ? 'zero' : ''}>{n('scheduled')} 篇</b></li>
                <li><a href="/admin/comments">待审核评论</a><b class={n('pending_comments') === 0 ? 'zero' : ''}>{n('pending_comments')}</b></li>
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
    const rawStatus = c.req.query('status') || ''
    const statusFilter = ['published', 'draft', 'scheduled'].includes(rawStatus) ? rawStatus : ''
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
    const counts = { all: 0, published: 0, draft: 0, scheduled: 0 }
    const { results: countRows } = await db.prepare('SELECT status, COUNT(*) AS n FROM posts GROUP BY status').all<{ status: string; n: number }>()
    for (const r of countRows ?? []) {
      counts.all += r.n
      if (r.status === 'published') counts.published = r.n
      if (r.status === 'draft') counts.draft = r.n
      if (r.status === 'scheduled') counts.scheduled = r.n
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
      <AdminLayout nonce={c.get('nonce')} title="文章管理" settings={settings} user={c.get('user')} tab="posts" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head row-between">
          <div>
            <h1>文章管理</h1>
            <p>共 {counts.all} 篇 · 已发布 {counts.published} · 定时 {counts.scheduled} · 草稿 {counts.draft}。置顶文章会排在首页和博客列表最前。</p>
          </div>
          <a class="btn" href="/admin/posts/new"><Icon name="plus" class="ic ic-sm" />写文章</a>
        </div>
        <div class="toolbar">
          <div class="tabs">
            <a class={`tab ${!statusFilter ? 'active' : ''}`} href={tabHref('')}>全部 <span class="count">{counts.all}</span></a>
            <a class={`tab ${statusFilter === 'published' ? 'active' : ''}`} href={tabHref('published')}>已发布 <span class="count">{counts.published}</span></a>
            <a class={`tab ${statusFilter === 'scheduled' ? 'active' : ''}`} href={tabHref('scheduled')}>定时 <span class="count">{counts.scheduled}</span></a>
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
                    <td>
                      <span class={`badge ${p.status === 'published' ? 'ok' : p.status === 'scheduled' ? 'warn' : ''}`}>
                        {p.status === 'published' ? '已发布' : p.status === 'scheduled' ? '定时' : '草稿'}
                      </span>
                      {p.status === 'scheduled' && p.publish_at ? <div class="muted small">{fmtDateTime(p.publish_at)}</div> : null}
                    </td>
                    <td>{p.tags}</td>
                    <td>{p.views}</td>
                    <td>{fmtDate(p.published_at || p.created_at)}</td>
                    <td class="actions">
                      <a class="btn btn-sm ghost" href={`/admin/posts/${p.id}/edit`}>编辑</a>
                      {p.status !== 'published' && p.preview_token ? <a class="btn btn-sm ghost" href={`/blog/${encodeURIComponent(p.slug)}?preview=${encodeURIComponent(p.preview_token)}`} target="_blank" rel="noopener">预览</a> : null}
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
    return c.html(<PostFormPage settings={settings} user={c.get('user')} post={null} categories={cats ?? []} counts={c.get('nav')} ok={ok} err={err} nonce={c.get('nonce')} />)
  })

  app.get('/admin/posts/:id/edit', async (c) => {
    const db = c.env.DB
    const post = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(toInt(c.req.param('id'))).first<Post>()
    if (!post) return c.notFound()
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: cats } = await db.prepare('SELECT * FROM categories ORDER BY sort DESC, id ASC').all<Category>()
    const revCount = (await db.prepare('SELECT COUNT(*) AS n FROM post_revisions WHERE post_id = ?').bind(post.id).first<{ n: number }>())?.n ?? 0
    return c.html(<PostFormPage settings={settings} user={c.get('user')} post={post} categories={cats ?? []} counts={c.get('nav')} ok={ok} err={err} nonce={c.get('nonce')} revCount={revCount} />)
  })

  app.post('/admin/posts/save', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const user = c.get('user') as User
    const form = await c.req.parseBody()
    const id = toInt(form.id)
    const title = str(form.title).trim()
    const content = str(form.content)
    if (!title) return c.redirect(withMsg(id ? `/admin/posts/${id}/edit` : '/admin/posts/new', 'err', '标题不能为空'))
    const statusRaw = str(form.status)
    let status = statusRaw === 'published' ? 'published' : statusRaw === 'scheduled' ? 'scheduled' : 'draft'
    const tags = parseTags(str(form.tags)).join(',')
    const excerpt = str(form.excerpt).trim() || truncate(plainText(content), 120)
    const cover = str(form.cover).trim()
    const pinned = str(form.pinned) === '1' ? 1 : 0
    const catRaw = toInt(form.category_id)
    const catRow = catRaw > 0 ? await db.prepare('SELECT id FROM categories WHERE id = ?').bind(catRaw).first<{ id: number }>() : null
    const categoryId = catRow ? catRow.id : null
    const now = nowIso()
    const slugInput = str(form.slug).trim() || title
    let publishAt = parseDatetimeLocal(str(form.publish_at))
    if (status === 'scheduled') {
      if (!publishAt) return c.redirect(withMsg(id ? `/admin/posts/${id}/edit` : '/admin/posts/new', 'err', '定时发布需要填写发布时间'))
      if (publishAt <= now) {
        status = 'published'
        publishAt = null
      }
    } else {
      publishAt = null
    }
    const previewTokenOf = (existing?: string | null) => existing || randomString('abcdefghijklmnopqrstuvwxyz0123456789', 24)
    if (id) {
      const existing = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(id).first<Post>()
      if (!existing) return c.notFound()
      const slug = await uniqueSlug(db, 'posts', slugInput || existing.slug, id)
      const publishedAt = status === 'published' ? existing.published_at || now : existing.published_at
      const previewToken = previewTokenOf(existing.preview_token)
      // 先备份当前版本，再写入新内容；只保留最近 20 个历史版本
      await db
        .prepare('INSERT INTO post_revisions (post_id, title, excerpt, content, tags, cover, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, existing.title, existing.excerpt || '', existing.content || '', existing.tags || '', existing.cover || '', user.id, now)
        .run()
      await db
        .prepare('DELETE FROM post_revisions WHERE post_id = ? AND id NOT IN (SELECT id FROM post_revisions WHERE post_id = ? ORDER BY id DESC LIMIT 20)')
        .bind(id, id)
        .run()
      await db
        .prepare('UPDATE posts SET title = ?, slug = ?, excerpt = ?, content = ?, cover = ?, tags = ?, status = ?, pinned = ?, category_id = ?, published_at = ?, publish_at = ?, preview_token = ?, updated_at = ? WHERE id = ?')
        .bind(title, slug, excerpt, content, cover, tags, status, pinned, categoryId, publishedAt, publishAt, previewToken, now, id)
        .run()
      await bumpCacheVersion(db)
      await audit(db, user, 'post_save', `post:${id}`, `${title}（${status}）`, ipOf(c))
      const okMsg =
        status === 'scheduled' ? `文章已保存并定时发布：${fmtDateTime(publishAt)}` : status === 'published' ? '文章已更新，前台已生效' : '草稿已保存'
      return c.redirect(withMsg(`/admin/posts/${id}/edit`, 'ok', okMsg))
    }
    const slug = await uniqueSlug(db, 'posts', slugInput || genSlug('post'))
    const previewToken = previewTokenOf(null)
    const created = await db
      .prepare(
        'INSERT INTO posts (slug, title, excerpt, content, cover, tags, status, pinned, category_id, published_at, publish_at, preview_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
      )
      .bind(slug, title, excerpt, content, cover, tags, status, pinned, categoryId, status === 'published' ? now : null, publishAt, previewToken, now, now)
      .first<{ id: number }>()
    await bumpCacheVersion(db)
    await audit(db, user, 'post_create', `post:${created?.id ?? 0}`, `${title}（${status}）`, ipOf(c))
    const okMsg =
      status === 'scheduled'
        ? `文章已保存，将在 ${fmtDateTime(publishAt)} 自动发布`
        : status === 'published'
          ? '文章已发布，前台现在可以访问'
          : '草稿已保存，可在下方复制预览链接分享'
    return c.redirect(withMsg(`/admin/posts/${created?.id ?? 0}/edit`, 'ok', okMsg))
  })

  app.get('/admin/posts/:id/revisions', async (c) => {
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const post = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(id).first<Post>()
    if (!post) return c.notFound()
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: revs } = await db
      .prepare('SELECT r.*, u.email AS editor FROM post_revisions r LEFT JOIN users u ON u.id = r.created_by WHERE r.post_id = ? ORDER BY r.id DESC LIMIT 30')
      .bind(id)
      .all<{ id: number; title: string; excerpt: string; content: string; tags: string; cover: string; created_by: number | null; created_at: string; editor: string | null }>()
    return c.html(
      <AdminLayout nonce={c.get('nonce')} title={`版本历史 · ${post.title}`} settings={settings} user={c.get('user')} tab="posts" ok={ok} err={err} counts={c.get('nav')}>
        <a class="back" href={`/admin/posts/${id}/edit`}>← 返回编辑文章</a>
        <div class="page-head">
          <h1>版本历史</h1>
          <p>每次保存文章前会自动备份旧版本，最多保留最近 20 个版本。当前版本约 {plainText(post.content || '').length} 字。</p>
        </div>
        {revs.length === 0 ? <p class="empty">还没有历史版本，修改并保存文章后会自动生成。</p> : (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>保存时间</th><th>标题</th><th>内容摘要</th><th>字数</th><th>编辑者</th><th>操作</th></tr></thead>
              <tbody>
                {revs.map((rv) => (
                  <tr>
                    <td>{fmtDateTime(rv.created_at)}</td>
                    <td>{rv.title}</td>
                    <td class="muted small">{truncate(plainText(rv.content || ''), 40)}</td>
                    <td>{plainText(rv.content || '').length}</td>
                    <td>{rv.editor || '—'}</td>
                    <td>
                      <form method="post" action={`/admin/posts/${id}/revisions/${rv.id}/restore`} class="inline-form" data-confirm="用这个版本覆盖当前文章？当前内容会先保存为一个新的历史版本。">
                        <button class="btn btn-sm ghost" type="submit">恢复此版本</button>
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

  app.post('/admin/posts/:id/revisions/:rid/restore', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const rid = toInt(c.req.param('rid'))
    const user = c.get('user') as User
    const post = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(id).first<Post>()
    const rv = await db
      .prepare('SELECT * FROM post_revisions WHERE id = ? AND post_id = ?')
      .bind(rid, id)
      .first<{ id: number; title: string; excerpt: string; content: string; tags: string; cover: string }>()
    if (!post || !rv) return c.notFound()
    const now = nowIso()
    await db
      .prepare('INSERT INTO post_revisions (post_id, title, excerpt, content, tags, cover, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, post.title, post.excerpt || '', post.content || '', post.tags || '', post.cover || '', user.id, now)
      .run()
    await db
      .prepare('UPDATE posts SET title = ?, excerpt = ?, content = ?, tags = ?, cover = ?, updated_at = ? WHERE id = ?')
      .bind(rv.title, rv.excerpt, rv.content, rv.tags, rv.cover, now, id)
      .run()
    await bumpCacheVersion(db)
    await audit(db, user, 'post_restore', `post:${id}`, `revision:${rid}`, ipOf(c))
    return c.redirect(withMsg(`/admin/posts/${id}/edit`, 'ok', '已恢复到所选版本，当前内容已保存为新的历史版本'))
  })

  app.post('/admin/posts/:id/delete', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const id = toInt(c.req.param('id'))
    const post = await db.prepare('SELECT id, title FROM posts WHERE id = ?').bind(id).first<{ id: number; title: string }>()
    if (post) {
      await db.batch([
        db.prepare('DELETE FROM post_revisions WHERE post_id = ?').bind(id),
        db.prepare('DELETE FROM comments WHERE post_id = ?').bind(id),
        db.prepare('DELETE FROM post_views WHERE post_id = ?').bind(id),
        db.prepare('DELETE FROM posts WHERE id = ?').bind(id),
      ])
      await bumpCacheVersion(db)
      await audit(db, c.get('user') as User, 'post_delete', `post:${id}`, post.title, ipOf(c))
    }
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
    await bumpCacheVersion(db)
    await audit(db, c.get('user') as User, 'post_pin', `post:${id}`, next ? 'pin' : 'unpin', ipOf(c))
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
    await bumpCacheVersion(db)
    await audit(db, c.get('user') as User, 'post_status', `post:${id}`, next, ipOf(c))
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
      <AdminLayout nonce={c.get('nonce')} title="分类管理" settings={settings} user={c.get('user')} tab="categories" ok={ok} err={err} counts={c.get('nav')}>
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
    return c.html(<CategoryFormPage settings={settings} user={c.get('user')} category={null} counts={c.get('nav')} ok={ok} err={err} nonce={c.get('nonce')} />)
  })

  app.get('/admin/categories/:id/edit', async (c) => {
    const db = c.env.DB
    const category = await db.prepare('SELECT * FROM categories WHERE id = ?').bind(toInt(c.req.param('id'))).first<Category>()
    if (!category) return c.notFound()
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    return c.html(<CategoryFormPage settings={settings} user={c.get('user')} category={category} counts={c.get('nav')} ok={ok} err={err} nonce={c.get('nonce')} />)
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
      await bumpCacheVersion(db)
      await audit(db, c.get('user') as User, 'category_save', `category:${id}`, name, ipOf(c))
      return c.redirect(withMsg('/admin/categories', 'ok', '分类已更新'))
    }
    const slug = await uniqueSlug(db, 'categories', slugInput || genSlug('category'))
    await db
      .prepare('INSERT INTO categories (name, slug, description, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(name, slug, description, sort, now, now)
      .run()
    await bumpCacheVersion(db)
    await audit(db, c.get('user') as User, 'category_create', slug, name, ipOf(c))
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
    await bumpCacheVersion(db)
    await audit(db, c.get('user') as User, 'category_delete', `category:${id}`, '', ipOf(c))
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
      <AdminLayout nonce={c.get('nonce')} title="商品管理" settings={settings} user={c.get('user')} tab="products" ok={ok} err={err} counts={c.get('nav')}>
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
    return c.html(<ProductFormPage settings={settings} user={c.get('user')} product={null} counts={c.get('nav')} ok={ok} err={err} nonce={c.get('nonce')} />)
  })

  app.get('/admin/products/:id/edit', async (c) => {
    const db = c.env.DB
    const product = await db.prepare('SELECT * FROM products WHERE id = ?').bind(toInt(c.req.param('id'))).first<Product>()
    if (!product) return c.notFound()
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    return c.html(<ProductFormPage settings={settings} user={c.get('user')} product={product} counts={c.get('nav')} ok={ok} err={err} nonce={c.get('nonce')} />)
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
    const category = str(form.category).trim().slice(0, 40)
    const limitPerUser = Math.max(0, toInt(form.limit_per_user, 0))
    const now = nowIso()
    const slugInput = str(form.slug).trim() || title
    const user = c.get('user') as User
    if (id) {
      const existing = await db.prepare('SELECT * FROM products WHERE id = ?').bind(id).first<Product>()
      if (!existing) return c.notFound()
      const slug = await uniqueSlug(db, 'products', slugInput || existing.slug, id)
      await db
        .prepare('UPDATE products SET title = ?, slug = ?, summary = ?, description = ?, cover = ?, price_points = ?, delivery_type = ?, delivery_text = ?, stock = ?, status = ?, sort = ?, category = ?, limit_per_user = ?, updated_at = ? WHERE id = ?')
        .bind(title, slug, summary, description, cover, price, deliveryType, deliveryText, stockInput, status, sort, category, limitPerUser, now, id)
        .run()
      await recomputeCardStock(db, id)
      await bumpCacheVersion(db)
      await audit(db, user, 'product_save', `product:${id}`, `${title}（${price} 积分）`, ipOf(c))
      const fresh = await db.prepare('SELECT stock FROM products WHERE id = ?').bind(id).first<{ stock: number }>()
      if (fresh && fresh.stock > 0) await notifyStockAlerts(c.env, db, { productId: id, ctx: ctxOf(c) })
      return c.redirect(withMsg('/admin/products', 'ok', '商品已更新'))
    }
    const slug = await uniqueSlug(db, 'products', slugInput || genSlug('product'))
    const created = await db
      .prepare('INSERT INTO products (slug, title, summary, description, cover, price_points, stock, delivery_type, delivery_text, status, sort, category, limit_per_user, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(slug, title, summary, description, cover, price, stockInput, deliveryType, deliveryText, status, sort, category, limitPerUser, now, now)
      .first<{ id: number }>()
    await bumpCacheVersion(db)
    await audit(db, user, 'product_create', `product:${created?.id ?? 0}`, title, ipOf(c))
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
    await bumpCacheVersion(db)
    await audit(db, c.get('user') as User, 'product_status', `product:${id}`, next, ipOf(c))
    return c.redirect(withMsg(safeBack(str(form.back), '/admin/products'), 'ok', next === 'active' ? '商品已上架' : '商品已下架'))
  })

  app.post('/admin/products/:id/delete', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const product = await db.prepare('SELECT title FROM products WHERE id = ?').bind(id).first<{ title: string }>()
    await db.batch([
      db.prepare('DELETE FROM product_cards WHERE product_id = ?').bind(id),
      db.prepare('DELETE FROM stock_alerts WHERE product_id = ?').bind(id),
      db.prepare('DELETE FROM products WHERE id = ?').bind(id),
    ])
    await bumpCacheVersion(db)
    await audit(db, c.get('user') as User, 'product_delete', `product:${id}`, product?.title || '', ipOf(c))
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
      <AdminLayout nonce={c.get('nonce')} title={`卡密 · ${product.title}`} settings={settings} user={c.get('user')} tab="products" ok={ok} err={err} counts={c.get('nav')}>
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
    if (fresh.length) {
      await bumpCacheVersion(db)
      await audit(db, c.get('user') as User, 'cards_import', `product:${id}`, `+${fresh.length}`, ipOf(c))
      await notifyStockAlerts(c.env, db, { productId: id, ctx: ctxOf(c) })
    }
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
    await bumpCacheVersion(db)
    await audit(db, c.get('user') as User, 'card_delete', `card:${card.id}`, `product:${card.product_id}`, ipOf(c))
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
      <AdminLayout nonce={c.get('nonce')} title="兑换码" settings={settings} user={c.get('user')} tab="codes" ok={ok} err={err} counts={c.get('nav')}>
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
    await audit(db, user, 'codes_generate', `batch:${batchId}`, `${name} × ${quantity}（${points} 积分/码）`, ipOf(c))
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
      <AdminLayout nonce={c.get('nonce')} title={`兑换码 · ${batch.name}`} settings={settings} user={c.get('user')} tab="codes" ok={ok} err={err} counts={c.get('nav')}>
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
    await audit(db, c.get('user') as User, 'codes_revoke', `batch:${id}`, `停用 ${res.meta.changes ?? 0} 个`, ipOf(c))
    return c.redirect(withMsg('/admin/codes', 'ok', `已停用 ${res.meta.changes ?? 0} 个未使用兑换码`))
  })

  // ---------- Orders ----------
  const ORDER_PAGE_SIZE = 50
  const buildOrderQuery = (c: any) => {
    const q = str(c.req.query('q')).trim()
    const status = str(c.req.query('status')).trim()
    const mail = str(c.req.query('mail')).trim()
    const from = str(c.req.query('from')).trim()
    const to = str(c.req.query('to')).trim()
    const where: string[] = ['1 = 1']
    const binds: Array<string | number> = []
    if (status === 'pending') where.push("o.status NOT IN ('delivered','refunded')")
    else if (status === 'delivered' || status === 'refunded') {
      where.push('o.status = ?')
      binds.push(status)
    }
    if (mail === 'sent') where.push("o.mail_status = 'sent'")
    else if (mail === 'failed') where.push("o.mail_status = 'failed'")
    else if (mail === 'unsent') where.push("COALESCE(o.mail_status, '') IN ('', 'skipped')")
    if (q) {
      where.push('(o.order_no LIKE ? OR o.product_title LIKE ? OR u.email LIKE ? OR o.coupon_code LIKE ?)')
      binds.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`)
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(from)) {
      const d = new Date(`${from}T00:00:00+08:00`)
      if (!Number.isNaN(d.getTime())) {
        where.push('o.created_at >= ?')
        binds.push(d.toISOString())
      }
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      const e = endOfDay(to)
      if (e) {
        where.push('o.created_at <= ?')
        binds.push(e)
      }
    }
    return { q, status, mail, from, to, whereSql: where.join(' AND '), binds }
  }

  app.get('/admin/orders', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const f = buildOrderQuery(c)
    const page = Math.max(1, toInt(c.req.query('page'), 1))
    const total = (await db.prepare(`SELECT COUNT(*) AS n FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE ${f.whereSql}`).bind(...f.binds).first<{ n: number }>())?.n ?? 0
    const totalPages = Math.max(1, Math.ceil(total / ORDER_PAGE_SIZE))
    const safePage = Math.min(page, totalPages)
    const { results: orders } = await db
      .prepare(
        `SELECT o.*, u.email FROM orders o LEFT JOIN users u ON u.id = o.user_id
         WHERE ${f.whereSql} ORDER BY o.id DESC LIMIT ? OFFSET ?`,
      )
      .bind(...f.binds, ORDER_PAGE_SIZE, (safePage - 1) * ORDER_PAGE_SIZE)
      .all<any>()
    const sumRow = await db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN o.status != 'refunded' THEN o.points_cost ELSE 0 END), 0) AS points,
                COALESCE(SUM(CASE WHEN o.status = 'refunded' THEN 1 ELSE 0 END), 0) AS refunded
         FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE ${f.whereSql}`,
      )
      .bind(...f.binds)
      .first<{ points: number; refunded: number }>()
    const qsOf = (pageNum: number) => {
      const sp = new URLSearchParams()
      if (f.q) sp.set('q', f.q)
      if (f.status) sp.set('status', f.status)
      if (f.mail) sp.set('mail', f.mail)
      if (f.from) sp.set('from', f.from)
      if (f.to) sp.set('to', f.to)
      if (pageNum > 1) sp.set('page', String(pageNum))
      const qs = sp.toString()
      return `/admin/orders${qs ? `?${qs}` : ''}`
    }
    const here = qsOf(safePage)
    const exportSp = new URLSearchParams()
    if (f.q) exportSp.set('q', f.q)
    if (f.status) exportSp.set('status', f.status)
    if (f.mail) exportSp.set('mail', f.mail)
    if (f.from) exportSp.set('from', f.from)
    if (f.to) exportSp.set('to', f.to)
    return c.html(
      <AdminLayout nonce={c.get('nonce')} title="订单管理" settings={settings} user={c.get('user')} tab="orders" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head row-between">
          <div>
            <h1>订单管理</h1>
            <p>共 {total} 笔订单 · 实收积分 {Number(sumRow?.points || 0)} · 已退款 {Number(sumRow?.refunded || 0)} 笔。下单后交付内容会自动发送到买家邮箱，可按订单号在提货页自助提取；发送失败的邮件定时任务会自动重试，也可点「补发邮件」。</p>
          </div>
          <a class="btn ghost" href={`/admin/orders/export.csv${exportSp.toString() ? `?${exportSp.toString()}` : ''}`}>导出 CSV</a>
        </div>
        <form method="get" action="/admin/orders" class="search-form order-filter" role="search">
          <select name="status" aria-label="按状态筛选">
            <option value="" selected={!f.status}>全部状态</option>
            <option value="delivered" selected={f.status === 'delivered'}>已发货</option>
            <option value="refunded" selected={f.status === 'refunded'}>已退款</option>
            <option value="pending" selected={f.status === 'pending'}>待处理</option>
          </select>
          <select name="mail" aria-label="按邮件发货状态筛选">
            <option value="" selected={!f.mail}>全部邮件状态</option>
            <option value="sent" selected={f.mail === 'sent'}>邮件已发送</option>
            <option value="failed" selected={f.mail === 'failed'}>邮件发送失败</option>
            <option value="unsent" selected={f.mail === 'unsent'}>未发送（未配服务/无邮箱）</option>
          </select>
          <input type="date" name="from" value={f.from} aria-label="开始日期" autocomplete="off" />
          <input type="date" name="to" value={f.to} aria-label="结束日期" autocomplete="off" />
          <input type="search" name="q" value={f.q} placeholder="订单号 / 商品 / 用户邮箱 / 优惠券…" aria-label="搜索订单" autocomplete="off" enterkeyhint="search" />
          <button class="btn btn-sm ghost" type="submit">筛选</button>
        </form>
        {orders.length === 0 ? <p class="empty">{f.q || f.status || f.mail || f.from || f.to ? '没有符合条件的订单。' : '还没有订单。'}</p> : (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>时间</th><th>订单号</th><th>用户</th><th>商品</th><th>积分</th><th>状态</th><th>交付内容</th><th>操作</th></tr></thead>
              <tbody>
                {orders.map((o: any) => (
                  <tr>
                    <td>{fmtDateTime(o.created_at)}</td>
                    <td><code>{o.order_no}</code></td>
                    <td>{o.email || `#${o.user_id}`}</td>
                    <td>{o.product_title}</td>
                    <td>
                      {o.points_cost}
                      {Number(o.discount_points || 0) > 0 ? <div class="muted small">原价 {Number(o.points_cost) + Number(o.discount_points)} · 券 {o.coupon_code} -{o.discount_points}</div> : null}
                    </td>
                    <td>
                      <span class={`badge ${o.status === 'delivered' ? 'ok' : o.status === 'refunded' ? 'bad' : ''}`}>{o.status === 'delivered' ? '已发货' : o.status === 'refunded' ? '已退款' : '处理中'}</span>
                      {o.refunded_at ? <div class="muted small">{fmtDateTime(o.refunded_at)}{o.refund_note ? ` · ${o.refund_note}` : ''}</div> : null}
                      <div class="muted small">邮件：{orderMailLabel(o)}{o.mail_status === 'sent' && o.mail_sent_at ? `（${fmtDateTime(o.mail_sent_at)}）` : ''}</div>
                    </td>
                    <td>
                      <details class="order-delivery">
                        <summary>{truncate(o.delivery_content, 18)}</summary>
                        <pre class="code-box">{o.delivery_content}</pre>
                      </details>
                    </td>
                    <td class="actions">
                      <form method="post" action={`/admin/orders/${o.id}/resend`} class="inline-form">
                        <input type="hidden" name="back" value={here} />
                        <button class="btn btn-sm ghost" type="submit">补发邮件</button>
                      </form>
                      <a class="btn btn-sm ghost" href={`/pickup?order=${o.order_no}`} target="_blank" rel="noopener">
                        提货页
                      </a>
                      {o.status !== 'refunded' ? (
                        <form method="post" action={`/admin/orders/${o.id}/refund`} class="inline-form" data-confirm="确定为该订单退积分？积分退回用户账户，订单标记为已退款，已发出的卡密会作废、文本商品恢复库存，并邮件通知买家。此操作不可撤销。">
                          <input type="hidden" name="back" value={here} />
                          <input class="refund-points-input" type="number" name="refund_points" min="0" placeholder="部分退分（留空全退）" aria-label="退款积分数（留空全额退款）" inputmode="numeric" autocomplete="off" />
                          <input type="text" name="note" placeholder="退款原因（可选）" maxlength={60} aria-label="退款原因" autocomplete="off" />
                          <button class="btn btn-sm danger" type="submit">退积分</button>
                        </form>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {totalPages > 1 ? (
          <nav class="pager" aria-label="分页导航">
            {safePage > 1 ? <a class="btn ghost btn-sm" href={qsOf(safePage - 1)} rel="prev">← 上一页</a> : <span class="btn ghost btn-sm disabled" aria-disabled="true">← 上一页</span>}
            <span class="pager-info muted small">第 {safePage} / {totalPages} 页</span>
            {safePage < totalPages ? <a class="btn ghost btn-sm" href={qsOf(safePage + 1)} rel="next">下一页 →</a> : <span class="btn ghost btn-sm disabled" aria-disabled="true">下一页 →</span>}
          </nav>
        ) : null}
      </AdminLayout>,
    )
  })

  app.get('/admin/orders/export.csv', async (c) => {
    const db = c.env.DB
    const f = buildOrderQuery(c)
    const { results: orders } = await db
      .prepare(`SELECT o.*, u.email FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE ${f.whereSql} ORDER BY o.id DESC LIMIT 5000`)
      .bind(...f.binds)
      .all<any>()
    const rows = ['订单号,下单时间,用户邮箱,商品,实付积分,优惠券,券抵扣,状态,交付内容,退款时间,退款备注,邮件状态,邮件发送时间,邮件错误']
    for (const o of orders ?? []) {
      rows.push(
        [o.order_no, o.created_at, o.email || '', o.product_title, o.points_cost, o.coupon_code || '', o.discount_points || 0, o.status, o.delivery_content, o.refunded_at || '', o.refund_note || '', o.mail_status || '', o.mail_sent_at || '', o.mail_error || '']
          .map(csvCell)
          .join(','),
      )
    }
    return new Response('\uFEFF' + rows.join('\r\n') + '\r\n', {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="orders-${bjDay()}.csv"`,
        'Cache-Control': 'no-store',
      },
    })
  })

  app.post('/admin/orders/:id/resend', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const back = safeBack(str(form.back), '/admin/orders')
    const id = toInt(c.req.param('id'))
    const order = await db
      .prepare('SELECT o.*, u.email FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE o.id = ?')
      .bind(id)
      .first<Order & { email: string | null }>()
    if (!order) return c.notFound()
    if (order.status === 'refunded') return c.redirect(withMsg(back, 'err', '该订单已退款，交付内容已作废，不能再补发邮件'))
    if (!order.email) return c.redirect(withMsg(back, 'err', '订单用户没有邮箱，无法补发'))
    const cfg = await mailConfig(c.env)
    if (!cfg.ready) return c.redirect(withMsg(back, 'err', '未配置邮件服务，无法补发；请先到「站点设置 → 邮件服务」配置发信方式（Resend 或 SMTP），或直接展开交付内容复制给用户'))
    const settings = await getSettings(db)
    const siteUrl = settings.site_url || new URL(c.req.url).origin
    const mail = await deliverOrderMail(c.env, order, order.email, settings, { origin: siteUrl, cfg })
    await audit(db, c.get('user') as User, 'order_resend', order.order_no, order.email, ipOf(c))
    if (!mail.ok) return c.redirect(withMsg(back, 'err', `补发失败：${mail.error}；可直接展开交付内容复制给用户`))
    return c.redirect(withMsg(back, 'ok', `已向 ${order.email} 补发订单 ${order.order_no} 的交付内容`))
  })

  app.post('/admin/orders/:id/refund', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const back = safeBack(str(form.back), '/admin/orders')
    const id = toInt(c.req.param('id'))
    const admin = c.get('user') as User
    const note = str(form.note).trim().slice(0, 60) || '管理员退款'
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first<Order>()
    if (!order) return c.notFound()
    if (order.status === 'refunded') return c.redirect(withMsg(back, 'err', '该订单已经退过积分了'))
    // 可选：只退部分积分（留空或大于实付则按实付全额退）
    const partialRaw = str(form.refund_points).trim()
    const partial = /^\d{1,9}$/.test(partialRaw) ? Number.parseInt(partialRaw, 10) : 0
    const full = Math.max(0, Number(order.points_cost || 0))
    const refund = partial > 0 && partial < full ? partial : full
    const now = nowIso()
    const upd = await db
      .prepare("UPDATE orders SET status = 'refunded', refunded_at = ?, refund_note = ?, updated_at = ? WHERE id = ? AND status != 'refunded'")
      .bind(now, refund < full ? `${note}（部分退款 ${refund}/${full}）` : note, now, id)
      .run()
    if ((upd.meta.changes ?? 0) !== 1) return c.redirect(withMsg(back, 'err', '该订单已经退过积分了'))
    // 收回交付物：已发出的卡密作废（disabled 保留追溯），文本商品恢复库存
    let revokedCards = 0
    const soldCards = await db.prepare("SELECT id FROM product_cards WHERE order_id = ? AND status = 'sold'").bind(id).all<{ id: number }>()
    for (const card of soldCards.results ?? []) {
      const r = await db.prepare("UPDATE product_cards SET status = 'disabled' WHERE id = ? AND status = 'sold'").bind(card.id).run()
      if ((r.meta.changes ?? 0) === 1) revokedCards++
    }
    let restoredStock = 0
    if (revokedCards > 0 && order.product_id) {
      await recomputeCardStock(db, order.product_id)
    } else if (order.product_id && order.delivery_type === 'text') {
      const r = await db.prepare('UPDATE products SET stock = stock + 1, updated_at = ? WHERE id = ? AND stock >= 0').bind(now, order.product_id).run()
      restoredStock = r.meta.changes ?? 0
    }
    // 释放优惠券核销（券可再次使用，已用次数回退）
    if (order.coupon_code) {
      const rel = await db.prepare('DELETE FROM coupon_redemptions WHERE order_id = ?').bind(id).run()
      if ((rel.meta.changes ?? 0) > 0) {
        await db.prepare('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE code = ?').bind(order.coupon_code).run()
      }
    }
    // 退积分
    if (refund > 0) {
      await db.prepare('UPDATE users SET points = points + ? WHERE id = ?').bind(refund, order.user_id).run()
      const fresh = await db.prepare('SELECT points FROM users WHERE id = ?').bind(order.user_id).first<{ points: number }>()
      await db
        .prepare("INSERT INTO point_logs (user_id, delta, balance_after, type, ref, note, created_at) VALUES (?, ?, ?, 'refund', ?, ?, ?)")
        .bind(order.user_id, refund, fresh?.points ?? 0, order.order_no, `订单退款：${order.product_title}（${note}）`, now)
        .run()
    }
    // 邮件通知买家（含退款说明与作废提示；发信失败不影响退款）
    const buyer = await db.prepare('SELECT email, status FROM users WHERE id = ?').bind(order.user_id).first<{ email: string; status?: string }>()
    const buyerEmail = buyer && buyer.status !== 'deleted' && !/@deleted\.invalid$/i.test(buyer.email) ? buyer.email : ''
    try {
      const cfg = await mailConfig(c.env)
      if (cfg.ready && buyerEmail) {
        const settings = await getSettings(db)
        const refunded = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first<Order>()
        if (refunded) {
          const m = refundMailText(refunded, settings.site_name || '逆行者AI', settings.site_url || new URL(c.req.url).origin)
          void sendMail(c.env, buyerEmail, m.subject, m.text, ctxOf(c), cfg)
        }
      }
    } catch {
      // ignore
    }
    await bumpCacheVersion(db)
    await audit(db, admin, 'order_refund', order.order_no, `${refund} 积分 · 作废卡密 ${revokedCards} 张 · 恢复库存 ${restoredStock} · ${note}`, ipOf(c))
    const extras = [revokedCards > 0 ? `作废 ${revokedCards} 张卡密` : '', restoredStock > 0 ? '恢复 1 件库存' : ''].filter(Boolean).join('，')
    return c.redirect(withMsg(back, 'ok', `已退回 ${refund} 积分${extras ? `，${extras}` : ''}，订单 ${order.order_no} 标记为已退款${buyerEmail ? '，已邮件通知买家' : ''}`))
  })

  // ---------- Users ----------
  app.get('/admin/users', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const q = str(c.req.query('q')).trim().slice(0, 60)
    const statusFilter = str(c.req.query('status')).trim()
    const page = Math.max(1, toInt(c.req.query('page'), 1))
    const PAGE = 30
    const conds: string[] = ['1 = 1']
    const binds: Array<string | number> = []
    if (q) {
      conds.push('(email LIKE ? OR nickname LIKE ? OR invite_code LIKE ?)')
      binds.push(`%${q}%`, `%${q}%`, `%${q}%`)
    }
    if (statusFilter === 'banned' || statusFilter === 'deleted') {
      conds.push('status = ?')
      binds.push(statusFilter)
    } else if (statusFilter === 'active') {
      conds.push("COALESCE(status, 'active') = 'active'")
    }
    const whereSql = conds.join(' AND ')
    const total = (await db.prepare(`SELECT COUNT(*) AS n FROM users WHERE ${whereSql}`).bind(...binds).first<{ n: number }>())?.n ?? 0
    const totalPages = Math.max(1, Math.ceil(total / PAGE))
    const safePage = Math.min(page, totalPages)
    const { results: users } = await db
      .prepare(
        `SELECT id, email, nickname, role, points, created_at, last_login_at, invite_code, invited_by, totp_enabled, status, avatar FROM users
         WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
      )
      .bind(...binds, PAGE, (safePage - 1) * PAGE)
      .all<User>()
    const qsOf = (p: number) => {
      const sp = new URLSearchParams()
      if (q) sp.set('q', q)
      if (statusFilter) sp.set('status', statusFilter)
      if (p > 1) sp.set('page', String(p))
      const s = sp.toString()
      return `/admin/users${s ? `?${s}` : ''}`
    }
    return c.html(
      <AdminLayout nonce={c.get('nonce')} title="用户管理" settings={settings} user={c.get('user')} tab="users" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head">
          <h1>用户管理</h1>
          <p>共 {total} 位用户。可调整积分、生成重置链接、查看详情、封禁 / 解封、设置管理员或注销（匿名化）账号；封禁会让该用户立即下线且无法登录。</p>
        </div>
        <form method="get" action="/admin/users" class="search-form" role="search">
          <input type="search" name="q" value={q} placeholder="搜索邮箱 / 昵称 / 邀请码…" aria-label="搜索用户" autocomplete="off" enterkeyhint="search" />
          <label class="sr-only" for="user-status">账号状态</label>
          <select id="user-status" name="status" class="select-sm">
            <option value="" selected={!statusFilter}>全部状态</option>
            <option value="active" selected={statusFilter === 'active'}>正常</option>
            <option value="banned" selected={statusFilter === 'banned'}>已封禁</option>
            <option value="deleted" selected={statusFilter === 'deleted'}>已注销</option>
          </select>
          <button class="btn btn-sm ghost" type="submit">搜索</button>
        </form>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>ID</th><th>邮箱</th><th>昵称</th><th>角色</th><th>积分</th><th>状态</th><th>2FA</th><th>注册时间</th><th>调整积分</th><th>操作</th></tr></thead>
            <tbody>
              {users.map((u) => {
                const st = u.status || 'active'
                return (
                  <tr>
                    <td>{u.id}</td>
                    <td><a href={`/admin/users/${u.id}`}>{u.email}</a></td>
                    <td>{u.nickname}</td>
                    <td>{u.role === 'admin' ? '管理员' : '用户'}</td>
                    <td><strong>{u.points}</strong></td>
                    <td>
                      {st === 'banned' ? <span class="badge bad">已封禁</span> : st === 'deleted' ? <span class="badge">已注销</span> : <span class="badge ok">正常</span>}
                    </td>
                    <td>{u.totp_enabled ? <span class="badge ok">已开启</span> : <span class="muted small">未开启</span>}</td>
                    <td>{fmtDate(u.created_at)}</td>
                    <td>
                      <form method="post" action={`/admin/users/${u.id}/points`} class="inline-form adjust-form">
                        <input type="number" name="delta" placeholder="+/-积分" aria-label={`为用户 ${u.email} 调整积分`} required inputmode="numeric" autocomplete="off" />
                        <input type="text" name="note" placeholder="原因" aria-label="调整原因" maxlength={60} autocomplete="off" />
                        <button class="btn btn-sm" type="submit">调整</button>
                      </form>
                    </td>
                    <td>
                      <div class="row-actions">
                        <a class="btn btn-sm ghost" href={`/admin/users/${u.id}`}>详情</a>
                        <form method="post" action={`/admin/users/${u.id}/reset-link`} class="inline-form">
                          <button class="btn btn-sm ghost" type="submit">生成重置链接</button>
                        </form>
                        {st === 'deleted' ? null : st === 'banned' ? (
                          <form method="post" action={`/admin/users/${u.id}/unban`} class="inline-form">
                            <button class="btn btn-sm ghost" type="submit">解封</button>
                          </form>
                        ) : u.role === 'admin' ? null : (
                          <form method="post" action={`/admin/users/${u.id}/ban`} class="inline-form" data-confirm="封禁后该用户会立即下线且无法登录，确定封禁？">
                            <button class="btn btn-sm danger" type="submit">封禁</button>
                          </form>
                        )}
                        {st === 'deleted' ? null : u.role === 'admin' ? (
                          <form method="post" action={`/admin/users/${u.id}/role`} class="inline-form" data-confirm="确定取消该用户的管理员权限？">
                            <input type="hidden" name="role" value="user" />
                            <button class="btn btn-sm ghost" type="submit">取消管理员</button>
                          </form>
                        ) : (
                          <form method="post" action={`/admin/users/${u.id}/role`} class="inline-form" data-confirm="确定把该用户设为管理员？管理员可访问整个后台。">
                            <input type="hidden" name="role" value="admin" />
                            <button class="btn btn-sm ghost" type="submit">设为管理员</button>
                          </form>
                        )}
                        {st === 'deleted' ? null : (
                          <form method="post" action={`/admin/users/${u.id}/delete`} class="inline-form" data-confirm="确定注销（匿名化）该用户？邮箱、昵称、头像与密码会被清除，无法恢复。">
                            <button class="btn btn-sm danger" type="submit">注销</button>
                          </form>
                        )}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        {totalPages > 1 ? (
          <nav class="pager" aria-label="分页导航">
            {safePage > 1 ? <a class="btn ghost btn-sm" href={qsOf(safePage - 1)} rel="prev">← 上一页</a> : <span class="btn ghost btn-sm disabled" aria-disabled="true">← 上一页</span>}
            <span class="pager-info muted small">第 {safePage} / {totalPages} 页</span>
            {safePage < totalPages ? <a class="btn ghost btn-sm" href={qsOf(safePage + 1)} rel="next">下一页 →</a> : <span class="btn ghost btn-sm disabled" aria-disabled="true">下一页 →</span>}
          </nav>
        ) : null}
      </AdminLayout>,
    )
  })

  app.get('/admin/users/:id', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const id = toInt(c.req.param('id'))
    const u = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<User>()
    if (!u) return c.notFound()
    const { results: orders } = await db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 20').bind(id).all<Order>()
    const { results: logs } = await db
      .prepare('SELECT * FROM point_logs WHERE user_id = ? ORDER BY id DESC LIMIT 30')
      .bind(id)
      .all<{ id: number; delta: number; balance_after: number; type: string; note: string; created_at: string }>()
    const { results: comments } = await db
      .prepare(
        `SELECT c.id, c.author_name, c.content, c.status, c.created_at, p.title AS post_title, p.slug AS post_slug
         FROM comments c LEFT JOIN posts p ON p.id = c.post_id
         WHERE c.user_id = ? OR c.author_email = ? ORDER BY c.id DESC LIMIT 20`,
      )
      .bind(id, u.email)
      .all<{ id: number; author_name: string; content: string; status: string; created_at: string; post_title: string | null; post_slug: string | null }>()
    const { results: sessions } = await db
      .prepare('SELECT created_at, expires_at, user_agent FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 10')
      .bind(id, nowIso())
      .all<{ created_at: string; expires_at: string; user_agent: string | null }>()
    const orderTotal = (await db.prepare('SELECT COUNT(*) AS n FROM orders WHERE user_id = ?').bind(id).first<{ n: number }>())?.n ?? 0
    const st = u.status || 'active'
    return c.html(
      <AdminLayout nonce={c.get('nonce')} title={`用户：${u.nickname || u.email}`} settings={settings} user={c.get('user')} tab="users" counts={c.get('nav')}>
        <a class="back" href="/admin/users">← 返回用户管理</a>
        <div class="page-head">
          <h1>{u.nickname || u.email}</h1>
          <p>
            {u.email} · ID {u.id} · {u.role === 'admin' ? '管理员' : '普通用户'} ·{' '}
            {st === 'banned' ? <span class="badge bad">已封禁</span> : st === 'deleted' ? <span class="badge">已注销</span> : <span class="badge ok">正常</span>}
          </p>
        </div>
        <div class="stat-row">
          <div class="stat-card"><span class="stat-label">积分余额</span><strong class="stat-value">{u.points}</strong></div>
          <div class="stat-card"><span class="stat-label">订单数</span><strong class="stat-value">{orderTotal}</strong></div>
          <div class="stat-card"><span class="stat-label">注册时间</span><strong class="stat-value stat-value-sm">{fmtDate(u.created_at)}</strong></div>
          <div class="stat-card"><span class="stat-label">最近登录</span><strong class="stat-value stat-value-sm">{u.last_login_at ? fmtDate(u.last_login_at) : '从未'}</strong></div>
        </div>
        <section class="section">
          <h2>最近订单</h2>
          {orders.length === 0 ? (
            <p class="empty">还没有订单。</p>
          ) : (
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>订单号</th><th>商品</th><th>实付</th><th>状态</th><th>时间</th></tr></thead>
                <tbody>
                  {orders.map((o) => (
                    <tr>
                      <td><code>{o.order_no}</code></td>
                      <td>{o.product_title}</td>
                      <td>{o.points_cost}</td>
                      <td>{o.status === 'refunded' ? <span class="badge bad">已退款</span> : <span class="badge ok">已完成</span>}</td>
                      <td>{fmtDateTime(o.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        <section class="section">
          <h2>积分流水（最近 30 条）</h2>
          {logs.length === 0 ? (
            <p class="empty">暂无积分记录。</p>
          ) : (
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>时间</th><th>类型</th><th>变动</th><th>余额</th><th>说明</th></tr></thead>
                <tbody>
                  {logs.map((l) => (
                    <tr>
                      <td>{fmtDateTime(l.created_at)}</td>
                      <td>{l.type}</td>
                      <td>{l.delta >= 0 ? `+${l.delta}` : l.delta}</td>
                      <td>{l.balance_after}</td>
                      <td>{l.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        <section class="section">
          <h2>最近评论</h2>
          {comments.length === 0 ? (
            <p class="empty">还没有评论。</p>
          ) : (
            <ul class="comment-list">
              {comments.map((cm) => (
                <li class="comment">
                  <div class="comment-head">
                    <strong>{cm.author_name}</strong>
                    <span class="muted small">{fmtDateTime(cm.created_at)} · {cm.status === 'approved' ? '已通过' : cm.status === 'pending' ? '待审核' : cm.status}</span>
                  </div>
                  <p class="comment-body">{cm.content}</p>
                  {cm.post_title ? <p class="muted small">文章：{cm.post_slug ? <a href={`/blog/${encodeURIComponent(cm.post_slug)}`}>{cm.post_title}</a> : cm.post_title}</p> : null}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section class="section">
          <h2>活跃登录会话</h2>
          {sessions.length === 0 ? (
            <p class="empty">当前没有活跃会话。</p>
          ) : (
            <ul class="sess-list">
              {sessions.map((s) => (
                <li>
                  <div>
                    <strong>{fmtDateTime(s.created_at)} 登录</strong>
                    <div class="muted small">有效期至 {fmtDate(s.expires_at)} · {(s.user_agent || '未知浏览器').slice(0, 90)}</div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </AdminLayout>,
    )
  })

  app.post('/admin/users/:id/ban', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const admin = c.get('user') as User
    if (id === admin.id) return c.redirect(withMsg('/admin/users', 'err', '不能封禁自己'))
    const target = await db.prepare('SELECT id, email, role, status FROM users WHERE id = ?').bind(id).first<User>()
    if (!target) return c.notFound()
    if (target.role === 'admin') return c.redirect(withMsg('/admin/users', 'err', '不能封禁管理员，请先取消其管理员权限'))
    await db.prepare("UPDATE users SET status = 'banned' WHERE id = ?").bind(id).run()
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run()
    await db.prepare('DELETE FROM auth_tokens WHERE user_id = ?').bind(id).run()
    await audit(db, admin, 'user_ban', `user:${id}`, target.email, ipOf(c))
    return c.redirect(withMsg('/admin/users', 'ok', `已封禁 ${target.email}，其登录会话已全部失效`))
  })

  app.post('/admin/users/:id/unban', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const target = await db.prepare('SELECT id, email, status FROM users WHERE id = ?').bind(id).first<User>()
    if (!target) return c.notFound()
    await db.prepare("UPDATE users SET status = 'active' WHERE id = ?").bind(id).run()
    await audit(db, c.get('user') as User, 'user_unban', `user:${id}`, target.email, ipOf(c))
    return c.redirect(withMsg('/admin/users', 'ok', `已解封 ${target.email}`))
  })

  app.post('/admin/users/:id/role', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const admin = c.get('user') as User
    const form = await c.req.parseBody()
    const role = str(form.role) === 'admin' ? 'admin' : 'user'
    const target = await db.prepare('SELECT id, email, role, status FROM users WHERE id = ?').bind(id).first<User>()
    if (!target) return c.notFound()
    if (target.status === 'deleted') return c.redirect(withMsg('/admin/users', 'err', '该账号已注销，不能修改角色'))
    if (id === admin.id && role !== 'admin') return c.redirect(withMsg('/admin/users', 'err', '不能取消自己的管理员权限，请让另一位管理员操作'))
    if (target.role === 'admin' && role === 'user') {
      const others =
        (await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND id != ? AND COALESCE(status, 'active') != 'deleted'").bind(id).first<{ n: number }>())?.n ?? 0
      if (others === 0) return c.redirect(withMsg('/admin/users', 'err', '至少要保留一位管理员'))
    }
    await db.prepare('UPDATE users SET role = ? WHERE id = ?').bind(role, id).run()
    await audit(db, admin, 'user_role', `user:${id}`, `${target.role || 'user'} → ${role}`, ipOf(c))
    return c.redirect(withMsg('/admin/users', 'ok', `已将 ${target.email} 设为${role === 'admin' ? '管理员' : '普通用户'}`))
  })

  app.post('/admin/users/:id/delete', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const admin = c.get('user') as User
    if (id === admin.id) return c.redirect(withMsg('/admin/users', 'err', '不能在后台注销自己的账号，请到个人中心操作'))
    const target = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<User>()
    if (!target) return c.notFound()
    if (target.status === 'deleted') return c.redirect(withMsg('/admin/users', 'err', '该账号已经注销过了'))
    if (target.role === 'admin') {
      const others =
        (await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND id != ? AND COALESCE(status, 'active') != 'deleted'").bind(id).first<{ n: number }>())?.n ?? 0
      if (others === 0) return c.redirect(withMsg('/admin/users', 'err', '不能注销最后一位管理员'))
    }
    const anonEmail = `deleted-${target.id}@deleted.invalid`
    const anonInvite = `DEL-${target.id}-${randomString('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 4)}`
    await db
      .prepare("UPDATE users SET email = ?, password_hash = '', nickname = '已注销用户', avatar = '', totp_enabled = 0, totp_secret = NULL, totp_recovery = NULL, invite_code = ?, status = 'deleted' WHERE id = ?")
      .bind(anonEmail, anonInvite, id)
      .run()
    await db.prepare("UPDATE comments SET author_name = '已注销用户', author_email = '' WHERE user_id = ?").bind(id).run()
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run()
    await db.prepare('DELETE FROM auth_tokens WHERE user_id = ?').bind(id).run()
    await db.prepare('DELETE FROM email_codes WHERE email = ?').bind(target.email.toLowerCase()).run()
    await db.prepare('DELETE FROM stock_alerts WHERE email = ?').bind(target.email.toLowerCase()).run()
    await db.prepare('DELETE FROM post_likes WHERE user_id = ?').bind(id).run()
    await db.prepare('DELETE FROM post_favs WHERE user_id = ?').bind(id).run()
    await audit(db, admin, 'user_delete', `user:${id}`, target.email, ipOf(c))
    return c.redirect(withMsg('/admin/users', 'ok', `已注销 ${target.email}（邮箱、密码、昵称等已清除，订单与流水保留）`))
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
    await audit(db, admin, 'points_adjust', `user:${id}`, `${delta > 0 ? '+' : ''}${delta}（${note}）`, ipOf(c))
    return c.redirect(withMsg('/admin/users', 'ok', `已为用户 #${id} ${delta > 0 ? '增加' : '扣除'} ${Math.abs(delta)} 积分`))
  })

  app.post('/admin/users/:id/reset-link', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const target = await db.prepare('SELECT id, email FROM users WHERE id = ?').bind(id).first<User>()
    if (!target) return c.notFound()
    const raw = await createAuthToken(db, target.id, 'reset_link', 60 * 60 * 1000)
    const origin = new URL(c.req.url).origin
    const link = `${origin}/reset?token=${encodeURIComponent(raw)}`
    await audit(db, c.get('user') as User, 'admin_reset_link', `user:${target.id}`, target.email, ipOf(c))
    return c.redirect(withMsg('/admin/users', 'ok', `已为 ${target.email} 生成重置链接（60 分钟内有效，只能使用一次）：${link}`))
  })

  // ---------- API keys (MCP) ----------
  const loadKeyLogs = async (db: D1Database) =>
    (
      await db
        .prepare('SELECT l.*, k.name AS key_name FROM api_key_logs l LEFT JOIN api_keys k ON k.id = l.key_id ORDER BY l.id DESC LIMIT 30')
        .all<{ id: number; key_id: number | null; key_name: string | null; tool: string; ok: number; duration_ms: number; created_at: string }>()
    ).results ?? []

  app.get('/admin/keys', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: keys } = await db.prepare('SELECT * FROM api_keys ORDER BY id DESC LIMIT 100').all<ApiKey>()
    const logs = await loadKeyLogs(db)
    return c.html(<KeysPage settings={settings} user={c.get('user')} keys={keys} newKey="" counts={c.get('nav')} ok={ok} err={err} nonce={c.get('nonce')} logs={logs} />)
  })

  app.post('/admin/keys', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const name = str(form.name).trim().slice(0, 60) || 'MCP 密钥'
    const scope = str(form.scope) === 'read' ? 'read' : 'write'
    const raw = `nxz_${randomString('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 40)}`
    const prefix = raw.slice(0, 12)
    const hash = await sha256Hex(raw)
    const user = c.get('user') as User
    await db
      .prepare('INSERT INTO api_keys (name, prefix, key_hash, created_by, created_at, scope) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(name, prefix, hash, user.id, nowIso(), scope)
      .run()
    await audit(db, user, 'mcp_key_create', name, `scope=${scope}`, ipOf(c))
    const settings = await getSettings(db)
    const { results: keys } = await db.prepare('SELECT * FROM api_keys ORDER BY id DESC LIMIT 100').all<ApiKey>()
    const logs = await loadKeyLogs(db)
    return c.html(<KeysPage settings={settings} user={c.get('user')} keys={keys} newKey={raw} counts={c.get('nav')} nonce={c.get('nonce')} logs={logs} />)
  })

  app.post('/admin/keys/:id/revoke', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const id = toInt(c.req.param('id'))
    await c.env.DB.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').bind(nowIso(), id).run()
    await audit(c.env.DB, c.get('user') as User, 'mcp_key_revoke', `key:${id}`, '', ipOf(c))
    return c.redirect(withMsg('/admin/keys', 'ok', '密钥已吊销'))
  })

  // ---------- Comments ----------
  app.get('/admin/comments', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const rawStatus = str(c.req.query('status')).trim()
    const statusFilter = ['pending', 'approved', 'spam'].includes(rawStatus) ? rawStatus : ''
    const q = str(c.req.query('q')).trim()
    const page = Math.max(1, toInt(c.req.query('page'), 1))
    const where: string[] = ['1 = 1']
    const binds: string[] = []
    if (statusFilter) {
      where.push('cm.status = ?')
      binds.push(statusFilter)
    }
    if (q) {
      where.push('(cm.content LIKE ? OR cm.author_name LIKE ? OR cm.author_email LIKE ? OR p.title LIKE ?)')
      binds.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`)
    }
    const whereSql = where.join(' AND ')
    const total = (await db.prepare(`SELECT COUNT(*) AS n FROM comments cm LEFT JOIN posts p ON p.id = cm.post_id WHERE ${whereSql}`).bind(...binds).first<{ n: number }>())?.n ?? 0
    const totalPages = Math.max(1, Math.ceil(total / 50))
    const safePage = Math.min(page, totalPages)
    const { results: rows } = await db
      .prepare(
        `SELECT cm.*, p.title AS post_title, p.slug AS post_slug, u.email AS user_email
         FROM comments cm LEFT JOIN posts p ON p.id = cm.post_id LEFT JOIN users u ON u.id = cm.user_id
         WHERE ${whereSql} ORDER BY CASE cm.status WHEN 'pending' THEN 0 ELSE 1 END, cm.id DESC LIMIT 50 OFFSET ?`,
      )
      .bind(...binds, (safePage - 1) * 50)
      .all<{ id: number; post_id: number; user_id: number | null; author_name: string; author_email: string; content: string; status: string; ip_hash: string; created_at: string; post_title: string | null; post_slug: string | null; user_email: string | null }>()
    const countRows = await db.prepare('SELECT status, COUNT(*) AS n FROM comments GROUP BY status').all<{ status: string; n: number }>()
    const counts: Record<string, number> = { all: 0, pending: 0, approved: 0, spam: 0 }
    for (const r of countRows.results ?? []) {
      counts.all += Number(r.n)
      counts[r.status] = Number(r.n)
    }
    const tabHref = (st: string) => {
      const sp = new URLSearchParams()
      if (st) sp.set('status', st)
      if (q) sp.set('q', q)
      const qs = sp.toString()
      return `/admin/comments${qs ? `?${qs}` : ''}`
    }
    const pageHref = (n: number) => {
      const sp = new URLSearchParams()
      if (statusFilter) sp.set('status', statusFilter)
      if (q) sp.set('q', q)
      if (n > 1) sp.set('page', String(n))
      const qs = sp.toString()
      return `/admin/comments${qs ? `?${qs}` : ''}`
    }
    const here = pageHref(safePage)
    return c.html(
      <AdminLayout nonce={c.get('nonce')} title="评论管理" settings={settings} user={c.get('user')} tab="comments" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head">
          <h1>评论管理</h1>
          <p>评论默认先审后发（可在「设置 → 互动与积分」改为自动展示）。通过后才会出现在文章下方，并触发页面缓存刷新。</p>
        </div>
        <div class="toolbar">
          <div class="tabs">
            <a class={`tab ${!statusFilter ? 'active' : ''}`} href={tabHref('')}>全部 <span class="count">{counts.all}</span></a>
            <a class={`tab ${statusFilter === 'pending' ? 'active' : ''}`} href={tabHref('pending')}>待审核 <span class="count">{counts.pending}</span></a>
            <a class={`tab ${statusFilter === 'approved' ? 'active' : ''}`} href={tabHref('approved')}>已通过 <span class="count">{counts.approved}</span></a>
            <a class={`tab ${statusFilter === 'spam' ? 'active' : ''}`} href={tabHref('spam')}>垃圾评论 <span class="count">{counts.spam}</span></a>
          </div>
          <form method="get" action="/admin/comments" class="search-form" role="search">
            {statusFilter ? <input type="hidden" name="status" value={statusFilter} /> : null}
            <input type="search" name="q" value={q} placeholder="搜索内容 / 昵称 / 邮箱 / 文章…" aria-label="搜索评论" autocomplete="off" enterkeyhint="search" />
            <button class="btn btn-sm ghost" type="submit">搜索</button>
          </form>
        </div>
        {rows.length === 0 ? <p class="empty">{q || statusFilter ? '没有符合条件的评论。' : '还没有评论。'}</p> : (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>评论内容</th><th>评论人</th><th>文章</th><th>状态</th><th>时间</th><th>操作</th></tr></thead>
              <tbody>
                {rows.map((cm) => {
                  const viewUrl = cm.post_slug ? `/blog/${encodeURIComponent(cm.post_slug)}#comments` : ''
                  return (
                    <tr>
                      <td class="comment-cell">
                        <div class="comment-text">{cm.content}</div>
                        {cm.ip_hash ? <div class="muted small">IP 指纹 {cm.ip_hash}</div> : null}
                      </td>
                      <td>
                        {cm.author_name}
                        <div class="muted small">{cm.author_email || cm.user_email || '—'}</div>
                      </td>
                      <td>{cm.post_slug ? <a href={viewUrl} target="_blank" rel="noopener">{cm.post_title || `#${cm.post_id}`}</a> : <span class="muted">#{cm.post_id}（已删除）</span>}</td>
                      <td>
                        <span class={`badge ${cm.status === 'approved' ? 'ok' : cm.status === 'spam' ? 'bad' : 'warn'}`}>
                          {cm.status === 'approved' ? '已通过' : cm.status === 'spam' ? '垃圾' : '待审核'}
                        </span>
                      </td>
                      <td>{fmtDateTime(cm.created_at)}</td>
                      <td class="actions">
                        {cm.status !== 'approved' ? (
                          <form method="post" action={`/admin/comments/${cm.id}/approve`} class="inline-form">
                            <input type="hidden" name="back" value={here} />
                            <button class="btn btn-sm" type="submit">通过</button>
                          </form>
                        ) : null}
                        {cm.status !== 'spam' ? (
                          <form method="post" action={`/admin/comments/${cm.id}/spam`} class="inline-form">
                            <input type="hidden" name="back" value={here} />
                            <button class="btn btn-sm ghost" type="submit">标为垃圾</button>
                          </form>
                        ) : null}
                        <form method="post" action={`/admin/comments/${cm.id}/delete`} class="inline-form" data-confirm="确定删除这条评论？删除后不可恢复。">
                          <input type="hidden" name="back" value={here} />
                          <button class="btn btn-sm danger" type="submit">删除</button>
                        </form>
                        {cm.status === 'approved' ? (
                          <form method="post" action={`/admin/comments/${cm.id}/reply`} class="inline-form reply-form" data-confirm="发布这条回复？会立即在文章下公开展示，并邮件通知被回复的人。">
                            <input type="hidden" name="back" value={here} />
                            <input type="text" name="content" placeholder="以管理员身份回复…" aria-label={`回复 ${cm.author_name}`} required maxlength={1000} autocomplete="off" />
                            <button class="btn btn-sm ghost" type="submit">回复</button>
                          </form>
                        ) : null}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        {totalPages > 1 ? (
          <nav class="pager" aria-label="分页导航">
            {safePage > 1 ? <a class="btn ghost btn-sm" href={pageHref(safePage - 1)} rel="prev">← 上一页</a> : <span class="btn ghost btn-sm disabled" aria-disabled="true">← 上一页</span>}
            <span class="pager-info muted small">第 {safePage} / {totalPages} 页</span>
            {safePage < totalPages ? <a class="btn ghost btn-sm" href={pageHref(safePage + 1)} rel="next">下一页 →</a> : <span class="btn ghost btn-sm disabled" aria-disabled="true">下一页 →</span>}
          </nav>
        ) : null}
      </AdminLayout>,
    )
  })

  const commentAction = async (c: any, action: 'approve' | 'spam' | 'delete') => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB as D1Database
    const form = await c.req.parseBody()
    const back = safeBack(str(form.back), '/admin/comments')
    const id = toInt(c.req.param('id'))
    const cm = await db.prepare('SELECT id, post_id, status FROM comments WHERE id = ?').bind(id).first<{ id: number; post_id: number; status: string }>()
    if (!cm) return c.notFound()
    if (action === 'delete') await db.prepare('DELETE FROM comments WHERE id = ?').bind(id).run()
    else await db.prepare('UPDATE comments SET status = ? WHERE id = ?').bind(action === 'spam' ? 'spam' : 'approved', id).run()
    await bumpCacheVersion(db)
    await audit(db, c.get('user') as User, `comment_${action}`, `comment:${id}`, `post:${cm.post_id}`, ipOf(c))
    if (action === 'approve') {
      const full = await db
        .prepare('SELECT id, post_id, parent_id, author_name, author_email, content FROM comments WHERE id = ?')
        .bind(id)
        .first<{ id: number; post_id: number; parent_id: number | null; author_name: string; author_email: string; content: string }>()
      if (full) {
        const settings = await getSettings(db)
        const origin = settings.site_url || new URL(c.req.url).origin
        await notifyCommentPublished(c.env, db, full, origin, ctxOf(c))
      }
    }
    const msg = action === 'delete' ? '评论已删除' : action === 'spam' ? '已标记为垃圾评论' : '评论已通过审核并展示（已邮件通知评论者）'
    return c.redirect(withMsg(back, 'ok', msg))
  }
  app.post('/admin/comments/:id/approve', (c) => commentAction(c, 'approve'))
  app.post('/admin/comments/:id/spam', (c) => commentAction(c, 'spam'))
  app.post('/admin/comments/:id/delete', (c) => commentAction(c, 'delete'))

  app.post('/admin/comments/:id/reply', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const admin = c.get('user') as User
    const form = await c.req.parseBody()
    const back = safeBack(str(form.back), '/admin/comments')
    const id = toInt(c.req.param('id'))
    const content = str(form.content).trim()
    if (content.length < 2) return c.redirect(withMsg(back, 'err', '回复内容至少 2 个字'))
    if (content.length > 1000) return c.redirect(withMsg(back, 'err', '回复内容不能超过 1000 字'))
    const parent = await db.prepare("SELECT id, post_id, parent_id, status FROM comments WHERE id = ?").bind(id).first<{ id: number; post_id: number; parent_id: number | null; status: string }>()
    if (!parent) return c.notFound()
    if (parent.status !== 'approved') return c.redirect(withMsg(back, 'err', '只能回复已通过的评论，请先通过审核'))
    const ipHash = (await sha256Hex(clientIp(c))).slice(0, 16)
    const topId = parent.parent_id || parent.id
    const name = admin.nickname || '站长'
    const inserted = await db
      .prepare("INSERT INTO comments (post_id, user_id, author_name, author_email, content, status, ip_hash, created_at, parent_id) VALUES (?, ?, ?, ?, ?, 'approved', ?, ?, ?) RETURNING id")
      .bind(parent.post_id, admin.id, name, admin.email || '', content, ipHash, nowIso(), topId)
      .first<{ id: number }>()
    await bumpCacheVersion(db)
    await audit(db, admin, 'comment_reply', `comment:${id}`, `post:${parent.post_id}`, ipOf(c))
    if (inserted) {
      const settings = await getSettings(db)
      const origin = settings.site_url || new URL(c.req.url).origin
      await notifyCommentPublished(c.env, db, { id: inserted.id, post_id: parent.post_id, parent_id: topId, author_name: name, author_email: admin.email || '', content }, origin, ctxOf(c))
    }
    return c.redirect(withMsg(back, 'ok', '回复已发布并通知对方'))
  })

  app.post('/admin/comments/bulk', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const back = safeBack(str(form.back), '/admin/comments')
    const idsRaw = (Array.isArray(form.ids) ? form.ids : [form.ids]).flatMap((x) => str(x).split(','))
    const ids = Array.from(new Set(idsRaw.map((x) => toInt(x)).filter((n) => n > 0))).slice(0, 200)
    const action = str(form.action)
    if (!ids.length) return c.redirect(withMsg(back, 'err', '请先勾选要处理的评论'))
    if (!['approve', 'spam', 'delete'].includes(action)) return c.redirect(withMsg(back, 'err', '未知的批量操作'))
    const stmts = ids.map((id) =>
      action === 'delete'
        ? db.prepare('DELETE FROM comments WHERE id = ?').bind(id)
        : db.prepare('UPDATE comments SET status = ? WHERE id = ?').bind(action === 'spam' ? 'spam' : 'approved', id),
    )
    await db.batch(stmts)
    await bumpCacheVersion(db)
    await audit(db, c.get('user') as User, `comment_bulk_${action}`, `comments:${ids.length}`, ids.join(','), ipOf(c))
    return c.redirect(withMsg(back, 'ok', `已批量处理 ${ids.length} 条评论`))
  })

  // ---------- Coupons ----------
  const COUPON_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  app.get('/admin/coupons', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: coupons } = await db
      .prepare(
        `SELECT cp.*, p.title AS product_title,
           (SELECT COUNT(*) FROM coupon_redemptions r WHERE r.coupon_id = cp.id) AS redeemed
         FROM coupons cp LEFT JOIN products p ON p.id = cp.product_id ORDER BY cp.id DESC LIMIT 200`,
      )
      .all<{ id: number; code: string; name: string; discount_points: number; product_id: number | null; product_title: string | null; min_points: number; max_uses: number; used_count: number; redeemed: number; expires_at: string | null; status: string; created_at: string }>()
    const { results: products } = await db.prepare('SELECT id, title FROM products ORDER BY id DESC LIMIT 200').all<{ id: number; title: string }>()
    const now = nowIso()
    return c.html(
      <AdminLayout nonce={c.get('nonce')} title="优惠券" settings={settings} user={c.get('user')} tab="coupons" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head">
          <h1>优惠券</h1>
          <p>满减券：用户在商品详情页填写券码即可抵扣积分。每人每券限用一次，可限定适用商品、最低订单积分、总使用次数与到期时间。</p>
        </div>
        <section class="section card">
          <h2>新建优惠券</h2>
          <form method="post" action="/admin/coupons/save" class="form grid-form">
            <label>券码（留空自动生成）<input type="text" name="code" maxlength={24} placeholder="自动生成，如 SAVE10" autocomplete="off" autocapitalize="characters" spellcheck={false} /></label>
            <label>名称<input type="text" name="name" maxlength={60} placeholder="例如：双十二立减 10 积分" autocomplete="off" /></label>
            <label>抵扣积分<input type="number" name="discount_points" required min="1" value="10" inputmode="numeric" autocomplete="off" /></label>
            <label>适用商品
              <select name="product_id">
                <option value="0" selected>全部商品</option>
                {products.map((p) => (
                  <option value={p.id}>{p.title}</option>
                ))}
              </select>
            </label>
            <label>最低订单积分（0 = 不限）<input type="number" name="min_points" min="0" value="0" inputmode="numeric" autocomplete="off" /></label>
            <label>发放总量（0 = 不限）<input type="number" name="max_uses" min="0" value="0" inputmode="numeric" autocomplete="off" /></label>
            <label>有效期至（可选）<input type="date" name="expires_at" autocomplete="off" /></label>
            <label>状态
              <select name="status">
                <option value="active" selected>启用</option>
                <option value="disabled">停用</option>
              </select>
            </label>
            <button class="btn" type="submit">创建优惠券</button>
          </form>
        </section>
        <section class="section">
          <div class="section-head">
            <h2>优惠券列表</h2>
            <a class="btn btn-sm ghost" href="/admin/coupons/export.csv">导出 CSV</a>
          </div>
          {coupons.length === 0 ? <p class="empty">还没有优惠券。创建一个，把券码发给用户或直接展示在活动文案里。</p> : (
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>券码</th><th>名称</th><th>抵扣</th><th>适用</th><th>门槛</th><th>已用 / 总量</th><th>有效期至</th><th>状态</th><th>操作</th></tr></thead>
                <tbody>
                  {coupons.map((cp) => {
                    const expired = !!cp.expires_at && cp.expires_at <= now
                    const fullyUsed = cp.max_uses > 0 && cp.used_count >= cp.max_uses
                    return (
                      <tr>
                        <td><code>{cp.code}</code></td>
                        <td>{cp.name || '—'}</td>
                        <td>-{cp.discount_points}</td>
                        <td>{cp.product_id ? cp.product_title || `#${cp.product_id}` : '全部商品'}</td>
                        <td>{cp.min_points > 0 ? `满 ${cp.min_points}` : '不限'}</td>
                        <td>{cp.used_count} / {cp.max_uses > 0 ? cp.max_uses : '不限'}（领取 {cp.redeemed} 人）</td>
                        <td>{cp.expires_at ? fmtDateTime(cp.expires_at) : '长期'}{expired ? <span class="badge bad">已过期</span> : fullyUsed ? <span class="badge bad">已领完</span> : null}</td>
                        <td><span class={`badge ${cp.status === 'active' ? 'ok' : 'bad'}`}>{cp.status === 'active' ? '启用' : '停用'}</span></td>
                        <td class="actions">
                          <form method="post" action={`/admin/coupons/${cp.id}/toggle`} class="inline-form">
                            <input type="hidden" name="status" value={cp.status === 'active' ? 'disabled' : 'active'} />
                            <button class="btn btn-sm ghost" type="submit">{cp.status === 'active' ? '停用' : '启用'}</button>
                          </form>
                          <form method="post" action={`/admin/coupons/${cp.id}/delete`} class="inline-form" data-confirm="确定删除这张优惠券？已使用记录会保留。">
                            <button class="btn btn-sm danger" type="submit">删除</button>
                          </form>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </AdminLayout>,
    )
  })

  app.post('/admin/coupons/save', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const discount = Math.max(1, Math.min(100000, toInt(form.discount_points, 1)))
    let code = str(form.code).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24)
    if (!code) {
      for (let i = 0; i < 8; i++) {
        code = randomString(COUPON_ALPHABET, 8)
        const dup = await db.prepare('SELECT id FROM coupons WHERE code = ?').bind(code).first()
        if (!dup) break
      }
    }
    const dup = await db.prepare('SELECT id FROM coupons WHERE code = ?').bind(code).first()
    if (dup) return c.redirect(withMsg('/admin/coupons', 'err', `券码 ${code} 已存在，请换一个`))
    const productId = toInt(form.product_id, 0)
    const prod = productId > 0 ? await db.prepare('SELECT id FROM products WHERE id = ?').bind(productId).first<{ id: number }>() : null
    const name = str(form.name).trim().slice(0, 60)
    const minPoints = Math.max(0, toInt(form.min_points, 0))
    const maxUses = Math.max(0, toInt(form.max_uses, 0))
    const expiresAt = endOfDay(str(form.expires_at))
    const status = str(form.status) === 'disabled' ? 'disabled' : 'active'
    await db
      .prepare('INSERT INTO coupons (code, name, discount_points, product_id, min_points, max_uses, used_count, expires_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)')
      .bind(code, name || `立减 ${discount} 积分`, discount, prod ? prod.id : null, minPoints, maxUses, expiresAt, status, nowIso())
      .run()
    await audit(db, c.get('user') as User, 'coupon_create', code, `${name || ''} -${discount}`, ipOf(c))
    return c.redirect(withMsg('/admin/coupons', 'ok', `优惠券 ${code} 已创建`))
  })

  app.post('/admin/coupons/:id/toggle', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const form = await c.req.parseBody()
    const status = str(form.status) === 'disabled' ? 'disabled' : 'active'
    await db.prepare('UPDATE coupons SET status = ? WHERE id = ?').bind(status, id).run()
    await audit(db, c.get('user') as User, 'coupon_toggle', `coupon:${id}`, status, ipOf(c))
    return c.redirect(withMsg('/admin/coupons', 'ok', status === 'active' ? '优惠券已启用' : '优惠券已停用'))
  })

  app.post('/admin/coupons/:id/delete', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const id = toInt(c.req.param('id'))
    const cp = await db.prepare('SELECT id, code FROM coupons WHERE id = ?').bind(id).first<{ id: number; code: string }>()
    if (cp) {
      await db.prepare('DELETE FROM coupon_redemptions WHERE coupon_id = ?').bind(id).run()
      await db.prepare('DELETE FROM coupons WHERE id = ?').bind(id).run()
      await audit(db, c.get('user') as User, 'coupon_delete', cp.code, '', ipOf(c))
    }
    return c.redirect(withMsg('/admin/coupons', 'ok', '优惠券已删除'))
  })

  app.get('/admin/coupons/export.csv', async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT cp.*, p.title AS product_title FROM coupons cp LEFT JOIN products p ON p.id = cp.product_id ORDER BY cp.id DESC`,
    ).all<{ code: string; name: string; discount_points: number; product_title: string | null; min_points: number; max_uses: number; used_count: number; expires_at: string | null; status: string; created_at: string }>()
    const rows = ['券码,名称,抵扣积分,适用商品,门槛积分,已用,总量,有效期至,状态,创建时间']
    for (const cp of results ?? []) {
      rows.push(
        [cp.code, cp.name, cp.discount_points, cp.product_title || '全部商品', cp.min_points, cp.used_count, cp.max_uses > 0 ? cp.max_uses : '不限', cp.expires_at || '', cp.status, cp.created_at]
          .map(csvCell)
          .join(','),
      )
    }
    return new Response('\uFEFF' + rows.join('\r\n') + '\r\n', {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="coupons-${bjDay()}.csv"`, 'Cache-Control': 'no-store' },
    })
  })

  // ---------- Audit log ----------
  app.get('/admin/audit', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const q = str(c.req.query('q')).trim()
    const action = str(c.req.query('action')).trim()
    const page = Math.max(1, toInt(c.req.query('page'), 1))
    const where: string[] = ['1 = 1']
    const binds: string[] = []
    if (action) {
      where.push('action LIKE ?')
      binds.push(`${action}%`)
    }
    if (q) {
      where.push('(actor_email LIKE ? OR action LIKE ? OR target LIKE ? OR detail LIKE ? OR ip LIKE ?)')
      binds.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`)
    }
    const whereSql = where.join(' AND ')
    const total = (await db.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE ${whereSql}`).bind(...binds).first<{ n: number }>())?.n ?? 0
    const totalPages = Math.max(1, Math.ceil(total / 50))
    const safePage = Math.min(page, totalPages)
    const { results: rows } = await db
      .prepare(`SELECT * FROM audit_logs WHERE ${whereSql} ORDER BY id DESC LIMIT 50 OFFSET ?`)
      .bind(...binds, (safePage - 1) * 50)
      .all<{ id: number; actor_id: number | null; actor_email: string; action: string; target: string; detail: string; ip: string; created_at: string }>()
    const { results: actions } = await db.prepare('SELECT DISTINCT action FROM audit_logs ORDER BY action').all<{ action: string }>()
    const pageHref = (n: number) => {
      const sp = new URLSearchParams()
      if (action) sp.set('action', action)
      if (q) sp.set('q', q)
      if (n > 1) sp.set('page', String(n))
      const qs = sp.toString()
      return `/admin/audit${qs ? `?${qs}` : ''}`
    }
    return c.html(
      <AdminLayout nonce={c.get('nonce')} title="审计日志" settings={settings} user={c.get('user')} tab="audit" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head">
          <h1>审计日志</h1>
          <p>记录后台的登录、文章 / 商品变更、订单退款、设置修改、密钥管理等敏感操作，共 {total} 条。</p>
        </div>
        <form method="get" action="/admin/audit" class="search-form" role="search">
          <select name="action" aria-label="按操作类型筛选">
            <option value="" selected={!action}>全部操作</option>
            {(actions ?? []).map((a) => (
              <option value={a.action} selected={action === a.action}>{a.action}</option>
            ))}
          </select>
          <input type="search" name="q" value={q} placeholder="操作人 / 动作 / 对象 / 详情 / IP…" aria-label="搜索审计日志" autocomplete="off" enterkeyhint="search" />
          <button class="btn btn-sm ghost" type="submit">筛选</button>
        </form>
        {rows.length === 0 ? <p class="empty">{q || action ? '没有符合条件的日志。' : '还没有审计日志。'}</p> : (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象</th><th>详情</th><th>IP</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr>
                    <td>{fmtDateTime(r.created_at)}</td>
                    <td>{r.actor_email}{r.actor_id ? <span class="muted small"> #{r.actor_id}</span> : null}</td>
                    <td><code>{r.action}</code></td>
                    <td>{r.target}</td>
                    <td class="muted small">{r.detail}</td>
                    <td class="muted small">{r.ip}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {totalPages > 1 ? (
          <nav class="pager" aria-label="分页导航">
            {safePage > 1 ? <a class="btn ghost btn-sm" href={pageHref(safePage - 1)} rel="prev">← 上一页</a> : <span class="btn ghost btn-sm disabled" aria-disabled="true">← 上一页</span>}
            <span class="pager-info muted small">第 {safePage} / {totalPages} 页</span>
            {safePage < totalPages ? <a class="btn ghost btn-sm" href={pageHref(safePage + 1)} rel="next">下一页 →</a> : <span class="btn ghost btn-sm disabled" aria-disabled="true">下一页 →</span>}
          </nav>
        ) : null}
      </AdminLayout>,
    )
  })

  // ---------- System: backup / maintenance / exports ----------
  app.get('/admin/system', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const mail = await mailConfig(c.env)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const bucket = c.env.IMAGES
    let dbBackups: Array<{ key: string; size: number; uploaded: string }> = []
    let contentBackups: Array<{ key: string; size: number; uploaded: string }> = []
    if (bucket) {
      try {
        dbBackups = await listBackups(bucket, 'backup/db/')
        contentBackups = await listBackups(bucket, 'backup/content/')
      } catch {
        // ignore
      }
    }
    const scan = c.req.query('orphans') === '1' && bucket
    let orphanInfo: { orphans: Array<{ key: string; size: number; uploaded: string }>; total: number } | null = null
    if (scan && bucket) {
      try {
        orphanInfo = await findOrphanImages(db, bucket, 24 * 3600 * 1000)
      } catch {
        orphanInfo = null
      }
    }
    const info = await db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM posts) AS posts, (SELECT COUNT(*) FROM products) AS products,
                (SELECT COUNT(*) FROM orders) AS orders, (SELECT COUNT(*) FROM users) AS users,
                (SELECT COUNT(*) FROM comments) AS comments, (SELECT COUNT(*) FROM audit_logs) AS audit_logs,
                (SELECT COUNT(*) FROM post_revisions) AS revisions, (SELECT COUNT(*) FROM stock_alerts WHERE notified_at IS NULL) AS alerts`,
      )
      .first<Record<string, number>>()
    const fmtBytes = (n: number) => {
      if (!Number.isFinite(n) || n <= 0) return '0 B'
      if (n < 1024) return `${n} B`
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
      return `${(n / 1024 / 1024).toFixed(2)} MB`
    }
    const lastDb = dbBackups[0]
    const lastContent = contentBackups[0]
    return c.html(
      <AdminLayout nonce={c.get('nonce')} title="数据与运维" settings={settings} user={c.get('user')} tab="system" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head">
          <h1>数据与运维</h1>
          <p>每日备份、定时维护、孤儿图片清理与数据导出。定时任务（Cron：每小时）会自动处理定时发布、过期清理、每日 03:00 备份、临期兑换码提醒，以及重试最近 3 天内发送失败 / 未发送的订单交付邮件（每单最多 3 次）。</p>
        </div>
        <section class="adm-stats" aria-label="数据概况">
          <div class="adm-stat"><div class="s-top">文章 / 版本</div><b>{Number(info?.posts || 0)}</b><small>历史版本 {Number(info?.revisions || 0)} 个</small></div>
          <div class="adm-stat"><div class="s-top">商品 / 订单</div><b>{Number(info?.products || 0)}</b><small>订单 {Number(info?.orders || 0)} 笔</small></div>
          <div class="adm-stat"><div class="s-top">用户 / 评论</div><b>{Number(info?.users || 0)}</b><small>评论 {Number(info?.comments || 0)} 条</small></div>
          <div class="adm-stat"><div class="s-top">审计日志</div><b>{Number(info?.audit_logs || 0)}</b><small>待通知到货提醒 {Number(info?.alerts || 0)} 条</small></div>
        </section>

        <div class="adm-cols">
          <section class="adm-card">
            <div class="adm-card-head"><h2>备份到 R2</h2><span class="muted small">保留 {settings.backup_keep_days || '7'} 天</span></div>
            <p class="muted small">最近数据库备份：{lastDb ? `${lastDb.key} · ${fmtBytes(lastDb.size)} · ${fmtDateTime(lastDb.uploaded)}` : '暂无（每天北京时间 03:00 自动备份，也可手动立即备份）'}</p>
            <p class="muted small">最近内容导出：{lastContent ? `${lastContent.key} · ${fmtBytes(lastContent.size)} · ${fmtDateTime(lastContent.uploaded)}` : '暂无'}</p>
            {!bucket ? <p class="empty">未绑定 R2 存储桶（IMAGES），无法备份与清理图片。</p> : (
              <div class="inline-actions">
                <form method="post" action="/admin/system/backup" class="inline-form">
                  <button class="btn" type="submit">立即备份数据库</button>
                </form>
                <form method="post" action="/admin/system/maintenance" class="inline-form">
                  <button class="btn ghost" type="submit">立即执行维护任务</button>
                </form>
                <a class="btn ghost" href="/admin/system?orphans=1#orphans">扫描孤儿图片</a>
              </div>
            )}
            {dbBackups.length > 0 ? (
              <div class="table-wrap">
                <table class="table">
                  <thead><tr><th>备份文件</th><th>大小</th><th>时间</th></tr></thead>
                  <tbody>
                    {dbBackups.slice(0, 10).map((b) => (
                      <tr><td><code>{b.key}</code></td><td>{fmtBytes(b.size)}</td><td>{fmtDateTime(b.uploaded)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </section>

          <section class="adm-card" id="mail">
            <div class="adm-card-head">
              <h2>邮件服务</h2>
              {mail.ready ? <span class="badge ok">已配置</span> : <span class="badge bad">未配置</span>}
            </div>
            <p class="muted small">
              用于验证码（注册 / 登录 / 找回密码）、订单补发、到货提醒与管理员通知（新订单 / 低库存 / 兑换码临期）。
            </p>
            {mail.ready ? (
              <ul class="kv-list">
                <li><span class="muted">发信方式</span><code>{mail.providerLabel}</code></li>
                {mail.provider === 'smtp' ? (
                  <li><span class="muted">SMTP 服务器</span><code>{mail.smtp.host}:{mail.smtp.port}</code> <span class="muted small">（{mail.smtp.secure === 'tls' ? 'SSL/TLS' : mail.smtp.secure === 'starttls' ? 'STARTTLS' : '不加密'} · 账号 {mail.smtp.user || '未设置'}）</span></li>
                ) : (
                  <li><span class="muted">Resend API Key</span><code>{mail.key ? `${mail.key.slice(0, 6)}…${mail.key.slice(-4)}` : '未设置'}</code></li>
                )}
                <li><span class="muted">发件人</span><code>{mail.from}</code></li>
                <li><span class="muted">管理员通知邮箱</span>{mail.notify ? <code>{mail.notify}</code> : <span class="muted">未设置（不发提醒邮件）</span>}</li>
                <li><span class="muted">通知 Webhook</span>{mail.webhook ? <code>{mail.webhook.replace(/([?&](?:key|access_token|token|sign)=)[^&]+/i, '$1***')}</code> : <span class="muted">未设置</span>}</li>
                <li><span class="muted">配置来源</span>{mail.source === 'settings' ? '后台设置（站点设置 → 邮件服务）' : 'Worker 环境变量'}</li>
              </ul>
            ) : (
              <p class="empty">未配置邮件服务：访客无法自助找回密码（会提示联系站长），也不会发送验证码、到货提醒与管理员通知。</p>
            )}
            <div class="inline-actions">
              <a class="btn ghost btn-sm" href="/admin/settings#mail">前往「站点设置 → 邮件服务」配置</a>
            </div>
          </section>

          <section class="adm-card" id="orphans">
            <div class="adm-card-head"><h2>孤儿图片</h2></div>
            <p class="muted small">孤儿图片 = 上传超过 24 小时、但没有任何文章 / 商品 / 设置引用的图片。每日 03:00 自动清理超过 30 天的孤儿图片。</p>
            {orphanInfo ? (
              orphanInfo.orphans.length === 0 ? <p class="empty">没有发现孤儿图片（共扫描 {orphanInfo.total} 张，均在使用中或上传不足 24 小时）。</p> : (
                <>
                  <p><strong>{orphanInfo.orphans.length}</strong> 张孤儿图片，合计 {fmtBytes(orphanInfo.orphans.reduce((n, o) => n + o.size, 0))}（共扫描 {orphanInfo.total} 张）。</p>
                  <ul class="orphan-list">
                    {orphanInfo.orphans.slice(0, 50).map((o) => (
                      <li><code>{o.key}</code> <span class="muted small">{fmtBytes(o.size)} · {fmtDate(o.uploaded)}</span></li>
                    ))}
                  </ul>
                  {orphanInfo.orphans.length > 50 ? <p class="muted small">仅显示前 50 张，清理时会处理全部。</p> : null}
                  <form method="post" action="/admin/system/orphans/delete" class="inline-form" data-confirm="确定删除全部孤儿图片？删除后引用它们的旧内容会裂图。">
                    <button class="btn danger" type="submit">清理全部孤儿图片</button>
                  </form>
                </>
              )
            ) : (
              <p class="muted small"><a class="btn ghost btn-sm" href="/admin/system?orphans=1#orphans">开始扫描</a></p>
            )}
          </section>
        </div>

        <section class="section card">
          <h2>数据导出</h2>
          <p class="muted small">随时手动导出，便于本地留档或迁移。</p>
          <div class="inline-actions">
            <a class="btn ghost" href="/admin/export/content.json">导出内容 JSON（文章 + 分类 + 商品）</a>
            <a class="btn ghost" href="/admin/export/orders.csv">导出全部订单 CSV</a>
            <a class="btn ghost" href="/admin/export/points.csv">导出积分流水 CSV</a>
            <a class="btn ghost" href="/admin/export/users.csv">导出用户 CSV</a>
          </div>
        </section>
      </AdminLayout>,
    )
  })

  app.post('/admin/system/backup', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const bucket = c.env.IMAGES
    if (!bucket) return c.redirect(withMsg('/admin/system', 'err', '未绑定 R2 存储桶，无法备份'))
    const settings = await getSettings(db)
    const keep = Math.max(1, Math.min(90, toInt(settings.backup_keep_days, 7) || 7))
    try {
      const res = await runBackup(db, bucket, keep)
      await audit(db, c.get('user') as User, 'backup_run', res.key, `${res.size} bytes`, ipOf(c))
      return c.redirect(withMsg('/admin/system', 'ok', `备份完成：${res.key}（${Math.round(res.size / 1024)} KB）${res.pruned.length ? `，清理旧备份 ${res.pruned.length} 个` : ''}`))
    } catch (e) {
      return c.redirect(withMsg('/admin/system', 'err', `备份失败：${e instanceof Error ? e.message : String(e)}`))
    }
  })

  app.post('/admin/system/maintenance', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    try {
      const r = await runMaintenance(c.env, { notify: false, ctx: ctxOf(c) })
      await audit(db, c.get('user') as User, 'maintenance_run', 'system', JSON.stringify(r), ipOf(c))
      await bumpCacheVersion(db)
      return c.redirect(
        withMsg(
          '/admin/system',
          'ok',
          `维护完成：定时发布 ${r.promoted} 篇，清理会话 ${r.sessions}、令牌 ${r.tokens}、旧访问记录 ${r.views}、限速记录 ${r.attempts}${r.orphans ? `、孤儿图 ${r.orphans}` : ''}${r.backup ? `；已备份 ${r.backup}` : ''}${r.mailsRetried ? `；重发交付邮件 ${r.mailsRetried} 封` : ''}`,
        ),
      )
    } catch (e) {
      return c.redirect(withMsg('/admin/system', 'err', `维护失败：${e instanceof Error ? e.message : String(e)}`))
    }
  })

  app.post('/admin/system/orphans/delete', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const bucket = c.env.IMAGES
    if (!bucket) return c.redirect(withMsg('/admin/system', 'err', '未绑定 R2 存储桶'))
    try {
      const { orphans } = await findOrphanImages(db, bucket, 24 * 3600 * 1000)
      const keys = orphans.map((o) => o.key)
      const n = await deleteKeys(bucket, keys)
      await audit(db, c.get('user') as User, 'orphans_delete', `${n} 张`, keys.slice(0, 20).join(','), ipOf(c))
      return c.redirect(withMsg('/admin/system', 'ok', `已清理 ${n} 张孤儿图片`))
    } catch (e) {
      return c.redirect(withMsg('/admin/system', 'err', `清理失败：${e instanceof Error ? e.message : String(e)}`))
    }
  })

  app.get('/admin/export/content.json', async (c) => {
    const db = c.env.DB
    const { results: categories } = await db.prepare('SELECT * FROM categories ORDER BY id').all()
    const { results: posts } = await db.prepare('SELECT * FROM posts ORDER BY id').all()
    const { results: products } = await db.prepare('SELECT * FROM products ORDER BY id').all()
    await audit(db, c.get('user') as User, 'export_content', 'json', '', ipOf(c))
    return new Response(JSON.stringify({ version: 1, exported_at: nowIso(), categories, posts, products }, null, 2), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="content-${bjDay()}.json"`, 'Cache-Control': 'no-store' },
    })
  })

  app.get('/admin/export/orders.csv', async (c) => {
    const db = c.env.DB
    const { results: orders } = await db.prepare('SELECT o.*, u.email FROM orders o LEFT JOIN users u ON u.id = o.user_id ORDER BY o.id DESC LIMIT 20000').all<any>()
    const rows = ['订单号,下单时间,用户邮箱,商品,实付积分,优惠券,券抵扣,状态,交付内容,退款时间,退款备注']
    for (const o of orders ?? []) {
      rows.push([o.order_no, o.created_at, o.email || '', o.product_title, o.points_cost, o.coupon_code || '', o.discount_points || 0, o.status, o.delivery_content, o.refunded_at || '', o.refund_note || ''].map(csvCell).join(','))
    }
    await audit(db, c.get('user') as User, 'export_orders', 'csv', `${(orders ?? []).length} rows`, ipOf(c))
    return new Response('\uFEFF' + rows.join('\r\n') + '\r\n', {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="orders-all-${bjDay()}.csv"`, 'Cache-Control': 'no-store' },
    })
  })

  app.get('/admin/export/points.csv', async (c) => {
    const db = c.env.DB
    const { results } = await db
      .prepare('SELECT l.*, u.email FROM point_logs l LEFT JOIN users u ON u.id = l.user_id ORDER BY l.id DESC LIMIT 20000')
      .all<{ id: number; user_id: number; email: string | null; delta: number; balance_after: number; type: string; ref: string; note: string; created_at: string }>()
    const rows = ['时间,用户ID,用户邮箱,类型,变动,余额,说明,关联单号']
    for (const r of results ?? []) rows.push([r.created_at, r.user_id, r.email || '', r.type, r.delta, r.balance_after, r.note, r.ref].map(csvCell).join(','))
    await audit(db, c.get('user') as User, 'export_points', 'csv', `${(results ?? []).length} rows`, ipOf(c))
    return new Response('\uFEFF' + rows.join('\r\n') + '\r\n', {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="points-all-${bjDay()}.csv"`, 'Cache-Control': 'no-store' },
    })
  })

  app.get('/admin/export/users.csv', async (c) => {
    const db = c.env.DB
    const { results } = await db
      .prepare('SELECT id, email, nickname, role, points, invite_code, invited_by, totp_enabled, created_at, last_login_at FROM users ORDER BY id')
      .all<{ id: number; email: string; nickname: string; role: string; points: number; invite_code: string | null; invited_by: number | null; totp_enabled: number; created_at: string; last_login_at: string | null }>()
    const rows = ['ID,邮箱,昵称,角色,积分,邀请码,邀请人ID,两步验证,注册时间,最近登录']
    for (const u of results ?? []) rows.push([u.id, u.email, u.nickname, u.role, u.points, u.invite_code || '', u.invited_by ?? '', u.totp_enabled ? '已开启' : '未开启', u.created_at, u.last_login_at || ''].map(csvCell).join(','))
    await audit(db, c.get('user') as User, 'export_users', 'csv', `${(results ?? []).length} rows`, ipOf(c))
    return new Response('\uFEFF' + rows.join('\r\n') + '\r\n', {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="users-${bjDay()}.csv"`, 'Cache-Control': 'no-store' },
    })
  })

  // ---------- Settings ----------
  app.get('/admin/settings', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const mail = await mailConfig(c.env)
    const me = c.get('user') as User
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const modeLabel: Record<string, string> = { light: '浅色', dark: '深色', auto: '跟随系统' }
    return c.html(
      <AdminLayout nonce={c.get('nonce')} title="站点设置" settings={settings} user={c.get('user')} tab="settings" ok={ok} err={err} counts={c.get('nav')}>
        <div class="page-head row-between">
          <div>
            <h1>站点设置</h1>
            <p>
              基础信息、首页文案、主题外观、邮件服务与 SEO。当前主题：{modeLabel[settings.theme_mode] || '浅色'} · 皮肤 {SKIN_LABEL[settings.theme_skin] || '纸上终端'} · 强调色 {ACCENT_LABEL[settings.accent_preset] || '活力橙'} · {settings.layout_width === 'wide' ? '宽屏' : '标准'}布局 · 文章列表 {BLOG_LAYOUT_LABEL[settings.blog_layout] || '对齐三列'} · 邮件服务 {mail.ready ? `已配置（${mail.providerLabel}）` : '未配置'}。
            </p>
          </div>
          <a class="btn ghost" href="/" target="_blank" rel="noopener">预览前台 <span aria-hidden="true">↗</span></a>
        </div>
        <form method="post" action="/admin/settings" class="form settings-form">
          {SETTING_GROUPS.map((g) => (
            <section class="card settings-section" id={g.title === '邮件服务' ? 'mail' : undefined}>
              <h2>{g.title}</h2>
              {g.desc ? <p class="muted small">{g.desc}</p> : null}
              <div class="settings-grid">
                {g.fields.map((f) => (
                  <label class={f.wide || f.type === 'textarea' ? 'span-2' : ''} data-provider={f.when || undefined}>
                    {f.label}
                    {f.type === 'textarea' ? (
                      <textarea name={f.key} rows={f.rows || 2} placeholder={f.placeholder || ''} autocomplete="off">{settings[f.key] || ''}</textarea>
                    ) : f.type === 'select' ? (
                      <select name={f.key}>
                        {(f.options || []).map(([val, text]) => (
                          <option value={val} selected={settings[f.key] === val}>{text}</option>
                        ))}
                      </select>
                    ) : f.type === 'password' ? (
                      <>
                        <input
                          type="password"
                          name={f.key}
                          value=""
                          placeholder={settings[f.key] ? '已保存（留空保持不变）' : f.placeholder || ''}
                          autocomplete="new-password"
                          spellcheck={false}
                        />
                        {settings[f.key] ? (
                          <span class="key-saved">
                            <span class="badge ok">已保存</span>
                            <span class="key-clear"><input type="checkbox" name={`${f.key}_clear`} value="1" /> 清除已保存的 {f.label}</span>
                          </span>
                        ) : null}
                      </>
                    ) : (
                      <input type={f.type === 'url' ? 'url' : 'text'} name={f.key} value={settings[f.key] || ''} placeholder={f.placeholder || ''} autocomplete="off" />
                    )}
                    {f.hint ? <span class="hint">{f.hint}</span> : null}
                    {f.key === 'accent_preset' ? (
                      <span class="preset-row" aria-hidden="true">
                        <span class="preset-chip"><i class="preset-dot p-orange" />活力橙</span>
                        <span class="preset-chip"><i class="preset-dot p-blue" />科技蓝</span>
                        <span class="preset-chip"><i class="preset-dot p-emerald" />清新绿</span>
                        <span class="preset-chip"><i class="preset-dot p-violet" />梦幻紫</span>
                        <span class="preset-chip"><i class="preset-dot p-rose" />玫瑰红</span>
                      </span>
                    ) : null}
                    {f.key === 'theme_skin' ? (
                      <span class="preset-row" aria-hidden="true">
                        <span class="preset-chip"><i class="preset-dot p-paper" />纸上终端</span>
                        <span class="preset-chip"><i class="preset-dot p-mist" />雾蓝手帖</span>
                        <span class="preset-chip"><i class="preset-dot p-sage" />沙绿工作室</span>
                        <span class="preset-chip"><i class="preset-dot p-lilac" />淡紫小铺</span>
                      </span>
                    ) : null}
                  </label>
                ))}
              </div>
            </section>
          ))}
          <div>
            <button class="btn" type="submit">保存全部设置</button>
            <span class="muted small hint-inline">保存后立即在整站生效（主题、强调色、布局宽度、邮件服务无需重新部署）。</span>
          </div>
        </form>
        <script
          nonce={c.get('nonce')}
          dangerouslySetInnerHTML={{
            __html:
              "(function(){var sel=document.querySelector('select[name=\"mail_provider\"]');if(!sel)return;var sync=function(){var v=sel.value;var els=document.querySelectorAll('[data-provider]');for(var i=0;i<els.length;i++){var el=els[i];el.hidden=el.getAttribute('data-provider')!==v;}};sel.addEventListener('change',sync);sync();})();",
          }}
        />
        <section class="card settings-section mail-test">
          <h2>测试邮件</h2>
          <p class="muted small">
            邮件服务状态：{mail.ready ? <span class="badge ok">已配置</span> : <span class="badge bad">未配置</span>}
            {mail.ready
              ? ` · 发信方式 ${mail.providerLabel} · 发件人 ${mail.from}${mail.provider === 'smtp' ? ` · SMTP ${mail.smtp.host}:${mail.smtp.port}（${mail.smtp.secure === 'tls' ? 'SSL/TLS' : mail.smtp.secure === 'starttls' ? 'STARTTLS' : '不加密'}）` : ''}${mail.notify ? ` · 管理员通知 ${mail.notify}` : ''} · 来源：${mail.source === 'settings' ? '后台设置' : 'Worker 环境变量'}`
              : ' · 请选择发信方式并填写对应配置（Resend API Key，或 SMTP 主机 / 账号 / 授权码）后点击上方「保存全部设置」'}
          </p>
          <form method="post" action="/admin/settings/test-mail" class="inline-form">
            <input type="email" name="to" value={mail.notify || me.email} placeholder="收件邮箱" aria-label="测试邮件收件人" autocomplete="email" required />
            <button class="btn ghost" type="submit" disabled={!mail.ready}>发送测试邮件</button>
          </form>
          <p class="muted small">
            会立即通过当前发信方式（Resend 或 SMTP）发送并显示原始结果，失败原因会原样回显（例如「SMTP 认证失败（535：…）」）。保存设置后再测试，以免用到旧配置；用 Resend 且发件人仍是 onboarding@resend.dev 时只能发到账号注册邮箱。
          </p>
        </section>
      </AdminLayout>,
    )
  })

  app.post('/admin/settings', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const form = await c.req.parseBody()
    const values: Record<string, string> = {}
    const trimKeys = new Set(['site_name', 'site_subtitle', 'logo_mark', 'site_url', 'hero_badge', 'contact', 'footer_text', 'icp', 'mail_from', 'notify_email', 'notify_webhook', 'smtp_host', 'smtp_user', 'smtp_port', 'default_share_image'])
    const secretKeys = new Set(['mail_resend_key', 'smtp_pass'])
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (!(key in form)) continue
      if (secretKeys.has(key)) {
        // 密钥不回显：勾选清除才清空，留空表示保持原值
        if (form[`${key}_clear`]) values[key] = ''
        else {
          const v = str(form[key]).trim().slice(0, 400)
          if (v) values[key] = v
        }
        continue
      }
      let v = str(form[key]).slice(0, 2000)
      const allowed = SETTING_CHOICES[key]
      if (allowed) {
        if (!allowed.includes(v)) continue
      } else if (trimKeys.has(key)) {
        v = v.trim()
      }
      values[key] = v
    }
    if (values.invite_daily_cap !== undefined) {
      const cap = values.invite_daily_cap.trim()
      if (cap !== '' && !/^\d{1,4}$/.test(cap)) {
        return c.redirect(withMsg('/admin/settings', 'err', '邀请奖励每日上限需为 0–9999 的整数；本次未保存'))
      }
      values.invite_daily_cap = cap === '' ? '0' : String(Number.parseInt(cap, 10))
    }
    if (values.default_share_image && !/^https?:\/\//i.test(values.default_share_image)) {
      return c.redirect(withMsg('/admin/settings', 'err', '默认社交分享图需填写 http(s):// 开头的完整图片地址；本次未保存'))
    }
    if (values.mail_resend_key && !/^re_[A-Za-z0-9_\-]+$/.test(values.mail_resend_key)) {
      return c.redirect(withMsg('/admin/settings', 'err', 'Resend API Key 一般以 re_ 开头，请检查是否粘贴完整；本次未保存'))
    }
    if (values.smtp_host && (/\s/.test(values.smtp_host) || values.smtp_host.includes('://') || values.smtp_host.length > 200)) {
      return c.redirect(withMsg('/admin/settings', 'err', 'SMTP 服务器地址只需填主机名（如 smtp.qq.com），不要带 smtp:// 或空格；本次未保存'))
    }
    if (values.smtp_port && !/^\d{1,5}$/.test(values.smtp_port)) {
      return c.redirect(withMsg('/admin/settings', 'err', 'SMTP 端口需为 1–65535 的数字；本次未保存'))
    }
    if (values.smtp_port) {
      const p = Number.parseInt(values.smtp_port, 10)
      if (p < 1 || p > 65535) return c.redirect(withMsg('/admin/settings', 'err', 'SMTP 端口需为 1–65535 的数字；本次未保存'))
    }
    await saveSettings(c.env.DB, values)
    await bumpCacheVersion(c.env.DB)
    await audit(
      c.env.DB,
      c.get('user') as User,
      'settings_save',
      'settings',
      Object.keys(values)
        .map((k) => (k === 'mail_resend_key' || k === 'smtp_pass' ? `${k}(已更新)` : k))
        .join(','),
      ipOf(c),
    )
    return c.redirect(withMsg('/admin/settings', 'ok', '设置已保存，已即时生效'))
  })

  app.post('/admin/settings/test-mail', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const db = c.env.DB
    const form = await c.req.parseBody()
    const cfg = await mailConfig(c.env)
    if (!cfg.ready) {
      return c.redirect(withMsg('/admin/settings', 'err', '邮件服务未配置：请先选择发信方式并填写对应配置（Resend API Key，或 SMTP 主机 / 账号 / 授权码）并点击「保存全部设置」'))
    }
    const me = c.get('user') as User
    const to = str(form.to).trim().slice(0, 200) || cfg.notify || me.email
    if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return c.redirect(withMsg('/admin/settings', 'err', '测试收件邮箱格式不正确'))
    const settings = await getSettings(db)
    const site = settings.site_name || '逆行者AI'
    const r = await sendMailNow(
      c.env,
      to,
      `[${site}] 测试邮件`,
      `这是一封来自「${site}」后台的测试邮件。\n\n收到它说明邮件服务已可用：\n- 发信方式：${cfg.providerLabel}${cfg.provider === 'smtp' ? `（${cfg.smtp.host}:${cfg.smtp.port}，${cfg.smtp.secure === 'tls' ? 'SSL/TLS' : cfg.smtp.secure === 'starttls' ? 'STARTTLS' : '不加密'}）` : ''}\n- 发件人：${cfg.from}\n- 配置来源：${cfg.source === 'settings' ? '后台设置' : 'Worker 环境变量'}\n- 发送时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}\n\n—— ${site}`,
      cfg,
    )
    await audit(db, me, 'mail_test', to, `${cfg.providerLabel} ${r.ok ? 'ok' : r.error}`, ipOf(c))
    const via = `（发信方式：${cfg.providerLabel}）`
    const resendNote = cfg.provider === 'resend' && /onboarding@resend\.dev/i.test(cfg.from) ? '；若发件人仍是 onboarding@resend.dev，只能发到 Resend 账号注册邮箱' : ''
    return c.redirect(
      withMsg(
        '/admin/settings',
        r.ok ? 'ok' : 'err',
        r.ok ? `测试邮件已发送到 ${to}，请查收${via}${resendNote}` : `测试邮件发送失败${via}：${r.error}`,
      ),
    )
  })
}

const ACCENT_LABEL: Record<string, string> = { orange: '活力橙', blue: '科技蓝', emerald: '清新绿', violet: '梦幻紫', rose: '玫瑰红' }
const SKIN_LABEL: Record<string, string> = { paper: '纸上终端', mist: '雾蓝手帖', sage: '沙绿工作室', lilac: '淡紫小铺' }
const BLOG_LAYOUT_LABEL: Record<string, string> = { a: '对齐三列', c: '头条大图' }

const SETTING_CHOICES: Record<string, string[]> = {
  theme_mode: ['light', 'dark', 'auto'],
  accent_preset: ['orange', 'blue', 'emerald', 'violet', 'rose'],
  theme_skin: ['paper', 'mist', 'sage', 'lilac'],
  layout_width: ['standard', 'wide'],
  blog_layout: ['a', 'c'],
  mail_provider: ['resend', 'smtp'],
  smtp_secure: ['tls', 'starttls', 'plain'],
  code_register: ['0', '1'],
  code_login: ['0', '1'],
  forgot_mode: ['code', 'link'],
  registration_open: ['0', '1'],
  maintenance_mode: ['0', '1'],
  shop_enabled: ['0', '1'],
}

interface SettingField {
  key: string
  label: string
  type?: 'text' | 'textarea' | 'select' | 'url' | 'password'
  rows?: number
  wide?: boolean
  placeholder?: string
  hint?: string
  options?: Array<[string, string]>
  /** 仅在「发信方式」为对应值时显示（后台用一小段脚本切换 hidden） */
  when?: 'resend' | 'smtp'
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
    desc: '界面皮肤、默认主题模式、强调色与页面宽度；访客也可以用导航栏右侧按钮临时切换浅色 / 深色 / 跟随系统。皮肤决定整站的配色、字体与首页首屏结构，「强调色」只在「纸上终端」皮肤下生效，其余三套皮肤自带配色。',
    fields: [
      {
        key: 'theme_skin',
        label: '界面皮肤',
        type: 'select',
        options: [
          ['paper', '纸上终端（默认 · 凭证美学，博客与商城均衡）'],
          ['mist', '雾蓝手帖（衬线编辑排版 · 博客优先）'],
          ['sage', '沙绿工作室（暖砂软卡 · 写 / 做 / 换均衡）'],
          ['lilac', '淡紫小铺（软胶囊轻投影 · 商城优先）'],
        ],
        wide: true,
        hint: '保存后整站立即换肤（前台、文章、商城、登录、个人中心、后台、暗色模式与移动端都已适配）；随时可切回「纸上终端」。',
      },
      { key: 'theme_mode', label: '默认主题模式', type: 'select', options: [['light', '浅色'], ['dark', '深色'], ['auto', '跟随系统']] },
      { key: 'accent_preset', label: '强调色（仅纸上终端）', type: 'select', options: [['orange', '活力橙'], ['blue', '科技蓝'], ['emerald', '清新绿'], ['violet', '梦幻紫'], ['rose', '玫瑰红']] },
      { key: 'layout_width', label: '页面宽度', type: 'select', options: [['standard', '标准（1080px）'], ['wide', '宽屏（1280px）']] },
      { key: 'blog_layout', label: '文章列表版面', type: 'select', options: [['a', 'A · 对齐三列（首篇横排 + 三列等高卡片）'], ['c', 'C · 头条大图（通栏头条 + 两列大卡）']], hint: '作用于 /blog 及分类、标签列表页，保存后立即生效；文章页的本文目录固定在右侧跟随。' },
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
      { key: 'default_share_image', label: '默认社交分享图', type: 'url', wide: true, placeholder: 'https://你的域名/img/og-default.png', hint: '文章或商品没有封面时，分享卡片（og:image / twitter:image）用这张图；建议 1200×630' },
    ],
  },
  {
    title: '全站开关',
    desc: '不开站时用的几个总闸：维护模式只对管理员放行（后台、登录、MCP、静态资源仍可用），关闭商城后前台商城入口与下单全部暂停。',
    fields: [
      { key: 'maintenance_mode', label: '维护模式', type: 'select', options: [['0', '正常营业'], ['1', '维护中（仅管理员可访问）']], hint: '开启后普通访客看到 503 维护提示页，管理员登录后不受影响' },
      { key: 'registration_open', label: '开放注册', type: 'select', options: [['1', '开放注册'], ['0', '暂停注册（老用户可正常登录）']] },
      { key: 'shop_enabled', label: '积分商城', type: 'select', options: [['1', '开启'], ['0', '暂停营业（隐藏入口、停止兑换）']] },
    ],
  },
  {
    title: '互动与积分',
    desc: '评论开关、每日签到、邀请奖励与库存提醒。数字项填 0 表示不奖励 / 不提醒。',
    fields: [
      { key: 'comments_enabled', label: '文章评论', type: 'select', options: [['1', '开启'], ['0', '关闭']] },
      { key: 'comments_auto_approve', label: '评论自动审核', type: 'select', options: [['0', '先审后发（推荐）'], ['1', '直接展示']], hint: '关闭自动审核时，评论需在「评论」中人工通过' },
      { key: 'checkin_points', label: '每日签到积分' },
      { key: 'invite_reward', label: '邀请人奖励积分' },
      { key: 'invitee_reward', label: '被邀请人奖励积分' },
      { key: 'invite_daily_cap', label: '邀请奖励每日上限', placeholder: '0', hint: '同一邀请人每天最多获得几份邀请奖励；0 表示不限（防止刷小号）' },
      { key: 'low_stock_threshold', label: '低库存提醒阈值', hint: '可售库存小于等于该值时邮件 / Webhook 提醒管理员' },
      { key: 'backup_keep_days', label: '数据库备份保留天数', hint: '1–90 天，每天北京时间 03:00 自动备份到 R2' },
    ],
  },
  {
    title: '邮件服务',
    desc: '用于找回密码、验证码、订单补发、到货提醒与管理员通知。发信方式可选 Resend（API Key，送达率好）或 SMTP（QQ / 163 / 企业邮箱等，用授权码即可）。全部留空时回退到 Worker 环境变量（RESEND_API_KEY / MAIL_FROM / NOTIFY_EMAIL / NOTIFY_WEBHOOK，或 SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS）。',
    fields: [
      {
        key: 'mail_provider',
        label: '发信方式',
        type: 'select',
        options: [
          ['resend', 'Resend（API Key）'],
          ['smtp', 'SMTP（QQ / 163 / 企业邮箱，授权码登录）'],
        ],
        hint: '所选方式未填写完整时会自动尝试另一种；Cloudflare Workers 无法连 25 端口，SMTP 请用 465（SSL/TLS）或 587（STARTTLS）',
      },
      { key: 'mail_resend_key', label: 'Resend API Key', type: 'password', when: 'resend', placeholder: 're_xxxxxxxxxxxxxxxx', hint: '在 resend.com → API Keys 创建；保存后不再回显，留空表示保持已保存的 Key 不变' },
      { key: 'smtp_host', label: 'SMTP 服务器', when: 'smtp', placeholder: 'smtp.qq.com', hint: 'QQ 邮箱 smtp.qq.com · 163 邮箱 smtp.163.com · 企业微信邮箱 smtp.exmail.qq.com；只填主机名，不带协议和端口' },
      { key: 'smtp_port', label: 'SMTP 端口', when: 'smtp', placeholder: '465', hint: 'SSL/TLS 用 465，STARTTLS 用 587；端口 25 在 Cloudflare Workers 出站被禁用' },
      {
        key: 'smtp_secure',
        label: '加密方式',
        type: 'select',
        when: 'smtp',
        options: [
          ['tls', 'SSL/TLS（465，推荐）'],
          ['starttls', 'STARTTLS（587）'],
          ['plain', '不加密（仅本机 / 内网调试）'],
        ],
      },
      { key: 'smtp_user', label: 'SMTP 账号', when: 'smtp', placeholder: 'you@qq.com', hint: '一般就是你的邮箱地址' },
      { key: 'smtp_pass', label: 'SMTP 授权码 / 密码', type: 'password', when: 'smtp', placeholder: '邮箱后台生成的授权码', hint: 'QQ / 163 填「授权码」而不是登录密码；保存后不再回显，留空表示保持不变' },
      { key: 'mail_from', label: '发件人', placeholder: '逆行者AI <noreply@你的域名>', hint: '格式「名称 <邮箱>」；SMTP 留空默认用 SMTP 账号本身（QQ / 163 要求发件人与账号一致）；Resend 不填默认 onboarding@resend.dev（只能发到账号注册邮箱）' },
      { key: 'notify_email', label: '管理员通知邮箱', placeholder: 'you@example.com', hint: '新订单、低库存、兑换码临期等提醒发到这里；留空则不发提醒邮件' },
      { key: 'notify_webhook', label: '通知 Webhook（可选）', type: 'url', placeholder: 'https://qyapi.weixin.qq.com/…', hint: '支持企业微信 / 飞书 / 钉钉群机器人，POST JSON：{subject, msgtype, text_content, text}' },
    ],
  },
  {
    title: '邮箱验证码',
    desc: '开启后发送一次性 6 位邮箱验证码（仅保存哈希），均需要上面的邮件服务可用；邮件服务未配置时会自动跳过验证，避免把用户锁在门外。',
    fields: [
      {
        key: 'forgot_mode',
        label: '找回密码方式',
        type: 'select',
        options: [
          ['code', '输入邮箱验证码后重置（推荐）'],
          ['link', '发送一次性重置链接（30 分钟有效）'],
        ],
        hint: '后台「用户 → 生成重置链接」始终可用，不受此项影响',
      },
      {
        key: 'code_register',
        label: '注册时验证邮箱',
        type: 'select',
        options: [
          ['0', '关闭（直接注册）'],
          ['1', '开启（注册需填写邮箱验证码）'],
        ],
        hint: '开启后新用户必须收到邮箱验证码才能完成注册',
      },
      {
        key: 'code_login',
        label: '登录时邮箱二步验证',
        type: 'select',
        options: [
          ['0', '关闭（密码正确即登录）'],
          ['1', '开启（密码正确后还需邮箱验证码）'],
        ],
        hint: '开启后所有未开启 TOTP 两步验证的账号（包括管理员）登录都要邮箱验证码；已开启 TOTP 的账号仍走身份验证器',
      },
      { key: 'code_ttl_minutes', label: '验证码有效期（分钟）', placeholder: '10', hint: '5–30 分钟，默认 10；单个验证码最多尝试 5 次，错误过多需重新获取' },
    ],
  },
  {
    title: '合规页文案',
    desc: '「关于 / 发货说明 / 隐私政策 / 服务条款」四个页面的 Markdown 正文。',
    fields: [
      { key: 'about_text', label: '关于我们（/about）', type: 'textarea', rows: 6, wide: true },
      { key: 'shipping_text', label: '发货说明（/shipping）', type: 'textarea', rows: 6, wide: true },
      { key: 'privacy_text', label: '隐私政策（/privacy）', type: 'textarea', rows: 6, wide: true },
      { key: 'terms_text', label: '服务条款（/terms）', type: 'textarea', rows: 6, wide: true },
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
  nonce?: string
}

function CategoryFormPage({ settings, user, category, counts, ok, err, nonce }: FormPageBase & { category: Category | null }) {
  const isEdit = !!category
  return (
    <AdminLayout nonce={nonce} title={isEdit ? '编辑分类' : '新建分类'} settings={settings} user={user} tab="categories" counts={counts} ok={ok} err={err}>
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

function PostFormPage({ settings, user, post, categories, counts, ok, err, nonce, revCount }: FormPageBase & { post: Post | null; categories: Category[]; revCount?: number }) {
  const isEdit = !!post
  const previewBase = settings.site_url ? settings.site_url.replace(/\/+$/, '') : ''
  const previewUrl = post?.preview_token ? `${previewBase}/blog/${encodeURIComponent(post.slug)}?preview=${encodeURIComponent(post.preview_token)}` : ''
  return (
    <AdminLayout nonce={nonce} title={isEdit ? '编辑文章' : '写文章'} settings={settings} user={user} tab="posts" counts={counts} ok={ok} err={err}>
      <a class="back" href="/admin/posts">← 返回文章管理</a>
      <div class="page-head row-between">
        <h1>{isEdit ? '编辑文章' : '写文章'}</h1>
        {isEdit ? (
          <div class="inline-actions">
            <a class="btn ghost btn-sm" href={`/admin/posts/${post!.id}/revisions`}>版本历史{revCount ? `（${revCount}）` : ''}</a>
            {previewUrl ? <a class="btn ghost btn-sm" href={previewUrl} target="_blank" rel="noopener">预览草稿 ↗</a> : null}
          </div>
        ) : null}
      </div>
      {isEdit && previewUrl ? (
        <section class="card preview-link">
          <strong>草稿预览链接</strong>
          <p class="muted small">未发布或定时发布的文章只有拿到这个带 token 的链接才能看到，不会被搜索引擎收录，也不计入阅读量。</p>
          <div class="copy-row">
            <label class="sr-only" for="post-preview-url">草稿预览链接</label>
            <input id="post-preview-url" type="text" value={previewUrl} readonly />
            <button type="button" class="btn ghost copy-btn" data-copy={previewUrl}>复制预览链接</button>
          </div>
        </section>
      ) : null}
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
        <div class="grid-2">
          <label>状态
            <select name="status">
              <option value="draft" selected={!post || post.status === 'draft'}>草稿</option>
              <option value="published" selected={post?.status === 'published'}>发布</option>
              <option value="scheduled" selected={post?.status === 'scheduled'}>定时发布</option>
            </select>
            <span class="hint">选「定时发布」时需填写下面的发布时间，到点后由定时任务自动转为已发布</span>
          </label>
          <label>定时发布时间（可选）
            <input type="datetime-local" name="publish_at" value={fmtDatetimeLocal(post?.publish_at)} autocomplete="off" />
            <span class="hint">按北京时间（UTC+8）填写；仅当状态为「定时发布」时生效</span>
          </label>
        </div>
        <label class="check-label"><input type="checkbox" name="pinned" value="1" checked={!!post?.pinned} /> 置顶这篇文章（排在首页和博客列表最前）</label>
        <button class="btn" type="submit">{isEdit ? '保存修改' : '保存文章'}</button>
      </form>
    </AdminLayout>
  )
}

function ProductFormPage({ settings, user, product, counts, ok, err, nonce }: FormPageBase & { product: Product | null }) {
  const isEdit = !!product
  const deliveryType = product?.delivery_type || 'card'
  return (
    <AdminLayout nonce={nonce} title={isEdit ? '编辑商品' : '新建商品'} settings={settings} user={user} tab="products" counts={counts} ok={ok} err={err}>
      <a class="back" href="/admin/products">← 返回商品管理</a>
      <div class="page-head"><h1>{isEdit ? '编辑商品' : '新建商品'}</h1></div>
      <form method="post" action="/admin/products/save" class="form card">
        {isEdit ? <input type="hidden" name="id" value={product!.id} /> : null}
        <label>商品名称<input type="text" name="title" required value={product?.title || ''} maxlength={120} placeholder="商品名称" autocomplete="off" /></label>
        <div class="grid-2">
          <label>Slug（留空自动生成）<input type="text" name="slug" value={product?.slug || ''} autocomplete="off" spellcheck={false} autocapitalize="none" /></label>
          <label>所需积分<input type="number" name="price_points" required min="1" value={product?.price_points || 100} inputmode="numeric" /></label>
        </div>
        <div class="grid-2">
          <label>商品分类（可选）<input type="text" name="category" value={product?.category || ''} maxlength={40} placeholder="例如：AI 工具 / 教程 / 会员" autocomplete="off" list="product-cats" /><datalist id="product-cats"><option value="AI 工具" /><option value="教程" /><option value="会员" /><option value="素材" /></datalist></label>
          <label>每人限兑数量（0 = 不限）<input type="number" name="limit_per_user" min="0" value={product?.limit_per_user ?? 0} inputmode="numeric" autocomplete="off" /></label>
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

function KeysPage({ settings, user, keys, newKey, counts, ok, err, nonce, logs }: FormPageBase & { keys: ApiKey[]; newKey: string; logs?: Array<{ id: number; key_id: number | null; key_name: string | null; tool: string; ok: number; duration_ms: number; created_at: string }> }) {
  const origin = settings.site_url || ''
  return (
    <AdminLayout nonce={nonce} title="MCP 密钥" settings={settings} user={user} tab="keys" counts={counts} ok={ok} err={err}>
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
          <label class="sr-only" for="key-scope">权限范围</label>
          <select id="key-scope" name="scope">
            <option value="write" selected>读写（可发文章 / 上商品 / 导入卡密）</option>
            <option value="read">只读（仅查询，不能写入）</option>
          </select>
          <button class="btn" type="submit">生成密钥</button>
        </form>
      </section>
      <section class="section">
        <h2>已有密钥</h2>
        {keys.length === 0 ? <p class="empty">还没有密钥。</p> : (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>名称</th><th>前缀</th><th>权限</th><th>状态</th><th>最近使用</th><th>创建时间</th><th>操作</th></tr></thead>
              <tbody>
                {keys.map((k) => (
                  <tr>
                    <td>{k.name}</td>
                    <td><code>{k.prefix}…</code></td>
                    <td><span class={`badge ${k.scope === 'read' ? '' : 'ok'}`}>{k.scope === 'read' ? '只读' : '读写'}</span></td>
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
      <section class="section">
        <h2>最近调用日志</h2>
        {!logs || logs.length === 0 ? <p class="empty">还没有 MCP 调用记录。</p> : (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>时间</th><th>密钥</th><th>工具</th><th>结果</th><th>耗时</th></tr></thead>
              <tbody>
                {logs.map((l) => (
                  <tr>
                    <td>{fmtDateTime(l.created_at)}</td>
                    <td>{l.key_name || (l.key_id ? `#${l.key_id}` : 'MCP_API_KEY')}</td>
                    <td><code>{l.tool}</code></td>
                    <td><span class={`badge ${l.ok ? 'ok' : 'bad'}`}>{l.ok ? '成功' : '失败'}</span></td>
                    <td>{l.duration_ms} ms</td>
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
  items: Array<{ key: string; name: string; url: string; size: number; uploaded: string; alt?: string; width?: number; height?: number }>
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
  nonce?: string
}

function ImagesPage(props: ImagesPageProps) {
  const { settings, user, items, months, month, cursor, cursorNext, totalCount, totalSize, truncatedAll, bucketReady, counts, ok, err, nonce } = props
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
    <AdminLayout nonce={nonce} title="图片管理" settings={settings} user={user} tab="images" ok={ok} err={err} counts={counts}>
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
                      <span class="img-sub muted small">
                        {it.width && it.height ? `${it.width}×${it.height} · ` : ''}
                        {fmtSize(it.size)} · {fmtDate(it.uploaded)}
                      </span>
                      <form method="post" action="/admin/images/alt" class="inline-form img-alt-form">
                        <input type="hidden" name="key" value={it.key} />
                        <input type="hidden" name="back" value={back} />
                        <label class="sr-only" for={`alt-${it.key}`}>图片说明（alt）</label>
                        <input id={`alt-${it.key}`} type="text" name="alt" value={it.alt || ''} maxlength={160} placeholder="图片说明 alt（可选）" autocomplete="off" />
                        <button class="btn btn-sm ghost" type="submit">保存说明</button>
                      </form>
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
