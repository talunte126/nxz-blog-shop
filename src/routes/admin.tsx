import { Hono } from 'hono'
import type { D1Database } from '@cloudflare/workers-types'
import type { AppEnv, ApiKey, CodeBatch, Post, Product, RedeemCode, User } from '../lib/core'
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
import { Layout, noticeFrom, withMsg } from '../lib/layout'
import { recomputeCardStock } from '../lib/shop'

const ADMIN_TABS: Array<{ key: string; label: string; href: string }> = [
  { key: 'dashboard', label: '概览', href: '/admin' },
  { key: 'posts', label: '文章', href: '/admin/posts' },
  { key: 'products', label: '商品', href: '/admin/products' },
  { key: 'codes', label: '兑换码', href: '/admin/codes' },
  { key: 'orders', label: '订单', href: '/admin/orders' },
  { key: 'users', label: '用户', href: '/admin/users' },
  { key: 'keys', label: 'MCP 密钥', href: '/admin/keys' },
  { key: 'settings', label: '站点设置', href: '/admin/settings' },
]

function AdminNav({ tab }: { tab: string }) {
  return (
    <nav class="admin-nav">
      {ADMIN_TABS.map((t) => (
        <a class={t.key === tab ? 'active' : ''} href={t.href}>{t.label}</a>
      ))}
    </nav>
  )
}

