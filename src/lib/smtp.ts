// Minimal SMTP client for Cloudflare Workers (and Node via scripts/sockets-node.mjs).
// Supports: implicit TLS (465, secureTransport 'on'), STARTTLS (587, 'starttls'), plain ('plain', local debugging only),
// AUTH PLAIN / AUTH LOGIN, multi-line responses, per-step timeouts, one retry on network errors, UTF-8 subject/body.
import { connect } from 'cloudflare:sockets'

type CFSocket = ReturnType<typeof connect>

export interface SmtpServerConfig {
  host: string
  port: number
  secure: 'tls' | 'starttls' | 'plain'
  user: string
  pass: string
}

export interface SmtpResult {
  ok: boolean
  error: string
}

const IO_TIMEOUT_MS = 9000
const ADDRESS_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/

class SmtpError extends Error {
  retryable: boolean
  constructor(message: string, retryable = false) {
    super(message)
    this.retryable = retryable
  }
}

function errText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name
  return String(e)
}

function b64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

function parseFrom(from: string): { name: string; address: string } {
  const m = /<\s*([^<>\s]+@[^<>\s]+)\s*>/.exec(from)
  if (m) return { name: from.replace(m[0], '').trim().replace(/^"|"$/g, ''), address: m[1] }
  return { name: '', address: from.trim() }
}

/** RFC 2047 encoded-word for non-ASCII header values. */
function headerWord(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text
  return `=?UTF-8?B?${b64(text)}?=`
}

function smtpDetail(lines: string[]): string {
  return lines
    .map((l) => l.replace(/^\d{3}[ -]?/, '').trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 220)
}

