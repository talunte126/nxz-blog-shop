// Local Node preview server for nxz-blog-shop.
// Why: wrangler's workerd runtime crashes on some Windows machines (stack overflow at startup).
// This bundles the exact same Worker source with esbuild and runs it on Node with a D1 shim
// backed by Node's built-in SQLite (node:sqlite), so the app can be tested end-to-end locally.
//
// Usage: node scripts/node-server.mjs [port] [sqlite-file]
import { createServer } from 'node:http'
import { readFileSync, readdirSync, mkdirSync, existsSync, statSync } from 'node:fs'
import { join, dirname, extname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { brotliCompressSync, gzipSync, constants as zlibConstants } from 'node:zlib'
import esbuild from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const ROOT = join(__dirname, '..')

function norm(v) {
  if (v === undefined) return null
  if (typeof v === 'boolean') return v ? 1 : 0
  return v
}

class D1Statement {
  constructor(db, sql, params = []) {
    this.db = db
    this.sql = sql
    this.params = params
  }
  bind(...params) {
    return new D1Statement(this.db, this.sql, params.map(norm))
  }
  _all() {
    return this.db.prepare(this.sql).all(...this.params)
  }
  _runSync() {
    if (/^\s*(select|with|pragma)\b/i.test(this.sql) || /\breturning\b/i.test(this.sql)) {
      const rows = this._all()
      return { results: rows, success: true, meta: { changes: rows.length } }
    }
    const info = this.db.prepare(this.sql).run(...this.params)
    return { results: [], success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } }
  }
  async first(col) {
    const row = this._all()[0] ?? null
    if (!row) return null
    return col ? row[col] : row
  }
  async all() {
    return { results: this._all(), success: true, meta: {} }
  }
  async run() {
    return this._runSync()
  }
}

export class R2Shim {
  constructor() {
    this.store = new Map()
  }
  async put(key, value, options = {}) {
    const buf = value instanceof ArrayBuffer ? Buffer.from(value) : Buffer.from(value)
    const meta = options.httpMetadata || {}
    this.store.set(key, {
      body: buf,
      contentType: meta.contentType || 'application/octet-stream',
      cacheControl: meta.cacheControl || '',
      customMetadata: options.customMetadata || {},
      uploaded: options.uploaded || new Date(),
    })
    return { key }
  }
  async get(key) {
    const item = this.store.get(key)
    if (!item) return null
    const etag = '"' + Buffer.from(key).toString('base64').slice(0, 12) + '"'
    return {
      key,
      body: item.body,
      size: item.body.length,
      uploaded: item.uploaded,
      etag,
      httpEtag: etag,
      customMetadata: item.customMetadata,
      writeHttpMetadata(headers) {
        headers.set('content-type', item.contentType)
        if (item.cacheControl) headers.set('cache-control', item.cacheControl)
      },
    }
  }
  async delete(key) {
    this.store.delete(key)
  }
  // Mimics R2Bucket.list({ prefix, limit, cursor, delimiter }).
  async list(options = {}) {
    const prefix = options.prefix || ''
    const limit = Math.min(Math.max(Number(options.limit) || 1000, 1), 1000)
    const start = Number(options.cursor) || 0
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort()
    const page = keys.slice(start, start + limit)
    const objects = page.map((k) => {
      const it = this.store.get(k)
      return {
        key: k,
        size: it.body.length,
        uploaded: it.uploaded,
        etag: '"' + Buffer.from(k).toString('base64').slice(0, 12) + '"',
        httpMetadata: { contentType: it.contentType },
        customMetadata: it.customMetadata,
      }
    })
    const truncated = start + limit < keys.length
    return {
      objects,
      truncated,
      cursor: truncated ? String(start + limit) : undefined,
      delimitedPrefixes: options.delimiter ? [...new Set(keys.map((k) => k.split(options.delimiter)[0] + options.delimiter))] : [],
    }
  }
}

export class D1Shim {
  constructor(sqlitePath = ':memory:') {
    this.db = new DatabaseSync(sqlitePath)
    this.db.exec('PRAGMA foreign_keys = ON')
  }
  prepare(sql) {
    return new D1Statement(this.db, sql)
  }
  async batch(stmts) {
    const out = []
    this.db.exec('BEGIN')
    try {
      for (const s of stmts) out.push(s._runSync())
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    return out
  }
  async exec(sql) {
    this.db.exec(sql)
    return { count: 1 }
  }
  migrate() {
    const dir = join(ROOT, 'migrations')
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      this.db.exec(readFileSync(join(dir, f), 'utf8'))
    }
    this.db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('_migrated_at', ?)").run(new Date().toISOString())
  }
  close() {
    try { this.db.close() } catch {}
  }
}

