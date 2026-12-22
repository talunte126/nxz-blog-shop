// Local Node preview server for nxz-blog-shop.
// Why: wrangler's workerd runtime crashes on some Windows machines (stack overflow at startup).
// This bundles the exact same Worker source with esbuild and runs it on Node with a D1 shim
// backed by Node's built-in SQLite (node:sqlite), so the app can be tested end-to-end locally.
//
// Usage: node scripts/node-server.mjs [port] [sqlite-file]
import { createServer } from 'node:http'
import { readFileSync, readdirSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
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
    this.store.set(key, { body: buf, contentType: meta.contentType || 'application/octet-stream', cacheControl: meta.cacheControl || '' })
    return { key }
  }
  async get(key) {
    const item = this.store.get(key)
    if (!item) return null
    return {
      key,
      body: item.body,
      etag: '"' + Buffer.from(key).toString('base64').slice(0, 12) + '"',
      httpEtag: '"' + Buffer.from(key).toString('base64').slice(0, 12) + '"',
      writeHttpMetadata(headers) {
        headers.set('content-type', item.contentType)
        if (item.cacheControl) headers.set('cache-control', item.cacheControl)
      },
    }
  }
  async delete(key) {
    this.store.delete(key)
  }
  async list() {
    return { objects: [...this.store.keys()].map((k) => ({ key: k })) }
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
    logLevel: 'error',
  })
  const mod = await import(pathToFileURL(outfile).href + `?t=${Date.now()}`)
  return mod.default
}

export async function startServer({ port = 8787, dbFile = ':memory:', env = {} } = {}) {
  const app = await bundleApp()
  const d1 = new D1Shim(dbFile)
  if (dbFile === ':memory:' || !process.env.SKIP_MIGRATE) d1.migrate()
  const r2 = new R2Shim()
  const workerEnv = {
    DB: d1,
    IMAGES: r2,
    ASSETS: { fetch: async () => new Response('Not Found', { status: 404 }) },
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
      const response = await app.fetch(request, workerEnv, { waitUntil() {}, passThroughOnException() {} })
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