async function uniqueSlug(db: D1Database, table: 'posts' | 'products', desired: string, excludeId?: number): Promise<string> {
  let base = slugClean(desired) || genSlug(table === 'posts' ? 'post' : 'product')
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
    await next()
  }
  app.use('/admin', guard)
  app.use('/admin/*', guard)

  // ---------- Dashboard ----------
  app.get('/admin', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const one = async (sql: string) => (await db.prepare(sql).first<{ n: number }>())?.n ?? 0
    const stats = {
      posts: await one("SELECT COUNT(*) AS n FROM posts WHERE status = 'published'"),
      drafts: await one("SELECT COUNT(*) AS n FROM posts WHERE status = 'draft'"),
      products: await one("SELECT COUNT(*) AS n FROM products WHERE status = 'active'"),
      orders: await one('SELECT COUNT(*) AS n FROM orders'),
      users: await one('SELECT COUNT(*) AS n FROM users'),
      cards: await one("SELECT COUNT(*) AS n FROM product_cards WHERE status = 'available'"),
      unusedCodes: await one("SELECT COUNT(*) AS n FROM redeem_codes WHERE status = 'unused'"),
    }
    const { results: recentOrders } = await db
      .prepare('SELECT o.*, u.email FROM orders o LEFT JOIN users u ON u.id = o.user_id ORDER BY o.id DESC LIMIT 10')
      .all<any>()
    return c.html(
      <Layout title="管理后台" settings={settings} user={c.get('user')} active="admin" ok={ok} err={err}>
        <div class="page-head">
          <h1>管理后台</h1>
          <p class="muted">发布文章、管理商品与卡密库存、生成兑换码、管理 MCP 密钥。</p>
        </div>
        <AdminNav tab="dashboard" />
        <div class="stat-row">
          <div class="stat-card"><span class="stat-label">已发布文章</span><strong class="stat-value">{stats.posts}</strong><span class="muted small">草稿 {stats.drafts}</span></div>
          <div class="stat-card"><span class="stat-label">在售商品</span><strong class="stat-value">{stats.products}</strong></div>
          <div class="stat-card"><span class="stat-label">可用卡密</span><strong class="stat-value">{stats.cards}</strong></div>
          <div class="stat-card"><span class="stat-label">未使用兑换码</span><strong class="stat-value">{stats.unusedCodes}</strong></div>
          <div class="stat-card"><span class="stat-label">订单总数</span><strong class="stat-value">{stats.orders}</strong></div>
          <div class="stat-card"><span class="stat-label">注册用户</span><strong class="stat-value">{stats.users}</strong></div>
        </div>
        <section class="section">
          <div class="section-head">
            <h2>最近订单</h2>
            <a class="more" href="/admin/orders">全部订单 →</a>
          </div>
          {recentOrders.length === 0 ? (
            <p class="empty">还没有订单。</p>
          ) : (
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>时间</th><th>订单号</th><th>用户</th><th>商品</th><th>积分</th></tr></thead>
                <tbody>
                  {recentOrders.map((o: any) => (
                    <tr>
                      <td>{fmtDateTime(o.created_at)}</td>
                      <td><code>{o.order_no}</code></td>
                      <td>{o.email || `#${o.user_id}`}</td>
                      <td>{o.product_title}</td>
                      <td>{o.points_cost}</td>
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

  // ---------- Posts ----------
  app.get('/admin/posts', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: posts } = await db.prepare('SELECT * FROM posts ORDER BY id DESC LIMIT 200').all<Post>()
    return c.html(
      <Layout title="文章管理" settings={settings} user={c.get('user')} active="admin" ok={ok} err={err}>
        <div class="page-head row-between">
          <div><h1>文章管理</h1><p class="muted">共 {posts.length} 篇</p></div>
          <a class="btn" href="/admin/posts/new">写文章</a>
        </div>
        <AdminNav tab="posts" />
        {posts.length === 0 ? <p class="empty">还没有文章。</p> : (
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>标题</th><th>状态</th><th>标签</th><th>阅读</th><th>发布时间</th><th>操作</th></tr></thead>
              <tbody>
                {posts.map((p) => (
                  <tr>
                    <td><a href={`/blog/${encodeURIComponent(p.slug)}`} target="_blank">{p.title}</a><div class="muted small">/{p.slug}</div></td>
                    <td><span class={`badge ${p.status === 'published' ? 'ok' : ''}`}>{p.status === 'published' ? '已发布' : '草稿'}</span></td>
                    <td>{p.tags}</td>
                    <td>{p.views}</td>
                    <td>{fmtDate(p.published_at || p.created_at)}</td>
                    <td class="actions">
                      <a class="btn btn-sm ghost" href={`/admin/posts/${p.id}/edit`}>编辑</a>
                      <form method="post" action={`/admin/posts/${p.id}/delete`} class="inline-form" data-confirm="确定删除这篇文章？">
                        <button class="btn btn-sm danger" type="submit">删除</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Layout>,
    )
  })

  app.get('/admin/posts/new', async (c) => {
    const settings = await getSettings(c.env.DB)
    return c.html(<PostFormPage settings={settings} user={c.get('user')} post={null} />)
  })

  app.get('/admin/posts/:id/edit', async (c) => {
    const db = c.env.DB
    const post = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(toInt(c.req.param('id'))).first<Post>()
    if (!post) return c.notFound()
    const settings = await getSettings(db)
    return c.html(<PostFormPage settings={settings} user={c.get('user')} post={post} />)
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
    const now = nowIso()
    const slugInput = str(form.slug).trim() || title
    if (id) {
      const existing = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(id).first<Post>()
      if (!existing) return c.notFound()
      const slug = await uniqueSlug(db, 'posts', slugInput || existing.slug, id)
      const publishedAt = status === 'published' ? existing.published_at || now : existing.published_at
      await db
        .prepare('UPDATE posts SET title = ?, slug = ?, excerpt = ?, content = ?, cover = ?, tags = ?, status = ?, published_at = ?, updated_at = ? WHERE id = ?')
        .bind(title, slug, excerpt, content, cover, tags, status, publishedAt, now, id)
        .run()
      return c.redirect(withMsg('/admin/posts', 'ok', '文章已更新'))
    }
    const slug = await uniqueSlug(db, 'posts', slugInput || genSlug('post'))
    await db
      .prepare('INSERT INTO posts (slug, title, excerpt, content, cover, tags, status, published_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(slug, title, excerpt, content, cover, tags, status, status === 'published' ? now : null, now, now)
      .run()
    return c.redirect(withMsg('/admin/posts', 'ok', '文章已创建'))
  })

  app.post('/admin/posts/:id/delete', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    await c.env.DB.prepare('DELETE FROM posts WHERE id = ?').bind(toInt(c.req.param('id'))).run()
    return c.redirect(withMsg('/admin/posts', 'ok', '文章已删除'))
  })

  // ---------- Products ----------
  app.get('/admin/products', async (c) => {
    const db = c.env.DB
    const settings = await getSettings(db)
    const { ok, err } = noticeFrom((k) => c.req.query(k))
    const { results: products } = await db.prepare('SELECT * FROM products ORDER BY id DESC LIMIT 200').all<Product>()
    return c.html(
      <Layout title="商品管理" settings={settings} user={c.get('user')} active="admin" ok={ok} err={err}>
        <div class="page-head row-between">
          <div><h1>商品管理</h1><p class="muted">积分定价的商品；卡密类商品库存由可用卡密数量自动计算。</p></div>
          <a class="btn" href="/admin/products/new">新建商品</a>
        </div>
        <AdminNav tab="products" />
        {products.length === 0 ? <p class="empty">还没有商品。</p> : (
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
                    <td><span class={`badge ${p.status === 'active' ? 'ok' : ''}`}>{p.status === 'active' ? '在售' : '下架'}</span></td>
                    <td class="actions">
                      <a class="btn btn-sm ghost" href={`/admin/products/${p.id}/edit`}>编辑</a>
                      {p.delivery_type === 'card' ? <a class="btn btn-sm ghost" href={`/admin/products/${p.id}/cards`}>卡密</a> : null}
                      <form method="post" action={`/admin/products/${p.id}/delete`} class="inline-form" data-confirm="确定删除该商品及其卡密？">
                        <button class="btn btn-sm danger" type="submit">删除</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Layout>,
    )
  })

  app.get('/admin/products/new', async (c) => {
    const settings = await getSettings(c.env.DB)
    return c.html(<ProductFormPage settings={settings} user={c.get('user')} product={null} />)
  })

  app.get('/admin/products/:id/edit', async (c) => {
    const db = c.env.DB
    const product = await db.prepare('SELECT * FROM products WHERE id = ?').bind(toInt(c.req.param('id'))).first<Product>()
    if (!product) return c.notFound()
    const settings = await getSettings(db)
    return c.html(<ProductFormPage settings={settings} user={c.get('user')} product={product} />)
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
    return c.html(
      <Layout title={`卡密 · ${product.title}`} settings={settings} user={c.get('user')} active="admin" ok={ok} err={err}>
        <a class="back" href="/admin/products">← 返回商品管理</a>
        <div class="page-head">
          <h1>卡密库存：{product.title}</h1>
          <p class="muted">每行一条卡密/账号，批量导入后用户兑换自动发放。当前可用 {product.stock} 张。</p>
        </div>
        <AdminNav tab="products" />
        <section class="section card">
          <h2>批量导入卡密</h2>
          <form method="post" action={`/admin/products/${id}/cards`} class="form">
            <label>卡密内容（每行一条）
              <textarea name="cards" rows={8} placeholder="账号----密码&#10;XXXX-XXXX-XXXX-XXXX" required />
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
      </Layout>,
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
      <Layout title="兑换码" settings={settings} user={c.get('user')} active="admin" ok={ok} err={err}>
        <div class="page-head">
          <h1>兑换码管理</h1>
          <p class="muted">生成积分兑换码 → 导出 CSV → 在闲鱼等渠道售卖 → 用户到个人中心兑换积分。</p>
        </div>
        <AdminNav tab="codes" />
        <section class="section card">
          <h2>生成兑换码批次</h2>
          <form method="post" action="/admin/codes/batches" class="form grid-form">
            <label>批次名称<input type="text" name="name" required placeholder="例如：50积分-闲鱼批次A" maxlength={60} /></label>
            <label>单码积分<input type="number" name="points" required min="1" value="50" /></label>
            <label>数量（1-500）<input type="number" name="quantity" required min="1" max="500" value="20" /></label>
            <label>有效期至（可选）<input type="date" name="expires_at" /></label>
            <label>备注<input type="text" name="note" maxlength={100} placeholder="可选" /></label>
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
      </Layout>,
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
      <Layout title={`兑换码 · ${batch.name}`} settings={settings} user={c.get('user')} active="admin" ok={ok} err={err}>
        <a class="back" href="/admin/codes">← 返回兑换码管理</a>
        <div class="page-head row-between">
          <div>
            <h1>{batch.name}</h1>
            <p class="muted">{batch.points} 积分/码 · 共 {codes.length} 个 · 备注：{batch.note || '无'}</p>
          </div>
          <a class="btn" href={`/admin/codes/batch/${id}/export.csv`}>导出 CSV</a>
        </div>
        <AdminNav tab="codes" />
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
      </Layout>,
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
    const { results: orders } = await db
      .prepare('SELECT o.*, u.email FROM orders o LEFT JOIN users u ON u.id = o.user_id ORDER BY o.id DESC LIMIT 300')
      .all<any>()
    return c.html(
      <Layout title="订单管理" settings={settings} user={c.get('user')} active="admin">
        <div class="page-head"><h1>订单管理</h1><p class="muted">最近 300 笔订单。</p></div>
        <AdminNav tab="orders" />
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
      </Layout>,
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
      <Layout title="用户管理" settings={settings} user={c.get('user')} active="admin" ok={ok} err={err}>
        <div class="page-head"><h1>用户管理</h1><p class="muted">手动调整用户积分（例如线下转账后补发）。</p></div>
        <AdminNav tab="users" />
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
                      <input type="number" name="delta" placeholder="+/-积分" required />
                      <input type="text" name="note" placeholder="原因" maxlength={60} />
                      <button class="btn btn-sm" type="submit">调整</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Layout>,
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
    const { results: keys } = await db.prepare('SELECT * FROM api_keys ORDER BY id DESC LIMIT 100').all<ApiKey>()
    return c.html(<KeysPage settings={settings} user={c.get('user')} keys={keys} newKey="" />)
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
    return c.html(<KeysPage settings={settings} user={c.get('user')} keys={keys} newKey={raw} />)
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
    return c.html(
      <Layout title="站点设置" settings={settings} user={c.get('user')} active="admin" ok={ok} err={err}>
        <div class="page-head"><h1>站点设置</h1><p class="muted">站点名称、首页文案、公告、联系方式等。</p></div>
        <AdminNav tab="settings" />
        <form method="post" action="/admin/settings" class="form card settings-form">
          {Object.keys(DEFAULT_SETTINGS).map((key) => (
            <label>
              {SETTING_LABELS[key] || key}
              {key === 'hero_desc' || key === 'shop_intro' || key === 'announcement' || key === 'footer_text' ? (
                <textarea name={key} rows={key === 'hero_desc' || key === 'shop_intro' ? 3 : 2}>{settings[key] || ''}</textarea>
              ) : (
                <input type="text" name={key} value={settings[key] || ''} />
              )}
            </label>
          ))}
          <button class="btn" type="submit">保存设置</button>
        </form>
      </Layout>,
    )
  })

  app.post('/admin/settings', async (c) => {
    if (!originOk(c)) return c.text('Forbidden', 403)
    const form = await c.req.parseBody()
    const values: Record<string, string> = {}
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (key in form) values[key] = str(form[key]).slice(0, 2000)
    }
    await saveSettings(c.env.DB, values)
    return c.redirect(withMsg('/admin/settings', 'ok', '设置已保存'))
  })
}

const SETTING_LABELS: Record<string, string> = {
  site_name: '站点名称',
  site_subtitle: '副标题',
  hero_title: '首页大标题',
  hero_desc: '首页介绍',
  announcement: '顶部公告（留空不显示）',
  contact: '联系方式',
  footer_text: '页脚版权文字',
  icp: '备案号（可选）',
  seo_keywords: 'SEO 关键词/描述',
  shop_intro: '商城介绍',
}

// ---------- Admin form pages ----------
function PostFormPage({ settings, user, post }: { settings: Record<string, string>; user: User | null; post: Post | null }) {
  const isEdit = !!post
  return (
    <Layout title={isEdit ? '编辑文章' : '写文章'} settings={settings} user={user} active="admin">
      <a class="back" href="/admin/posts">← 返回文章管理</a>
      <div class="page-head"><h1>{isEdit ? '编辑文章' : '写文章'}</h1></div>
      <form method="post" action="/admin/posts/save" class="form card">
        {isEdit ? <input type="hidden" name="id" value={post!.id} /> : null}
        <label>标题<input type="text" name="title" required value={post?.title || ''} maxlength={120} /></label>
        <div class="grid-2">
          <label>Slug（URL，留空自动生成）<input type="text" name="slug" value={post?.slug || ''} placeholder="my-first-post" /></label>
          <label>标签（逗号分隔）<input type="text" name="tags" value={post?.tags || ''} placeholder="AI, 教程" /></label>
        </div>
        <label>封面图 URL（可选）<input type="url" name="cover" value={post?.cover || ''} placeholder="https://..." /></label>
        <label>摘要（留空自动从正文提取）<textarea name="excerpt" rows={2}>{post?.excerpt || ''}</textarea></label>
        <label>正文（Markdown）<textarea name="content" rows={18} required placeholder="# 标题&#10;&#10;正文内容...">{post?.content || ''}</textarea></label>
        <label>状态
          <select name="status">
            <option value="draft" selected={post?.status !== 'published'}>草稿</option>
            <option value="published" selected={post?.status === 'published'}>发布</option>
          </select>
        </label>
        <button class="btn" type="submit">保存</button>
      </form>
    </Layout>
  )
}

function ProductFormPage({ settings, user, product }: { settings: Record<string, string>; user: User | null; product: Product | null }) {
  const isEdit = !!product
  const deliveryType = product?.delivery_type || 'card'
  return (
    <Layout title={isEdit ? '编辑商品' : '新建商品'} settings={settings} user={user} active="admin">
      <a class="back" href="/admin/products">← 返回商品管理</a>
      <div class="page-head"><h1>{isEdit ? '编辑商品' : '新建商品'}</h1></div>
      <form method="post" action="/admin/products/save" class="form card">
        {isEdit ? <input type="hidden" name="id" value={product!.id} /> : null}
        <label>商品名称<input type="text" name="title" required value={product?.title || ''} maxlength={120} /></label>
        <div class="grid-2">
          <label>Slug（留空自动生成）<input type="text" name="slug" value={product?.slug || ''} /></label>
          <label>所需积分<input type="number" name="price_points" required min="1" value={product?.price_points || 100} /></label>
        </div>
        <label>一句话卖点<input type="text" name="summary" value={product?.summary || ''} maxlength={200} /></label>
        <label>封面图 URL（可选）<input type="url" name="cover" value={product?.cover || ''} /></label>
        <label>商品详情（Markdown）<textarea name="description" rows={8}>{product?.description || ''}</textarea></label>
        <div class="grid-2">
          <label>交付方式
            <select name="delivery_type">
              <option value="card" selected={deliveryType === 'card'}>卡密自动发货（需导入卡密）</option>
              <option value="text" selected={deliveryType === 'text'}>固定内容（兑换后展示 delivery_text）</option>
            </select>
          </label>
          <label>库存（卡密类自动计算；固定内容填 -1 表示不限）<input type="number" name="stock" value={product ? product.stock : 0} /></label>
        </div>
        <label>固定交付内容（卡密类忽略此项）<textarea name="delivery_text" rows={4}>{product?.delivery_text || ''}</textarea></label>
        <div class="grid-2">
          <label>状态
            <select name="status">
              <option value="active" selected={product?.status !== 'hidden'}>在售</option>
              <option value="hidden" selected={product?.status === 'hidden'}>下架</option>
            </select>
          </label>
          <label>排序（越大越靠前）<input type="number" name="sort" value={product?.sort ?? 0} /></label>
        </div>
        <button class="btn" type="submit">保存</button>
      </form>
      {isEdit && product?.delivery_type === 'card' ? (
        <p class="muted"><a href={`/admin/products/${product.id}/cards`}>→ 去导入 / 管理该商品的卡密</a></p>
      ) : null}
    </Layout>
  )
}

function KeysPage({ settings, user, keys, newKey }: { settings: Record<string, string>; user: User | null; keys: ApiKey[]; newKey: string }) {
  const origin = settings.site_url || ''
  return (
    <Layout title="MCP 密钥" settings={settings} user={user} active="admin">
      <div class="page-head">
        <h1>MCP 密钥</h1>
        <p class="muted">用于让 AI（Claude / Cursor / 各类 MCP 客户端）调用本站 MCP 接口，自动发博客、上架商品、导入卡密。接口地址：<code>/mcp</code>（Authorization: Bearer 密钥）。</p>
      </div>
      <AdminNav tab="keys" />
      {newKey ? (
        <div class="key-reveal card">
          <strong>密钥已生成，请立即复制保存（只显示这一次）：</strong>
          <pre class="code-box">{newKey}</pre>
          <p class="muted small">配置示例：MCP URL 填 <code>{origin || '<你的域名>'}/mcp</code>，Header 加 <code>Authorization: Bearer {newKey.slice(0, 12)}…</code></p>
        </div>
      ) : null}
      <section class="section card">
        <h2>生成新密钥</h2>
        <form method="post" action="/admin/keys" class="inline-form">
          <input type="text" name="name" placeholder="用途备注，如 Cursor 自动发博客" maxlength={60} />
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
        <p class="muted small">工具：<code>list_posts</code> / <code>get_post</code> / <code>create_post</code> / <code>update_post</code> / <code>delete_post</code> / <code>list_products</code> / <code>create_product</code> / <code>update_product</code> / <code>add_product_cards</code> / <code>list_orders</code> / <code>list_redeem_batches</code> / <code>generate_redeem_codes</code> / <code>get_stats</code></p>
      </section>
    </Layout>
  )
}
