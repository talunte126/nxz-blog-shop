import type { D1Database } from '@cloudflare/workers-types'
import type { Product } from './core'
import { genOrderNo, normalizeCode, nowIso } from './core'

export type BuyResult =
  | { ok: true; orderId: number; orderNo: string; deliveryType: string; content: string; points: number; paid: number; discount: number; couponCode: string }
  | { ok: false; error: string }

export type RedeemResult = { ok: true; points: number; balance: number } | { ok: false; error: string }

export interface PurchaseOptions {
  couponCode?: string
}

export interface CouponRow {
  id: number
  code: string
  name: string
  discount_points: number
  product_id: number | null
  min_points: number
  max_uses: number
  used_count: number
  expires_at: string | null
  status: string
}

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

/** Validate a coupon for a user/product; returns the discount or an error message. */
export async function checkCoupon(
  db: D1Database,
  userId: number,
  product: Product,
  rawCode: string,
): Promise<{ ok: true; coupon: CouponRow; discount: number } | { ok: false; error: string }> {
  const code = normalizeCode(rawCode)
  if (!code) return { ok: false, error: '请输入优惠券码' }
  const coupon = await db.prepare('SELECT * FROM coupons WHERE code = ?').bind(code).first<CouponRow>()
  if (!coupon) return { ok: false, error: '优惠券不存在' }
  if (coupon.status !== 'active') return { ok: false, error: '优惠券已停用' }
  if (coupon.expires_at && coupon.expires_at <= nowIso()) return { ok: false, error: '优惠券已过期' }
  if (coupon.max_uses > 0 && coupon.used_count >= coupon.max_uses) return { ok: false, error: '优惠券已被领完' }
  if (coupon.product_id && coupon.product_id !== product.id) return { ok: false, error: '该优惠券不适用于此商品' }
  if (coupon.min_points > 0 && product.price_points < coupon.min_points) return { ok: false, error: `订单满 ${coupon.min_points} 积分才能使用该优惠券` }
  const used = await db.prepare('SELECT id FROM coupon_redemptions WHERE coupon_id = ? AND user_id = ?').bind(coupon.id, userId).first()
  if (used) return { ok: false, error: '你已经使用过这张优惠券了' }
  const discount = Math.max(0, Math.min(product.price_points, coupon.discount_points))
  return { ok: true, coupon, discount }
}

/**
 * Spend points and deliver a product.
 * Card products atomically claim one available card; points are refunded if nothing is in stock.
 * Supports per-user purchase limits and discount coupons.
 */
export async function purchaseProduct(db: D1Database, userId: number, product: Product, opts: PurchaseOptions = {}): Promise<BuyResult> {
  const now = nowIso()
  if (product.status !== 'active') return { ok: false, error: '商品已下架' }
  if (product.delivery_type === 'text' && product.stock !== -1 && product.stock <= 0) {
    return { ok: false, error: '商品库存不足' }
  }
  const limit = Number(product.limit_per_user || 0)
  if (limit > 0) {
    const bought = await db
      .prepare("SELECT COUNT(*) AS n FROM orders WHERE user_id = ? AND product_id = ? AND status != 'refunded'")
      .bind(userId, product.id)
      .first<{ n: number }>()
    if ((bought?.n ?? 0) >= limit) return { ok: false, error: `该商品每人限兑 ${limit} 件，你已经兑换过了` }
  }

  const price = Math.max(0, product.price_points)
  let discount = 0
  let coupon: CouponRow | null = null
  let couponCode = ''
  const rawCoupon = String(opts.couponCode || '').trim()
  if (rawCoupon) {
    const res = await checkCoupon(db, userId, product, rawCoupon)
    if (!res.ok) return { ok: false, error: res.error }
    coupon = res.coupon
    discount = res.discount
    couponCode = res.coupon.code
    const claimed = await db
      .prepare("UPDATE coupons SET used_count = used_count + 1 WHERE id = ? AND status = 'active' AND (max_uses = 0 OR used_count < max_uses)")
      .bind(coupon.id)
      .run()
    if ((claimed.meta.changes ?? 0) !== 1) return { ok: false, error: '优惠券已被领完' }
  }
  const paid = Math.max(0, price - discount)

  const releaseCoupon = async () => {
    if (coupon) await db.prepare('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE id = ?').bind(coupon.id).run()
  }

  const deducted = await db
    .prepare('UPDATE users SET points = points - ? WHERE id = ? AND points >= ?')
    .bind(paid, userId, paid)
    .run()
  if ((deducted.meta.changes ?? 0) !== 1) {
    await releaseCoupon()
    return { ok: false, error: '积分不足' }
  }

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
      await db.prepare('UPDATE users SET points = points + ? WHERE id = ?').bind(paid, userId).run()
      await releaseCoupon()
      return { ok: false, error: '库存不足，积分未扣除' }
    }
    content = card.content
  }

  const orderNo = genOrderNo()
  const order = await db
    .prepare(
      `INSERT INTO orders (order_no, user_id, product_id, product_title, points_cost, delivery_type, delivery_content, status, created_at, coupon_code, discount_points, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'delivered', ?, ?, ?, ?)
       RETURNING id`,
    )
    .bind(orderNo, userId, product.id, product.title, paid, product.delivery_type, content, now, couponCode, discount, now)
    .first<{ id: number }>()
  const orderId = order?.id ?? 0

  if (coupon) {
    await db.prepare('INSERT OR IGNORE INTO coupon_redemptions (coupon_id, user_id, order_id, created_at) VALUES (?, ?, ?, ?)').bind(coupon.id, userId, orderId, now).run()
  }

  const fresh = await db.prepare('SELECT points FROM users WHERE id = ?').bind(userId).first<{ points: number }>()

  const stmts = [
    db
      .prepare(
        `INSERT INTO point_logs (user_id, delta, balance_after, type, ref, note, created_at)
         VALUES (?, ?, ?, 'purchase', ?, ?, ?)`,
      )
      .bind(userId, -paid, fresh?.points ?? 0, orderNo, `兑换商品：${product.title}${couponCode ? `（优惠券 ${couponCode} 抵扣 ${discount}）` : ''}`, now),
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

  return { ok: true, orderId, orderNo, deliveryType: product.delivery_type, content, points: fresh?.points ?? 0, paid, discount, couponCode }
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
  if (row.status === 'expired') return { ok: false, error: '兑换码已过期' }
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
