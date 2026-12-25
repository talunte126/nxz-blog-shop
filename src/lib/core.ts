import type { D1Database } from '@cloudflare/workers-types'

export interface Env {
  DB: D1Database
  ASSETS: Fetcher
  /** R2 bucket for uploaded images. Optional until R2 is enabled on the account. */
  IMAGES?: R2Bucket
  SETUP_KEY?: string
  MCP_API_KEY?: string
  SITE_URL?: string
  /** Optional integrations (all degrade gracefully when unset). */
  RESEND_API_KEY?: string
  NOTIFY_EMAIL?: string
  MAIL_FROM?: string
  NOTIFY_WEBHOOK?: string
  /** SMTP 发信（后台未填写时回退到这些环境变量） */
  MAIL_PROVIDER?: string
  SMTP_HOST?: string
  SMTP_PORT?: string
  SMTP_SECURE?: string
  SMTP_USER?: string
  SMTP_PASS?: string
  TURNSTILE_SECRET?: string
  TURNSTILE_SITE_KEY?: string
}

export interface NavCounts {
  posts: number
  products: number
  codes: number
  orders: number
  comments?: number
}

export interface AppEnv {
  Bindings: Env
  Variables: {
    user: User | null
    nav?: NavCounts
    /** Per-request CSP nonce for inline <script> (JSON-LD, theme boot). */
    nonce: string
  }
}

export interface User {
  id: number
  email: string
  password_hash: string
  nickname: string
  role: 'user' | 'admin' | string
  points: number
  created_at: string
  last_login_at: string | null
  invite_code?: string | null
  invited_by?: number | null
  totp_enabled?: number
  totp_secret?: string | null
  totp_recovery?: string | null
  status?: 'active' | 'banned' | string
  avatar?: string
}

export interface Category {
  id: number
  name: string
  slug: string
  description: string
  sort: number
  created_at: string
  updated_at: string
}

export interface Post {
  id: number
  slug: string
  title: string
  excerpt: string
  content: string
  cover: string
  tags: string
  status: 'draft' | 'published' | string
  pinned: number
  category_id: number | null
  category_name?: string | null
  category_slug?: string | null
  published_at: string | null
  views: number
  created_at: string
  updated_at: string
  publish_at?: string | null
  preview_token?: string | null
}

export interface Product {
  id: number
  slug: string
  title: string
  summary: string
  description: string
  cover: string
  price_points: number
  stock: number
  delivery_type: 'card' | 'text' | string
  delivery_text: string
  status: 'active' | 'hidden' | string
  sort: number
  created_at: string
  updated_at: string
  category?: string
  limit_per_user?: number
}

export interface Order {
  id: number
  order_no: string
  user_id: number
  product_id: number | null
  product_title: string
  points_cost: number
  delivery_type: string
  delivery_content: string
  status: string
  created_at: string
  coupon_code?: string
  discount_points?: number
  refunded_at?: string | null
  refund_note?: string
  updated_at?: string | null
  /** 交付邮件状态：'' 未尝试 | 'sent' 已发送 | 'failed' 发送失败 | 'skipped' 未发送（未配邮件服务/无邮箱） */
  mail_status?: string
  mail_sent_at?: string | null
  mail_error?: string
  mail_attempts?: number
}

export interface RedeemCode {
  id: number
  code: string
  batch_id: number | null
  points: number
  status: 'unused' | 'used' | 'disabled' | string
  used_by: number | null
  used_at: string | null
  expires_at: string | null
  created_at: string
}

export interface PointLog {
  id: number
  user_id: number
  delta: number
  balance_after: number
  type: string
  ref: string
  note: string
  created_at: string
}

export interface CodeBatch {
  id: number
  name: string
  points: number
  quantity: number
  note: string
  created_by: number | null
  created_at: string
}

export interface ApiKey {
  id: number
  name: string
  prefix: string
  key_hash: string
  created_by: number | null
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
  scope?: 'read' | 'write' | string
}

