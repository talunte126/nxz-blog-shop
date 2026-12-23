import { Hono } from 'hono'
import type { Context } from 'hono'
import type { AppEnv, Post, Product } from '../lib/core'
import {
  genRedeemCode,
  genSlug,
  nowIso,
  parseTags,
  plainText,
  randomString,
  sha256Hex,
  slugClean,
  str,
  toInt,
  truncate,
} from '../lib/core'
import { recomputeCardStock } from '../lib/shop'
import { bumpCacheVersion, parseDatetimeLocal } from '../lib/ops'

type Json = Record<string, any>

const TOOLS: Array<{ name: string; description: string; inputSchema: Json }> = [
  {
    name: 'get_stats',
    description: '获取站点概览数据：文章数、商品数、订单数、用户数、可用卡密数、未使用兑换码数。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_posts',
    description: '列出博客文章（默认按最新排序），可按分类（名称或 slug）与状态筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['draft', 'published', 'all'], description: '默认 all' },
        category: { type: 'string', description: '可选：分类名称或 slug' },
        limit: { type: 'integer', description: '默认 20，最大 100' },
      },
    },
  },
  {
    name: 'get_post',
    description: '按 id 或 slug 读取单篇文章全文。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer' }, slug: { type: 'string' } },
    },
  },
  {
    name: 'create_post',
    description: '发布/新建一篇博客文章。正文为 Markdown；默认直接发布（status=published），可传 draft 存草稿。',
    inputSchema: {
      type: 'object',
      required: ['title', 'content'],
      properties: {
        title: { type: 'string' },
        content: { type: 'string', description: 'Markdown 正文' },
        slug: { type: 'string', description: '可选，留空按标题/随机生成' },
        excerpt: { type: 'string', description: '可选摘要，留空自动取正文前 120 字' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签数组或逗号分隔字符串' },
        category: { type: 'string', description: '文章分类名称或 slug；分类不存在会自动创建' },
        cover: { type: 'string', description: '封面图 URL' },
        status: { type: 'string', enum: ['published', 'draft', 'scheduled'], description: '默认 published；scheduled 需配合 publish_at' },
        publish_at: { type: 'string', description: '定时发布时间（ISO 8601 或 YYYY-MM-DD HH:mm，按北京时间），status=scheduled 时必填' },
      },
    },
  },
  {
    name: 'update_post',
    description: '修改已有文章（传 id，只传需要修改的字段）。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'integer' },
        title: { type: 'string' },
        content: { type: 'string' },
        slug: { type: 'string' },
        excerpt: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        category: { type: 'string', description: '文章分类名称或 slug；传空字符串表示改为未分类' },
        cover: { type: 'string' },
        status: { type: 'string', enum: ['published', 'draft', 'scheduled'] },
        publish_at: { type: 'string', description: '定时发布时间（ISO 8601 或 YYYY-MM-DD HH:mm，按北京时间）；传空字符串清除' },
      },
    },
  },
  {
    name: 'delete_post',
    description: '删除一篇文章（按 id）。',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
  },
  {
    name: 'list_categories',
    description: '列出文章分类（含已发布文章数量）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_category',
    description: '新建文章分类；同名或同 slug 已存在时直接返回已有分类。',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string' },
        slug: { type: 'string', description: '可选，留空自动生成' },
        description: { type: 'string' },
        sort: { type: 'integer', description: '排序，越大越靠前' },
      },
    },
  },
  {
    name: 'list_products',
    description: '列出积分商城商品（含积分价格、库存、状态）。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['active', 'hidden', 'all'], description: '默认 all' },
        limit: { type: 'integer', description: '默认 50，最大 100' },
      },
    },
  },
  {
    name: 'get_product',
    description: '按 id 或 slug 读取单个商品详情及可用卡密数量。',
    inputSchema: { type: 'object', properties: { id: { type: 'integer' }, slug: { type: 'string' } } },
  },
  {
    name: 'create_product',
    description: '在积分商城新建商品。delivery_type=card 表示卡密自动发货（之后用 add_product_cards 导入卡密）；delivery_type=text 表示兑换后展示固定内容。',
    inputSchema: {
      type: 'object',
      required: ['title', 'price_points'],
      properties: {
        title: { type: 'string' },
        price_points: { type: 'integer', description: '兑换所需积分' },
        summary: { type: 'string', description: '一句话卖点' },
        description: { type: 'string', description: 'Markdown 详情' },
        cover: { type: 'string', description: '封面图 URL' },
        delivery_type: { type: 'string', enum: ['card', 'text'], description: '默认 card' },
        delivery_text: { type: 'string', description: 'delivery_type=text 时的固定交付内容' },
        stock: { type: 'integer', description: '仅 text 类型使用，-1 表示不限；card 类型库存自动计算' },
        status: { type: 'string', enum: ['active', 'hidden'], description: '默认 active' },
        sort: { type: 'integer', description: '排序，越大越靠前' },
        slug: { type: 'string' },
        category: { type: 'string', description: '商品分类（可选，如 AI 工具 / 教程 / 会员 / 素材）' },
        limit_per_user: { type: 'integer', description: '每人限兑数量，0 表示不限' },
      },
    },
  },
  {
    name: 'update_product',
    description: '修改已有商品（传 id，只传需要修改的字段）。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'integer' },
        title: { type: 'string' },
        price_points: { type: 'integer' },
        summary: { type: 'string' },
        description: { type: 'string' },
        cover: { type: 'string' },
        delivery_type: { type: 'string', enum: ['card', 'text'] },
        delivery_text: { type: 'string' },
        stock: { type: 'integer' },
        status: { type: 'string', enum: ['active', 'hidden'] },
        sort: { type: 'integer' },
        slug: { type: 'string' },
        category: { type: 'string', description: '商品分类，传空字符串表示清除' },
        limit_per_user: { type: 'integer', description: '每人限兑数量，0 表示不限' },
      },
    },
  },
  {
    name: 'add_product_cards',
    description: '给卡密类商品批量导入卡密/账号内容（自动去重、跳过重复），导入后库存自动增加。',
    inputSchema: {
      type: 'object',
      required: ['product_id'],
      properties: {
        product_id: { type: 'integer' },
        cards: { type: 'array', items: { type: 'string' }, description: '卡密内容数组' },
        text: { type: 'string', description: '也可用换行分隔的文本批量导入' },
      },
    },
  },
  {
    name: 'list_orders',
    description: '查看最近订单（含用户邮箱、商品、消耗积分、交付内容）。',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', description: '默认 20，最大 100' } } },
  },
  {
    name: 'list_redeem_batches',
    description: '查看兑换码批次列表（含总数量与已使用数量）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'generate_redeem_codes',
    description: '生成一批积分兑换码（用于在闲鱼等渠道售卖，用户到个人中心兑换积分）。单次最多 500 个。',
    inputSchema: {
      type: 'object',
      required: ['name', 'points', 'quantity'],
      properties: {
        name: { type: 'string', description: '批次名称' },
        points: { type: 'integer', description: '每个兑换码可兑换的积分' },
        quantity: { type: 'integer', description: '生成数量 1-500' },
        expires_at: { type: 'string', description: '可选，YYYY-MM-DD 或 ISO 时间' },
        note: { type: 'string' },
      },
    },
  },
]

