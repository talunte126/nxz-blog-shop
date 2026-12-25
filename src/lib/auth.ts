import type { Context } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import type { D1Database } from '@cloudflare/workers-types'
import type { User } from './core'
import { nowIso, sha256Hex, randomString } from './core'

const ITERATIONS = 100_000
const SESSION_DAYS = 30
export const SESSION_COOKIE = 'nxz_sid'

function toB64(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

function fromB64(text: string): Uint8Array<ArrayBuffer> {
  const bin = atob(text)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

async function derive(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256)
  return new Uint8Array(bits)
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const dk = await derive(password, salt, ITERATIONS)
  return `pbkdf2$${ITERATIONS}$${toB64(salt)}$${toB64(dk)}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    const [scheme, iterRaw, saltB64, hashB64] = stored.split('$')
    if (scheme !== 'pbkdf2') return false
    const iterations = Number.parseInt(iterRaw, 10)
    if (!Number.isFinite(iterations) || iterations < 1000) return false
    const salt = fromB64(saltB64)
    const expected = fromB64(hashB64)
    const actual = await derive(password, salt, iterations)
    if (actual.length !== expected.length) return false
    let diff = 0
    for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i]
    return diff === 0
  } catch {
    return false
  }
}

export async function createSession(db: D1Database, userId: number, userAgent: string): Promise<{ token: string; expiresAt: string }> {
  const token = randomString('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 48)
  const tokenHash = await sha256Hex(token)
  const now = new Date()
  const expires = new Date(now.getTime() + SESSION_DAYS * 24 * 3600 * 1000)
  await db
    .prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at, user_agent) VALUES (?, ?, ?, ?, ?)')
    .bind(tokenHash, userId, expires.toISOString(), now.toISOString(), userAgent.slice(0, 200))
    .run()
  return { token, expiresAt: expires.toISOString() }
}

export async function getSessionUser(db: D1Database, token: string | undefined): Promise<User | null> {
  if (!token) return null
  const tokenHash = await sha256Hex(token)
  const row = await db
    .prepare(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND COALESCE(u.status, 'active') != 'banned'`,
    )
    .bind(tokenHash, nowIso())
    .first<User>()
  return row ?? null
}

export async function destroySession(db: D1Database, token: string | undefined): Promise<void> {
  if (!token) return
  const tokenHash = await sha256Hex(token)
  await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run()
}

export function setSessionCookie(c: Context, token: string, maxAgeSeconds: number): void {
  const secure = new URL(c.req.url).protocol === 'https:'
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure,
    path: '/',
    maxAge: maxAgeSeconds,
  })
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: '/' })
}

export function sessionToken(c: Context): string | undefined {
  return getCookie(c, SESSION_COOKIE)
}

/** Brute-force guard for login: max 10 failures per key per 15 minutes. */
export async function tooManyLoginAttempts(db: D1Database, key: string): Promise<boolean> {
  const since = Date.now() - 15 * 60 * 1000
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE key = ? AND ts > ?')
    .bind(key, since)
    .first<{ n: number }>()
  return (row?.n ?? 0) >= 10
}

export async function recordLoginFailure(db: D1Database, key: string): Promise<void> {
  await db.prepare('INSERT INTO login_attempts (key, ts) VALUES (?, ?)').bind(key, Date.now()).run()
  // Opportunistic cleanup of old rows.
  await db.prepare('DELETE FROM login_attempts WHERE ts < ?').bind(Date.now() - 24 * 3600 * 1000).run()
}

export async function clearLoginFailures(db: D1Database, key: string): Promise<void> {
  await db.prepare('DELETE FROM login_attempts WHERE key = ?').bind(key).run()
}

export function isSecureRequest(c: Context): boolean {
  return new URL(c.req.url).protocol === 'https:'
}

/** Reject cross-site form posts (SameSite=Lax + Origin check). */
export function originOk(c: Context): boolean {
  if (c.req.method !== 'POST' && c.req.method !== 'PUT' && c.req.method !== 'DELETE') return true
  const origin = c.req.header('origin')
  if (!origin) return true // non-browser clients (curl / MCP / tests)
  try {
    return new URL(origin).host === new URL(c.req.url).host
  } catch {
    return false
  }
}