function buildMessage(from: string, to: string, subject: string, text: string): string {
  const f = parseFrom(from)
  const fromHeader = f.name ? `${headerWord(f.name)} <${f.address}>` : `<${f.address}>`
  const domain = (f.address.split('@')[1] || 'localhost').replace(/[^A-Za-z0-9.-]/g, '') || 'localhost'
  const body = b64(text.replace(/\r?\n/g, '\r\n')).replace(/(.{76})/g, '$1\r\n')
  return [
    `From: ${fromHeader}`,
    `To: <${to}>`,
    `Subject: ${headerWord(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2, 10)}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].join('\r\n')
}

class Session {
  private sock: CFSocket
  private reader!: ReadableStreamDefaultReader<Uint8Array>
  private writer!: WritableStreamDefaultWriter<Uint8Array>
  private buf = ''
  private dec = new TextDecoder()

  constructor(sock: CFSocket) {
    this.sock = sock
    this.bind()
  }

  private bind(): void {
    this.reader = this.sock.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>
    this.writer = this.sock.writable.getWriter() as WritableStreamDefaultWriter<Uint8Array>
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const idx = this.buf.indexOf('\n')
      if (idx >= 0) {
        const line = this.buf.slice(0, idx).replace(/\r$/, '')
        this.buf = this.buf.slice(idx + 1)
        return line
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SmtpError(`SMTP 响应超时（${IO_TIMEOUT_MS / 1000} 秒无响应）`, true)), IO_TIMEOUT_MS)
      })
      let res: ReadableStreamReadResult<Uint8Array>
      try {
        res = await Promise.race([this.reader.read(), timeout])
      } finally {
        if (timer) clearTimeout(timer)
      }
      if (res.done) throw new SmtpError('SMTP 服务器提前关闭了连接', true)
      if (res.value) this.buf += this.dec.decode(res.value, { stream: true })
    }
  }

  async readResponse(): Promise<{ code: number; lines: string[] }> {
    const first = await this.readLine()
    const m = /^(\d{3})([ -]?)(.*)$/.exec(first)
    if (!m) throw new SmtpError(`SMTP 响应格式异常：${first.slice(0, 120)}`, true)
    const code = Number(m[1])
    const lines = [first]
    if (m[2] === '-') {
      for (let i = 0; i < 100; i++) {
        const line = await this.readLine()
        lines.push(line)
        if (line.startsWith(`${m[1]} `) || line === m[1]) break
      }
    }
    return { code, lines }
  }

  private async write(text: string): Promise<void> {
    await this.writer.write(new TextEncoder().encode(text))
  }

  async send(line: string): Promise<{ code: number; lines: string[] }> {
    try {
      await this.write(line + '\r\n')
    } catch (e) {
      throw new SmtpError(`SMTP 写入失败：${errText(e)}`, true)
    }
    return this.readResponse()
  }

  async cmd(line: string, expect: number[], failLabel: string): Promise<{ code: number; lines: string[] }> {
    const r = await this.send(line)
    if (!expect.includes(r.code)) {
      const detail = smtpDetail(r.lines)
      throw new SmtpError(`${failLabel}（SMTP ${r.code}${detail ? '：' + detail : ''}）`)
    }
    return r
  }

  async startTls(): Promise<void> {
    try {
      this.reader.releaseLock()
      this.writer.releaseLock()
    } catch {
      // ignore
    }
    this.sock = this.sock.startTls()
    this.buf = ''
    this.dec = new TextDecoder()
    this.bind()
  }

  close(): void {
    try {
      void this.sock.close()
    } catch {
      // ignore
    }
  }
}

async function sendOnce(cfg: SmtpServerConfig, from: string, to: string, subject: string, text: string): Promise<void> {
  const mode = cfg.secure === 'tls' ? 'on' : cfg.secure === 'starttls' ? 'starttls' : 'off'
  let sock: CFSocket
  try {
    sock = connect({ hostname: cfg.host, port: cfg.port }, { secureTransport: mode, allowHalfOpen: false })
  } catch (e) {
    throw new SmtpError(`SMTP 连接失败：${errText(e)}`, true)
  }
  try {
    const closed = sock.closed as Promise<void> | undefined
    if (closed && typeof closed.catch === 'function') closed.catch(() => undefined)
  } catch {
    // ignore
  }
  const s = new Session(sock)
  try {
    const greeting = await s.readResponse()
    if (greeting.code !== 220) {
      throw new SmtpError(`SMTP 服务器拒绝连接（${greeting.code}：${smtpDetail(greeting.lines)}）`, true)
    }
    const f = parseFrom(from)
    const ehloDomain = (f.address.split('@')[1] || 'localhost').replace(/[^A-Za-z0-9.-]/g, '') || 'localhost'
    let ehlo = await s.send(`EHLO ${ehloDomain}`)
    if (ehlo.code !== 250) {
      // 老式服务器只认 HELO
      await s.cmd(`HELO ${ehloDomain}`, [250], 'EHLO/HELO 失败')
      ehlo = { code: 250, lines: [] }
    }
    if (cfg.secure === 'starttls') {
      await s.cmd('STARTTLS', [220], 'STARTTLS 失败')
      try {
        await s.startTls()
      } catch (e) {
        throw new SmtpError(`STARTTLS 握手失败：${errText(e)}`, true)
      }
      ehlo = await s.send(`EHLO ${ehloDomain}`)
      if (ehlo.code !== 250) {
        throw new SmtpError(`STARTTLS 后 EHLO 失败（SMTP ${ehlo.code}：${smtpDetail(ehlo.lines)}）`)
      }
    }
    if (cfg.user) {
      const authLine = ehlo.lines.find((l) => /AUTH[ =]/i.test(l)) || ''
      const authUp = authLine.toUpperCase()
      const canPlain = authUp.includes('PLAIN')
      const canLogin = authUp.includes('LOGIN')
      if (canPlain || !canLogin) {
        const r = await s.send(`AUTH PLAIN ${b64(`\u0000${cfg.user}\u0000${cfg.pass}`)}`)
        if (r.code !== 235) throw new SmtpError(`SMTP 认证失败（${r.code}：${smtpDetail(r.lines)}）`)
      } else {
        await s.cmd('AUTH LOGIN', [334], 'SMTP 认证失败')
        await s.cmd(b64(cfg.user), [334], 'SMTP 认证失败')
        const r = await s.send(b64(cfg.pass))
        if (r.code !== 235) throw new SmtpError(`SMTP 认证失败（${r.code}：${smtpDetail(r.lines)}）`)
      }
    }
    await s.cmd(`MAIL FROM:<${f.address}>`, [250], 'MAIL FROM 被拒绝')
    await s.cmd(`RCPT TO:<${to}>`, [250, 251], 'RCPT TO 被拒绝')
    await s.cmd('DATA', [354], 'DATA 被拒绝')
    const message = buildMessage(from, to, subject, text).replace(/(^|\r\n)\./g, '$1..')
    const done = await s.send(`${message}\r\n.`)
    if (done.code !== 250) throw new SmtpError(`邮件被服务器拒收（${done.code}：${smtpDetail(done.lines)}）`)
    try {
      await s.send('QUIT')
    } catch {
      // 服务器可能已主动断开，忽略
    }
  } finally {
    s.close()
  }
}

/** Send a plain-text email through SMTP. Retries once on connection / timeout errors (never on auth or protocol errors). */
export async function sendSmtpMail(cfg: SmtpServerConfig, from: string, to: string, subject: string, text: string): Promise<SmtpResult> {
  if (!cfg.host) return { ok: false, error: '未配置 SMTP 服务器地址' }
  if (!Number.isInteger(cfg.port) || cfg.port <= 0 || cfg.port > 65535) return { ok: false, error: `SMTP 端口无效：${cfg.port}` }
  const f = parseFrom(from)
  if (!ADDRESS_RE.test(f.address)) return { ok: false, error: `发件人格式不正确：${from || '（空）'}` }
  if (!ADDRESS_RE.test(to)) return { ok: false, error: `收件人格式不正确：${to || '（空）'}` }
  let lastErr: SmtpError | null = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await sendOnce(cfg, from, to, subject, text)
      return { ok: true, error: '' }
    } catch (e) {
      const se = e instanceof SmtpError ? e : new SmtpError(`SMTP 连接失败：${errText(e)}`, true)
      lastErr = se
      if (!se.retryable) break
    }
  }
  return { ok: false, error: lastErr?.message || 'SMTP 发送失败' }
}