async function uniqueSlug(db: D1Database, table: 'posts' | 'products' | 'categories', desired: string, excludeId?: number): Promise<string> {
  const base = slugClean(desired) || genSlug(table === 'posts' ? 'post' : table === 'products' ? 'product' : 'category')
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

function tagsToString(input: unknown): string {
  if (Array.isArray(input)) return parseTags(input.map((s) => String(s)).join(',')).join(',')
  return parseTags(str(input)).join(',')
}

async function resolveCategory(db: D1Database, input: unknown): Promise<number | null> {
  const raw = str(input).trim()
  if (!raw) return null
  const cleaned = slugClean(raw)
  const slugLike = !!cleaned && cleaned === raw.toLowerCase() && /^[a-z0-9][a-z0-9-]*$/.test(cleaned)
  const existing = slugLike
    ? await db
        .prepare('SELECT id FROM categories WHERE slug = ? OR name = ? COLLATE NOCASE')
        .bind(cleaned, raw)
        .first<{ id: number }>()
    : await db.prepare('SELECT id FROM categories WHERE name = ? COLLATE NOCASE').bind(raw).first<{ id: number }>()
  if (existing) return existing.id
  const name = raw.slice(0, 40)
  const slug = await uniqueSlug(db, 'categories', (slugLike ? cleaned : cleaned || name).slice(0, 80))
  const now = nowIso()
  const created = await db
    .prepare('INSERT INTO categories (name, slug, description, sort, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?) RETURNING id')
    .bind(name, slug, '', now, now)
    .first<{ id: number }>()
  return created?.id ?? null
}

interface McpAuth {
  keyId: number | null
  scope: 'read' | 'write'
}

async function authenticate(c: Context<AppEnv>): Promise<McpAuth | null> {
  const header = c.req.header('authorization') || ''
  const match = header.match(/^Bearer\s+(.+)$/i)
  if (!match) return null
  const token = match[1].trim()
  if (!token) return null
  if (c.env.MCP_API_KEY && token === c.env.MCP_API_KEY) return { keyId: null, scope: 'write' }
  const hash = await sha256Hex(token)
  const row = await c.env.DB.prepare('SELECT id, revoked_at, scope FROM api_keys WHERE key_hash = ?')
    .bind(hash)
    .first<{ id: number; revoked_at: string | null; scope?: string | null }>()
  if (!row || row.revoked_at) return null
  await c.env.DB.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').bind(nowIso(), row.id).run()
  return { keyId: row.id, scope: row.scope === 'read' ? 'read' : 'write' }
}

const READ_ONLY_PREFIXES = ['list_', 'get_']
function isWriteTool(name: string): boolean {
  return !READ_ONLY_PREFIXES.some((p) => name.startsWith(p))
}

async function runTool(db: D1Database, name: string, args: Json): Promise<{ ok: boolean; result: unknown }> {
  switch (name) {
    case 'get_stats': {
      const one = async (sql: string) => (await db.prepare(sql).first<{ n: number }>())?.n ?? 0
      return {
        ok: true,
        result: {
          posts: await one("SELECT COUNT(*) AS n FROM posts WHERE status = 'published'"),
          drafts: await one("SELECT COUNT(*) AS n FROM posts WHERE status = 'draft'"),
          products: await one("SELECT COUNT(*) AS n FROM products WHERE status = 'active'"),
          orders: await one('SELECT COUNT(*) AS n FROM orders'),
          users: await one('SELECT COUNT(*) AS n FROM users'),
          available_cards: await one("SELECT COUNT(*) AS n FROM product_cards WHERE status = 'available'"),
          unused_redeem_codes: await one("SELECT COUNT(*) AS n FROM redeem_codes WHERE status = 'unused'"),
          categories: await one('SELECT COUNT(*) AS n FROM categories'),
        },
      }
    }

    case 'list_posts': {
      const status = str(args.status || 'all')
      const limit = Math.min(100, Math.max(1, toInt(args.limit, 20)))
      const where: string[] = ['1 = 1']
      const binds: Array<string | number> = []
      if (status !== 'all') { where.push('p.status = ?'); binds.push(status) }
      const catInput = str(args.category).trim()
      if (catInput) {
        const catSlug = slugClean(catInput)
        where.push('(c.slug = ? OR c.name = ? COLLATE NOCASE)')
        binds.push(catSlug, catInput)
      }
      binds.push(limit)
      const { results } = await db
        .prepare(
          `SELECT p.id, p.slug, p.title, p.excerpt, p.tags, p.status, p.views, p.pinned, p.category_id,
                  c.name AS category_name, c.slug AS category_slug, p.published_at, p.updated_at
           FROM posts p LEFT JOIN categories c ON c.id = p.category_id
           WHERE ${where.join(' AND ')} ORDER BY p.id DESC LIMIT ?`,
        )
        .bind(...binds)
        .all()
      return { ok: true, result: results }
    }

    case 'get_post': {
      const post = args.id
        ? await db
            .prepare('SELECT p.*, c.name AS category_name, c.slug AS category_slug FROM posts p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ?')
            .bind(toInt(args.id))
            .first<Post>()
        : await db
            .prepare('SELECT p.*, c.name AS category_name, c.slug AS category_slug FROM posts p LEFT JOIN categories c ON c.id = p.category_id WHERE p.slug = ?')
            .bind(str(args.slug))
            .first<Post>()
      if (!post) return { ok: false, result: '文章不存在' }
      return { ok: true, result: post }
    }

    case 'list_categories': {
      const { results } = await db
        .prepare(
          `SELECT c.id, c.name, c.slug, c.description, c.sort,
             (SELECT COUNT(*) FROM posts p WHERE p.category_id = c.id) AS total,
             (SELECT COUNT(*) FROM posts p WHERE p.category_id = c.id AND p.status = 'published') AS published
           FROM categories c ORDER BY c.sort DESC, c.id ASC`,
        )
        .all()
      return { ok: true, result: results }
    }

    case 'create_category': {
      const name = str(args.name).trim().slice(0, 40)
      if (!name) return { ok: false, result: 'name 必填' }
      const slugInput = str(args.slug).trim() || name
      const slug = slugClean(slugInput)
      const existingByName = await db.prepare('SELECT * FROM categories WHERE name = ? COLLATE NOCASE').bind(name).first()
      const existing = existingByName || (slug ? await db.prepare('SELECT * FROM categories WHERE slug = ?').bind(slug).first() : null)
      if (existing) return { ok: true, result: { ...(existing as Record<string, unknown>), existed: true } }
      const finalSlug = await uniqueSlug(db, 'categories', slug || slugInput)
      const now = nowIso()
      const created = await db
        .prepare('INSERT INTO categories (name, slug, description, sort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *')
        .bind(name, finalSlug, str(args.description).trim().slice(0, 200), toInt(args.sort, 0), now, now)
        .first()
      return { ok: true, result: { ...(created as Record<string, unknown>), existed: false } }
    }

    case 'create_post': {
      const title = str(args.title).trim()
      const content = str(args.content)
      if (!title || !content) return { ok: false, result: 'title 和 content 必填' }
      const statusRaw = args.status === 'draft' ? 'draft' : args.status === 'scheduled' ? 'scheduled' : 'published'
      const now = nowIso()
      let status = statusRaw
      let publishAt: string | null = null
      if (statusRaw === 'scheduled') {
        const parsed = parseDatetimeLocal(str(args.publish_at).trim())
        if (!parsed) return { ok: false, result: 'status=scheduled 时必须提供合法的 publish_at' }
        if (parsed <= now) status = 'published'
        else publishAt = parsed
      }
      const slug = await uniqueSlug(db, 'posts', str(args.slug).trim() || slugClean(title) || genSlug('post'))
      const excerpt = str(args.excerpt).trim() || truncate(plainText(content), 120)
      const categoryId = args.category !== undefined ? await resolveCategory(db, args.category) : null
      const previewToken = randomString('abcdefghijklmnopqrstuvwxyz0123456789', 24)
      const created = await db
        .prepare(
          `INSERT INTO posts (slug, title, excerpt, content, cover, tags, status, category_id, published_at, publish_at, preview_token, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, slug, title, status, category_id, publish_at, preview_token`,
        )
        .bind(slug, title, excerpt, content, str(args.cover).trim(), tagsToString(args.tags), status, categoryId, status === 'published' ? now : null, publishAt, previewToken, now, now)
        .first()
      await bumpCacheVersion(db)
      return { ok: true, result: { ...(created as Record<string, unknown>), url: `/blog/${slug}` } }
    }

    case 'update_post': {
      const id = toInt(args.id)
      const existing = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(id).first<Post>()
      if (!existing) return { ok: false, result: '文章不存在' }
      const title = args.title !== undefined ? str(args.title).trim() : existing.title
      if (!title) return { ok: false, result: 'title 不能为空' }
      const content = args.content !== undefined ? str(args.content) : existing.content
      const slugInput = args.slug !== undefined ? str(args.slug).trim() : existing.slug
      const slug = slugInput === existing.slug ? existing.slug : await uniqueSlug(db, 'posts', slugInput || existing.slug, id)
      const now = nowIso()
      let status = args.status !== undefined ? (args.status === 'draft' ? 'draft' : args.status === 'scheduled' ? 'scheduled' : 'published') : existing.status
      let publishAt: string | null = existing.publish_at ?? null
      if (args.publish_at !== undefined) {
        const rawAt = str(args.publish_at).trim()
        publishAt = rawAt ? parseDatetimeLocal(rawAt) : null
        if (rawAt && !publishAt) return { ok: false, result: 'publish_at 格式不正确（ISO 8601 或 YYYY-MM-DD HH:mm）' }
      }
      if (status === 'scheduled') {
        if (!publishAt) return { ok: false, result: 'status=scheduled 时必须提供 publish_at' }
        if (publishAt <= now) { status = 'published'; publishAt = null }
      } else if (args.status !== undefined) {
        publishAt = null
      }
      const publishedAt = status === 'published' ? existing.published_at || now : existing.published_at
      const excerpt = args.excerpt !== undefined ? str(args.excerpt).trim() : existing.excerpt
      const tags = args.tags !== undefined ? tagsToString(args.tags) : existing.tags
      const cover = args.cover !== undefined ? str(args.cover).trim() : existing.cover
      const categoryId = args.category !== undefined ? await resolveCategory(db, args.category) : existing.category_id
      const previewToken = existing.preview_token || randomString('abcdefghijklmnopqrstuvwxyz0123456789', 24)
      const contentChanged = content !== existing.content || title !== existing.title || excerpt !== existing.excerpt || tags !== existing.tags || cover !== existing.cover
      if (contentChanged) {
        await db
          .prepare('INSERT INTO post_revisions (post_id, title, excerpt, content, tags, cover, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)')
          .bind(id, existing.title, existing.excerpt, existing.content, existing.tags, existing.cover, now)
          .run()
        await db.prepare('DELETE FROM post_revisions WHERE post_id = ? AND id NOT IN (SELECT id FROM post_revisions WHERE post_id = ? ORDER BY id DESC LIMIT 20)').bind(id, id).run()
      }
      await db
        .prepare('UPDATE posts SET title = ?, slug = ?, excerpt = ?, content = ?, cover = ?, tags = ?, status = ?, category_id = ?, published_at = ?, publish_at = ?, preview_token = ?, updated_at = ? WHERE id = ?')
        .bind(title, slug, excerpt, content, cover, tags, status, categoryId, publishedAt, publishAt, previewToken, now, id)
        .run()
      await bumpCacheVersion(db)
      return { ok: true, result: { id, slug, title, status, category_id: categoryId, publish_at: publishAt, url: `/blog/${slug}` } }
    }

    case 'delete_post': {
      const id = toInt(args.id)
      const res = await db.prepare('DELETE FROM posts WHERE id = ?').bind(id).run()
      if ((res.meta.changes ?? 0) !== 1) return { ok: false, result: '文章不存在' }
      await db.batch([
        db.prepare('DELETE FROM post_revisions WHERE post_id = ?').bind(id),
        db.prepare('DELETE FROM comments WHERE post_id = ?').bind(id),
        db.prepare('DELETE FROM post_views WHERE post_id = ?').bind(id),
      ])
      await bumpCacheVersion(db)
      return { ok: true, result: { deleted: id } }
    }

    case 'list_products': {
      const status = str(args.status || 'all')
      const limit = Math.min(100, Math.max(1, toInt(args.limit, 50)))
      const { results } = status === 'all'
        ? await db.prepare('SELECT id, slug, title, summary, price_points, stock, delivery_type, status, sort FROM products ORDER BY sort DESC, id DESC LIMIT ?').bind(limit).all()
        : await db.prepare('SELECT id, slug, title, summary, price_points, stock, delivery_type, status, sort FROM products WHERE status = ? ORDER BY sort DESC, id DESC LIMIT ?').bind(status, limit).all()
      return { ok: true, result: results }
    }

    case 'get_product': {
      const product = args.id
        ? await db.prepare('SELECT * FROM products WHERE id = ?').bind(toInt(args.id)).first<Product>()
        : await db.prepare('SELECT * FROM products WHERE slug = ?').bind(str(args.slug)).first<Product>()
      if (!product) return { ok: false, result: '商品不存在' }
      const cardRow = await db.prepare("SELECT COUNT(*) AS n FROM product_cards WHERE product_id = ? AND status = 'available'").bind(product.id).first<{ n: number }>()
      return { ok: true, result: { ...product, available_cards: cardRow?.n ?? 0 } }
    }

    case 'create_product': {
      const title = str(args.title).trim()
      const price = toInt(args.price_points, -1)
      if (!title || price < 0) return { ok: false, result: 'title 必填，price_points 需 >= 0' }
      const deliveryType = args.delivery_type === 'text' ? 'text' : 'card'
      const status = args.status === 'hidden' ? 'hidden' : 'active'
      const slug = await uniqueSlug(db, 'products', str(args.slug).trim() || slugClean(title) || genSlug('product'))
      const now = nowIso()
      const stock = deliveryType === 'text' ? (args.stock !== undefined ? toInt(args.stock, -1) : -1) : 0
      const category = str(args.category).trim().slice(0, 40)
      const limitPerUser = Math.max(0, toInt(args.limit_per_user, 0))
      const created = await db
        .prepare(
          `INSERT INTO products (slug, title, summary, description, cover, price_points, stock, delivery_type, delivery_text, status, sort, category, limit_per_user, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, slug, title, price_points, status, category, limit_per_user`,
        )
        .bind(slug, title, str(args.summary).trim(), str(args.description), str(args.cover).trim(), price, stock, deliveryType, str(args.delivery_text), status, toInt(args.sort, 0), category, limitPerUser, now, now)
        .first()
      await bumpCacheVersion(db)
      return { ok: true, result: { ...(created as Record<string, unknown>), url: `/shop/${slug}` } }
    }

    case 'update_product': {
      const id = toInt(args.id)
      const existing = await db.prepare('SELECT * FROM products WHERE id = ?').bind(id).first<Product>()
      if (!existing) return { ok: false, result: '商品不存在' }
      const title = args.title !== undefined ? str(args.title).trim() : existing.title
      if (!title) return { ok: false, result: 'title 不能为空' }
      const deliveryType = args.delivery_type !== undefined ? (args.delivery_type === 'text' ? 'text' : 'card') : existing.delivery_type
      const price = args.price_points !== undefined ? Math.max(0, toInt(args.price_points)) : existing.price_points
      const status = args.status !== undefined ? (args.status === 'hidden' ? 'hidden' : 'active') : existing.status
      const slugInput = args.slug !== undefined ? str(args.slug).trim() : existing.slug
      const slug = slugInput === existing.slug ? existing.slug : await uniqueSlug(db, 'products', slugInput || existing.slug, id)
      const stock = args.stock !== undefined ? toInt(args.stock, -1) : existing.stock
      const category = args.category !== undefined ? str(args.category).trim().slice(0, 40) : existing.category || ''
      const limitPerUser = args.limit_per_user !== undefined ? Math.max(0, toInt(args.limit_per_user, 0)) : existing.limit_per_user || 0
      const now = nowIso()
      await db
        .prepare('UPDATE products SET title = ?, slug = ?, summary = ?, description = ?, cover = ?, price_points = ?, delivery_type = ?, delivery_text = ?, stock = ?, status = ?, sort = ?, category = ?, limit_per_user = ?, updated_at = ? WHERE id = ?')
        .bind(
          title,
          slug,
          args.summary !== undefined ? str(args.summary).trim() : existing.summary,
          args.description !== undefined ? str(args.description) : existing.description,
          args.cover !== undefined ? str(args.cover).trim() : existing.cover,
          price,
          deliveryType,
          args.delivery_text !== undefined ? str(args.delivery_text) : existing.delivery_text,
          stock,
          status,
          args.sort !== undefined ? toInt(args.sort, 0) : existing.sort,
          category,
          limitPerUser,
          now,
          id,
        )
        .run()
      if (deliveryType === 'card') await recomputeCardStock(db, id)
      await bumpCacheVersion(db)
      return { ok: true, result: { id, slug, title, price_points: price, status, category, limit_per_user: limitPerUser, url: `/shop/${slug}` } }
    }

    case 'add_product_cards': {
      const productId = toInt(args.product_id)
      const product = await db.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first<Product>()
      if (!product) return { ok: false, result: '商品不存在' }
      if (product.delivery_type !== 'card') return { ok: false, result: '该商品不是卡密类型（delivery_type=card）' }
      const raw: string[] = []
      if (Array.isArray(args.cards)) raw.push(...args.cards.map((x: unknown) => String(x).trim()))
      if (typeof args.text === 'string') raw.push(...args.text.split(/\r?\n/).map((s: string) => s.trim()))
      const lines = Array.from(new Set(raw.filter(Boolean)))
      if (!lines.length) return { ok: false, result: 'cards 或 text 不能为空' }
      if (lines.length > 2000) return { ok: false, result: '单次最多导入 2000 条' }
      const { results: existingRows } = await db.prepare('SELECT content FROM product_cards WHERE product_id = ?').bind(productId).all<{ content: string }>()
      const seen = new Set((existingRows ?? []).map((r) => r.content))
      const fresh = lines.filter((l) => !seen.has(l))
      const now = nowIso()
      if (fresh.length) {
        await db.batch(
          fresh.map((content) =>
            db.prepare("INSERT INTO product_cards (product_id, content, status, created_at) VALUES (?, ?, 'available', ?)").bind(productId, content, now),
          ),
        )
      }
      await recomputeCardStock(db, productId)
      await bumpCacheVersion(db)
      const after = await db.prepare('SELECT stock FROM products WHERE id = ?').bind(productId).first<{ stock: number }>()
      return { ok: true, result: { product_id: productId, product: product.title, added: fresh.length, skipped_duplicates: lines.length - fresh.length, available_stock: after?.stock ?? 0 } }
    }

    case 'list_orders': {
      const limit = Math.min(100, Math.max(1, toInt(args.limit, 20)))
      const { results } = await db
        .prepare('SELECT o.order_no, o.product_title, o.points_cost, o.delivery_type, o.delivery_content, o.status, o.created_at, u.email FROM orders o LEFT JOIN users u ON u.id = o.user_id ORDER BY o.id DESC LIMIT ?')
        .bind(limit)
        .all()
      return { ok: true, result: results }
    }

    case 'list_redeem_batches': {
      const { results } = await db
        .prepare(
          `SELECT b.id, b.name, b.points, b.quantity, b.note, b.created_at,
             (SELECT COUNT(*) FROM redeem_codes r WHERE r.batch_id = b.id AND r.status = 'unused') AS unused,
             (SELECT COUNT(*) FROM redeem_codes r WHERE r.batch_id = b.id AND r.status = 'used') AS used
           FROM code_batches b ORDER BY b.id DESC LIMIT 100`,
        )
        .all()
      return { ok: true, result: results }
    }

    case 'generate_redeem_codes': {
      const name = str(args.name).trim() || '兑换码批次'
      const points = Math.max(1, toInt(args.points, 1))
      const quantity = Math.min(500, Math.max(1, toInt(args.quantity, 1)))
      let expiresAt: string | null = null
      const rawExp = str(args.expires_at).trim()
      if (rawExp) {
        const d = /^\d{4}-\d{2}-\d{2}$/.test(rawExp) ? new Date(`${rawExp}T23:59:59+08:00`) : new Date(rawExp)
        if (Number.isNaN(d.getTime())) return { ok: false, result: 'expires_at 格式不正确' }
        expiresAt = d.toISOString()
      }
      const now = nowIso()
      const batch = await db
        .prepare('INSERT INTO code_batches (name, points, quantity, note, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id')
        .bind(name, points, quantity, str(args.note).trim().slice(0, 100), now)
        .first<{ id: number }>()
      const batchId = batch?.id ?? 0
      const codes = new Set<string>()
      while (codes.size < quantity) codes.add(genRedeemCode())
      const list = Array.from(codes)
      await db.batch(
        list.map((code) =>
          db.prepare("INSERT INTO redeem_codes (code, batch_id, points, status, expires_at, created_at) VALUES (?, ?, ?, 'unused', ?, ?)").bind(code, batchId, points, expiresAt, now),
        ),
      )
      return { ok: true, result: { batch_id: batchId, name, points, quantity: list.length, expires_at: expiresAt, codes: list } }
    }

    default:
      return { ok: false, result: `未知工具：${name}` }
  }
}

export function registerMcp(app: Hono<AppEnv>): void {
  app.options('/mcp', (c) =>
    new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Session-Id',
        'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
      },
    }),
  )

  app.get('/mcp', async (c) => {
    if (!(await authenticate(c))) return c.json({ error: 'unauthorized' }, 401)
    return c.text('Method Not Allowed: use POST /mcp (Streamable HTTP, JSON-RPC)', 405, { Allow: 'POST, DELETE, OPTIONS' })
  })

  app.delete('/mcp', async (c) => {
    if (!(await authenticate(c))) return c.json({ error: 'unauthorized' }, 401)
    return new Response(null, { status: 204 })
  })

  app.post('/mcp', async (c) => {
    const auth = await authenticate(c)
    if (!auth) {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: missing or invalid Bearer API key' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' },
      })
    }
    let body: Json
    try {
      body = await c.req.json()
    } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400)
    }
    const id = body.id ?? null
    const method = str(body.method)
    const params: Json = body.params && typeof body.params === 'object' ? body.params : {}

    // Notifications have no id and expect no JSON-RPC response body.
    if (method.startsWith('notifications/')) return new Response(null, { status: 202 })

    const reply = (result: unknown) => c.json({ jsonrpc: '2.0', id, result })
    const fail = (code: number, message: string) => c.json({ jsonrpc: '2.0', id, error: { code, message } })

    if (method === 'initialize') {
      const protocolVersion = str(params.protocolVersion) || '2025-03-26'
      return reply({
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'nxz-blog-shop', version: '1.0.0' },
        instructions: '逆行者AI 博客 + 积分商城 MCP：可发布/修改博客文章、上架/修改积分商品、导入卡密、生成积分兑换码、查看订单。',
      })
    }
    if (method === 'ping') return reply({})
    if (method === 'tools/list') return reply({ tools: TOOLS })
    if (method === 'tools/call') {
      const toolName = str(params.name)
      const args: Json = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      const tool = TOOLS.find((t) => t.name === toolName)
      if (!tool) return fail(-32602, `Unknown tool: ${toolName}`)
      const startedAt = Date.now()
      const logCall = async (ok: boolean) => {
        if (auth.keyId == null) return
        try {
          await c.env.DB.prepare('INSERT INTO api_key_logs (key_id, tool, ok, duration_ms, created_at) VALUES (?, ?, ?, ?, ?)')
            .bind(auth.keyId, toolName, ok ? 1 : 0, Math.max(0, Date.now() - startedAt), nowIso())
            .run()
        } catch {
          // 日志写入失败不影响主流程
        }
      }
      if (auth.scope === 'read' && isWriteTool(toolName)) {
        await logCall(false)
        return reply({
          content: [{ type: 'text', text: `只读密钥（scope=read）不能调用写操作：${toolName}` }],
          isError: true,
        })
      }
      try {
        const out = await runTool(c.env.DB, toolName, args)
        await logCall(out.ok)
        return reply({
          content: [{ type: 'text', text: typeof out.result === 'string' ? out.result : JSON.stringify(out.result, null, 2) }],
          ...(out.ok ? {} : { isError: true }),
        })
      } catch (e) {
        await logCall(false)
        return reply({
          content: [{ type: 'text', text: `工具执行失败：${e instanceof Error ? e.message : String(e)}` }],
          isError: true,
        })
      }
    }
    if (method === 'resources/list') return reply({ resources: [] })
    if (method === 'prompts/list') return reply({ prompts: [] })
    return fail(-32601, `Method not found: ${method}`)
  })

  // Lightweight REST endpoints for scripts / debugging, same Bearer auth.
  app.get('/api/health', async (c) => {
    try {
      const row = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM posts').first<{ n: number }>()
      return c.json({ ok: true, posts: row?.n ?? 0, time: nowIso() })
    } catch (e) {
      return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 500)
    }
  })
}
