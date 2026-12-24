import type { D1Database } from '@cloudflare/workers-types'
import type { Env, User } from './core'
import { bjDay, getSettings, nowIso, randomString, sha256Hex, str } from './core'
import { sendSmtpMail } from './smtp'

type Ctx = { waitUntil?: (p: Promise<unknown>) => void } | undefined

/* ------------------------------------------------------------------ */
/* Rate limiting (reuses the login_attempts table with key prefixes)   */
/* ------------------------------------------------------------------ */

export async function tooManyAttempts(db: D1Database, key: string, max: number, windowMs: number): Promise<boolean> {
  const since = Date.now() - windowMs
  const row = await db.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE key = ? AND ts > ?').bind(key, since).first<{ n: number }>()
  return (row?.n ?? 0) >= max
}

export async function recordAttempt(db: D1Database, key: string): Promise<void> {
  await db.prepare('INSERT INTO login_attempts (key, ts) VALUES (?, ?)').bind(key, Date.now()).run()
  await db.prepare('DELETE FROM login_attempts WHERE ts < ?').bind(Date.now() - 24 * 3600 * 1000).run()
}

export async function clearAttempts(db: D1Database, key: string): Promise<void> {
  await db.prepare('DELETE FROM login_attempts WHERE key = ?').bind(key).run()
}

/** True when this key has already hit `max` hits in the sliding window. */
export async function overLimit(db: D1Database, key: string, max: number, windowMs: number): Promise<boolean> {
  return tooManyAttempts(db, key, max, windowMs)
}

/* ------------------------------------------------------------------ */
/* Audit log                                                           */
/* ------------------------------------------------------------------ */

export async function audit(
  db: D1Database,
  actor: Pick<User, 'id' | 'email'> | { id?: number | null; email?: string } | null,
  action: string,
  target = '',
  detail = '',
  ip = '',
): Promise<void> {
  try {
    await db
      .prepare('INSERT INTO audit_logs (actor_id, actor_email, action, target, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(actor?.id ?? null, actor?.email ?? 'system', action, String(target).slice(0, 120), String(detail).slice(0, 500), String(ip).slice(0, 80), nowIso())
      .run()
  } catch {
    // 审计失败不影响主流程
  }
}

/* ------------------------------------------------------------------ */
/* Mail / webhook notifications (optional integrations)                */
/* ------------------------------------------------------------------ */

async function deliver(env: Env, ctx: Ctx, tasks: Promise<unknown>[]): Promise<void> {
  if (!tasks.length) return
  const all = Promise.allSettled(tasks).then(() => undefined)
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(all)
  } else {
    await all
  }
}

export interface SmtpConfig {
  host: string
  port: number
  secure: 'tls' | 'starttls' | 'plain'
  user: string
  pass: string
}

export interface MailConfig {
  /** 实际生效的发信方式（所选方式未配置完整时自动回退到另一种） */
  provider: 'resend' | 'smtp'
  providerLabel: string
  /** Resend API Key（后台设置优先，其次 Worker 环境变量） */
  key: string
  from: string
  /** 管理员通知邮箱 */
  notify: string
  /** 管理员通知 Webhook（企业微信 / 飞书 / 钉钉机器人） */
  webhook: string
  smtp: SmtpConfig
  /** 当前发信方式是否已配置完整，可以发信 */
  ready: boolean
  /** 配置来源：settings=后台设置（或后台+环境变量混合）、env=仅环境变量、none=未配置 */
  source: 'settings' | 'env' | 'none'
}