export const DEFAULT_SETTINGS: Record<string, string> = {
  site_name: '逆行者AI',
  site_subtitle: 'AI 实战笔记 · 积分商城',
  logo_mark: '逆',
  site_url: '',
  hero_badge: '逆行者AI · 博客 + 积分商城',
  hero_title: '把 AI 用明白，把好物带回家',
  hero_desc: '这里是逆行者的 AI 博客与积分商城：读实战文章、攒积分、兑换精选数字好物。',
  announcement: '',
  contact: '微信：nixingzhe（备注来意）',
  footer_text: '逆行者AI · 保留所有权利',
  icp: '',
  seo_keywords: 'AI, 博客, 积分商城, 提示词, 教程',
  default_share_image: '',   // 默认社交分享图（文章/商品没有封面时用它）
  shop_intro: '用积分兑换数字好物。积分通过兑换码获得，联系站长购买兑换码后在此兑换。',
  theme_mode: 'light',      // light | dark | auto（auto = 跟随系统）
  accent_preset: 'orange',  // orange | blue | emerald | violet | rose（仅「纸上终端」皮肤生效）
  theme_skin: 'paper',      // paper = 纸上终端 | mist = 雾蓝手帖 | sage = 沙绿工作室 | lilac = 淡紫小铺
  layout_width: 'standard', // standard | wide
  blog_layout: 'a',         // a = 对齐三列（首篇横排 + 三列等高卡片） | c = 头条大图（通栏头条 + 两列大卡）
  comments_enabled: '1',
  comments_auto_approve: '0',
  // 全站开关：关闭注册 / 维护模式（管理员可进，访客看到维护页）/ 关闭商城
  registration_open: '1',
  maintenance_mode: '0',
  shop_enabled: '1',
  checkin_points: '5',
  invite_reward: '20',
  invitee_reward: '10',
  // 邀请奖励防刷：同一邀请人每天最多获得奖励的次数（0 = 不限制）
  invite_daily_cap: '0',
  low_stock_threshold: '3',
  backup_keep_days: '7',
  // 邮件服务（后台「站点设置 → 邮件服务」可改；留空时回退到 Worker 环境变量）
  // Resend：RESEND_API_KEY / MAIL_FROM / NOTIFY_EMAIL / NOTIFY_WEBHOOK；SMTP：SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS
  mail_provider: 'resend',  // resend | smtp（所选方式未填完整时自动尝试另一种）
  mail_resend_key: '',
  smtp_host: '',
  smtp_port: '465',
  smtp_secure: 'tls',       // tls = 465 隐式 TLS | starttls = 587 STARTTLS | plain = 不加密（仅本机/内网调试）
  smtp_user: '',
  smtp_pass: '',
  mail_from: '',
  notify_email: '',
  notify_webhook: '',
  // 邮箱验证码（仅在邮件服务可用时生效；未配置邮件服务时自动跳过，避免把用户锁在门外）
  code_register: '0',       // 1 = 注册时必须填写邮箱验证码
  code_login: '0',          // 1 = 密码正确后还需邮箱验证码（已开启 TOTP 两步验证的账号仍走 TOTP）
  forgot_mode: 'code',      // code = 找回密码输验证码 | link = 发送重置链接
  code_ttl_minutes: '10',   // 验证码有效期（5–30 分钟）
  about_text:
    '逆行者AI 是一个个人技术博客与积分商城：记录 AI 应用、独立开发与 Cloudflare 全家桶的实战经验，同时用积分兑换精选数字好物。\n\n积分通过兑换码获得，不接入在线支付；兑换码可在个人中心兑换为积分，再用于兑换商品。',
  shipping_text:
    '本站商品均为数字内容，不涉及实物物流。\n\n- 卡密类商品：兑换成功后立即自动发货，卡密展示在「个人中心 → 我的订单」，同时自动发送到你注册邮箱的订单邮件。\n- 固定内容类商品：兑换成功后直接在订单中展示交付内容，并同样自动发送到邮箱。\n- 订单提货：下单后可凭订单号在「订单提货」页（/pickup）自助提取交付内容，无需登录；邮件与订单详情里也附带提货链接。\n- 兑换码：联系站长购买后，在「个人中心」输入兑换码充值积分，积分即时到账。\n- 如遇卡密无法使用，请保留订单号联系站长核实补发。',
  privacy_text:
    '我们只收集提供服务所必需的信息：\n\n- 账号信息：邮箱、昵称、加密后的密码（PBKDF2 加盐哈希，不保存明文）。\n- 交易信息：订单记录、积分流水、兑换码使用记录。\n- 技术信息：登录会话、必要的访问日志，用于安全防护与故障排查。\n\n我们不会出售或向无关第三方共享你的个人信息。你可以联系站长申请更正或删除账号数据。',
  terms_text:
    '使用本站即表示你同意以下约定：\n\n- 积分与兑换码仅用于本站商城兑换，不可提现、不可反向兑换现金。\n- 兑换码一经使用即失效；因用户自身原因泄露兑换码造成的损失由用户自行承担。\n- 禁止通过脚本、漏洞或其他不正当方式获取积分或商品，违者本站有权冻结账号并清零积分。\n- 数字商品一经交付不支持无理由退换；如遇交付内容无法使用，可联系站长核实处理。',
}

