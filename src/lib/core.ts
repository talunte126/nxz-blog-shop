import type { D1Database } from '@cloudflare/workers-types'

export interface Env {
  DB: D1Database
  ASSETS: Fetcher
  /** R2 bucket for uploaded images. Optional until R2 is enabled on the account. */
  IMAGES?: R2Bucket
  SETUP_KEY?: string
  MCP_API_KEY?: string
  SITE_URL?: string
}

export interface NavCounts {
  posts: number
  products: number
  codes: number
  orders: number
}

export interface AppEnv {
  Bindings: Env
  Variables: {
    user: User | null
    nav?: NavCounts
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
  shop_intro: '用积分兑换数字好物。积分通过兑换码获得，联系站长购买兑换码后在此兑换。',
  theme_mode: 'light',      // light | dark | auto（auto = 跟随系统）
  accent_preset: 'orange',  // orange | blue | emerald | violet | rose
  layout_width: 'standard', // standard | wide
}

export const THEME_MODES = ['light', 'dark', 'auto'] as const
export const ACCENT_PRESETS = ['orange', 'blue', 'emerald', 'violet', 'rose'] as const
export const LAYOUT_WIDTHS = ['standard', 'wide'] as const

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
