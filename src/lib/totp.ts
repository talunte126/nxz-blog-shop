// TOTP (RFC 6238) + recovery codes — WebCrypto only, no dependencies.
import { randomString, sha256Hex } from './core'

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const b of bytes) {
    value = (value << 8) | b
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(input: string): Uint8Array {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, '')
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of clean) {
    const idx = B32.indexOf(ch)
    if (idx < 0) continue
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return new Uint8Array(out)
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.getRandomValues(new Uint8Array(20)))
}

export async function totpCode(secret: string, counter: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', base32Decode(secret).buffer as ArrayBuffer, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
  const buf = new ArrayBuffer(8)
  const view = new DataView(buf)
  view.setUint32(0, Math.floor(counter / 0x100000000))
  view.setUint32(4, counter >>> 0)
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, buf))
  const offset = sig[sig.length - 1] & 0x0f
  const bin = ((sig[offset] & 0x7f) << 24) | (sig[offset + 1] << 16) | (sig[offset + 2] << 8) | sig[offset + 3]
  return String(bin % 1_000_000).padStart(6, '0')
}

export async function verifyTotp(secret: string, code: string, window = 1): Promise<boolean> {
  const clean = String(code || '').replace(/\s+/g, '')
  if (!/^\d{6}$/.test(clean)) return false
  const counter = Math.floor(Date.now() / 1000 / 30)
  for (let i = -window; i <= window; i++) {
    const expected = await totpCode(secret, counter + i)
    let diff = 0
    for (let j = 0; j < 6; j++) diff |= expected.charCodeAt(j) ^ clean.charCodeAt(j)
    if (diff === 0) return true
  }
  return false
}

export function otpauthUri(secret: string, account: string, issuer = '逆行者AI'): string {
  const label = encodeURIComponent(`${issuer}:${account}`)
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`
}

/** 生成 8 个一次性恢复码，返回明文（展示一次）+ 待入库的 sha256 列表 JSON。 */
export async function generateRecoveryCodes(): Promise<{ plain: string[]; hashedJson: string }> {
  const plain: string[] = []
  for (let i = 0; i < 8; i++) plain.push(`${randomString('abcdefghjkmnpqrstuvwxyz23456789', 5)}-${randomString('abcdefghjkmnpqrstuvwxyz23456789', 5)}`)
  const hashed = await Promise.all(plain.map((c) => sha256Hex(c)))
  return { plain, hashedJson: JSON.stringify(hashed) }
}

/** 校验并消耗一个恢复码；返回更新后的 hashedJson，失败返回 null。 */
export async function consumeRecoveryCode(hashedJson: string | null | undefined, input: string): Promise<string | null> {
  if (!hashedJson) return null
  let list: string[]
  try {
    list = JSON.parse(hashedJson)
    if (!Array.isArray(list)) return null
  } catch {
    return null
  }
  const hash = await sha256Hex(String(input || '').trim().toLowerCase())
  const idx = list.indexOf(hash)
  if (idx < 0) return null
  list.splice(idx, 1)
  return JSON.stringify(list)
}