/** 读取邮件配置：后台「站点设置 → 邮件服务」优先，留空则回退到 Worker 环境变量。 */
export async function mailConfig(env: Env): Promise<MailConfig> {
  let s: Record<string, string> = {}
  try {
    if (env.DB) s = await getSettings(env.DB)
  } catch {
    // 数据库不可用时退回环境变量
  }
  const pick = (dbVal: string | undefined, envVal: string | undefined) => str(dbVal).trim() || str(envVal).trim()
  const key = pick(s.mail_resend_key, env.RESEND_API_KEY)
  const smtpHost = pick(s.smtp_host, env.SMTP_HOST)
  const smtpPort = Number.parseInt(pick(s.smtp_port, env.SMTP_PORT) || '465', 10) || 465
  const secureRaw = pick(s.smtp_secure, env.SMTP_SECURE).toLowerCase()
  const secure: SmtpConfig['secure'] = secureRaw === 'starttls' || secureRaw === 'plain' || secureRaw === 'tls' ? secureRaw : 'tls'
  const smtpUser = pick(s.smtp_user, env.SMTP_USER)
  const smtpPass = pick(s.smtp_pass, env.SMTP_PASS)
  const notch = pick(s.notify_email, env.NOTIFY_EMAIL)
  const webhook = pick(s.notify_webhook, env.NOTIFY_WEBHOOK)
  const resendReady = !!key
  const smtpReady = !!smtpHost && Number.isFinite(smtpPort) && smtpPort > 0 && smtpPort <= 65535
  const want = pick(s.mail_provider, env.MAIL_PROVIDER).toLowerCase() === 'smtp' ? 'smtp' : 'resend'
  let provider: MailConfig['provider'] = want
  if (provider === 'resend' && !resendReady && smtpReady) provider = 'smtp'
  if (provider === 'smtp' && !smtpReady && resendReady) provider = 'resend'
  let from = pick(s.mail_from, env.MAIL_FROM)
  // SMTP 场景未填发件人时，默认用 SMTP 账号本身（QQ / 163 要求发件人与登录账号一致）
  if (!from) from = provider === 'smtp' && smtpUser.includes('@') ? smtpUser : '逆行者AI <onboarding@resend.dev>'
  const ready = provider === 'smtp' ? smtpReady : resendReady
  const fromDb = !!(
    str(s.mail_resend_key).trim() ||
    str(s.mail_from).trim() ||
    str(s.notify_email).trim() ||
    str(s.notify_webhook).trim() ||
    str(s.smtp_host).trim() ||
    str(s.smtp_user).trim() ||
    str(s.smtp_pass).trim()
  )
  const source: MailConfig['source'] = !ready && !notch && !webhook ? 'none' : fromDb ? 'settings' : 'env'
  return {
    provider,
    providerLabel: provider === 'smtp' ? 'SMTP' : 'Resend',
    key,
    from,
    notify: notch,
    webhook,
    smtp: { host: smtpHost, port: smtpPort, secure, user: smtpUser, pass: smtpPass },
    ready,
    source,
  }
}

export interface MailResult {
  ok: boolean
  error: string
}

/** 真正发出并等待响应（Resend API 或 SMTP），用于验证码、后台「发送测试邮件」和需要结果的场景。 */
export async function sendMailNow(env: Env, to: string, subject: string, text: string, cfg?: MailConfig): Promise<MailResult> {
  const conf = cfg || (await mailConfig(env))
  if (!to) return { ok: false, error: '收件人为空' }
  if (!conf.ready) {
    return { ok: false, error: conf.provider === 'smtp' ? '未配置 SMTP 服务器（后台「站点设置 → 邮件服务」）' : '未配置 Resend API Key' }
  }
  if (conf.provider === 'smtp') return sendSmtpMail(conf.smtp, conf.from, to, subject, text)
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${conf.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: conf.from, to: [to], subject, text }),
    })
    if (res.ok) return { ok: true, error: '' }
    let detail = ''
    try {
      const j = (await res.json()) as { message?: string; error?: string }
      detail = str(j.message || j.error)
    } catch {
      detail = ''
    }
    return { ok: false, error: `Resend 返回 ${res.status}${detail ? '：' + detail : ''}` }
  } catch (e) {
    return { ok: false, error: `网络错误：${(e as Error)?.message || e}` }
  }
}

