import type { D1Database } from '@cloudflare/workers-types'
import type { Product } from './core'
import { genOrderNo, nowIso } from './core'

export type BuyResult =
  | { ok: true; orderId: number; orderNo: string; deliveryType: string; content: string; points: number }
  | { ok: false; error: string }

export type RedeemResult = { ok: true; points: number; balance: number } | { ok: false; error: string }

/** Card products keep products.stock in sync with available cards. */
export async function recomputeCardStock(db: D1Database, productId: number): Promise<void> {
  await db
    .prepare(
      `UPDATE products SET stock = (
         SELECT COUNT(*) FROM product_cards WHERE product_id = ? AND status = 'available'
       ) WHERE id = ? AND delivery_type = 'card'`,
    )
    .bind(productId, productId)
    .run()
}

/**
 * Spend points and deliver a product.
 * Card products atomically claim one available card; points are refunded if nothing is in stock.
 */
export async function purchaseProduct(db: D1Database, userId: number, product: Product): Promise<BuyResult> {
  const now = nowIso()
  if (product.status !== 'active') return { ok: false, error: '商品已下架' }
  if (product.delivery_type === 'text' && product.stock !== -1 && product.stock <= 0) {
    return { ok: false, error: '商品库存不足' }
  }

  const price = Math.max(0, product.price_points)

  const deducted = await db
    .prepare('UPDATE users SET points = points - ? WHERE id = ? AND points >= ?')
    .bind(price, userId, price)
    .run()
  if ((deducted.meta.changes ?? 0) !== 1) return { ok: false, error: '积分不足' }

  let card: { id: number; content: string } | null = null
  let content = product.delivery_text
  if (product.delivery_type === 'card') {
    card = await db
      .prepare(
        `UPDATE product_cards SET status = 'sold', sold_at = ?
         WHERE id = (
           SELECT id FROM product_cards
           WHERE product_id = ? AND status = 'available'
           ORDER BY id LIMIT 1
         )
         RETURNING id, content`,
      )
      .bind(now, product.id)
      .first<{ id: number; content: string }>()
    if (!card) {
      await db.prepare('UPDATE users SET points = points + ? WHERE id = ?').bind(price, userId).run()
      return { ok: false, error: '库存不足，积分未扣除' }
    }
    content = card.content
  }

  const orderNo = genOrderNo()
  const order = await db
    .prepare(
      `INSERT INTO orders (order_no, user_id, product_id, product_title, points_cost, delivery_type, delivery_content, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'delivered', ?)
       RETURNING id`,
    )
    .bind(orderNo, userId, product.id, product.title, price, product.delivery_type, content, now)
    .first<{ id: number }>()
  const orderId = order?.id ?? 0

  const fresh = await db.prepare('SELECT points FROM users WHERE id = ?').bind(userId).first<{ points: number }>()

  const stmts = [
    db
      .prepare(
        `INSERT INTO point_logs (user_id, delta, balance_after, type, ref, note, created_at)
         VALUES (?, ?, ?, 'purchase', ?, ?, ?)`,
      )
      .bind(userId, -price, fresh?.points ?? 0, orderNo, `兑换商品：${product.title}`, now),
  ]
  if (card) {
    stmts.push(
      db.prepare('UPDATE product_cards SET order_id = ? WHERE id = ?').bind(orderId, card.id),
      db
        .prepare(
          `UPDATE products SET stock = (
             SELECT COUNT(*) FROM product_cards WHERE product_id = ? AND status = 'available'
           ) WHERE id = ?`,
        )
        .bind(product.id, product.id),
    )
  } else if (product.stock > 0) {
    stmts.push(
      db
        .prepare('UPDATE products SET stock = stock - 1, updated_at = ? WHERE id = ? AND stock > 0')
        .bind(now, product.id),
    )
  }
  await db.batch(stmts)

  return { ok: true, orderId, orderNo, deliveryType: product.delivery_type, content, points: fresh?.points ?? 0 }
}

/** Redeem a points code, atomically consuming it. */
export async function redeemPointsCode(db: D1Database, userId: number, rawCode: string): Promise<RedeemResult> {
  const code = rawCode.trim().toUpperCase().replace(/\s+/g, '')
  if (!code) return { ok: false, error: '请输入兑换码' }
  const now = nowIso()
  const row = await db
    .prepare('SELECT id, code, points, status, expires_at FROM redeem_codes WHERE code = ?')
    .bind(code)
    .first<{ id: number; code: string; points: number; status: string; expires_at: string | null }>()
  if (!row) return { ok: false, error: '兑换码不存在' }
  if (row.status !== 'unused') return { ok: false, error: row.status === 'used' ? '兑换码已被使用' : '兑换码已失效' }
  if (row.expires_at && row.expires_at <= now) return { ok: false, error: '兑换码已过期' }

  const used = await db
    .prepare(
      `UPDATE redeem_codes SET status = 'used', used_by = ?, used_at = ?
       WHERE id = ? AND status = 'unused' AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .bind(userId, now, row.id, now)
    .run()
  if ((used.meta.changes ?? 0) !== 1) return { ok: false, error: '兑换码已被使用' }

  await db.prepare('UPDATE users SET points = points + ? WHERE id = ?').bind(row.points, userId).run()
  const fresh = await db.prepare('SELECT points FROM users WHERE id = ?').bind(userId).first<{ points: number }>()
  await db
    .prepare(
      `INSERT INTO point_logs (user_id, delta, balance_after, type, ref, note, created_at)
       VALUES (?, ?, ?, 'redeem_code', ?, ?, ?)`,
    )
    .bind(userId, row.points, fresh?.points ?? 0, code, '兑换码兑换积分', now)
    .run()

  return { ok: true, points: row.points, balance: fresh?.points ?? 0 }
}