export const THEME_MODES = ['light', 'dark', 'auto'] as const
export const ACCENT_PRESETS = ['orange', 'blue', 'emerald', 'violet', 'rose'] as const
export const LAYOUT_WIDTHS = ['standard', 'wide'] as const
export const THEME_SKINS = ['paper', 'mist', 'sage', 'lilac'] as const
export type ThemeSkin = (typeof THEME_SKINS)[number]
export function normalizeSkin(v: string | undefined | null): ThemeSkin {
  return (THEME_SKINS as readonly string[]).includes(v || '') ? (v as ThemeSkin) : 'paper'
}

export async function getSettings(db: D1Database): Promise<Record<string, string>> {
  const { results } = await db.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>()
  const out: Record<string, string> = { ...DEFAULT_SETTINGS }
  for (const row of results ?? []) out[row.key] = row.value
  return out
}

export async function saveSettings(db: D1Database, values: Record<string, string>): Promise<void> {
  const stmts = Object.entries(values).map(([key, value]) =>
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value),
  )
  if (stmts.length) await db.batch(stmts)
}

export function nowIso(): string {
  return new Date().toISOString()
}

/** 北京时间（UTC+8）的日期键 YYYY-MM-DD，用于签到与按天去重。 */
export function bjDay(now = Date.now()): string {
  const bj = new Date(now + 8 * 3600 * 1000)
  return `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function parseTags(input: string): string[] {
  return Array.from(
    new Set(
      input
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  )
}

export function slugClean(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
}

export function genSlug(prefix: string, input?: string | null): string {
  const cleaned = slugClean(input ?? '')
  if (cleaned) return cleaned
  const rand = randomString('abcdefghijklmnopqrstuvwxyz0123456789', 6)
  return `${prefix}-${Date.now().toString(36)}${rand}`
}

export function randomString(alphabet: string, length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length))
  let out = ''
  for (let i = 0; i < length; i++) out += alphabet[bytes[i] % alphabet.length]
  return out
}

/** Unambiguous alphabet (no 0/O/1/I/L) for human-typed redeem codes. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

export function genRedeemCode(): string {
  const part = () => randomString(CODE_ALPHABET, 4)
  return `NZ-${part()}-${part()}-${part()}`
}

export function normalizeCode(input: string): string {
  return input.trim().toUpperCase().replace(/\s+/g, '')
}

export function genOrderNo(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const date = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`
  return `NX${date}${randomString('0123456789ABCDEFGHJKMNPQRSTUVWXYZ', 8)}`
}

export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export function safeNext(next: string | null | undefined): string {
  if (!next) return '/'
  if (!next.startsWith('/') || next.startsWith('//')) return '/'
  return next
}

export function toInt(input: unknown, fallback = 0): number {
  const n = Number.parseInt(String(input ?? ''), 10)
  return Number.isFinite(n) ? n : fallback
}

export function str(input: unknown): string {
  if (input === null || input === undefined) return ''
  return String(input)
}

export function truncate(input: string, max: number): string {
  const text = input.replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** Very small markdown-to-text helper for excerpts/summaries. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~\-|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function csvCell(value: unknown): string {
  const s = String(value ?? '')
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** 基础弱密码校验：至少 8 位，不能纯数字 / 纯重复 / 常见弱口令。返回错误文案，空串表示通过。 */
export function weakPasswordReason(pw: string): string {
  if (pw.length < 8) return '密码至少 8 位，请换一个更长一点的密码。'
  if (/^\d+$/.test(pw)) return '密码不能是纯数字，请混合字母或符号。'
  if (/^(.)\1+$/.test(pw)) return '密码过于简单，请换一个更复杂的密码。'
  const common = new Set(['password', 'password1', '12345678', '123456789', 'qwertyui', '11111111', 'abc12345', 'iloveyou', 'admin123', '88888888'])
  if (common.has(pw.toLowerCase())) return '密码过于常见，请换一个更安全的密码。'
  return ''
}