export async function bundleApp() {
  mkdirSync(join(ROOT, 'tmp'), { recursive: true })
  const outfile = join(ROOT, 'tmp', 'app.mjs')
  await esbuild.build({
    entryPoints: [join(ROOT, 'src/index.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outfile,
    tsconfig: join(ROOT, 'tsconfig.json'),
    // The Worker uses `cloudflare:sockets` for SMTP; Node needs a net/tls-backed shim (see scripts/sockets-node.mjs).
    alias: { 'cloudflare:sockets': join(ROOT, 'scripts', 'sockets-node.mjs') },
    logLevel: 'error',
  })
  const mod = await import(pathToFileURL(outfile).href + `?t=${Date.now()}`)
  return mod.default
}

// Serves ./public the same way Workers Assets does, so local preview has CSS / fonts / app.js.
const MIME_BY_EXT = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
}
// Mirrors public/_headers so local preview behaves like Workers Static Assets (cache headers).
function loadHeaderRules(root) {
  const file = join(root, '_headers')
  if (!existsSync(file)) return []
  const rules = []
  let cur = null
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    if (!/^\s/.test(raw)) {
      cur = { pattern: raw.trim(), headers: {} }
      rules.push(cur)
      continue
    }
    const i = raw.indexOf(':')
    if (cur && i > 0) cur.headers[raw.slice(0, i).trim().toLowerCase()] = raw.slice(i + 1).trim()
  }
  return rules
}
function matchHeaderPattern(pattern, pathname) {
  if (pattern === '/*') return true
  if (!pattern.includes('*')) return pattern === pathname
  const re = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
  return re.test(pathname)
}
function headersFor(rules, pathname) {
  const out = {}
  for (const r of rules) if (matchHeaderPattern(r.pattern, pathname)) Object.assign(out, r.headers)
  return out
}
const COMPRESSIBLE = /^(text\/|application\/(javascript|json|xml)|image\/svg)/
function publicAssets() {
  const root = join(ROOT, 'public')
  const rules = loadHeaderRules(root)
  return {
    async fetch(request) {
      let pathname = ''
      try { pathname = decodeURIComponent(new URL(request.url).pathname) } catch { return new Response('Not Found', { status: 404 }) }
      const lookup = pathname.endsWith('/') ? pathname + 'index.html' : pathname
      const file = join(root, lookup.replace(/^\/+/, ''))
      if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) return new Response('Not Found', { status: 404 })
      const type = MIME_BY_EXT[extname(file).toLowerCase()] || 'application/octet-stream'
      const headers = { 'content-type': type, 'x-content-type-options': 'nosniff', ...headersFor(rules, pathname) }
      let body = readFileSync(file)
      if (COMPRESSIBLE.test(type) && body.length > 512) {
        const ae = request.headers.get('accept-encoding') || ''
        if (/\bbr\b/.test(ae)) {
          body = brotliCompressSync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } })
          headers['content-encoding'] = 'br'
          headers.vary = 'Accept-Encoding'
        } else if (/\bgzip\b/.test(ae)) {
          body = gzipSync(body, { level: 6 })
          headers['content-encoding'] = 'gzip'
          headers.vary = 'Accept-Encoding'
        }
      }
      return new Response(body, { status: 200, headers })
    },
  }
}

export async function startServer({ port = 8787, dbFile = ':memory:', env = {} } = {}) {
  const app = await bundleApp()
  const d1 = new D1Shim(dbFile)
  if (dbFile === ':memory:' || !process.env.SKIP_MIGRATE) d1.migrate()
  const r2 = new R2Shim()
  const workerEnv = {
    DB: d1,
    IMAGES: r2,
    ASSETS: publicAssets(),
    SETUP_KEY: 'test-setup-key-local',
    SITE_URL: `http://127.0.0.1:${port}`,
    ...env,
  }
  const server = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const hasBody = !['GET', 'HEAD'].includes(req.method || 'GET') && chunks.length > 0
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) headers.set(k, v.join(', '))
        else if (v !== undefined) headers.set(k, v)
      }
      const url = `http://${req.headers.host || `127.0.0.1:${port}`}${req.url}`
      const request = new Request(url, { method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined })
      // Workers Assets serves matching static files before the Worker runs (same as production).
      let response
      if (req.method === 'GET' || req.method === 'HEAD') {
        const assetRes = await workerEnv.ASSETS.fetch(request)
        if (assetRes.status === 200) response = assetRes
      }
      if (!response) response = await app.fetch(request, workerEnv, { waitUntil() {}, passThroughOnException() {} })
      res.statusCode = response.status
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() === 'set-cookie') return
        res.setHeader(key, value)
      })
      const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
      if (cookies.length) res.setHeader('set-cookie', cookies)
      const buf = Buffer.from(await response.arrayBuffer())
      res.end(buf)
    } catch (e) {
      console.error('[node-server]', e)
      res.statusCode = 500
      res.end('Internal Error: ' + (e?.message || e))
    }
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  const actualPort = server.address().port
  return {
    server,
    d1,
    r2,
    worker: app,
    env: workerEnv,
    port: actualPort,
    base: `http://127.0.0.1:${actualPort}`,
    close: () => new Promise((resolve) => server.close(() => { d1.close(); resolve() })),
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  const port = Number(process.argv[2] || process.env.PORT || 8787)
  const dbFile = process.argv[3] || process.env.DB_FILE || join(ROOT, 'tmp', 'dev.sqlite')
  const s = await startServer({ port, dbFile })
  console.log(`nxz-blog-shop node preview ready: ${s.base}  (db: ${dbFile}, SETUP_KEY: test-setup-key-local)`)
}