export async function sendMail(env: Env, to: string, subject: string, text: string, ctx?: Ctx, cfg?: MailConfig): Promise<boolean> {
  const conf = cfg || (await mailConfig(env))
  if (!conf.ready || !to) return false
  const p =
    conf.provider === 'smtp'
      ? sendSmtpMail(conf.smtp, conf.from, to, subject, text).then((r) => r.ok)
      : fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { authorization: `Bearer ${conf.key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from: conf.from, to: [to], subject, text }),
        })
          .then((res) => res.ok)
          .catch(() => false)
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(p)
    return true
  }
  return p
}

/** Notify the site admin (email + webhook). Safe no-op when nothing is configured. */
export async function notifyAdmin(env: Env, subject: string, text: string, ctx?: Ctx): Promise<void> {
  const cfg = await mailConfig(env)
  const tasks: Promise<unknown>[] = []
  if (cfg.ready && cfg.notify) tasks.push(sendMail(env, cfg.notify, subject, text, undefined, cfg))
  if (cfg.webhook) {
    tasks.push(
      fetch(cfg.webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subject, msgtype: 'text', text_content: text, text: { content: `${subject}\n${text}` } }),
      }).catch(() => undefined),
    )
  }
  await deliver(env, ctx, tasks)
}

/* ------------------------------------------------------------------ */
/* Edge cache versioning                                               */
/* ------------------------------------------------------------------ */

export async function cacheVersion(db: D1Database): Promise<string> {
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'cache_version'").first<{ value: string }>()
    return row?.value || '1'
  } catch {
    return '1'
  }
}

/** Bump the public page cache version so the next request re-renders fresh HTML. */
export async function bumpCacheVersion(db: D1Database): Promise<void> {
  try {
    const next = String(Date.now())
    await db
      .prepare("INSERT INTO settings (key, value) VALUES ('cache_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(next)
      .run()
  } catch {
    // ignore
  }
}

/* ------------------------------------------------------------------ */
/* One-time tokens (password reset / admin reset link / 2FA login)     */
/* ------------------------------------------------------------------ */

export async function createAuthToken(db: D1Database, userId: number, type: string, ttlMs: number): Promise<string> {
  const raw = randomString('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 48)
  const hash = await sha256Hex(raw)
  const now = new Date()
  await db
    .prepare('INSERT INTO auth_tokens (user_id, type, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(userId, type, hash, new Date(now.getTime() + ttlMs).toISOString(), now.toISOString())
    .run()
  return raw
}

/** Validate a one-time token without consuming it. */
export async function peekAuthToken(db: D1Database, type: string, rawToken: string): Promise<{ id: number; user_id: number } | null> {
  if (!rawToken) return null
  const hash = await sha256Hex(rawToken)
  const row = await db
    .prepare('SELECT id, user_id FROM auth_tokens WHERE token_hash = ? AND type = ? AND used_at IS NULL AND expires_at > ?')
    .bind(hash, type, nowIso())
    .first<{ id: number; user_id: number }>()
  return row ?? null
}

/** Validate a one-time token that may have any of several types (e.g. reset / reset_link). */
export async function peekAuthTokenAny(db: D1Database, types: string[], rawToken: string): Promise<{ id: number; user_id: number; type: string } | null> {
  if (!rawToken || types.length === 0) return null
  const hash = await sha256Hex(rawToken)
  const marks = types.map(() => '?').join(',')
  const row = await db
    .prepare(`SELECT id, user_id, type FROM auth_tokens WHERE token_hash = ? AND type IN (${marks}) AND used_at IS NULL AND expires_at > ?`)
    .bind(hash, ...types, nowIso())
    .first<{ id: number; user_id: number; type: string }>()
  return row ?? null
}

export async function markTokenUsed(db: D1Database, id: number): Promise<boolean> {
  const upd = await db.prepare('UPDATE auth_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL').bind(nowIso(), id).run()
  return (upd.meta.changes ?? 0) === 1
}

/** Validate and consume a one-time token; returns the user id or null. */
export async function consumeAuthToken(db: D1Database, type: string, rawToken: string): Promise<number | null> {
  const row = await peekAuthToken(db, type, rawToken)
  if (!row) return null
  const ok = await markTokenUsed(db, row.id)
  return ok ? row.user_id : null
}

/* ------------------------------------------------------------------ */
/* Email verification codes (register / login / reset)                 */
/* ------------------------------------------------------------------ */

export type EmailCodePurpose = 'register' | 'login' | 'reset'
export type EmailCodeCheck = 'ok' | 'invalid' | 'expired'

const CODE_MAX_ATTEMPTS = 5

async function hashCode(email: string, purpose: EmailCodePurpose, code: string): Promise<string> {
  return sha256Hex(`${purpose}:${email}:${code}:nxz-email-code`)
}

/** 生成 6 位数字验证码并落库（仅存哈希，同一邮箱+用途的旧验证码立即作废）。 */
export async function createEmailCode(
  db: D1Database,
  email: string,
  purpose: EmailCodePurpose,
  userId: number | null,
  ttlMs: number,
): Promise<string> {
  const code = randomString('0123456789', 6)
  const now = nowIso()
  await db
    .prepare('UPDATE email_codes SET used_at = ? WHERE email = ? AND purpose = ? AND used_at IS NULL')
    .bind(now, email, purpose)
    .run()
  await db
    .prepare('INSERT INTO email_codes (email, purpose, code_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(email, purpose, await hashCode(email, purpose, code), userId, new Date(Date.now() + ttlMs).toISOString(), now)
    .run()
  return code
}

/** 校验验证码：错误会累加 attempts（达到上限需重发），成功即一次性消费。 */
export async function verifyEmailCode(db: D1Database, email: string, purpose: EmailCodePurpose, code: string): Promise<EmailCodeCheck> {
  const raw = str(code).replace(/\s+/g, '')
  if (!/^\d{6}$/.test(raw)) return 'invalid'
  const row = await db
    .prepare('SELECT id, code_hash, attempts, expires_at FROM email_codes WHERE email = ? AND purpose = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1')
    .bind(email, purpose)
    .first<{ id: number; code_hash: string; attempts: number; expires_at: string }>()
  if (!row) return 'expired'
  if (row.expires_at <= nowIso() || (row.attempts ?? 0) >= CODE_MAX_ATTEMPTS) return 'expired'
  const hash = await hashCode(email, purpose, raw)
  if (hash !== row.code_hash) {
    await db.prepare('UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?').bind(row.id).run()
    return 'invalid'
  }
  const upd = await db.prepare('UPDATE email_codes SET used_at = ? WHERE id = ? AND used_at IS NULL').bind(nowIso(), row.id).run()
  return (upd.meta.changes ?? 0) === 1 ? 'ok' : 'invalid'
}

/** 删除某个邮箱+用途下未使用的验证码（例如注册成功 / 登录完成后清理）。 */
export async function clearEmailCodes(db: D1Database, email: string, purpose: EmailCodePurpose): Promise<void> {
  await db
    .prepare('UPDATE email_codes SET used_at = ? WHERE email = ? AND purpose = ? AND used_at IS NULL')
    .bind(nowIso(), email, purpose)
    .run()
}

/** 发送邮箱验证码邮件，返回真实发送结果（含原始错误，便于后台与页面提示）。 */
export async function sendEmailCodeMail(
  env: Env,
  cfg: MailConfig,
  to: string,
  purpose: EmailCodePurpose,
  code: string,
  ttlMinutes: number,
  siteName: string,
): Promise<MailResult> {
  const site = siteName || '逆行者AI'
  const subject = purpose === 'register' ? `[${site}] 注册验证码` : purpose === 'login' ? `[${site}] 登录验证码` : `[${site}] 重置密码验证码`
  const action = purpose === 'register' ? '注册账号' : purpose === 'login' ? '登录账号' : '重置密码'
  const text = `你好：\n\n你正在${action}「${site}」，本次验证码为：\n\n    ${code}\n\n验证码 ${ttlMinutes} 分钟内有效，仅可使用一次。请勿将验证码告诉他人；如非本人操作，请忽略此邮件，你的账号不会受到影响。\n\n—— ${site}`
  return sendMailNow(env, to, subject, text, cfg)
}

/* ------------------------------------------------------------------ */
/* Image dimensions (PNG / GIF / JPEG / WebP header parsing)           */
/* ------------------------------------------------------------------ */

function u16(b: Uint8Array, i: number): number {
  return (b[i] << 8) | b[i + 1]
}
function u32be(b: Uint8Array, i: number): number {
  return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0
}

export function imageSize(bytes: Uint8Array, mime = ''): { width: number; height: number } {
  try {
    const b = bytes
    if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
      return { width: u32be(b, 16), height: u32be(b, 20) }
    }
    if (b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
      return { width: b[6] | (b[7] << 8), height: b[8] | (b[9] << 8) }
    }
    // WebP: RIFF....WEBP
    if (b.length >= 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
      const fourcc = String.fromCharCode(b[12], b[13], b[14], b[15])
      if (fourcc === 'VP8X') {
        return { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) }
      }
      if (fourcc === 'VP8L') {
        const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
      }
      if (fourcc === 'VP8 ') {
        return { width: (b[26] | (b[27] << 8)) & 0x3fff, height: (b[28] | (b[29] << 8)) & 0x3fff }
      }
    }
    // JPEG: scan markers for SOFn
    if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
      let i = 2
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue }
        const marker = b[i + 1]
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
        const len = u16(b, i + 2)
        if (len < 2) break
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: u16(b, i + 5), width: u16(b, i + 7) }
        }
        i += 2 + len
      }
    }
  } catch {
    // fall through
  }
  return { width: 0, height: 0 }
}

/* ------------------------------------------------------------------ */
/* Backup / export / orphan cleanup                                    */
/* ------------------------------------------------------------------ */

export const BACKUP_TABLES: Array<{ name: string; sql: string }> = [
  { name: 'users', sql: 'SELECT id, email, nickname, role, points, created_at, last_login_at, invite_code, invited_by, totp_enabled FROM users ORDER BY id' },
  { name: 'categories', sql: 'SELECT * FROM categories ORDER BY id' },
  { name: 'posts', sql: 'SELECT * FROM posts ORDER BY id' },
  { name: 'post_revisions', sql: 'SELECT * FROM post_revisions ORDER BY id' },
  { name: 'comments', sql: 'SELECT * FROM comments ORDER BY id' },
  { name: 'products', sql: 'SELECT * FROM products ORDER BY id' },
  { name: 'product_cards', sql: 'SELECT * FROM product_cards ORDER BY id' },
  { name: 'code_batches', sql: 'SELECT * FROM code_batches ORDER BY id' },
  { name: 'redeem_codes', sql: 'SELECT * FROM redeem_codes ORDER BY id' },
  { name: 'orders', sql: 'SELECT * FROM orders ORDER BY id' },
  { name: 'point_logs', sql: 'SELECT * FROM point_logs ORDER BY id' },
  { name: 'coupons', sql: 'SELECT * FROM coupons ORDER BY id' },
  { name: 'coupon_redemptions', sql: 'SELECT * FROM coupon_redemptions ORDER BY id' },
  { name: 'checkins', sql: 'SELECT * FROM checkins ORDER BY id' },
  { name: 'stock_alerts', sql: 'SELECT * FROM stock_alerts ORDER BY id' },
  { name: 'image_meta', sql: 'SELECT * FROM image_meta ORDER BY key' },
  { name: 'settings', sql: 'SELECT * FROM settings ORDER BY key' },
]

export interface BackupResult {
  key: string
  size: number
  at: string
  counts: Record<string, number>
  pruned: string[]
}

export async function runBackup(db: D1Database, bucket: R2Bucket, keepDays = 7): Promise<BackupResult> {
  const at = nowIso()
  const day = bjDay()
  const tables: Record<string, unknown[]> = {}
  const counts: Record<string, number> = {}
  for (const t of BACKUP_TABLES) {
    const { results } = await db.prepare(t.sql).all()
    tables[t.name] = results ?? []
    counts[t.name] = (results ?? []).length
  }
  const payload = JSON.stringify({ version: 1, generated_at: at, tables })
  const key = `backup/db/${day}.json`
  await bucket.put(key, payload, { httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'private, no-store' }, customMetadata: { tables: String(Object.keys(tables).length) } })

  // Content export (blog + shop content only, easy to re-import elsewhere)
  const content = JSON.stringify({
    version: 1,
    generated_at: at,
    categories: tables.categories,
    posts: tables.posts,
    products: tables.products,
  })
  await bucket.put(`backup/content/${day}.json`, content, { httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'private, no-store' } })

  // Prune old backups
  const keep = Math.max(1, Math.min(90, keepDays))
  const pruned: string[] = []
  const listed = await bucket.list({ prefix: 'backup/db/', limit: 1000 })
  const keys = (listed.objects ?? []).map((o) => o.key).sort().reverse()
  for (const k of keys.slice(keep)) {
    await bucket.delete(k)
    pruned.push(k)
  }
  const listedC = await bucket.list({ prefix: 'backup/content/', limit: 1000 })
  const keysC = (listedC.objects ?? []).map((o) => o.key).sort().reverse()
  for (const k of keysC.slice(Math.max(keep, 14))) await bucket.delete(k)

  return { key, size: payload.length, at, counts, pruned }
}

export async function listBackups(bucket: R2Bucket, prefix = 'backup/db/'): Promise<Array<{ key: string; size: number; uploaded: string }>> {
  const listed = await bucket.list({ prefix, limit: 1000 })
  return (listed.objects ?? [])
    .map((o) => ({ key: o.key, size: Number(o.size || 0), uploaded: o.uploaded instanceof Date ? o.uploaded.toISOString() : String(o.uploaded || '') }))
    .sort((a, b) => b.key.localeCompare(a.key))
}

/** Collect every /img/... key referenced by posts, products or settings. */
export async function referencedImageKeys(db: D1Database): Promise<Set<string>> {
  const used = new Set<string>()
  const re = /img\/[A-Za-z0-9/_.-]+/g
  const scan = (text: unknown) => {
    if (!text) return
    const s = String(text)
    const m = s.match(re)
    if (m) for (const k of m) used.add(k.replace(/[.,;:)"'\\]+$/, ''))
  }
  try {
    const { results: posts } = await db.prepare('SELECT cover, content FROM posts').all<{ cover: string; content: string }>()
    for (const p of posts ?? []) { scan(p.cover); scan(p.content) }
    const { results: products } = await db.prepare('SELECT cover, description FROM products').all<{ cover: string; description: string }>()
    for (const p of products ?? []) { scan(p.cover); scan(p.description) }
    const { results: settings } = await db.prepare('SELECT value FROM settings').all<{ value: string }>()
    for (const s of settings ?? []) scan(s.value)
  } catch {
    // ignore
  }
  return used
}

export async function findOrphanImages(
  db: D1Database,
  bucket: R2Bucket,
  minAgeMs = 24 * 3600 * 1000,
): Promise<{ orphans: Array<{ key: string; size: number; uploaded: string }>; total: number }> {
  const used = await referencedImageKeys(db)
  const cutoff = Date.now() - minAgeMs
  const orphans: Array<{ key: string; size: number; uploaded: string }> = []
  let cursor: string | undefined
  let total = 0
  for (let page = 0; page < 20; page++) {
    const listed = await bucket.list({ prefix: 'img/', limit: 1000, cursor })
    for (const o of listed.objects ?? []) {
      total++
      const uploaded = o.uploaded instanceof Date ? o.uploaded.getTime() : new Date(String(o.uploaded || 0)).getTime()
      if (!used.has(o.key) && uploaded && uploaded < cutoff) {
        orphans.push({ key: o.key, size: Number(o.size || 0), uploaded: new Date(uploaded).toISOString() })
      }
    }
    if (!listed.truncated || !listed.cursor) break
    cursor = listed.cursor
  }
  return { orphans, total }
}

export async function deleteKeys(bucket: R2Bucket, keys: string[]): Promise<number> {
  let n = 0
  for (const key of keys) {
    if (!/^img\/[A-Za-z0-9/_.-]+$/.test(key) || key.includes('..')) continue
    await bucket.delete(key)
    n++
  }
  return n
}

/* ------------------------------------------------------------------ */
/* Turnstile (optional Cloudflare bot check)                           */
/* ------------------------------------------------------------------ */

export async function verifyTurnstile(env: Env, token: string, ip: string): Promise<boolean> {
  if (!env.TURNSTILE_SECRET) return true
  if (!token) return false
  try {
    const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, remoteip: ip })
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body })
    const data = (await res.json()) as { success?: boolean }
    return !!data.success
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ */
/* Maintenance (cron + admin "立即维护")                                */
/* ------------------------------------------------------------------ */

export interface MaintenanceResult {
  promoted: number
  sessions: number
  tokens: number
  views: number
  attempts: number
  backup?: string
  orphans?: number
  expiryNotified?: number
  alertsNotified?: number
}

/** 商品补货后通知订阅了到货提醒的用户（需要配置邮件服务）。 */
export async function notifyStockAlerts(env: Env, db: D1Database, opts: { productId?: number; ctx?: Ctx } = {}): Promise<number> {
  const cfg = await mailConfig(env)
  if (!cfg.ready) return 0
  try {
    const sql = `SELECT a.id AS alert_id, a.email, p.title, p.stock, p.slug
      FROM stock_alerts a JOIN products p ON p.id = a.product_id
      WHERE a.notified_at IS NULL AND p.status = 'active' AND (p.stock = -1 OR p.stock > 0)${opts.productId ? ' AND p.id = ?' : ''}
      ORDER BY a.id LIMIT 200`
    const stmt = opts.productId ? db.prepare(sql).bind(opts.productId) : db.prepare(sql)
    const { results } = await stmt.all<{ alert_id: number; email: string; title: string; stock: number; slug: string }>()
    let n = 0
    for (const r of results ?? []) {
      const sent = await sendMail(
        env,
        r.email,
        `[逆行者AI] 你关注的好物补货了：${r.title}`,
        `你好：\n\n你订阅的「${r.title}」已经补货，现在可以兑换了。\n\n商品页：/shop/${encodeURIComponent(r.slug)}\n\n—— 逆行者AI`,
        opts.ctx,
        cfg,
      )
      if (sent) {
        await db.prepare('UPDATE stock_alerts SET notified_at = ? WHERE id = ?').bind(nowIso(), r.alert_id).run()
        n++
      }
    }
    return n
  } catch {
    return 0
  }
}

export async function promoteScheduledPosts(db: D1Database): Promise<number> {
  const now = nowIso()
  const res = await db
    .prepare("UPDATE posts SET status = 'published', published_at = COALESCE(publish_at, published_at, ?), updated_at = ? WHERE status = 'scheduled' AND publish_at IS NOT NULL AND publish_at <= ?")
    .bind(now, now, now)
    .run()
  return res.meta.changes ?? 0
}

export async function runMaintenance(
  env: Env,
  opts: { now?: Date; forceBackup?: boolean; notify?: boolean; ctx?: Ctx } = {},
): Promise<MaintenanceResult> {
  const db = env.DB
  const now = opts.now ?? new Date()
  const nowStr = now.toISOString()
  const out: MaintenanceResult = { promoted: 0, sessions: 0, tokens: 0, views: 0, attempts: 0 }

  out.promoted = await promoteScheduledPosts(db)
  out.sessions = (await db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(nowStr).run()).meta.changes ?? 0
  out.tokens = (await db.prepare('DELETE FROM auth_tokens WHERE expires_at < ? OR used_at IS NOT NULL').bind(nowStr).run()).meta.changes ?? 0
  // 过期或已使用的邮箱验证码留一天便于排查尝试次数，之后清理
  await db.prepare('DELETE FROM email_codes WHERE expires_at < ?').bind(new Date(now.getTime() - 24 * 3600 * 1000).toISOString()).run()
  out.attempts = (await db.prepare('DELETE FROM login_attempts WHERE ts < ?').bind(Date.now() - 24 * 3600 * 1000).run()).meta.changes ?? 0
  out.views = (await db.prepare('DELETE FROM post_views WHERE created_at < ?').bind(new Date(now.getTime() - 120 * 24 * 3600 * 1000).toISOString()).run()).meta.changes ?? 0
  try {
    await db.prepare('DELETE FROM api_key_logs WHERE id NOT IN (SELECT id FROM api_key_logs ORDER BY id DESC LIMIT 5000)').run()
  } catch {
    // ignore
  }

  const hourUtc = now.getUTCHours()
  if (env.IMAGES && (opts.forceBackup || (hourUtc >= 19 && hourUtc < 20))) {
    try {
      const keep = Number.parseInt((await db.prepare("SELECT value FROM settings WHERE key = 'backup_keep_days'").first<{ value: string }>())?.value || '7', 10) || 7
      const day = bjDay(now.getTime())
      const existing = await env.IMAGES.get(`backup/db/${day}.json`)
      if (opts.forceBackup || !existing) {
        const res = await runBackup(db, env.IMAGES, keep)
        out.backup = res.key
      }
    } catch {
      // ignore
    }
    // Orphan images older than 30 days
    try {
      const { orphans } = await findOrphanImages(db, env.IMAGES, 30 * 24 * 3600 * 1000)
      let n = 0
      for (const o of orphans) {
        await env.IMAGES.delete(o.key)
        n++
      }
      out.orphans = n
    } catch {
      // ignore
    }
  }

  // Redeem codes expiring within 3 days → daily admin reminder
  if (opts.notify !== false) {
    try {
      const day = bjDay(now.getTime())
      const flag = await db.prepare("SELECT value FROM settings WHERE key = '_expiry_notice_day'").first<{ value: string }>()
      if (flag?.value !== day) {
        const soon = new Date(now.getTime() + 3 * 24 * 3600 * 1000).toISOString()
        const { results } = await db
          .prepare("SELECT batch_id, COUNT(*) AS n FROM redeem_codes WHERE status = 'unused' AND expires_at IS NOT NULL AND expires_at > ? AND expires_at <= ? GROUP BY batch_id")
          .bind(nowStr, soon)
          .all<{ batch_id: number | null; n: number }>()
        const total = (results ?? []).reduce((a, r) => a + Number(r.n || 0), 0)
        if (total > 0) {
          const lines = (results ?? []).map((r) => `批次 #${r.batch_id ?? '-'}：${r.n} 个兑换码将在 3 天内过期`).join('\n')
          await notifyAdmin(env, `[兑换码临期提醒] ${total} 个未使用兑换码即将过期`, `${lines}\n\n请登录后台查看：/admin/codes`, opts.ctx)
          await db.prepare("INSERT INTO settings (key, value) VALUES ('_expiry_notice_day', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(day).run()
          out.expiryNotified = total
        }
      }
    } catch {
      // ignore
    }
  }
  // 到货提醒：商品恢复库存后通知订阅者
  try {
    out.alertsNotified = await notifyStockAlerts(env, db, { ctx: opts.ctx })
  } catch {
    // ignore
  }
  return out
}

/* ------------------------------------------------------------------ */
/* Misc helpers                                                        */
/* ------------------------------------------------------------------ */

export function clientIp(c: { req: { header: (name: string) => string | undefined } }): string {
  return c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'local'
}

export async function visitorHash(ip: string, ua: string, day: string): Promise<string> {
  return (await sha256Hex(`${ip}|${ua}|${day}`)).slice(0, 24)
}

export function parseDatetimeLocal(input: string): string | null {
  const raw = str(input).trim()
  if (!raw) return null
  const d = new Date(raw.length <= 16 ? `${raw}:00` : raw)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export function fmtDatetimeLocal(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const bj = new Date(d.getTime() + 8 * 3600 * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())}T${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}`
}
