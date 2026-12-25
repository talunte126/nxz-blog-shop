// End-to-end flow test against the Node preview server (same Worker source).
// Run: node scripts/test-flow.mjs
import { readFileSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import net from 'node:net'
import { startServer } from './node-server.mjs'

const results = []
function check(cond, msg) {
  results.push({ ok: !!cond, msg })
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + msg)
}

function client(base) {
  const jar = new Map()
  return {
    get cookie() { return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
    async req(path, { method = 'GET', form, json, body: rawBody, headers = {}, bearer } = {}) {
      const h = { ...headers }
      const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
      if (cookie) h.cookie = cookie
      if (bearer) h.authorization = `Bearer ${bearer}`
      let body
      if (form) {
        h['content-type'] = 'application/x-www-form-urlencoded'
        body = new URLSearchParams(form).toString()
      } else if (json !== undefined) {
        h['content-type'] = 'application/json'
        body = JSON.stringify(json)
      } else if (rawBody !== undefined) {
        body = rawBody
      }
      const res = await fetch(base + path, { method, headers: h, body, redirect: 'manual' })
      const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : []
      for (const sc of setCookies) {
        const first = sc.split(';')[0]
        const eq = first.indexOf('=')
        const name = first.slice(0, eq)
        const val = first.slice(eq + 1)
        if (!val || /max-age=0/i.test(sc)) jar.delete(name)
        else jar.set(name, val)
      }
      const text = await res.text()
      return { status: res.status, location: res.headers.get('location') || '', text, headers: res.headers }
    },
  }
}

// Minimal fake SMTP server for exercising the Worker's SMTP client over a real TCP socket.
function startFakeSmtp() {
  const state = { messages: [], mode: 'ok', advertise: 'PLAIN LOGIN', sawAuth: [] }
  const server = net.createServer((sock) => {
    let buf = ''
    let inData = false
    let dataLines = []
    let cur = { from: '', to: '', authStep: 0, loginUser: '' }
    const send = (line) => sock.write(line + '\r\n')
    sock.write('220 fake-smtp.local ESMTP ready\r\n')
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        if (inData) {
          if (line === '.') {
            inData = false
            state.messages.push({ from: cur.from, to: cur.to, raw: dataLines.join('\r\n') })
            dataLines = []
            cur = { from: cur.from, to: cur.to, authStep: 0, loginUser: '' }
            send('250 2.0.0 OK queued')
          } else {
            dataLines.push(line.startsWith('..') ? line.slice(1) : line)
          }
          continue
        }
        if (cur.authStep === 1) {
          cur.loginUser = Buffer.from(line, 'base64').toString('utf8')
          cur.authStep = 2
          send('334 UGFzc3dvcmQ6')
          continue
        }
        if (cur.authStep === 2) {
          const pass = Buffer.from(line, 'base64').toString('utf8')
          state.sawAuth.push({ mechanism: 'LOGIN', user: cur.loginUser, pass })
          cur.authStep = 0
          if (state.mode === 'ok' && cur.loginUser === 'bot@test.com' && pass === 'auth-code-123') send('235 2.7.0 Authentication successful')
          else send('535 5.7.8 Error: authentication failed')
          continue
        }
        const up = line.toUpperCase()
        if (up.startsWith('EHLO') || up.startsWith('HELO')) {
          send('250-fake-smtp.local')
          send(`250-AUTH ${state.advertise}`)
          send('250-SIZE 10485760')
          send('250 8BITMIME')
          continue
        }
        if (up.startsWith('AUTH PLAIN')) {
          const b = line.slice('AUTH PLAIN'.length).trim()
          const parts = Buffer.from(b, 'base64').toString('utf8').split('\u0000')
          const user = parts[1] || ''
          const pass = parts[2] || ''
          state.sawAuth.push({ mechanism: 'PLAIN', user, pass })
          if (state.mode === 'ok' && user === 'bot@test.com' && pass === 'auth-code-123') send('235 2.7.0 Authentication successful')
          else send('535 5.7.8 Error: authentication failed')
          continue
        }
        if (up === 'AUTH LOGIN') {
          cur.authStep = 1
          send('334 VXNlcm5hbWU6')
          continue
        }
        if (up.startsWith('MAIL FROM')) {
          cur.from = line
          send('250 2.1.0 OK')
          continue
        }
        if (up.startsWith('RCPT TO')) {
          cur.to = line
          send('250 2.1.5 OK')
          continue
        }
        if (up === 'DATA') {
          inData = true
          dataLines = []
          send('354 End data with <CR><LF>.<CR><LF>')
          continue
        }
        if (up === 'QUIT') {
          send('221 2.0.0 Bye')
          sock.end()
          continue
        }
        if (up === 'RSET' || up === 'NOOP') {
          send('250 OK')
          continue
        }
        send('502 Command not implemented')
      }
    })
    sock.on('error', () => {})
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        server,
        port: server.address().port,
        state,
        close: () => new Promise((r) => server.close(() => r())),
      }),
    )
  })
}

function decodeMail(msg) {
  const raw = msg?.raw || ''
  const idx = raw.indexOf('\r\n\r\n')
  const headers = idx >= 0 ? raw.slice(0, idx) : raw
  const body = idx >= 0 ? raw.slice(idx + 4) : ''
  let text = ''
  try {
    text = Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8')
  } catch {
    text = ''
  }
  return { headers, text }
}

function codeFromMail(msg) {
  const m = /验证码为：\s*(\d{6})/.exec(decodeMail(msg).text)
  return m ? m[1] : ''
}

function recipientOf(msg) {
  const m = /RCPT TO:<([^>]+)>/i.exec(msg?.to || '')
  return m ? m[1] : ''
}

function base32Decode(str) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  const out = []
  for (const ch of String(str).toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    const idx = alphabet.indexOf(ch)
    if (idx < 0) continue
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

function makeTotp(secret) {
  const counter = Math.floor(Date.now() / 1000 / 30)
  const buf = Buffer.alloc(8)
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0)
  buf.writeUInt32BE(counter >>> 0, 4)
  const hmac = createHmac('sha1', base32Decode(secret)).update(buf).digest()
  const offset = hmac[hmac.length - 1] & 0x0f
  const bin = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3]
  return String(bin % 1000000).padStart(6, '0')
}

const s = await startServer({ port: 0, dbFile: ':memory:' })
const base = s.base
const db = s.d1.db
let failed = 0
try {
  const anon = client(base)

  // 1. Public pages
  let r = await anon.req('/')
  check(r.status === 200 && r.text.includes('逆行者AI'), '首页可访问并渲染品牌')
  r = await anon.req('/blog')
  check(r.status === 200, '博客列表页可访问')
  r = await anon.req('/shop')
  check(r.status === 200, '商城列表页可访问')
  r = await anon.req('/nope-404')
  check(r.status === 404, '未知路径返回 404')
  r = await anon.req('/admin')
  check(r.status === 302 && r.location.startsWith('/login'), '未登录访问后台跳转登录')
  r = await anon.req('/setup')
  check(r.status === 200 && r.text.includes('初始化管理员'), 'setup 页面可访问')

  // 2. Setup admin
  r = await anon.req('/setup', { method: 'POST', form: { key: 'wrong', email: 'admin@test.com', password: 'password123', nickname: '逆行者' } })
  check(r.status === 302 && r.location.includes('err='), '错误 SETUP_KEY 被拒绝')
  r = await anon.req('/setup', { method: 'POST', form: { key: 'test-setup-key-local', email: 'admin@test.com', password: 'password123', nickname: '逆行者' } })
  check(r.status === 302 && r.location.startsWith('/login'), '正确 SETUP_KEY 初始化管理员成功')
  const admin = client(base)
  r = await admin.req('/login', { method: 'POST', form: { email: 'admin@test.com', password: 'wrong-pass' } })
  check(r.status === 302 && r.location.includes('err='), '错误密码登录失败')
  r = await admin.req('/login', { method: 'POST', form: { email: 'admin@test.com', password: 'password123' } })
  check(r.status === 302 && r.location === '/admin' && admin.cookie.startsWith('nxz_sid='), '管理员登录成功并拿到会话 Cookie（落到后台）')
  r = await admin.req('/admin')
  check(r.status === 200 && r.text.includes('管理后台'), '管理员可进入后台')

  // 3. Posts
  r = await admin.req('/admin/posts/save', { method: 'POST', form: { title: 'AI 实战：第一篇测试文章', content: '# 你好\n\n这是**正文**，包含 `代码`。\n\n- 列表一\n- 列表二', tags: 'AI, 测试', status: 'published', slug: 'first-post' } })
  check(r.status === 302 && r.location.startsWith('/admin/posts'), '后台创建文章成功')
  r = await anon.req('/blog/first-post')
  check(r.status === 200 && r.text.includes('<strong>正文</strong>') && r.text.includes('AI 实战：第一篇测试文章'), '文章详情渲染 Markdown 并可访问')
  r = await anon.req('/blog?tag=AI')
  check(r.status === 200 && r.text.includes('AI 实战：第一篇测试文章'), '按标签筛选文章')
  r = await admin.req('/admin/posts/save', { method: 'POST', form: { title: '草稿文章', content: '草稿内容', status: 'draft' } })
  check(r.status === 302, '创建草稿成功')
  const draft = db.prepare("SELECT slug FROM posts WHERE status='draft'").get()
  r = await anon.req('/blog/' + draft.slug)
  check(r.status === 404, '草稿前台不可见')

  // 4. Products + cards
  r = await admin.req('/admin/products/save', { method: 'POST', form: { title: 'AI 提示词大礼包', summary: '100 条精选提示词', description: '## 内容\n\n- 100 条提示词', price_points: '100', delivery_type: 'card', status: 'active', stock: '0' } })
  check(r.status === 302 && r.location.includes('ok='), '创建卡密商品成功')
  const prod = db.prepare("SELECT * FROM products WHERE title='AI 提示词大礼包'").get()
  check(prod && prod.slug && prod.price_points === 100 && prod.delivery_type === 'card', '商品落库字段正确')
  r = await admin.req(`/admin/products/${prod.id}/cards`, { method: 'POST', form: { cards: 'CARD-0001\nCARD-0002\nCARD-0001\n\n' } })
  check(r.status === 302 && r.location.includes('ok='), '批量导入卡密（自动去重）')
  check(db.prepare('SELECT stock FROM products WHERE id=?').get(prod.id).stock === 2, '导入后库存自动为 2（去重生效）')
  r = await admin.req('/admin/products/save', { method: 'POST', form: { title: '固定内容商品', price_points: '50', delivery_type: 'text', delivery_text: '固定交付说明', stock: '5', status: 'active' } })
  check(r.status === 302, '创建固定内容商品成功')

  // 5. Redeem codes
  r = await admin.req('/admin/codes/batches', { method: 'POST', form: { name: '测试批次', points: '100', quantity: '5', note: '单测' } })
  check(r.status === 302 && r.location.includes('/admin/codes/batch/'), '生成兑换码批次成功')
  const batchId = Number(r.location.match(/batch\/(\d+)/)[1])
  const codes = db.prepare('SELECT * FROM redeem_codes WHERE batch_id=?').all(batchId)
  check(codes.length === 5 && codes.every((c) => c.status === 'unused' && c.points === 100), '批次生成 5 个未使用兑换码')
  check(new Set(codes.map((c) => c.code)).size === 5 && codes.every((c) => /^NZ-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(c.code)), '兑换码格式正确且不重复')
  r = await admin.req(`/admin/codes/batch/${batchId}/export.csv`)
  check(r.status === 200 && r.headers.get('content-type').includes('text/csv') && r.text.includes(codes[0].code), 'CSV 导出包含兑换码')
  r = await admin.req(`/admin/codes/batch/${batchId}`)
  check(r.status === 200 && r.text.includes(codes[0].code), '批次详情页显示兑换码')

  // 6. Register + redeem points
  const user = client(base)
  r = await user.req('/register', { method: 'POST', form: { email: 'user@test.com', password: 'password123', nickname: '测试用户' } })
  check(r.status === 302 && user.cookie.startsWith('nxz_sid=') && r.location.startsWith('/me?ok=') && r.location.includes(encodeURIComponent('注册成功')), '注册普通用户成功并带欢迎提示')
  const u = db.prepare("SELECT * FROM users WHERE email='user@test.com'").get()
  check(u.role === 'user' && u.points === 0, '注册用户角色为 user，初始积分 0')
  r = await user.req('/admin')
  check(r.status === 403, '普通用户访问后台被拒绝 403')
  r = await user.req('/me/redeem', { method: 'POST', form: { code: codes[0].code.toLowerCase() } })
  check(r.status === 302 && r.location.includes('ok='), '输入小写兑换码也能兑换成功')
  check(db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === 100, '兑换后积分到账 100')
  r = await user.req('/me/redeem', { method: 'POST', form: { code: codes[0].code } })
  check(r.status === 302 && r.location.includes('err='), '同一兑换码第二次使用被拒绝')
  const usedRow = db.prepare('SELECT * FROM redeem_codes WHERE code=?').get(codes[0].code)
  check(usedRow.status === 'used' && usedRow.used_by === u.id, '兑换码标记为已使用并记录使用人')

  // 7. Purchase
  r = await user.req(`/shop/${prod.slug}/buy`, { method: 'POST' })
  check(r.status === 302 && r.location.includes('ok='), '积分兑换卡密商品成功')
  check(db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === 0, '兑换后积分扣为 0')
  const order = db.prepare('SELECT * FROM orders WHERE user_id=?').get(u.id)
  check(order && order.points_cost === 100 && ['CARD-0001', 'CARD-0002'].includes(order.delivery_content), '订单生成且包含一张卡密')
  check(db.prepare('SELECT stock FROM products WHERE id=?').get(prod.id).stock === 1, '卡密商品库存减为 1')
  const sold = db.prepare("SELECT * FROM product_cards WHERE product_id=? AND status='sold'").all(prod.id)
  check(sold.length === 1 && sold[0].order_id === order.id, '卡密标记已售并关联订单')
  const log = db.prepare("SELECT * FROM point_logs WHERE user_id=? AND type='purchase'").get(u.id)
  check(log && log.delta === -100 && log.balance_after === 0, '积分流水记录正确')
  r = await user.req('/me')
  check(r.status === 200 && r.text.includes(order.order_no) && (r.text.includes('CARD-0001') || r.text.includes('CARD-0002')), '个人中心可查看订单与卡密内容')
  r = await user.req(`/shop/${prod.slug}/buy`, { method: 'POST' })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT stock FROM products WHERE id=?').get(prod.id).stock === 1, '积分不足时兑换失败且库存不变')

  // 8. Concurrent purchase race: 1 card left, 2 requests at once, user has 100 points
  db.prepare('UPDATE users SET points=100 WHERE id=?').run(u.id)
  const [b1, b2] = await Promise.all([
    user.req(`/shop/${prod.slug}/buy`, { method: 'POST' }),
    user.req(`/shop/${prod.slug}/buy`, { method: 'POST' }),
  ])
  const oks = [b1, b2].filter((x) => x.location.includes('ok=')).length
  const errs = [b1, b2].filter((x) => x.location.includes('err=')).length
  const stockLeft = db.prepare('SELECT stock FROM products WHERE id=?').get(prod.id).stock
  const ptsAfter = db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points
  check(oks === 1 && errs === 1 && stockLeft === 0, '并发兑换同一张卡密：只有 1 单成功，库存不为负')
  check(ptsAfter === 0, '并发失败的那单积分已退回（最终 0 积分）')
  check(db.prepare("SELECT COUNT(*) n FROM product_cards WHERE product_id=? AND status='sold'").get(prod.id).n === 2, '两张卡密各只售出一次')

  // 9. Fixed-content product purchase
  const textProd = db.prepare("SELECT * FROM products WHERE title='固定内容商品'").get()
  db.prepare('UPDATE users SET points=50 WHERE id=?').run(u.id)
  r = await user.req(`/shop/${textProd.slug}/buy`, { method: 'POST' })
  check(r.status === 302 && r.location.includes('ok='), '固定内容商品兑换成功')
  const order2 = db.prepare("SELECT * FROM orders WHERE user_id=? ORDER BY id DESC").get(u.id)
  check(order2.delivery_content === '固定交付说明', '固定内容商品按 delivery_text 交付')
  check(db.prepare('SELECT stock FROM products WHERE id=?').get(textProd.id).stock === 4, '固定内容商品库存减 1')

  // 9b. 商品页：余额不足禁用按钮 / 一次性请求令牌幂等
  db.prepare('UPDATE users SET points=0 WHERE id=?').run(u.id)
  r = await user.req(`/shop/${textProd.slug}`)
  check(r.status === 200 && /<button[^>]*data-buy-btn[^>]*\sdisabled/.test(r.text) && r.text.includes('还差 50 积分'), '积分不足时兑换按钮禁用并提示差额')
  db.prepare('UPDATE users SET points=100 WHERE id=?').run(u.id)
  r = await user.req(`/shop/${textProd.slug}`)
  const buyTokenMatch = r.text.match(/name="req_token" value="([A-Za-z0-9]{48})"/)
  check(!!buyTokenMatch && !/<button[^>]*data-buy-btn[^>]*\sdisabled/.test(r.text), '积分充足时按钮可用并带一次性请求令牌')
  r = await user.req(`/shop/${textProd.slug}/buy`, { method: 'POST', form: { req_token: buyTokenMatch[1] } })
  check(r.status === 302 && r.location.includes('ok=') && db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === 50, '带令牌兑换成功并扣分')
  r = await user.req(`/shop/${textProd.slug}/buy`, { method: 'POST', form: { req_token: buyTokenMatch[1] } })
  check(r.status === 302 && r.location.includes('err=') && r.location.includes(encodeURIComponent('请勿重复提交')) && db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === 50, '同一令牌重复提交被拦截且不重复扣分')
  db.prepare('UPDATE users SET points=0 WHERE id=?').run(u.id)

  // 10. Admin points adjust
  r = await admin.req(`/admin/users/${u.id}/points`, { method: 'POST', form: { delta: '30', note: '测试补偿' } })
  check(r.status === 302 && r.location.includes('ok=') && db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === 30, '管理员加分成功')
  r = await admin.req(`/admin/users/${u.id}/points`, { method: 'POST', form: { delta: '-999', note: '超额扣减' } })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === 30, '扣减不能把积分变负')

  // 11. API keys + MCP
  r = await admin.req('/admin/keys', { method: 'POST', form: { name: '单测密钥' } })
  const m = r.text.match(/nxz_[A-Za-z0-9]{40}/)
  check(r.status === 200 && !!m, '后台生成 MCP 密钥并仅展示一次')
  const apiKey = m ? m[0] : ''
  const mcp = client(base)
  r = await mcp.req('/mcp', { method: 'POST', json: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } } })
  check(r.status === 401, 'MCP 无密钥访问返回 401')
  r = await mcp.req('/mcp', { method: 'POST', json: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, bearer: apiKey })
  const init = JSON.parse(r.text)
  check(r.status === 200 && init.result.protocolVersion === '2025-06-18' && init.result.serverInfo.name === 'nxz-blog-shop', 'MCP initialize 正常')
  r = await mcp.req('/mcp', { method: 'POST', json: { jsonrpc: '2.0', id: 2, method: 'notifications/initialized' }, bearer: apiKey })
  check(r.status === 202, 'MCP notifications/initialized 返回 202')
  r = await mcp.req('/mcp', { method: 'POST', json: { jsonrpc: '2.0', id: 3, method: 'tools/list' }, bearer: apiKey })
  const tools = JSON.parse(r.text).result.tools.map((t) => t.name)
  check(tools.includes('create_post') && tools.includes('create_product') && tools.includes('add_product_cards') && tools.includes('generate_redeem_codes'), 'MCP tools/list 包含发博客与商品工具（' + tools.length + ' 个）')

  const callTool = async (id, name, args) => {
    const res = await mcp.req('/mcp', { method: 'POST', json: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, bearer: apiKey })
    return JSON.parse(res.text)
  }
  let out = await callTool(4, 'create_post', { title: 'MCP 自动发布的文章', content: '## 由 AI 发布\n\n内容来自 MCP 工具调用。', tags: ['AI', 'MCP'] })
  check(!out.result.isError && out.result.content[0].text.includes('/blog/'), 'MCP create_post 成功返回文章链接')
  const mcpPost = db.prepare("SELECT * FROM posts WHERE title='MCP 自动发布的文章'").get()
  check(mcpPost && mcpPost.status === 'published' && mcpPost.tags === 'AI,MCP', 'MCP 发布的文章已入库（默认发布）')
  out = await callTool(5, 'update_post', { id: mcpPost.id, title: 'MCP 更新后的文章' })
  check(!out.result.isError && db.prepare('SELECT title FROM posts WHERE id=?').get(mcpPost.id).title === 'MCP 更新后的文章', 'MCP update_post 更新成功')
  out = await callTool(6, 'list_posts', { limit: 5 })
  check(!out.result.isError && out.result.content[0].text.includes('MCP 更新后的文章'), 'MCP list_posts 返回文章')
  out = await callTool(7, 'create_product', { title: 'MCP 上架的会员月卡', price_points: 300, summary: 'AI 工具会员', delivery_type: 'card', description: '### 说明\n自动发卡' })
  check(!out.result.isError && out.result.content[0].text.includes('/shop/'), 'MCP create_product 成功')
  const mp = db.prepare("SELECT * FROM products WHERE title='MCP 上架的会员月卡'").get()
  check(mp && mp.price_points === 300 && mp.status === 'active', 'MCP 商品入库正确')
  out = await callTool(8, 'add_product_cards', { product_id: mp.id, cards: ['MCP-CARD-1', 'MCP-CARD-2'] })
  check(!out.result.isError && db.prepare('SELECT stock FROM products WHERE id=?').get(mp.id).stock === 2, 'MCP add_product_cards 导入卡密并更新库存')
  out = await callTool(9, 'update_product', { id: mp.id, price_points: 250 })
  check(!out.result.isError && db.prepare('SELECT price_points FROM products WHERE id=?').get(mp.id).price_points === 250, 'MCP update_product 更新价格')
  out = await callTool(10, 'generate_redeem_codes', { name: 'MCP 批次', points: 50, quantity: 3 })
  check(!out.result.isError && JSON.parse(out.result.content[0].text).codes.length === 3, 'MCP generate_redeem_codes 生成 3 个兑换码')
  out = await callTool(11, 'list_orders', { limit: 5 })
  check(!out.result.isError && out.result.content[0].text.includes(order.order_no), 'MCP list_orders 返回订单')
  out = await callTool(12, 'get_stats', {})
  check(!out.result.isError && JSON.parse(out.result.content[0].text).products >= 3, 'MCP get_stats 返回统计')
  out = await callTool(13, 'no_such_tool', {})
  check(out.error && out.error.code === -32602, 'MCP 未知工具返回 JSON-RPC 错误')

  // Revoked key
  const keyId = db.prepare("SELECT id FROM api_keys WHERE name='单测密钥'").get().id
  r = await admin.req(`/admin/keys/${keyId}/revoke`, { method: 'POST' })
  r = await mcp.req('/mcp', { method: 'POST', json: { jsonrpc: '2.0', id: 1, method: 'ping' }, bearer: apiKey })
  check(r.status === 401, '吊销后的 MCP 密钥失效')

  // 12. Settings + origin check
  r = await admin.req('/admin/settings', { method: 'POST', form: { site_name: '逆行者AI博客', announcement: '限时活动：兑换码 9 折' } })
  check(r.status === 302, '保存站点设置成功')
  r = await anon.req('/')
  check(r.text.includes('逆行者AI博客') && r.text.includes('限时活动'), '站点设置在前台生效')
  r = await admin.req('/admin/settings', { method: 'POST', form: { site_name: 'x' }, headers: { origin: 'https://evil.example' } })
  check(r.status === 403, '跨站 Origin 的 POST 被拒绝 403')

  // 12b. 后台增强：文章置顶 / 发布切换 / 筛选搜索
  const firstPost = db.prepare("SELECT id FROM posts WHERE slug='first-post'").get()
  const draftPost = db.prepare("SELECT id FROM posts WHERE title='草稿文章'").get()
  r = await admin.req(`/admin/posts/${firstPost.id}/pin`, { method: 'POST', form: { back: '/admin/posts?status=published' } })
  check(r.status === 302 && r.location.startsWith('/admin/posts?status=published'), '文章置顶后返回原筛选列表')
  check(db.prepare('SELECT pinned FROM posts WHERE id=?').get(firstPost.id).pinned === 1, '文章置顶字段已写入')
  r = await anon.req('/blog')
  check(r.text.includes('card-pin') && r.text.includes('置顶'), '博客列表展示置顶标记')
  r = await admin.req(`/admin/posts/${firstPost.id}/pin`, { method: 'POST', form: { back: '/admin/posts' } })
  check(db.prepare('SELECT pinned FROM posts WHERE id=?').get(firstPost.id).pinned === 0, '再次点击取消置顶')
  r = await admin.req(`/admin/posts/${draftPost.id}/status`, { method: 'POST', form: { status: 'published', back: '/admin/posts' } })
  check(r.status === 302 && db.prepare('SELECT status FROM posts WHERE id=?').get(draftPost.id).status === 'published', '草稿一键发布成功')
  r = await admin.req(`/admin/posts/${draftPost.id}/status`, { method: 'POST', form: { status: 'draft', back: '/admin/posts' } })
  check(db.prepare('SELECT status FROM posts WHERE id=?').get(draftPost.id).status === 'draft', '已发布文章可转回草稿')
  r = await admin.req('/admin/posts?status=draft')
  check(r.status === 200 && r.text.includes('草稿文章') && r.text.includes('已发布'), '文章管理按状态筛选 + 标签页计数')
  r = await admin.req('/admin/posts?q=' + encodeURIComponent('草稿'))
  check(r.text.includes('草稿文章') && !r.text.includes('第一篇测试文章'), '文章管理关键词搜索生效')
  r = await admin.req('/admin/posts/save', { method: 'POST', form: { id: String(firstPost.id), title: 'AI 实战：第一篇测试文章', slug: 'first-post', content: '正文', tags: 'AI', status: 'published', pinned: '1' } })
  check(db.prepare('SELECT pinned FROM posts WHERE id=?').get(firstPost.id).pinned === 1, '编辑页勾选置顶可保存')
  await admin.req(`/admin/posts/${firstPost.id}/pin`, { method: 'POST', form: { back: '/admin/posts' } })

  // 12c. 商品管理：上下架 / 筛选搜索 / 卡密导出
  const prodX = db.prepare("SELECT id FROM products WHERE title='AI 提示词大礼包'").get()
  r = await admin.req(`/admin/products/${prodX.id}/status`, { method: 'POST', form: { status: 'hidden', back: '/admin/products' } })
  check(r.status === 302 && db.prepare('SELECT status FROM products WHERE id=?').get(prodX.id).status === 'hidden', '商品一键下架成功')
  r = await anon.req('/shop')
  check(!r.text.includes('AI 提示词大礼包'), '下架商品不在商城前台展示')
  r = await admin.req('/admin/products?status=hidden')
  check(r.text.includes('AI 提示词大礼包') && r.text.includes('已售罄'), '商品管理按状态筛选 + 计数')
  r = await admin.req('/admin/products?q=' + encodeURIComponent('提示词'))
  check(r.text.includes('AI 提示词大礼包') && !r.text.includes('固定内容商品'), '商品管理关键词搜索生效')
  r = await admin.req(`/admin/products/${prodX.id}/status`, { method: 'POST', form: { status: 'active', back: '/admin/products' } })
  check(db.prepare('SELECT status FROM products WHERE id=?').get(prodX.id).status === 'active', '商品重新上架成功')
  r = await admin.req(`/admin/products/${prodX.id}/cards/export.csv`)
  check(r.status === 200 && (r.headers.get('content-type') || '').includes('text/csv') && r.text.includes('卡密内容,状态') && r.text.includes('CARD-000'), '卡密 CSV 导出正常')
  r = await admin.req(`/admin/products/${prodX.id}/cards`)
  check(r.text.includes('已售') && r.text.includes('导出全部卡密 CSV'), '卡密页展示库存汇总与导出入口')

  // 12d. 主题外观设置：深浅色 / 强调色 / 布局宽度 / 品牌字标 / SEO
  r = await admin.req('/admin/settings', { method: 'POST', form: { theme_mode: 'dark', accent_preset: 'blue', layout_width: 'wide', logo_mark: '行', hero_badge: '逆行者的博客与小店', site_url: 'https://shop.example.com' } })
  check(r.status === 302 && r.location.startsWith('/admin/settings?ok='), '主题外观设置保存成功')
  r = await anon.req('/')
  check(r.text.includes('data-theme="dark"') && r.text.includes('data-accent="blue"') && r.text.includes('data-width="wide"'), '主题模式/强调色/布局宽度在前台生效')
  check(r.text.includes('>行</span>') && r.text.includes('逆行者的博客与小店'), 'Logo 字标与首页标签生效')
  check(r.text.includes('rel="canonical" href="https://shop.example.com/"'), '站点地址生成 canonical 链接')
  check(r.text.includes('data-theme-toggle'), '导航栏有主题切换按钮')
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8')
  check(css.includes('html[data-theme="dark"]') && css.includes('html[data-accent="blue"]') && css.includes('data-width="wide"'), '样式表包含暗色/强调色/宽屏规则')
  r = await anon.req('/blog/first-post')
  check(/\/assets\/style\.[0-9a-f]{10}\.css/.test(r.text) && /\/assets\/app\.[0-9a-f]{10}\.js/.test(r.text), '页面引用带内容指纹的 CSS/JS 地址')
  check(!r.text.includes('href="/style.css"') && !r.text.includes('src="/app.js"'), '页面不再直接引用未指纹化的样式与脚本')
  r = await admin.req('/admin/posts/save', { method: 'POST', form: { title: 'OG 封面测试', content: '封面测试正文内容', status: 'published', slug: 'og-test', cover: '/img/og-cover.png' } })
  check(r.status === 302, '创建带封面的测试文章成功')
  r = await anon.req('/blog/og-test')
  check(r.text.includes('property="og:image" content="https://shop.example.com/img/og-cover.png"'), 'og:image 输出为绝对地址')
  r = await anon.req('/admin')
  check(r.status === 302 && r.location.includes('/login'), '未登录访问后台仍被拦截')
  r = await admin.req('/admin/settings')
  check(r.status === 200 && r.text.includes('主题外观') && r.text.includes('默认主题模式') && r.text.includes('强调色'), '站点设置页包含分组与主题选项')
  r = await admin.req('/admin/settings', { method: 'POST', form: { theme_mode: 'hacker', accent_preset: 'blue' } })
  check(db.prepare("SELECT value FROM settings WHERE key='theme_mode'").get().value === 'dark', '非法主题值被忽略（不覆盖原值）')
  await admin.req('/admin/settings', { method: 'POST', form: { theme_mode: 'light', accent_preset: 'orange', layout_width: 'standard', logo_mark: '逆', hero_badge: '逆行者AI · 博客 + 积分商城', site_url: '' } })

  // 12d-2. 博客列表版面：后台可在 A 对齐三列 / C 头条大图之间切换
  r = await admin.req('/admin/settings')
  check(r.status === 200 && r.text.includes('文章列表版面') && r.text.includes('文章列表 对齐三列'), '站点设置页提供文章列表版面选项')
  r = await anon.req('/blog')
  check(r.status === 200 && r.text.includes('blog-feed feed-a') && r.text.includes('data-blog-layout="a"') && !r.text.includes('blog-feed feed-c'), '博客列表默认渲染 A 对齐三列版面')
  r = await admin.req('/admin/settings', { method: 'POST', form: { blog_layout: 'c' } })
  check(r.status === 302 && db.prepare("SELECT value FROM settings WHERE key='blog_layout'").get().value === 'c', '文章列表版面切换为 C 头条大图')
  r = await anon.req('/blog')
  check(r.text.includes('blog-feed feed-c') && r.text.includes('data-blog-layout="c"') && r.text.includes('post-card post-hero'), '前台切换到 C 头条大图（首篇通栏头条）')
  r = await anon.req('/tag/AI')
  check(r.text.includes('blog-feed feed-c'), '标签列表页同步使用所选版面')
  r = await admin.req('/admin/settings', { method: 'POST', form: { blog_layout: 'x' } })
  check(db.prepare("SELECT value FROM settings WHERE key='blog_layout'").get().value === 'c', '非法版面值被忽略（不覆盖原值）')
  await admin.req('/admin/settings', { method: 'POST', form: { blog_layout: 'a' } })
  r = await anon.req('/blog')
  check(r.text.includes('blog-feed feed-a') && !r.text.includes('blog-feed feed-c'), '文章列表版面切回 A 对齐三列')

  // 12d-3. 界面皮肤：纸上终端 / 雾蓝手帖 / 沙绿工作室 / 淡紫小铺，整站 data-skin 与首页方向模块
  r = await admin.req('/admin/settings')
  check(r.status === 200 && r.text.includes('界面皮肤') && r.text.includes('皮肤 纸上终端') && r.text.includes('name="theme_skin"'), '站点设置页提供界面皮肤选项并显示当前皮肤')
  check(r.text.includes('雾蓝手帖') && r.text.includes('沙绿工作室') && r.text.includes('淡紫小铺'), '皮肤选项包含三套新主题')
  r = await anon.req('/')
  check(r.text.includes('data-skin="paper"') && !r.text.includes('class="pillars"') && !r.text.includes('class="dir-card"') && !r.text.includes('class="steps"'), '默认皮肤为纸上终端，不渲染皮肤专属模块')
  r = await admin.req('/admin/settings', { method: 'POST', form: { theme_skin: 'mist' } })
  check(r.status === 302 && r.location.startsWith('/admin/settings?ok=') && db.prepare("SELECT value FROM settings WHERE key='theme_skin'").get().value === 'mist', '界面皮肤切换为雾蓝手帖并落库')
  r = await anon.req('/')
  check(r.text.includes('data-skin="mist"') && r.text.includes('class="pillars"') && r.text.includes('class="pillar"') && r.text.includes('content="#edf1f2"'), '雾蓝手帖生效：data-skin、三栏方向条与 theme-color')
  r = await admin.req('/admin/settings', { method: 'POST', form: { theme_skin: 'sage' } })
  r = await anon.req('/')
  check(r.text.includes('data-skin="sage"') && r.text.includes('class="dir-card"') && r.text.includes('class="dir-ico s"') && r.text.includes('这里在做什么'), '沙绿工作室生效：写 / 做 / 换清单卡')
  r = await admin.req('/admin/settings', { method: 'POST', form: { theme_skin: 'lilac' } })
  r = await anon.req('/')
  check(r.text.includes('data-skin="lilac"') && r.text.includes('class="steps"') && r.text.includes('home-shop') && r.text.includes('class="products"'), '淡紫小铺生效：兑换三步条与首页商品')
  r = await admin.req('/admin/settings', { method: 'POST', form: { theme_skin: 'hacker' } })
  check(db.prepare("SELECT value FROM settings WHERE key='theme_skin'").get().value === 'lilac', '非法皮肤值被忽略（不覆盖原值）')
  r = await anon.req('/blog/first-post')
  check(r.text.includes('data-skin="lilac"'), '文章页同步输出皮肤标记')
  r = await admin.req('/admin')
  check(r.status === 200 && r.text.includes('data-skin="lilac"'), '后台页面同步输出皮肤标记')
  check(css.includes('html[data-skin="mist"]') && css.includes('html[data-skin="sage"]') && css.includes('html[data-skin="lilac"]') && css.includes('html[data-skin="mist"][data-theme="dark"]'), '样式表包含三套皮肤与暗色规则')
  await admin.req('/admin/settings', { method: 'POST', form: { theme_skin: 'paper' } })
  r = await anon.req('/')
  check(r.text.includes('data-skin="paper"') && !r.text.includes('class="pillars"'), '皮肤可切回纸上终端')

  // 12e. 文章分类：后台 CRUD / 文章归类 / 前台筛选 / MCP
  r = await admin.req('/admin/categories/save', { method: 'POST', form: { name: 'AI 实战', slug: 'ai-practice', description: 'AI 工具实战记录', sort: '10' } })
  check(r.status === 302 && r.location.includes('ok='), '后台创建文章分类成功')
  const catAi = db.prepare("SELECT * FROM categories WHERE slug='ai-practice'").get()
  check(catAi && catAi.name === 'AI 实战' && catAi.sort === 10, '分类字段落库正确')
  r = await admin.req('/admin/categories/save', { method: 'POST', form: { name: 'AI 实战', slug: 'ai-practice' } })
  const catDup = db.prepare("SELECT slug FROM categories WHERE name='AI 实战'").all()
  check(catDup.length === 2 && catDup.some((x) => x.slug === 'ai-practice-2'), '分类 slug 重复自动追加后缀')
  r = await admin.req('/admin/categories')
  check(r.status === 200 && r.text.includes('分类管理') && r.text.includes('AI 实战'), '分类管理页展示分类')
  r = await admin.req('/admin/posts/save', { method: 'POST', form: { title: '分类测试文章', content: '## 分类正文\n\n内容在这里。', tags: 'AI', status: 'published', category_id: String(catAi.id), slug: 'cat-post' } })
  check(r.status === 302 && db.prepare("SELECT category_id FROM posts WHERE slug='cat-post'").get().category_id === catAi.id, '保存文章时可选择分类')
  r = await anon.req('/blog')
  check(r.text.includes('AI 实战') && r.text.includes('cat-chip'), '博客列表展示分类筛选条')
  r = await anon.req('/blog?category=ai-practice')
  check(r.status === 200 && r.text.includes('分类测试文章') && !r.text.includes('草稿文章') && r.text.includes('cat-chip active'), '博客按分类筛选生效')
  r = await anon.req('/blog/cat-post')
  check(r.text.includes('tag cat-tag') && r.text.includes('/blog?category=ai-practice'), '文章详情展示分类并可跳转分类')
  r = await admin.req('/admin/posts?category=ai-practice')
  check(r.status === 200 && r.text.includes('分类测试文章') && !r.text.includes('草稿文章') && r.text.includes('当前分类'), '后台文章管理按分类筛选生效')
  r = await admin.req(`/admin/posts/${catAi.id * 0 + db.prepare("SELECT id FROM posts WHERE slug='cat-post'").get().id}/edit`)
  check(r.status === 200 && r.text.includes('文章分类') && r.text.includes('option value="' + catAi.id + '" selected'), '文章编辑页回显已选分类')
  r = await admin.req('/admin/categories/save', { method: 'POST', form: { id: String(catAi.id), name: 'AI 实战精选', slug: 'ai-practice', description: '更新后的描述', sort: '12' } })
  check(r.status === 302 && db.prepare('SELECT name, description FROM categories WHERE id=?').get(catAi.id).name === 'AI 实战精选', '后台编辑分类成功')
  r = await admin.req('/admin/posts?q=' + encodeURIComponent('精选'))
  check(r.text.includes('分类测试文章'), '后台文章搜索可命中分类名称')
  r = await admin.req('/admin/categories/save', { method: 'POST', form: { name: '临时分类', slug: 'temp-cat' } })
  const tempCat = db.prepare("SELECT id FROM categories WHERE slug='temp-cat'").get()
  db.prepare("UPDATE posts SET category_id=? WHERE slug='cat-post'").run(tempCat.id)
  r = await admin.req(`/admin/categories/${tempCat.id}/delete`, { method: 'POST' })
  const afterDel = db.prepare("SELECT category_id FROM posts WHERE slug='cat-post'").get()
  check(r.status === 302 && !db.prepare('SELECT id FROM categories WHERE id=?').get(tempCat.id) && afterDel && afterDel.category_id === null, '删除分类后文章保留并变为未分类')
  db.prepare("UPDATE posts SET category_id=? WHERE slug='cat-post'").run(catAi.id)

  // 12f. R2 图片上传（本地 mock R2）
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  const fd = new FormData()
  fd.append('file', new Blob([pngBytes], { type: 'image/png' }), 'cover.png')
  r = await admin.req('/admin/upload', { method: 'POST', body: fd })
  const up = JSON.parse(r.text)
  check(r.status === 200 && up.ok && /^\/img\/\d{4}\/\d{2}\/[a-z0-9]{20}\.png$/.test(up.url), '后台可上传图片到 R2 并返回 /img/ 地址')
  check(s.r2 && s.r2.store && s.r2.store.has(up.key), '上传的图片已写入 R2 存储')
  r = await anon.req(up.url)
  check(r.status === 200 && (r.headers.get('content-type') || '').includes('image/png') && (r.headers.get('cache-control') || '').includes('immutable'), '上传后的图片可公开访问并带长缓存')
  const badFd = new FormData()
  badFd.append('file', new Blob(['hello'], { type: 'text/plain' }), 'a.txt')
  r = await admin.req('/admin/upload', { method: 'POST', body: badFd })
  check(r.status === 400 && JSON.parse(r.text).ok === false, '非图片文件上传被拒绝')
  const emptyFd = new FormData()
  r = await admin.req('/admin/upload', { method: 'POST', body: emptyFd })
  check(r.status === 400 && JSON.parse(r.text).ok === false, '空上传被拒绝')
  r = await anon.req('/img/img/../secret.png')
  check(r.status === 404, '路径穿越访问 R2 被拒绝')
  r = await admin.req('/admin/posts/save', { method: 'POST', form: { title: '带上传封面的文章', content: '封面测试', status: 'published', cover: up.url } })
  check(db.prepare("SELECT cover FROM posts WHERE title='带上传封面的文章'").get().cover === up.url, '文章封面可保存上传后的 /img 地址')
  r = await admin.req('/admin/posts/new')
  check(r.text.includes('data-upload-target="post-cover"') && r.text.includes('data-insert-into="post-content"'), '发文页包含封面上传与正文插图控件')
  r = await admin.req('/admin/products/new')
  check(r.text.includes('data-upload-target="product-cover"'), '商品页包含封面上传控件')
  r = await admin.req('/admin/products/save', { method: 'POST', form: { title: '带封面的商品', price_points: '10', delivery_type: 'text', status: 'active', cover: up.url } })
  check(db.prepare("SELECT cover FROM products WHERE title='带封面的商品'").get().cover === up.url, '商品封面可保存上传后的 /img 地址')

  // 12h. 新版首页 / 搜索 / RSS / 图片管理
  r = await anon.req('/')
  check(r.status === 200 && r.text.includes('home-mast') && r.text.includes('lead-feature') && r.text.includes('lead-search') && r.text.includes('name="theme-color"'), '首页渲染方案 A 报头、头版、站内搜索与 theme-color')
  check(r.text.includes('最新文章') && r.text.includes('积分好物') && r.text.includes('rail-shop') && r.text.includes('hcard'), '首页包含最新文章卡片与积分商城侧栏入口')
  check(r.text.includes('id="form-error"') === false && r.text.includes('data-to-top') && r.text.includes('aria-current="page"'), '首页无残留错误提示，含回到顶部与当前页 aria-current')
  r = await anon.req('/login?err=credentials')
  check(r.status === 200 && r.text.includes('id="form-error"') && r.text.includes('aria-invalid="true"') && r.text.includes('aria-describedby="form-error"') && r.text.includes('邮箱或密码不正确'), '登录失败带错误提示、字段 aria-invalid 与 aria-describedby')
  r = await anon.req('/admin')
  check(r.status === 302 && r.headers.get('location').includes('/login'), '未登录访问后台仍跳转登录')
  r = await anon.req('/search?q=zzz-no-such-thing')
  check(r.status === 200 && r.text.includes('没找到'), '搜索无结果给出空态提示')
  r = await anon.req('/blog/first-post')
  check(r.status === 200 && r.text.includes('post-nav'), '文章页展示上一篇 / 下一篇导航')
  r = await anon.req('/search?q=' + encodeURIComponent('提示词'))
  check(r.status === 200 && r.text.includes('AI 提示词大礼包'), '搜索命中商品')
  r = await anon.req('/search?q=' + encodeURIComponent('测试文章'))
  check(r.status === 200 && r.text.includes('AI 实战：第一篇测试文章'), '搜索命中文章')
  r = await anon.req('/search?q=zzz-no-such-thing')
  check(r.status === 200 && r.text.includes('没找到'), '搜索无结果给出空态提示')
  r = await anon.req('/rss.xml')
  check(r.status === 200 && (r.headers.get('content-type') || '').includes('application/rss+xml') && r.text.includes('<rss') && r.text.includes('AI 实战：第一篇测试文章'), 'RSS 输出文章并声明 XML 类型')
  r = await anon.req('/sitemap.xml')
  check(r.status === 200 && r.text.includes('/blog/first-post') && r.text.includes('/shop/'), 'sitemap.xml 包含文章与商品地址')
  r = await admin.req('/admin/images')
  check(r.status === 200 && r.text.includes('图片管理') && r.text.includes(up.url) && !r.text.includes('/img/img/'), '图片管理页列出已上传图片')
  check(r.text.includes('data-multi-upload') && r.text.includes('data-dropzone') && r.text.includes('复制链接'), '图片管理页包含多选上传、拖拽区与复制链接')
  const monthKey = up.key.split('/').slice(1, 3).join('-')
  r = await admin.req('/admin/images?month=' + monthKey)
  check(r.status === 200 && r.text.includes(up.url) && r.text.includes(monthKey.replace('-', ' 年 ')), '图片管理支持按月份筛选')
  r = await admin.req('/admin/images/delete', { method: 'POST', form: { key: 'img/../evil.png', back: '/admin/images' } })
  check(r.status === 302 && r.location.includes('err='), '图片删除拒绝非法路径')
  r = await admin.req('/admin/images/delete', { method: 'POST', form: { key: up.key, back: '/admin/images?month=' + monthKey } })
  check(r.status === 302 && !s.r2.store.has(up.key) && r.location.includes('/admin/images?month='), '图片管理可删除 R2 图片并回到原筛选')
  r = await anon.req(up.url)
  check(r.status === 404, '删除后的图片公开访问返回 404')
  r = await admin.req('/admin/images')
  check(r.text.includes('还没有上传过图片'), '图片清空后展示空态引导')

  // 12g. MCP 分类工具（新生成一个密钥，前面的已吊销）
  r = await admin.req('/admin/keys', { method: 'POST', form: { name: '分类测试密钥' } })
  const key2 = (r.text.match(/nxz_[A-Za-z0-9]{40}/) || [])[0]
  const callTool2 = async (id, name, args) => {
    const res = await mcp.req('/mcp', { method: 'POST', json: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, bearer: key2 })
    return JSON.parse(res.text)
  }
  out = await callTool2(20, 'create_category', { name: 'MCP 新分类', description: '由 MCP 创建' })
  check(!out.result.isError && JSON.parse(out.result.content[0].text).slug === 'mcp', 'MCP create_category 自动生成 slug')
  out = await callTool2(21, 'create_category', { name: 'MCP 新分类' })
  check(!out.result.isError && JSON.parse(out.result.content[0].text).existed === true, 'MCP 重复创建分类返回已有记录')
  out = await callTool2(22, 'list_categories', {})
  check(!out.result.isError && JSON.parse(out.result.content[0].text).some((x) => x.slug === 'ai-practice'), 'MCP list_categories 返回分类列表')
  out = await callTool2(23, 'create_post', { title: 'MCP 分类文章', content: '带分类发布', category: 'AI 实战精选' })
  const mcpCatPost = db.prepare("SELECT * FROM posts WHERE title='MCP 分类文章'").get()
  check(!out.result.isError && mcpCatPost && mcpCatPost.category_id === catAi.id, 'MCP create_post 按分类名称归档')
  out = await callTool2(24, 'update_post', { id: mcpCatPost.id, category: 'MCP 自动新分类' })
  const mcpAutoCat = db.prepare("SELECT id FROM categories WHERE name='MCP 自动新分类'").get()
  check(!out.result.isError && mcpAutoCat && db.prepare('SELECT category_id FROM posts WHERE id=?').get(mcpCatPost.id).category_id === mcpAutoCat.id, 'MCP update_post 遇到不存在的分类自动创建')
  out = await callTool2(25, 'list_posts', { category: 'ai-practice' })
  check(!out.result.isError && out.result.content[0].text.includes('分类测试文章') && !out.result.content[0].text.includes('MCP 分类文章'), 'MCP list_posts 按分类筛选')
  out = await callTool2(26, 'get_post', { id: mcpCatPost.id })
  check(!out.result.isError && JSON.parse(out.result.content[0].text).category_name === 'MCP 自动新分类', 'MCP get_post 返回分类信息')

  // ===== 12i. 公开页面 / SEO / 阅读体验 =====
  r = await anon.req('/about')
  check(r.status === 200 && r.text.includes('关于本站') && r.text.includes('static-page'), '关于页可访问并渲染静态页容器')
  r = await anon.req('/shipping')
  check(r.status === 200 && r.text.includes('发货与兑换说明'), '发货说明页可访问')
  r = await anon.req('/privacy')
  check(r.status === 200 && r.text.includes('隐私政策'), '隐私政策页可访问')
  r = await anon.req('/terms')
  check(r.status === 200 && r.text.includes('服务条款'), '服务条款页可访问')
  r = await anon.req('/robots.txt')
  check(r.status === 200 && r.text.includes('Sitemap:') && r.text.includes('Disallow: /admin') && r.text.includes('Disallow: /mcp'), 'robots.txt 输出 Sitemap 与禁止路径')
  r = await anon.req('/tags')
  check(r.status === 200 && r.text.includes('tag-chip') && r.text.includes('#AI'), '全部标签页展示标签云')
  r = await anon.req('/tag/AI')
  check(r.status === 200 && r.text.includes('AI 实战：第一篇测试文章'), '独立标签页可访问')
  r = await anon.req('/category/ai-practice')
  check(r.status === 200 && r.text.includes('分类测试文章') && !r.text.includes('草稿文章'), '独立分类页可访问')
  r = await anon.req('/sitemap.xml')
  check(r.text.includes('/category/ai-practice') && r.text.includes('/tag/') && r.text.includes('/about'), 'sitemap.xml 包含分类、标签与静态页')

  r = await admin.req('/admin/posts/save', { method: 'POST', form: { title: '带目录与代码的文章', content: '## 第一节\n\n正文一\n\n## 第二节\n\n```js\nconst answer = 42 // 注释\n```\n\n## 第三节\n\n正文三', tags: 'AI, 代码', status: 'published', slug: 'toc-post' } })
  const tocPost = db.prepare("SELECT * FROM posts WHERE slug='toc-post'").get()
  check(!!tocPost && tocPost.status === 'published', '创建带目录与代码块的文章')
  r = await anon.req('/blog/toc-post')
  check(r.status === 200 && r.text.includes('application/ld+json') && r.text.includes('"@type":"Article"') && r.text.includes('BreadcrumbList'), '文章页输出 JSON-LD 结构化数据')
  check(r.text.includes('class="toc-rail"') && r.text.includes('toc-rail-in') && r.text.includes('toc-l2') && r.text.includes('本文目录') && r.text.includes('class="toc toc-mobile"'), '文章含多个二级标题时渲染右侧跟随目录与窄屏折叠目录')
  check(r.text.includes('article-layout') && r.text.includes('container main article-main') && r.text.indexOf('class="toc-rail"') > r.text.indexOf('class="prose"'), '目录移到 article 之外的右侧栏（不再插在正文流里）')
  check(r.text.includes('class="codeblock"') && r.text.includes('codeblock-copy') && r.text.includes('data-copy-code="1"') && r.text.includes('tok-k') && r.text.includes('tok-n') && r.text.includes('tok-c'), 'Markdown 代码块渲染语言条、复制按钮与高亮 token')
  const viewsBefore = db.prepare('SELECT views FROM posts WHERE id=?').get(tocPost.id).views
  await anon.req('/blog/toc-post')
  const viewsAfter = db.prepare('SELECT views FROM posts WHERE id=?').get(tocPost.id).views
  check(viewsBefore >= 1 && viewsAfter === viewsBefore, '同一访客同日重复访问不重复计阅读量')

  // 博客分页
  for (let i = 0; i < 7; i++) await admin.req('/admin/posts/save', { method: 'POST', form: { title: `分页测试文章 ${i + 1}`, content: `分页正文 ${i + 1}`, status: 'published', tags: '分页' } })
  r = await anon.req('/blog')
  check(r.status === 200 && r.text.includes('pager-nums') && r.text.includes('第 1 /'), '文章超过 9 篇时显示页码分页')
  r = await anon.req('/blog?page=2')
  check(r.status === 200 && r.text.includes('第 2 / 2 页') && r.text.includes('btn btn-sm current'), '博客第 2 页可访问并高亮当前页')
  r = await anon.req('/blog')
  check((r.text.match(/class="post-card/g) || []).length === 9 && r.text.includes('post-card post-lead') && r.text.includes('post-card post-wide'), '9 篇文章按 A 版面排满 3 行（首篇主卡 2 列 + 其余 3 列 + 末篇通栏补位）')

  // ===== 12j. 草稿预览 / 版本历史 / 定时发布 =====
  r = await admin.req('/admin/posts/save', { method: 'POST', form: { title: '待预览的草稿', content: '预览正文 **机密**', status: 'draft', slug: 'preview-draft' } })
  const previewPost = db.prepare("SELECT * FROM posts WHERE slug='preview-draft'").get()
  check(previewPost.status === 'draft' && !!previewPost.preview_token && previewPost.preview_token.length >= 16, '新建草稿自动生成预览 token')
  r = await anon.req('/blog/preview-draft')
  check(r.status === 404, '草稿无 token 访问返回 404')
  r = await anon.req('/blog/preview-draft?preview=wrong-token')
  check(r.status === 404, '草稿错误预览 token 返回 404')
  r = await anon.req('/blog/preview-draft?preview=' + previewPost.preview_token)
  check(r.status === 200 && r.text.includes('preview-banner') && r.text.includes('noindex') && r.text.includes('预览正文'), '草稿带正确 token 可预览且带横幅与 noindex')
  r = await admin.req(`/admin/posts/${previewPost.id}/edit`)
  check(r.status === 200 && r.text.includes('preview=' + previewPost.preview_token) && r.text.includes('版本历史'), '编辑页展示预览链接与版本历史入口')

  r = await admin.req('/admin/posts/save', { method: 'POST', form: { id: String(firstPost.id), title: 'AI 实战：第一篇测试文章', slug: 'first-post', content: '第一版正文', tags: 'AI', status: 'published' } })
  r = await admin.req('/admin/posts/save', { method: 'POST', form: { id: String(firstPost.id), title: 'AI 实战：第一篇测试文章', slug: 'first-post', content: '第二版正文', tags: 'AI', status: 'published' } })
  const revs = db.prepare('SELECT * FROM post_revisions WHERE post_id=? ORDER BY id DESC').all(firstPost.id)
  check(revs.length >= 2 && revs[0].content === '第一版正文', '编辑文章时把旧内容写入版本历史')
  r = await admin.req(`/admin/posts/${firstPost.id}/revisions`)
  check(r.status === 200 && r.text.includes('第一版正文') && r.text.includes('恢复此版本'), '版本历史页可查看并可恢复')
  r = await admin.req(`/admin/posts/${firstPost.id}/revisions/${revs[0].id}/restore`, { method: 'POST' })
  check(r.status === 302 && db.prepare('SELECT content FROM posts WHERE id=?').get(firstPost.id).content === '第一版正文', '恢复历史版本会覆盖当前内容')

  const pad2 = (n) => String(n).padStart(2, '0')
  const bjFuture = new Date(Date.now() + 2 * 3600 * 1000 + 8 * 3600 * 1000)
  const futureLocal = `${bjFuture.getUTCFullYear()}-${pad2(bjFuture.getUTCMonth() + 1)}-${pad2(bjFuture.getUTCDate())}T${pad2(bjFuture.getUTCHours())}:${pad2(bjFuture.getUTCMinutes())}`
  r = await admin.req('/admin/posts/save', { method: 'POST', form: { title: '定时发布文章', content: '定时正文', status: 'scheduled', publish_at: futureLocal, slug: 'sched-post' } })
  const schedPost = db.prepare("SELECT * FROM posts WHERE slug='sched-post'").get()
  check(r.status === 302 && schedPost.status === 'scheduled' && !!schedPost.publish_at, '后台可创建定时发布文章（北京时间转 ISO）')
  r = await anon.req('/blog/sched-post')
  check(r.status === 404, '定时发布文章到期前前台不可见')
  r = await admin.req('/admin/posts/save', { method: 'POST', form: { title: '缺时间的定时文章', content: 'x', status: 'scheduled' } })
  check(r.status === 302 && r.location.includes('err=') && !db.prepare("SELECT id FROM posts WHERE title='缺时间的定时文章'").get(), '定时发布缺少时间时报错且不落库')
  r = await admin.req('/admin/posts?status=scheduled')
  check(r.status === 200 && r.text.includes('定时发布文章'), '后台文章管理可按定时状态筛选')
  db.prepare('UPDATE posts SET publish_at = ? WHERE id = ?').run(new Date(Date.now() - 60000).toISOString(), schedPost.id)
  await s.worker.scheduled({ cron: '0 * * * *' }, s.env, { waitUntil() {} })
  check(db.prepare('SELECT status FROM posts WHERE id=?').get(schedPost.id).status === 'published', 'Cron 维护任务把到期文章提升为已发布')
  r = await anon.req('/blog/sched-post')
  check(r.status === 200 && r.text.includes('定时正文'), '定时文章到期后前台可见')

  // ===== 12k. 评论：先审后发 / 蜂蜜罐 / 审核 / 批量 =====
  r = await anon.req('/blog/first-post')
  check(r.text.includes('comment-form') && r.text.includes('hp-field'), '文章页展示评论表单与蜂蜜罐隐藏字段')
  r = await anon.req('/blog/first-post/comments', { method: 'POST', form: { name: '路人甲', email: 'reader@test.com', content: '写得不错，收藏了！', website: '' } })
  check(r.status === 302 && r.location.includes('ok='), '提交评论成功并提示待审核')
  r = await anon.req('/blog/first-post?ok=' + encodeURIComponent('评论已提交，审核后展示'))
  check(r.status === 200 && r.text.includes('flash ok') && r.text.includes('评论已提交，审核后展示'), '文章页渲染评论提交后的提示条')
  const cmRow = db.prepare("SELECT * FROM comments WHERE author_name='路人甲'").get()
  check(!!cmRow && cmRow.status === 'pending', '新评论默认待审核（pending）')
  r = await anon.req('/blog/first-post')
  check(!r.text.includes('写得不错，收藏了！'), '待审核评论不在前台展示')
  r = await anon.req('/blog/first-post/comments', { method: 'POST', form: { name: '机器人', content: 'spam 评论内容', website: 'http://spam.example' } })
  check(r.status === 302 && !db.prepare("SELECT id FROM comments WHERE author_name='机器人'").get(), '蜂蜜罐字段被填写时评论被静默丢弃')
  r = await anon.req('/blog/first-post/comments', { method: 'POST', form: { name: '路人甲', content: 'a' } })
  check(r.status === 302 && r.location.includes('err='), '评论内容过短被拒绝')
  r = await admin.req('/admin/comments')
  check(r.status === 200 && r.text.includes('评论管理') && r.text.includes('写得不错，收藏了！') && r.text.includes('待审核'), '后台评论审核页列出待审评论')
  r = await admin.req(`/admin/comments/${cmRow.id}/approve`, { method: 'POST', form: { back: '/admin/comments' } })
  check(r.status === 302 && db.prepare('SELECT status FROM comments WHERE id=?').get(cmRow.id).status === 'approved', '后台审核通过评论')
  r = await anon.req('/blog/first-post')
  check(r.text.includes('写得不错，收藏了！') && r.text.includes('comment-list'), '审核通过的评论在前台展示')
  await user.req('/blog/first-post/comments', { method: 'POST', form: { content: '登录用户的第一条评论内容' } })
  await user.req('/blog/first-post/comments', { method: 'POST', form: { content: '登录用户的第二条评论内容' } })
  const bulkIds = db.prepare("SELECT id FROM comments WHERE content LIKE '登录用户的%'").all().map((x) => x.id)
  check(bulkIds.length === 2, '登录用户评论自动使用账号昵称并入库两条')
  r = await admin.req('/admin/comments/bulk', { method: 'POST', form: { ids: bulkIds.map(String), action: 'approve', back: '/admin/comments' } })
  check(r.status === 302 && r.location.includes('ok=') && db.prepare("SELECT COUNT(*) n FROM comments WHERE content LIKE '登录用户的%' AND status='approved'").get().n === 2, '评论批量审核通过')
  r = await admin.req('/admin/comments/bulk', { method: 'POST', form: { ids: bulkIds.map(String), action: 'delete', back: '/admin/comments' } })
  check(r.status === 302 && db.prepare("SELECT COUNT(*) n FROM comments WHERE content LIKE '登录用户的%'").get().n === 0, '评论批量删除')

  // ===== 12l. 优惠券 / 限购 / 商城筛选排序 =====
  r = await admin.req('/admin/coupons/save', { method: 'POST', form: { code: 'test20', name: '测试立减券', discount_points: '20', product_id: '0', min_points: '50', max_uses: '0', expires_at: '', status: 'active' } })
  check(r.status === 302 && r.location.includes('ok='), '后台创建优惠券成功（券码自动转大写）')
  const coupon = db.prepare("SELECT * FROM coupons WHERE code='TEST20'").get()
  check(!!coupon && coupon.discount_points === 20 && coupon.min_points === 50 && coupon.max_uses === 0 && coupon.status === 'active', '优惠券字段落库正确')
  r = await admin.req('/admin/coupons/save', { method: 'POST', form: { code: 'TEST20', discount_points: '20' } })
  check(r.status === 302 && r.location.includes('err='), '重复券码被拒绝')
  r = await user.req(`/shop/${textProd.slug}?coupon=TEST20`)
  check(r.status === 200 && r.text.includes('立减 20') && r.text.includes('实付 30'), '商品页预检优惠券并提示抵扣后实付')
  db.prepare('UPDATE users SET points = 100 WHERE id=?').run(u.id)
  r = await user.req(`/shop/${textProd.slug}/buy`, { method: 'POST', form: { coupon: 'test20' } })
  check(r.status === 302 && r.location.includes('ok='), '使用优惠券兑换商品成功')
  const couponOrder = db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC').get(u.id)
  check(couponOrder.coupon_code === 'TEST20' && couponOrder.discount_points === 20 && couponOrder.points_cost === 30, '订单记录券码、抵扣与实付积分')
  check(db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === 70, '抵扣后按实付积分扣款（100-30=70）')
  check(db.prepare('SELECT used_count FROM coupons WHERE id=?').get(coupon.id).used_count === 1 && db.prepare('SELECT COUNT(*) n FROM coupon_redemptions WHERE coupon_id=?').get(coupon.id).n === 1, '优惠券使用次数与领取记录写入')
  r = await user.req(`/shop/${textProd.slug}/buy`, { method: 'POST', form: { coupon: 'TEST20' } })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === 70, '同一用户重复使用同一张优惠券被拒绝')
  r = await user.req(`/shop/${textProd.slug}/buy`, { method: 'POST', form: { coupon: 'NOPE-NO' } })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === 70, '不存在的优惠券被拒绝且不扣积分')
  r = await admin.req('/admin/coupons')
  check(r.status === 200 && r.text.includes('TEST20') && r.text.includes('立减') && r.text.includes('已用'), '后台优惠券列表展示券与使用情况')
  r = await admin.req('/admin/coupons/export.csv')
  check(r.status === 200 && (r.headers.get('content-type') || '').includes('text/csv') && r.text.includes('TEST20'), '优惠券 CSV 导出包含券码')
  r = await admin.req(`/admin/coupons/${coupon.id}/toggle`, { method: 'POST', form: { status: 'disabled' } })
  check(db.prepare('SELECT status FROM coupons WHERE id=?').get(coupon.id).status === 'disabled', '优惠券可停用')
  await admin.req(`/admin/coupons/${coupon.id}/toggle`, { method: 'POST', form: { status: 'active' } })
  check(db.prepare('SELECT status FROM coupons WHERE id=?').get(coupon.id).status === 'active', '优惠券可重新启用')

  r = await admin.req('/admin/products/save', { method: 'POST', form: { title: '限购一次商品', summary: '每人只能兑一次', description: '限购测试', price_points: '10', delivery_type: 'text', delivery_text: '限购交付内容', stock: '5', status: 'active', category: 'AI 工具', limit_per_user: '1' } })
  const limitedProd = db.prepare("SELECT * FROM products WHERE title='限购一次商品'").get()
  check(r.status === 302 && limitedProd && limitedProd.category === 'AI 工具' && limitedProd.limit_per_user === 1, '商品保存分类与每人限兑数量')
  db.prepare('UPDATE users SET points = 100 WHERE id=?').run(u.id)
  r = await user.req(`/shop/${limitedProd.slug}/buy`, { method: 'POST' })
  check(r.status === 302 && r.location.includes('ok='), '限购商品首次兑换成功')
  r = await user.req(`/shop/${limitedProd.slug}/buy`, { method: 'POST' })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === 90, '超过每人限兑数量被拒绝且不扣积分')
  r = await anon.req('/shop?cat=' + encodeURIComponent('AI 工具'))
  check(r.status === 200 && r.text.includes('限购一次商品') && !r.text.includes('固定内容商品'), '商城按分类筛选生效')
  r = await anon.req('/shop?sort=price_asc')
  check(r.status === 200 && r.text.includes('shop-filter') && r.text.includes('select-sm') && r.text.indexOf('限购一次商品') < r.text.indexOf('固定内容商品'), '商城按积分从低到高排序生效')

  // ===== 12m. 签到 / 邀请 / 忘记密码 / 重置链接 / 2FA / 改密 / 退出所有设备 =====
  const ptsBeforeCheckin = db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points
  r = await user.req('/me')
  check(r.status === 200 && r.text.includes('每日签到') && r.text.includes('邀请好友') && r.text.includes('连续签到'), '个人中心展示签到、邀请与连续签到信息')
  const inviteCode = db.prepare('SELECT invite_code FROM users WHERE id=?').get(u.id).invite_code
  check(!!inviteCode && /^[A-Z0-9]{8}$/.test(inviteCode), '个人中心访问后自动生成 8 位邀请码')
  r = await user.req('/me/checkin', { method: 'POST' })
  check(r.status === 302 && r.location.includes('ok='), '每日签到成功')
  check(db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === ptsBeforeCheckin + 5, '签到奖励 5 积分到账')
  check(db.prepare("SELECT * FROM point_logs WHERE user_id=? AND type='checkin'").get(u.id)?.delta === 5, '签到写入积分流水 type=checkin')
  r = await user.req('/me/checkin', { method: 'POST' })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === ptsBeforeCheckin + 5, '同一天重复签到被拒绝')

  const user2 = client(base)
  r = await user2.req('/register', { method: 'POST', form: { email: 'invitee@test.com', password: 'password123', nickname: '受邀用户', ref: inviteCode } })
  check(r.status === 302 && user2.cookie.includes('nxz_sid='), '带邀请码注册成功')
  const u2 = db.prepare("SELECT * FROM users WHERE email='invitee@test.com'").get()
  check(u2.points === 10 && u2.invited_by === u.id, '受邀人获得 10 积分并记录邀请人')
  check(db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === ptsBeforeCheckin + 5 + 20, '邀请人获得 20 积分奖励')
  check(db.prepare("SELECT COUNT(*) n FROM point_logs WHERE type='invite'").get().n >= 2, '邀请双方各写入 invite 积分流水')

  r = await user2.req('/me/security')
  check(r.status === 200 && r.text.includes('两步验证') && r.text.includes('totp-secret'), '账号安全页展示两步验证设置与密钥')
  const secretMatch = r.text.match(/data-copy="([A-Z2-7]{16,})"/)
  const totpSecret = secretMatch ? secretMatch[1] : ''
  check(!!totpSecret && db.prepare('SELECT totp_secret FROM users WHERE id=?').get(u2.id).totp_secret === totpSecret, '安全页生成并保存 TOTP 密钥')
  r = await user2.req('/me/security/2fa/enable', { method: 'POST', form: { code: '000000' } })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT totp_enabled FROM users WHERE id=?').get(u2.id).totp_enabled === 0, '错误的 TOTP 验证码不能开启两步验证')
  r = await user2.req('/me/security/2fa/enable', { method: 'POST', form: { code: makeTotp(totpSecret) } })
  const recoveryCodes = [...r.text.matchAll(/<li><code>([a-hj-km-np-z2-9]{5}-[a-hj-km-np-z2-9]{5})<\/code><\/li>/g)].map((x) => x[1])
  check(r.status === 200 && r.text.includes('recovery-codes') && recoveryCodes.length === 8 && db.prepare('SELECT totp_enabled FROM users WHERE id=?').get(u2.id).totp_enabled === 1, '正确验证码开启两步验证并展示 8 个一次性恢复码')

  const user2b = client(base)
  r = await user2b.req('/login', { method: 'POST', form: { email: 'invitee@test.com', password: 'password123' } })
  check(r.status === 302 && r.location.startsWith('/login/2fa') && !user2b.cookie.includes('nxz_sid='), '开启两步验证后登录进入 2FA 校验页而非直接登录')
  r = await user2b.req('/login/2fa')
  check(r.status === 200 && r.text.includes('两步验证') && r.text.includes('name="code"'), '2FA 校验页可访问')
  r = await user2b.req('/login/2fa', { method: 'POST', form: { code: '000000' } })
  check(r.status === 302 && r.location.includes('err=') && !user2b.cookie.includes('nxz_sid='), '错误验证码不能通过 2FA')
  r = await user2b.req('/login/2fa', { method: 'POST', form: { code: recoveryCodes[0] } })
  check(r.status === 302 && r.location === '/me' && user2b.cookie.includes('nxz_sid='), '使用一次性恢复码完成 2FA 登录（普通用户落到个人中心）')
  const recLeft = JSON.parse(db.prepare('SELECT totp_recovery FROM users WHERE id=?').get(u2.id).totp_recovery)
  check(Array.isArray(recLeft) && recLeft.length === 7, '恢复码使用后从列表移除（剩 7 个）')

  r = await user2.req('/me/logout-all', { method: 'POST' })
  check(r.status === 302 && r.location.startsWith('/login') && !user2.cookie.includes('nxz_sid='), '退出所有设备后清除本机会话并跳转登录')
  r = await user2.req('/me')
  check(r.status === 302 && r.location.startsWith('/login'), '退出所有设备后原会话立即失效')
  r = await user2b.req('/me')
  check(r.status === 302 && r.location.startsWith('/login'), '退出所有设备会让其他设备上的会话一并失效')

  const user2c = client(base)
  r = await user2c.req('/login', { method: 'POST', form: { email: 'invitee@test.com', password: 'password123' } })
  r = await user2c.req('/login/2fa', { method: 'POST', form: { code: makeTotp(totpSecret) } })
  check(r.status === 302 && r.location === '/me' && user2c.cookie.includes('nxz_sid='), '使用 6 位动态验证码完成 2FA 登录（普通用户落到个人中心）')
  r = await user2c.req('/me/password', { method: 'POST', form: { current: 'wrong-old', password: 'newpassword123' } })
  check(r.status === 302 && r.location.includes('err='), '当前密码不正确时不能改密')
  r = await user2c.req('/me/password', { method: 'POST', form: { current: 'password123', password: 'newpassword123' } })
  check(r.status === 302 && r.location.includes('ok='), '修改密码成功并换发当前会话')
  r = await user2c.req('/me')
  check(r.status === 200 && r.text.includes('账号安全'), '改密后当前设备仍保持登录')
  r = await user2c.req('/me/security/2fa/disable', { method: 'POST', form: { password: 'newpassword123', code: '000000' } })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT totp_enabled FROM users WHERE id=?').get(u2.id).totp_enabled === 1, '关闭两步验证需要正确的密码与验证码')

  r = await admin.req(`/admin/users/${u2.id}/reset-link`, { method: 'POST' })
  check(r.status === 302 && r.location.startsWith('/admin/users?ok='), '管理员为用户生成一次性重置链接')
  const resetToken = decodeURIComponent(r.location).match(/token=([A-Za-z0-9_-]+)/)?.[1] || ''
  check(!!resetToken && !!db.prepare("SELECT id FROM auth_tokens WHERE user_id=? AND type='reset_link'").get(u2.id), '重置链接 token 已写入 auth_tokens')
  r = await anon.req('/reset?token=' + encodeURIComponent(resetToken))
  check(r.status === 200 && r.text.includes('新密码') && r.text.includes('name="confirm"'), '重置链接打开后可设置新密码')
  r = await anon.req('/reset', { method: 'POST', form: { token: resetToken, password: 'resetpass123', confirm: 'different123' } })
  check(r.status === 302 && r.location.includes('err='), '两次输入的新密码不一致时拒绝')
  r = await anon.req('/reset', { method: 'POST', form: { token: resetToken, password: 'resetpass123', confirm: 'resetpass123' } })
  check(r.status === 302 && r.location.startsWith('/login?ok='), '重置密码成功跳转登录')
  r = await anon.req('/reset?token=' + encodeURIComponent(resetToken))
  check(r.status === 200 && r.text.includes('无效或已过期'), '重置链接使用一次后失效')
  r = await user2c.req('/me')
  check(r.status === 302 && r.location.startsWith('/login'), '重置密码后旧会话全部失效')
  const user2d = client(base)
  r = await user2d.req('/login', { method: 'POST', form: { email: 'invitee@test.com', password: 'resetpass123' } })
  check(r.status === 302 && r.location.startsWith('/login/2fa'), '重置后的新密码可登录（进入 2FA）')
  // 邮件服务未配置：找回密码直接提示联系站长，不生成令牌；对存在/不存在的邮箱提示完全一致（防枚举）
  r = await anon.req('/forgot', { method: 'POST', form: { email: 'user@test.com' } })
  check(
    r.status === 302 && r.location.startsWith('/forgot?err=') && !db.prepare("SELECT id FROM auth_tokens WHERE user_id=? AND type='reset'").get(u.id),
    '邮件服务未配置时忘记密码提示联系站长且不生成重置令牌',
  )
  const forgotNoMailLoc = r.location
  r = await anon.req('/forgot', { method: 'POST', form: { email: 'nobody@test.com' } })
  check(r.status === 302 && r.location === forgotNoMailLoc, '忘记密码对不存在的邮箱返回与已注册邮箱完全一致的提示（防枚举）')

  // ===== 12m-2. 后台「邮件服务」设置：保存 / 掩码回显 / 留空保持 / 清除 / 非法值 / 测试邮件入口 =====
  r = await admin.req('/admin/settings')
  check(r.status === 200 && r.text.includes('邮件服务') && r.text.includes('Resend API Key') && r.text.includes('邮件服务 未配置'), '设置页新增「邮件服务」分组并显示未配置状态')
  check(r.text.includes('name="mail_resend_key"') && r.text.includes('name="mail_from"') && r.text.includes('name="notify_email"') && r.text.includes('name="notify_webhook"'), '设置页包含 Resend Key、发件人、通知邮箱、Webhook 四项')
  check(r.text.includes('发送测试邮件') && r.text.includes('disabled'), '未配置邮件服务时「发送测试邮件」按钮为禁用状态')
  r = await admin.req('/admin/system')
  check(r.status === 200 && r.text.includes('id="mail"') && r.text.includes('未配置邮件服务'), '系统页展示邮件服务未配置状态与影响说明')
  r = await admin.req('/admin/settings/test-mail', { method: 'POST', form: { to: 'x@example.com' } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('err='), '未配置邮件服务时发送测试邮件被拒绝')

  r = await admin.req('/admin/settings', { method: 'POST', form: { mail_resend_key: 'not-a-key', mail_from: '逆行者AI <noreply@example.com>' } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('err=') && !(db.prepare("SELECT value FROM settings WHERE key='mail_resend_key'").get()?.value), '非 re_ 开头的 Resend Key 保存被拒绝')

  r = await admin.req('/admin/settings', {
    method: 'POST',
    form: { mail_resend_key: 're_test_key_abc123', mail_from: '逆行者AI <noreply@example.com>', notify_email: 'notify@example.com', notify_webhook: 'https://example.com/hook?key=SECRET123' },
  })
  const kv = (k) => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || ''
  check(r.status === 302 && r.location.startsWith('/admin/settings?ok=') && kv('mail_resend_key') === 're_test_key_abc123' && kv('mail_from') === '逆行者AI <noreply@example.com>' && kv('notify_email') === 'notify@example.com', '后台保存邮件服务配置（Key / 发件人 / 通知邮箱）')

  r = await admin.req('/admin/settings')
  check(r.status === 200 && !r.text.includes('re_test_key_abc123') && r.text.includes('已保存（留空保持不变）') && r.text.includes('邮件服务 已配置'), '保存后设置页不回显 Resend Key，仅显示「已保存」占位与输入框')
  check(r.text.includes('逆行者AI &lt;noreply@example.com&gt;') || r.text.includes('逆行者AI <noreply@example.com>'), '发件人与通知邮箱普通回显')
  r = await admin.req('/admin/system')
  check(r.status === 200 && r.text.includes('已配置') && r.text.includes('noreply@example.com') && r.text.includes('notify@example.com') && !r.text.includes('SECRET123'), '系统页显示邮件已配置、发件人/通知邮箱，Webhook 密钥脱敏')

  r = await admin.req('/admin/settings', { method: 'POST', form: { mail_resend_key: '', mail_from: '逆行者AI <noreply@example.com>' } })
  check(r.status === 302 && kv('mail_resend_key') === 're_test_key_abc123', 'Key 输入框留空保存时保持原 Key 不变')
  r = await admin.req('/admin/settings', { method: 'POST', form: { mail_resend_key: '', mail_resend_key_clear: '1' } })
  check(r.status === 302 && kv('mail_resend_key') === '', '勾选「清除已保存的 Key」后清空邮件 Key')
  r = await admin.req('/admin/settings', { method: 'POST', form: { mail_from: '', notify_email: '', notify_webhook: '' } })
  check(r.status === 302 && kv('mail_from') === '' && kv('notify_email') === '' && kv('notify_webhook') === '', '清空邮件服务其余字段')
  r = await admin.req('/admin/settings')
  check(r.status === 200 && r.text.includes('邮件服务 未配置') && !r.text.includes('已保存（留空保持不变）'), '清除后设置页回到未配置状态')

  // 配置了 Key 后：非法收件人直接被拦下（不会真的请求 Resend）
  r = await admin.req('/admin/settings', { method: 'POST', form: { mail_resend_key: 're_test_key_abc123' } })
  r = await admin.req('/admin/settings/test-mail', { method: 'POST', form: { to: 'not-an-email' } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('err=') && decodeURIComponent(r.location).includes('收件邮箱格式不正确'), '测试邮件收件邮箱格式错误被拦截')
  r = await admin.req('/admin/settings/test-mail', { method: 'POST', form: { to: 'ok@example.com' } })
  check(r.status === 302 && (decodeURIComponent(r.location).includes('err=') || decodeURIComponent(r.location).includes('ok=')), '测试邮件接口返回明确的成功或失败结果（不会 500）')
  check(!!db.prepare("SELECT id FROM audit_logs WHERE action='mail_test' ORDER BY id DESC LIMIT 1").get(), '测试邮件发送写入审计日志 mail_test')
  r = await admin.req('/admin/settings', { method: 'POST', form: { mail_resend_key: '', mail_resend_key_clear: '1' } })
  check(r.status === 302 && kv('mail_resend_key') === '', '测试后清理邮件 Key')
  r = await admin.req('/forgot', { method: 'POST', form: { email: 'user@test.com' } })
  check(r.status === 302 && r.location.startsWith('/forgot?err=') && !db.prepare("SELECT id FROM auth_tokens WHERE user_id=? AND type='reset'").get(u.id), '清除 Key 后忘记密码再次提示联系站长且不生成令牌')

  // ===== 12m-3. SMTP 发信通道 + 邮箱验证码（注册 / 登录 / 找回密码） =====
  const fakeSmtp = await startFakeSmtp()
  r = await admin.req('/admin/settings', {
    method: 'POST',
    form: { mail_provider: 'smtp', smtp_host: '127.0.0.1', smtp_port: String(fakeSmtp.port), smtp_secure: 'plain', smtp_user: 'bot@test.com', smtp_pass: 'auth-code-123', mail_from: '逆行者AI <bot@test.com>' },
  })
  check(
    r.status === 302 && r.location.startsWith('/admin/settings?ok=') && kv('mail_provider') === 'smtp' && kv('smtp_host') === '127.0.0.1' && kv('smtp_pass') === 'auth-code-123',
    '后台保存 SMTP 发信配置（方式 / 主机 / 端口 / 加密 / 账号 / 授权码）',
  )
  r = await admin.req('/admin/settings')
  check(
    r.status === 200 && r.text.includes('name="mail_provider"') && r.text.includes('name="smtp_host"') && r.text.includes('name="smtp_port"') && r.text.includes('name="smtp_secure"') && r.text.includes('name="smtp_user"') && r.text.includes('name="smtp_pass"') && !r.text.includes('auth-code-123') && r.text.includes('已保存（留空保持不变）') && r.text.includes('邮件服务 已配置（SMTP）'),
    '设置页展示发信方式与 SMTP 字段，授权码不回显且显示已保存',
  )
  check(
    r.text.includes('name="code_register"') && r.text.includes('name="code_login"') && r.text.includes('name="forgot_mode"') && r.text.includes('name="code_ttl_minutes"') && r.text.includes('邮箱验证码'),
    '设置页新增「邮箱验证码」分组（注册 / 登录 / 找回方式 / 有效期）',
  )
  r = await admin.req('/admin/system')
  check(
    r.status === 200 && r.text.includes('id="mail"') && r.text.includes(`127.0.0.1:${fakeSmtp.port}`) && r.text.includes('bot@test.com') && r.text.includes('SMTP') && !r.text.includes('auth-code-123'),
    '系统页展示 SMTP 主机端口与账号，不泄露授权码',
  )

  r = await admin.req('/admin/settings/test-mail', { method: 'POST', form: { to: 'ok@example.com' } })
  const smtpOkLoc = decodeURIComponent(r.location)
  check(r.status === 302 && smtpOkLoc.includes('ok=') && smtpOkLoc.includes('SMTP') && fakeSmtp.state.messages.length === 1, 'SMTP 测试邮件发送成功并提示发信方式')
  const smtpFirst = fakeSmtp.state.messages[0]
  const smtpFirstDecoded = decodeMail(smtpFirst)
  check(
    recipientOf(smtpFirst) === 'ok@example.com' && smtpFirstDecoded.headers.includes('Subject: =?UTF-8?B?') && smtpFirstDecoded.headers.includes('Content-Type: text/plain; charset=UTF-8') && smtpFirstDecoded.text.includes('测试邮件') && smtpFirstDecoded.text.includes('SMTP'),
    'SMTP 邮件头 UTF-8 编码正确、正文为测试邮件内容',
  )
  check(fakeSmtp.state.sawAuth.some((a) => a.mechanism === 'PLAIN' && a.user === 'bot@test.com' && a.pass === 'auth-code-123'), 'SMTP 客户端使用 AUTH PLAIN 携带账号与授权码')

  fakeSmtp.state.advertise = 'LOGIN'
  r = await admin.req('/admin/settings/test-mail', { method: 'POST', form: { to: 'login@example.com' } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('ok=') && fakeSmtp.state.messages.length === 2 && fakeSmtp.state.sawAuth.some((a) => a.mechanism === 'LOGIN'), 'SMTP 服务器仅支持 AUTH LOGIN 时也能发送成功')

  fakeSmtp.state.mode = 'badauth'
  r = await admin.req('/admin/settings/test-mail', { method: 'POST', form: { to: 'bad@example.com' } })
  const smtpBadLoc = decodeURIComponent(r.location)
  check(r.status === 302 && smtpBadLoc.includes('err=') && smtpBadLoc.includes('535') && smtpBadLoc.includes('认证失败'), 'SMTP 授权码错误时原样回显服务器 535 错误')
  fakeSmtp.state.mode = 'ok'
  fakeSmtp.state.advertise = 'PLAIN LOGIN'

  r = await admin.req('/admin/settings', { method: 'POST', form: { smtp_host: 'smtp://smtp.qq.com', smtp_port: '465' } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('err=') && kv('smtp_host') === '127.0.0.1', 'SMTP 主机带协议前缀时拒绝保存')
  r = await admin.req('/admin/settings', { method: 'POST', form: { smtp_port: '70000' } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('err=') && kv('smtp_port') === String(fakeSmtp.port), 'SMTP 端口超出范围时拒绝保存')

  // ---- 开启注册 / 登录邮箱验证码与找回密码验证码模式 ----
  r = await admin.req('/admin/settings', { method: 'POST', form: { code_register: '1', code_login: '1', forgot_mode: 'code', code_ttl_minutes: '10' } })
  check(r.status === 302 && kv('code_register') === '1' && kv('code_login') === '1' && kv('forgot_mode') === 'code', '开启注册 / 登录邮箱验证码与找回密码验证码模式')

  const regClient = client(base)
  r = await regClient.req('/register')
  check(r.status === 200 && r.text.includes('name="code"') && r.text.includes('发送验证码') && r.text.includes('验证并注册'), '开启后注册页展示邮箱验证码输入与发送按钮')

  r = await regClient.req('/register/code', { method: 'POST', form: { email: 'coder@test.com' } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('ok=') && decodeURIComponent(r.location).includes('验证码已发送到 coder@test.com'), '注册：发送邮箱验证码成功并回到注册页提示')
  const regMsg = fakeSmtp.state.messages.at(-1)
  const regCode = codeFromMail(regMsg)
  check(recipientOf(regMsg) === 'coder@test.com' && /^\d{6}$/.test(regCode) && decodeMail(regMsg).text.includes('注册账号'), '注册验证码邮件包含 6 位验证码与用途说明')
  check(
    !!db.prepare("SELECT id FROM email_codes WHERE email='coder@test.com' AND purpose='register' AND used_at IS NULL").get() && !JSON.stringify(db.prepare("SELECT * FROM email_codes WHERE email='coder@test.com'").all()).includes(regCode),
    '验证码仅保存哈希不落明文',
  )

  r = await regClient.req('/register/code', { method: 'POST', form: { email: 'coder@test.com' } })
  check(r.status === 302 && r.location.includes('err=code_rate'), '60 秒内重复发送验证码被频控拦截')
  r = await regClient.req(r.location)
  check(r.status === 200 && r.text.includes('验证码发送过于频繁'), '频控提示在注册页以中文显示')

  const wrongRegCode = regCode === '000000' ? '111111' : '000000'
  r = await regClient.req('/register', { method: 'POST', form: { email: 'coder@test.com', password: 'password123', nickname: '验证码用户', code: wrongRegCode } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('验证码不正确') && !db.prepare("SELECT id FROM users WHERE email='coder@test.com'").get(), '注册验证码错误时拒绝注册并提示')
  check(db.prepare("SELECT attempts FROM email_codes WHERE email='coder@test.com' AND purpose='register' ORDER BY id DESC LIMIT 1").get().attempts === 1, '验证码错误次数累加到 email_codes.attempts')

  r = await regClient.req('/register', { method: 'POST', form: { email: 'coder@test.com', password: 'password123', nickname: '验证码用户', code: regCode } })
  check(r.status === 302 && r.location.startsWith('/me?ok=') && regClient.cookie.includes('nxz_sid=') && !!db.prepare("SELECT id FROM users WHERE email='coder@test.com'").get(), '填写正确邮箱验证码后注册成功并登录')
  check(!!db.prepare("SELECT used_at FROM email_codes WHERE email='coder@test.com' AND purpose='register' ORDER BY id DESC LIMIT 1").get().used_at, '注册成功后验证码标记为已使用')

  // ---- 登录邮箱验证码 ----
  const loginCodeClient = client(base)
  r = await loginCodeClient.req('/login', { method: 'POST', form: { email: 'coder@test.com', password: 'password123' } })
  check(r.status === 302 && r.location.startsWith('/login/email-code') && !loginCodeClient.cookie.includes('nxz_sid='), '开启登录邮箱验证码后密码正确进入验证码页而非直接登录')
  const loginMsg1 = fakeSmtp.state.messages.at(-1)
  const loginCode1 = codeFromMail(loginMsg1)
  check(recipientOf(loginMsg1) === 'coder@test.com' && /^\d{6}$/.test(loginCode1) && decodeMail(loginMsg1).text.includes('登录账号'), '登录验证码邮件发送到账号邮箱')
  r = await loginCodeClient.req('/login/email-code')
  check(r.status === 200 && r.text.includes('邮箱验证码') && r.text.includes('c***@test.com') && !r.text.includes('coder@test.com'), '邮箱验证码页展示脱敏邮箱与验证码表单')
  const noCookieClient = client(base)
  r = await noCookieClient.req('/login/email-code')
  check(r.status === 302 && r.location.startsWith('/login'), '没有验证会话时直接访问邮箱验证码页会被重定向回登录')
  r = await loginCodeClient.req('/login/email-code', { method: 'POST', form: { code: loginCode1 === '000000' ? '111111' : '000000' } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('验证码不正确') && !loginCodeClient.cookie.includes('nxz_sid='), '登录邮箱验证码错误时拒绝登录')

  db.prepare("DELETE FROM login_attempts WHERE key LIKE 'logincode-cd:%'").run()
  r = await loginCodeClient.req('/login/email-code/resend', { method: 'POST', form: {} })
  check(r.status === 302 && decodeURIComponent(r.location).includes('新的验证码已发送'), '邮箱验证码页可重新发送验证码')
  const loginMsg2 = fakeSmtp.state.messages.at(-1)
  const loginCode2 = codeFromMail(loginMsg2)
  if (loginCode1 !== loginCode2) {
    r = await loginCodeClient.req('/login/email-code', { method: 'POST', form: { code: loginCode1 } })
    check(r.status === 302 && decodeURIComponent(r.location).includes('err=') && !loginCodeClient.cookie.includes('nxz_sid='), '重新发送后旧验证码立即失效')
  }
  r = await loginCodeClient.req('/login/email-code', { method: 'POST', form: { code: loginCode2 } })
  check(r.status === 302 && r.location === '/me' && loginCodeClient.cookie.includes('nxz_sid=') && !loginCodeClient.cookie.includes('nxz_ec='), '填写正确登录验证码后完成登录并清除验证码 Cookie')

  // ---- 找回密码：邮箱验证码模式 ----
  const forgotClient = client(base)
  r = await forgotClient.req('/forgot')
  check(r.status === 200 && r.text.includes('发送验证码') && r.text.includes('验证并重置密码') && r.text.includes('name="code"'), '找回密码页切换为验证码模式')
  r = await forgotClient.req('/forgot/code', { method: 'POST', form: { email: 'coder@test.com' } })
  const forgotMsg = fakeSmtp.state.messages.at(-1)
  const forgotCode = codeFromMail(forgotMsg)
  const knownForgotLoc = r.location
  check(r.status === 302 && decodeURIComponent(knownForgotLoc).includes('如果该邮箱已注册') && /^\d{6}$/.test(forgotCode) && decodeMail(forgotMsg).text.includes('重置密码'), '找回密码：发送 6 位验证码到注册邮箱')
  const countBeforeUnknown = fakeSmtp.state.messages.length
  r = await forgotClient.req('/forgot/code', { method: 'POST', form: { email: 'nobody-reset@test.com' } })
  check(
    r.status === 302 && new URL('http://x' + r.location).searchParams.get('ok') === new URL('http://x' + knownForgotLoc).searchParams.get('ok') && fakeSmtp.state.messages.length === countBeforeUnknown,
    '找回密码发送验证码对未注册邮箱给出同样提示且不发信（防枚举）',
  )
  r = await forgotClient.req('/forgot', { method: 'POST', form: { email: 'coder@test.com', code: forgotCode === '000000' ? '111111' : '000000' } })
  check(r.status === 302 && r.location.includes('err=bad_code') && !db.prepare("SELECT id FROM auth_tokens WHERE user_id=(SELECT id FROM users WHERE email='coder@test.com') AND type='reset'").get(), '找回密码验证码错误时拒绝且不生成重置令牌')
  check(db.prepare("SELECT attempts FROM email_codes WHERE email='coder@test.com' AND purpose='reset' ORDER BY id DESC LIMIT 1").get().attempts === 1, '找回密码验证码错误也累计尝试次数')
  r = await forgotClient.req('/forgot', { method: 'POST', form: { email: 'coder@test.com', code: forgotCode } })
  const resetWithCodeLoc = r.location
  const resetWithCodeTok = decodeURIComponent(resetWithCodeLoc).match(/token=([A-Za-z0-9_-]+)/)?.[1] || ''
  check(
    r.status === 302 && resetWithCodeLoc.startsWith('/reset?token=') && !!resetWithCodeTok && !!db.prepare("SELECT id FROM auth_tokens WHERE user_id=(SELECT id FROM users WHERE email='coder@test.com') AND type='reset' AND used_at IS NULL").get(),
    '验证码正确后换发一次性重置令牌并跳到设置新密码页',
  )
  r = await forgotClient.req('/reset?token=' + encodeURIComponent(resetWithCodeTok))
  check(r.status === 200 && r.text.includes('name="confirm"'), '验证码换取的重置令牌可打开设置新密码页')
  r = await forgotClient.req('/reset', { method: 'POST', form: { token: resetWithCodeTok, password: 'coderpass456', confirm: 'coderpass456' } })
  check(r.status === 302 && r.location.startsWith('/login?ok='), '通过邮箱验证码重置密码成功')

  db.prepare("DELETE FROM login_attempts WHERE key LIKE 'logincode-cd:%' OR key LIKE 'logincode:%'").run()
  const afterResetClient = client(base)
  r = await afterResetClient.req('/login', { method: 'POST', form: { email: 'coder@test.com', password: 'password123' } })
  check(r.status === 302 && r.location.includes('err=credentials'), '验证码重置后旧密码无法登录')
  r = await afterResetClient.req('/login', { method: 'POST', form: { email: 'coder@test.com', password: 'coderpass456' } })
  check(r.status === 302 && r.location.startsWith('/login/email-code'), '验证码重置后新密码可进入登录验证码步骤')

  // ---- 找回密码：切回重置链接模式仍可用 SMTP 发送 ----
  r = await admin.req('/admin/settings', { method: 'POST', form: { forgot_mode: 'link' } })
  r = await forgotClient.req('/forgot')
  check(r.status === 200 && r.text.includes('发送重置链接') && !r.text.includes('name="code"'), '切换找回方式为「重置链接」后页面回到链接模式')
  db.prepare("DELETE FROM login_attempts WHERE key LIKE 'forgot:%' OR key LIKE 'forgot-cd:%'").run()
  r = await forgotClient.req('/forgot', { method: 'POST', form: { email: 'coder@test.com' } })
  const linkMsg = fakeSmtp.state.messages.at(-1)
  check(r.status === 302 && decodeURIComponent(r.location).includes('重置链接') && decodeMail(linkMsg).text.includes('/reset?token='), '链接模式下通过 SMTP 发送重置链接邮件')

  // ---- 清理：恢复未配置邮件服务，避免影响后续断言 ----
  r = await admin.req('/admin/settings', {
    method: 'POST',
    form: { mail_provider: 'resend', smtp_host: '', smtp_port: '465', smtp_secure: 'tls', smtp_user: '', smtp_pass: '', smtp_pass_clear: '1', mail_from: '', code_register: '0', code_login: '0', forgot_mode: 'code', code_ttl_minutes: '10' },
  })
  check(r.status === 302 && kv('smtp_host') === '' && kv('smtp_pass') === '' && kv('code_register') === '0' && kv('code_login') === '0', '清理 SMTP 与验证码配置')
  r = await admin.req('/admin/settings')
  check(r.status === 200 && r.text.includes('邮件服务 未配置'), '清理后邮件服务回到未配置状态')
  r = await forgotClient.req('/forgot', { method: 'POST', form: { email: 'coder@test.com' } })
  check(r.status === 302 && r.location.startsWith('/forgot?err='), '清理后找回密码再次提示联系站长')
  await fakeSmtp.close()

  // ===== 12n. 订单退款 / 导出 / 审计 / 运维 / 到货提醒 / 图片 alt =====
  r = await admin.req('/admin/orders')
  check(r.status === 200 && r.text.includes('order-filter') && r.text.includes(order.order_no) && r.text.includes('导出 CSV'), '后台订单页带筛选与导出入口')
  r = await admin.req('/admin/orders?status=delivered&q=' + encodeURIComponent(order.order_no))
  check(r.status === 200 && r.text.includes(order.order_no) && r.text.includes('已发货'), '订单按状态与关键词筛选命中')
  r = await admin.req('/admin/orders/export.csv')
  check(r.status === 200 && (r.headers.get('content-type') || '').includes('text/csv') && r.text.includes('订单号,下单时间') && r.text.includes(order.order_no), '订单 CSV 导出包含表头与订单号')
  const ptsBeforeRefund = db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points
  r = await admin.req(`/admin/orders/${order.id}/refund`, { method: 'POST', form: { note: '单测退款', back: '/admin/orders' } })
  check(r.status === 302 && r.location.includes('ok=') && db.prepare('SELECT status, refund_note FROM orders WHERE id=?').get(order.id).status === 'refunded' && db.prepare('SELECT refund_note FROM orders WHERE id=?').get(order.id).refund_note === '单测退款', '订单退款标记为 refunded 并记录备注')
  check(db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === ptsBeforeRefund + 100, '退款后积分原路返还 100')
  check(db.prepare("SELECT * FROM point_logs WHERE user_id=? AND type='refund'").get(u.id)?.delta === 100, '退款写入积分流水 type=refund')
  r = await admin.req(`/admin/orders/${order.id}/refund`, { method: 'POST', form: { note: '重复退款', back: '/admin/orders' } })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT points FROM users WHERE id=?').get(u.id).points === ptsBeforeRefund + 100, '同一订单不能重复退款')
  r = await admin.req('/admin/orders?status=refunded')
  check(r.status === 200 && r.text.includes(order.order_no) && r.text.includes('已退款'), '订单按已退款状态筛选')
  r = await admin.req(`/admin/orders/${order.id}/resend`, { method: 'POST', form: { back: '/admin/orders' } })
  check(r.status === 302 && r.location.includes('err='), '未配置邮件服务时补发邮件给出提示')
  r = await user.req('/me/points.csv')
  check(r.status === 200 && (r.headers.get('content-type') || '').includes('text/csv') && r.text.includes('时间,类型,变动,余额,说明,关联单号') && r.text.includes('每日签到') && r.text.includes('订单退款'), '个人中心积分流水 CSV 导出正常（类型中文化）')

  r = await admin.req('/admin/audit')
  check(r.status === 200 && r.text.includes('审计日志') && r.text.includes('order_refund') && r.text.includes('<code>coupon_create</code>'), '后台审计日志记录关键操作')
  r = await admin.req('/admin/audit?action=order_')
  check(r.status === 200 && r.text.includes('order_refund') && !r.text.includes('<code>coupon_create</code>'), '审计日志按动作前缀筛选')

  // MCP：只读 scope 拒绝写工具 / 调用日志 / 定时发布 / 商品分类
  r = await admin.req('/admin/keys', { method: 'POST', form: { name: '只读密钥', scope: 'read' } })
  const key3 = (r.text.match(/nxz_[A-Za-z0-9]{40}/) || [])[0]
  check(!!key3 && db.prepare("SELECT scope FROM api_keys WHERE name='只读密钥'").get()?.scope === 'read', '后台可生成只读 MCP 密钥')
  const callTool3 = async (id, name, args) => {
    const res = await mcp.req('/mcp', { method: 'POST', json: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, bearer: key3 })
    return JSON.parse(res.text)
  }
  out = await callTool3(30, 'create_post', { title: '只读密钥不该能发', content: 'x' })
  check(out.result.isError === true && out.result.content[0].text.includes('只读'), '只读密钥调用写工具被拒绝')
  check(!db.prepare("SELECT id FROM posts WHERE title='只读密钥不该能发'").get(), '被拒绝的写操作不产生数据')
  out = await callTool3(31, 'list_posts', { limit: 3 })
  check(!out.result.isError, '只读密钥可调用查询类工具')
  out = await callTool3(32, 'get_stats', {})
  check(!out.result.isError, '只读密钥可调用 get_stats')
  const roLogs = db.prepare('SELECT * FROM api_key_logs WHERE key_id=(SELECT id FROM api_keys WHERE name=?)').all('只读密钥')
  check(roLogs.length === 3 && roLogs.some((l) => l.tool === 'create_post' && l.ok === 0) && roLogs.some((l) => l.tool === 'list_posts' && l.ok === 1), 'MCP 调用写入 api_key_logs（含失败）')
  r = await admin.req('/admin/keys')
  check(r.status === 200 && r.text.includes('调用日志') && r.text.includes('只读'), '后台密钥页展示权限与最近调用日志')
  out = await callTool2(33, 'create_post', { title: 'MCP 定时文章', content: 'MCP 定时正文', status: 'scheduled', publish_at: futureLocal })
  const mcpSched = db.prepare("SELECT * FROM posts WHERE title='MCP 定时文章'").get()
  check(!out.result.isError && mcpSched && mcpSched.status === 'scheduled' && !!mcpSched.publish_at && !!mcpSched.preview_token, 'MCP create_post 支持定时发布与预览 token')
  out = await callTool2(34, 'update_post', { id: mcpPost.id, content: '## MCP 更新正文\n\n新内容' })
  check(!out.result.isError && db.prepare('SELECT COUNT(*) n FROM post_revisions WHERE post_id=?').get(mcpPost.id).n >= 1, 'MCP update_post 修改正文时保存版本历史')
  out = await callTool2(35, 'create_product', { title: 'MCP 分类商品', price_points: 20, delivery_type: 'text', delivery_text: 'ok', category: '教程', limit_per_user: 2, stock: 3 })
  const mcpProd = db.prepare("SELECT * FROM products WHERE title='MCP 分类商品'").get()
  check(!out.result.isError && mcpProd && mcpProd.category === '教程' && mcpProd.limit_per_user === 2, 'MCP create_product 支持分类与限购')
  out = await callTool2(36, 'update_product', { id: mcpProd.id, category: '会员', limit_per_user: 0 })
  const mcpProd2 = db.prepare('SELECT category, limit_per_user FROM products WHERE id=?').get(mcpProd.id)
  check(!out.result.isError && mcpProd2.category === '会员' && mcpProd2.limit_per_user === 0, 'MCP update_product 可更新分类与限购')

  // 到货提醒
  r = await admin.req('/admin/products/save', { method: 'POST', form: { title: '售罄测试商品', description: '用于到货提醒', price_points: '15', delivery_type: 'text', delivery_text: '到货后交付', stock: '0', status: 'active', slug: 'soldout-test' } })
  const soldProd = db.prepare("SELECT * FROM products WHERE slug='soldout-test'").get()
  r = await anon.req('/shop/soldout-test')
  check(r.status === 200 && r.text.includes('alert-form') && r.text.includes('到货后提醒我'), '售罄商品展示到货提醒订阅表单')
  r = await anon.req('/shop/soldout-test/alert', { method: 'POST', form: { email: 'wait@test.com' } })
  check(r.status === 302 && r.location.includes('ok=') && !!db.prepare('SELECT id FROM stock_alerts WHERE product_id=? AND email=?').get(soldProd.id, 'wait@test.com'), '提交到货提醒订阅写入 stock_alerts')
  r = await anon.req('/shop/soldout-test/alert', { method: 'POST', form: { email: 'bad-email' } })
  check(r.status === 302 && r.location.includes('err='), '到货提醒邮箱格式错误被拒绝')
  r = await admin.req('/admin/products/save', { method: 'POST', form: { id: String(soldProd.id), title: '售罄测试商品', description: '用于到货提醒', price_points: '15', delivery_type: 'text', delivery_text: '到货后交付', stock: '5', status: 'active', slug: 'soldout-test' } })
  check(r.status === 302 && db.prepare('SELECT stock FROM products WHERE id=?').get(soldProd.id).stock === 5, '商品补货保存成功')
  check(db.prepare('SELECT notified_at FROM stock_alerts WHERE product_id=?').get(soldProd.id).notified_at === null, '未配置邮件服务时不标记已通知（留待配置后发送）')

  // 运维：备份 / 维护 / 孤儿图 / 数据导出 / 图片 alt / 设置缓存版本
  r = await admin.req('/admin/system')
  check(r.status === 200 && r.text.includes('数据与运维') && r.text.includes('立即备份数据库') && r.text.includes('孤儿图') && r.text.includes('导出'), '数据与运维页展示备份、维护、孤儿图与导出入口')
  r = await admin.req('/admin/system/backup', { method: 'POST' })
  const backupKey = [...s.r2.store.keys()].find((k) => k.startsWith('backup/db/') && k.endsWith('.json'))
  check(r.status === 302 && r.location.includes('ok=') && !!backupKey && [...s.r2.store.keys()].some((k) => k.startsWith('backup/content/')), '手动备份把数据库与内容写入 R2 backup/')
  const backupObj = backupKey ? JSON.parse(s.r2.store.get(backupKey).body.toString('utf8')) : null
  check(backupObj && backupObj.version === 1 && Array.isArray(backupObj.tables?.posts) && Array.isArray(backupObj.tables?.orders) && !('password_hash' in (backupObj.tables?.users?.[0] || {})), '备份内容包含核心表且用户表不含密码哈希')
  r = await admin.req('/admin/system/maintenance', { method: 'POST' })
  check(r.status === 302 && r.location.includes('ok='), '手动执行维护任务成功')
  s.r2.store.set('img/2020/01/orphanold00000000001.png', { body: Buffer.from(pngBytes), contentType: 'image/png', cacheControl: '', customMetadata: {}, uploaded: new Date('2020-01-01T00:00:00Z') })
  r = await admin.req('/admin/system?orphans=1')
  check(r.status === 200 && r.text.includes('orphanold00000000001.png'), '孤儿图扫描列出未被引用的旧图片')
  r = await admin.req('/admin/system/orphans/delete', { method: 'POST' })
  check(r.status === 302 && !s.r2.store.has('img/2020/01/orphanold00000000001.png'), '清理孤儿图从 R2 删除未引用图片')
  r = await admin.req('/admin/export/content.json')
  const expJson = JSON.parse(r.text)
  check(r.status === 200 && expJson.version === 1 && Array.isArray(expJson.posts) && expJson.posts.length > 0 && expJson.products.length > 0, '内容导出 JSON 包含文章与商品')
  r = await admin.req('/admin/export/users.csv')
  check(r.status === 200 && (r.headers.get('content-type') || '').includes('text/csv') && r.text.includes('admin@test.com') && !r.text.includes('password_hash') && !r.text.includes('totp_secret'), '用户 CSV 导出不含密码与 2FA 密钥')
  r = await admin.req('/admin/export/orders.csv')
  check(r.status === 200 && r.text.includes(order.order_no), '订单全量 CSV 导出正常')
  r = await admin.req('/admin/export/points.csv')
  check(r.status === 200 && r.text.includes('时间,用户ID,用户邮箱,类型') && r.text.includes('user@test.com'), '积分流水全量 CSV 导出正常')

  const fd2 = new FormData()
  fd2.append('file', new Blob([pngBytes], { type: 'image/png' }), 'alt-test.png')
  r = await admin.req('/admin/upload', { method: 'POST', body: fd2 })
  const up2 = JSON.parse(r.text)
  check(r.status === 200 && up2.ok && db.prepare('SELECT * FROM image_meta WHERE key=?').get(up2.key)?.mime === 'image/png', '上传图片写入 image_meta 元数据')
  r = await admin.req('/admin/images/alt', { method: 'POST', form: { key: up2.key, alt: '首页配图说明', back: '/admin/images' } })
  check(r.status === 302 && r.location.includes('ok=') && db.prepare('SELECT alt FROM image_meta WHERE key=?').get(up2.key).alt === '首页配图说明', '图片管理可保存 alt 说明')
  r = await admin.req('/admin/images')
  check(r.text.includes('首页配图说明') && r.text.includes('img-alt-form'), '图片管理页展示 alt 编辑表单与已保存说明')

  const cv1 = db.prepare("SELECT value FROM settings WHERE key='cache_version'").get()?.value || ''
  await new Promise((res) => setTimeout(res, 5))
  r = await admin.req('/admin/settings', { method: 'POST', form: { about_text: '## 关于我们\n\n这是一段关于本站的说明。', announcement: '' } })
  const cv2 = db.prepare("SELECT value FROM settings WHERE key='cache_version'").get()?.value || ''
  check(r.status === 302 && cv1 !== cv2 && cv2 !== '', '保存站点设置后刷新缓存版本号')
  r = await anon.req('/about')
  check(r.text.includes('关于我们') && r.text.includes('一段关于本站的说明'), '合规页文案设置在前台生效')

  r = await anon.req('/setup')
  check(r.status === 200 && r.text.includes('站点已完成初始化'), '已有管理员后初始化页面自动关闭')
  r = await anon.req('/setup', { method: 'POST', form: { key: 'test-setup-key-local', email: 'hacker@test.com', password: 'password123' } })
  check(r.status === 302 && r.location.includes('err=') && !db.prepare("SELECT id FROM users WHERE email='hacker@test.com'").get(), '已有管理员后 /setup 拒绝再次初始化')

  // ===== 12o. 账号生命周期：自助注销 / 后台封禁解封 / 角色 / 注销 =====
  const victim = client(base)
  r = await victim.req('/register', { method: 'POST', form: { email: 'bye@test.com', password: 'password123', nickname: '待注销' } })
  const victimId = db.prepare("SELECT id FROM users WHERE email='bye@test.com'").get()?.id
  check(r.status === 302 && !!victimId && victim.cookie.startsWith('nxz_sid='), '注册待注销账号成功')
  r = await victim.req('/me')
  check(r.status === 200 && r.text.includes('danger-zone') && r.text.includes('我要注销账号') && r.text.includes('确认注销账号'), '个人中心展示注销账号危险区')
  r = await victim.req('/me/delete', { method: 'POST', form: { password: 'password123', confirm: '取消' } })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT status FROM users WHERE id=?').get(victimId).status === 'active', '确认词不是「注销」时拒绝注销')
  r = await victim.req('/me/delete', { method: 'POST', form: { password: 'wrongpass123', confirm: '注销' } })
  check(r.status === 302 && r.location.includes('err=') && !!db.prepare("SELECT id FROM users WHERE email='bye@test.com'").get(), '密码错误时拒绝注销')
  r = await victim.req('/blog/first-post/like', { method: 'POST', form: { next: '/blog/first-post' } })
  check(db.prepare('SELECT COUNT(*) n FROM post_likes WHERE user_id=?').get(victimId).n === 1, '注销前点赞记录写入')
  r = await victim.req('/blog/first-post/fav', { method: 'POST', form: { next: '/blog/first-post' } })
  check(db.prepare('SELECT COUNT(*) n FROM post_favs WHERE user_id=?').get(victimId).n === 1, '注销前收藏记录写入')
  const firstPostId = db.prepare("SELECT id FROM posts WHERE slug='first-post'").get().id
  db.prepare("INSERT INTO comments (post_id, user_id, author_name, author_email, content, status, created_at) VALUES (?, ?, '待注销', 'bye@test.com', '注销前的评论', 'approved', ?)").run(firstPostId, victimId, new Date().toISOString())
  r = await victim.req('/me/delete', { method: 'POST', form: { password: 'password123', confirm: '注销' } })
  const vAfter = db.prepare('SELECT * FROM users WHERE id=?').get(victimId)
  check(r.status === 302 && r.location.startsWith('/?ok=') && victim.cookie === '', '自助注销成功并清除登录 Cookie')
  check(vAfter.status === 'deleted' && vAfter.email === `deleted-${victimId}@deleted.invalid` && vAfter.password_hash === '' && vAfter.nickname === '已注销用户' && vAfter.avatar === '' && vAfter.totp_enabled === 0 && vAfter.totp_secret === null && vAfter.invite_code.startsWith(`DEL-${victimId}-`), '注销后账号字段匿名化')
  check(db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id=?').get(victimId).n === 0 && db.prepare('SELECT COUNT(*) n FROM post_likes WHERE user_id=?').get(victimId).n === 0 && db.prepare('SELECT COUNT(*) n FROM post_favs WHERE user_id=?').get(victimId).n === 0, '注销后会话与点赞收藏记录被清理')
  const vCm = db.prepare("SELECT author_name, author_email, user_id FROM comments WHERE content='注销前的评论'").get()
  check(vCm && vCm.author_name === '已注销用户' && vCm.author_email === '' && vCm.user_id === victimId, '注销后评论作者匿名化（内容与 user_id 保留）')
  check(!!db.prepare("SELECT id FROM audit_logs WHERE action='account_delete' AND target=?").get(`user:${victimId}`), '注销写入审计日志 account_delete')
  const victim2 = client(base)
  r = await victim2.req('/login', { method: 'POST', form: { email: 'bye@test.com', password: 'password123' } })
  check(r.status === 302 && r.location.includes('err=') && !victim2.cookie.startsWith('nxz_sid='), '注销后旧邮箱无法登录')
  r = await victim2.req('/login', { method: 'POST', form: { email: `deleted-${victimId}@deleted.invalid`, password: 'password123' } })
  check(r.status === 302 && r.location.includes('err=') && !victim2.cookie.startsWith('nxz_sid='), '注销后匿名邮箱也无法登录')

  // 后台用户管理：详情 / 封禁 / 解封 / 角色 / 注销
  const badClient = client(base)
  r = await badClient.req('/register', { method: 'POST', form: { email: 'banme@test.com', password: 'password123', nickname: '捣蛋鬼' } })
  const badId = db.prepare("SELECT id FROM users WHERE email='banme@test.com'").get()?.id
  check(r.status === 302 && !!badId, '注册第二个测试账号成功')
  r = await admin.req('/admin/users')
  check(r.status === 200 && r.text.includes('banme@test.com') && r.text.includes('row-actions') && r.text.includes('已注销'), '后台用户列表展示状态徽标与操作区')
  r = await admin.req(`/admin/users/${badId}`)
  check(r.status === 200 && r.text.includes('banme@test.com') && r.text.includes('积分余额') && r.text.includes('活跃登录会话') && r.text.includes('sess-list'), '后台用户详情页展示概览、订单、流水、评论与会话')
  r = await admin.req(`/admin/users/${badId}/ban`, { method: 'POST' })
  check(r.status === 302 && r.location.includes('ok=') && db.prepare('SELECT status FROM users WHERE id=?').get(badId).status === 'banned' && db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id=?').get(badId).n === 0, '后台封禁用户并清除其会话')
  r = await badClient.req('/me')
  check(r.status === 302 && r.location.startsWith('/login'), '被封禁用户原会话立即失效')
  const badLogin = client(base)
  r = await badLogin.req('/login', { method: 'POST', form: { email: 'banme@test.com', password: 'password123' } })
  check(r.status === 302 && r.location.includes('err=banned') && !badLogin.cookie.startsWith('nxz_sid='), '被封禁用户无法登录并提示已封禁')
  r = await admin.req(`/admin/users/${badId}/unban`, { method: 'POST' })
  check(r.status === 302 && db.prepare('SELECT status FROM users WHERE id=?').get(badId).status === 'active', '后台解封用户')
  r = await badLogin.req('/login', { method: 'POST', form: { email: 'banme@test.com', password: 'password123' } })
  check(r.status === 302 && badLogin.cookie.startsWith('nxz_sid='), '解封后可重新登录')
  r = await admin.req(`/admin/users/${badId}/role`, { method: 'POST', form: { role: 'admin' } })
  check(r.status === 302 && db.prepare('SELECT role FROM users WHERE id=?').get(badId).role === 'admin', '后台可把用户设为管理员')
  r = await admin.req(`/admin/users/${badId}/ban`, { method: 'POST' })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT status FROM users WHERE id=?').get(badId).status === 'active', '管理员账号不能被直接封禁')
  r = await admin.req(`/admin/users/${badId}/role`, { method: 'POST', form: { role: 'user' } })
  check(r.status === 302 && db.prepare('SELECT role FROM users WHERE id=?').get(badId).role === 'user', '后台可取消管理员权限')
  const adminId = db.prepare("SELECT id FROM users WHERE email='admin@test.com'").get().id
  r = await admin.req(`/admin/users/${adminId}/role`, { method: 'POST', form: { role: 'user' } })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT role FROM users WHERE id=?').get(adminId).role === 'admin', '不能取消自己的管理员权限')
  r = await admin.req(`/admin/users/${adminId}/delete`, { method: 'POST' })
  check(r.status === 302 && r.location.includes('err=') && db.prepare("SELECT COALESCE(status, 'active') st FROM users WHERE id=?").get(adminId).st === 'active', '不能在后台注销自己的账号')
  r = await admin.req(`/admin/users/${badId}/delete`, { method: 'POST' })
  const bAfter = db.prepare('SELECT * FROM users WHERE id=?').get(badId)
  check(r.status === 302 && r.location.includes('ok=') && bAfter.status === 'deleted' && bAfter.email === `deleted-${badId}@deleted.invalid` && bAfter.password_hash === '' && bAfter.nickname === '已注销用户', '后台注销用户并匿名化')
  check(db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id=?').get(badId).n === 0, '后台注销后该用户会话全部清除')
  r = await admin.req(`/admin/users/${badId}/delete`, { method: 'POST' })
  check(r.status === 302 && r.location.includes('err='), '已注销账号不能重复注销')
  r = await admin.req(`/admin/users/${badId}/role`, { method: 'POST', form: { role: 'admin' } })
  check(r.status === 302 && r.location.includes('err=') && db.prepare('SELECT role FROM users WHERE id=?').get(badId).role === 'user', '已注销账号不能修改角色')
  r = await admin.req('/admin/users?status=deleted')
  check(r.status === 200 && r.text.includes('deleted-'), '后台用户列表支持按状态筛选已注销用户')

  // ===== 12p. 按订单号自动发货：邮箱自动发货 / 订单号提货 / 重发 / 退款作废 =====
  const autoSmtp = await startFakeSmtp()
  r = await admin.req('/admin/settings', {
    method: 'POST',
    form: { mail_provider: 'smtp', smtp_host: '127.0.0.1', smtp_port: String(autoSmtp.port), smtp_secure: 'plain', smtp_user: 'bot@test.com', smtp_pass: 'auth-code-123', mail_from: '逆行者AI <bot@test.com>' },
  })
  check(r.status === 302 && r.location.startsWith('/admin/settings?ok='), '为自动发货断言配置假 SMTP')
  const waitFor = async (fn, ms = 4000) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      if (fn()) return true
      await new Promise((res) => setTimeout(res, 40))
    }
    return false
  }
  const pickUser = client(base)
  const pickAnon = client(base)
  r = await pickUser.req('/register', { method: 'POST', form: { email: 'pickup@test.com', password: 'password123', nickname: '提货测试' } })
  const pickUserId = db.prepare("SELECT id FROM users WHERE email='pickup@test.com'").get()?.id
  check(r.status === 302 && !!pickUserId && pickUser.cookie.startsWith('nxz_sid='), '注册提货测试账号')
  r = await admin.req(`/admin/users/${pickUserId}/points`, { method: 'POST', form: { delta: '100', note: '提货测试积分' } })
  check(db.prepare('SELECT points FROM users WHERE id=?').get(pickUserId).points === 100, '给提货测试账号加积分')
  r = await admin.req('/admin/products/save', {
    method: 'POST',
    form: { title: '自动发货测试商品', summary: '按订单号自动发货测试', description: '测试用商品', price_points: '50', delivery_type: 'text', delivery_text: 'AUTO-DELIVER-KEY-778899', stock: '5', status: 'active' },
  })
  const pickProd = db.prepare("SELECT * FROM products WHERE title='自动发货测试商品'").get()
  check(r.status === 302 && !!pickProd && pickProd.status === 'active' && pickProd.stock === 5, '创建自动发货测试商品')
  const pickMsgBefore = autoSmtp.state.messages.length
  r = await pickUser.req(`/shop/${pickProd.slug}/buy`, { method: 'POST' })
  const pickLoc = decodeURIComponent(r.location)
  const pickOrder = db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC').get(pickUserId)
  check(r.status === 302 && r.location.startsWith('/me?ok=') && pickLoc.includes('已自动发送到 p***@test.com') && pickLoc.includes('订单提货'), '下单成功提示写明已自动发送到邮箱并提示订单号提货')
  const autoSent = await waitFor(() => db.prepare('SELECT mail_status FROM orders WHERE id=?').get(pickOrder.id)?.mail_status === 'sent')
  const pickOrderSent = db.prepare('SELECT * FROM orders WHERE id=?').get(pickOrder.id)
  const pickMail = autoSmtp.state.messages.slice(pickMsgBefore).find((m) => recipientOf(m) === 'pickup@test.com')
  const pickMailText = decodeMail(pickMail).text
  check(autoSent && pickOrderSent.mail_status === 'sent' && !!pickOrderSent.mail_sent_at && pickOrderSent.mail_attempts === 1, '邮箱自动发货：订单交付邮件自动发出并记录发送状态')
  check(
    !!pickMail && pickMailText.includes(`订单号：${pickOrder.order_no}`) && pickMailText.includes('AUTO-DELIVER-KEY-778899') && pickMailText.includes(`/pickup?order=${pickOrder.order_no}`),
    '自动发货邮件按订单号包含交付内容与免登录提货链接',
  )

  // 公开提货页（无需登录，凭订单号）
  r = await pickAnon.req('/pickup')
  check(r.status === 200 && r.text.includes('pickup-wrap') && r.text.includes('name="order_no"') && r.text.includes('action="/pickup"'), '提货页可直接打开并带订单号表单')
  r = await pickAnon.req('/pickup', { method: 'POST', form: { order_no: ` ${pickOrder.order_no.toLowerCase()} ` } })
  check(r.status === 302 && decodeURIComponent(r.location).startsWith(`/pickup?order=${pickOrder.order_no}`), '提货支持小写/空格订单号并跳转到提货结果')
  r = await pickAnon.req(`/pickup?order=${pickOrder.order_no}`)
  check(
    r.status === 200 && r.text.includes('AUTO-DELIVER-KEY-778899') && r.text.includes(pickOrder.order_no) && r.text.includes('p***@test.com') && r.text.includes('pickup-seal') && r.text.includes('已自动发送'),
    '凭订单号免登录提取交付内容并展示脱敏邮箱与邮件状态',
  )
  check(!r.text.includes('pickup@test.com') && r.text.includes(`/pickup/mail`) && r.text.includes(`/pickup?order=${pickOrder.order_no}`), '提货页不泄露完整邮箱并提供重发入口')
  r = await pickAnon.req('/pickup', { method: 'POST', form: { order_no: 'abc' } })
  check(r.status === 302 && new URL('http://x' + r.location).searchParams.get('err')?.includes('格式不正确'), '订单号格式不正确时拒绝并提示')
  const pickFailBefore = db.prepare("SELECT COUNT(*) n FROM login_attempts WHERE key LIKE 'pickupfail:%'").get().n
  r = await pickAnon.req('/pickup', { method: 'POST', form: { order_no: 'NX20260101ZZZZZZZZ' } })
  check(
    r.status === 302 && new URL('http://x' + r.location).searchParams.get('err')?.includes('没有找到这个订单号') && db.prepare("SELECT COUNT(*) n FROM login_attempts WHERE key LIKE 'pickupfail:%'").get().n === pickFailBefore + 1,
    '不存在的订单号给出统一提示并计入失败限流',
  )
  r = await pickAnon.req('/pickup?order=NX20260101ZZZZZZZZ')
  check(r.status === 200 && r.text.includes('没有找到这个订单号'), '直接访问带不存在订单号的提货链接时提示未找到')

  // 提货页重发到邮箱（限流 3 次 / 10 分钟）
  const msgBeforePickupMail = autoSmtp.state.messages.length
  r = await pickAnon.req('/pickup/mail', { method: 'POST', form: { order_no: pickOrder.order_no } })
  const pm1 = new URL('http://x' + r.location).searchParams.get('ok') || ''
  check(r.status === 302 && pm1.includes('已发送到 p***@test.com') && autoSmtp.state.messages.length === msgBeforePickupMail + 1, '提货页可把交付内容重发到下单邮箱')
  check(!!db.prepare("SELECT id FROM audit_logs WHERE action='order_pickup_mail' AND target=?").get(pickOrder.order_no), '提货页重发写入审计日志 order_pickup_mail')
  await pickAnon.req('/pickup/mail', { method: 'POST', form: { order_no: pickOrder.order_no } })
  await pickAnon.req('/pickup/mail', { method: 'POST', form: { order_no: pickOrder.order_no } })
  r = await pickAnon.req('/pickup/mail', { method: 'POST', form: { order_no: pickOrder.order_no } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('过于频繁'), '同一订单邮件重发 10 分钟内最多 3 次')

  // 个人中心订单详情：邮件状态 / 自助重发 / 提货链接
  r = await pickUser.req(`/me/orders/${pickOrder.id}`)
  check(
    r.status === 200 && r.text.includes('邮件发货') && r.text.includes('已自动发送') && r.text.includes('重新发送到邮箱') && r.text.includes('打开提货页') && r.text.includes(`/pickup?order=${pickOrder.order_no}`),
    '订单详情展示邮件发货状态、重新发送按钮与免登录提货链接',
  )
  const msgBeforeSelf = autoSmtp.state.messages.length
  r = await pickUser.req(`/me/orders/${pickOrder.id}/mail`, { method: 'POST' })
  check(r.status === 302 && decodeURIComponent(r.location).includes(`/me/orders/${pickOrder.id}?ok=`) && autoSmtp.state.messages.length === msgBeforeSelf + 1, '买家可在订单详情自助重发交付邮件')
  check(!!db.prepare("SELECT id FROM audit_logs WHERE action='order_mail_self' AND target=?").get(pickOrder.order_no), '买家自助重发写入审计日志 order_mail_self')
  r = await user.req(`/me/orders/${pickOrder.id}/mail`, { method: 'POST' })
  check(r.status === 404, '不能重发他人订单的交付邮件')
  r = await pickAnon.req(`/me/orders/${pickOrder.id}/mail`, { method: 'POST' })
  check(r.status === 302 && r.location.startsWith('/login'), '未登录不能调用订单重发接口')

  // 后台订单页：邮件状态筛选 / 提货入口 / 补发
  r = await admin.req('/admin/orders')
  check(
    r.status === 200 && r.text.includes('name="mail"') && r.text.includes('邮件：已自动发送') && r.text.includes(`/pickup?order=${pickOrder.order_no}`) && r.text.includes('提货页'),
    '后台订单列表展示邮件发货状态与提货页入口',
  )
  r = await admin.req('/admin/orders?mail=sent&q=' + encodeURIComponent(pickOrder.order_no))
  check(r.status === 200 && r.text.includes(pickOrder.order_no), '后台订单可按「邮件已发送」筛选')
  db.prepare("UPDATE orders SET mail_status='failed', mail_error='模拟发信失败' WHERE id=?").run(pickOrder.id)
  r = await admin.req('/admin/orders?mail=failed&q=' + encodeURIComponent(pickOrder.order_no))
  check(r.status === 200 && r.text.includes(pickOrder.order_no) && r.text.includes('发送失败'), '后台订单可按「邮件发送失败」筛选并显示失败原因')
  db.prepare("UPDATE orders SET mail_status='failed', mail_error='模拟发信失败', mail_attempts=0 WHERE id=?").run(pickOrder.id)
  const msgBeforeRetry = autoSmtp.state.messages.length
  r = await admin.req('/admin/system/maintenance', { method: 'POST' })
  const retrySent = autoSmtp.state.messages.slice(msgBeforeRetry).filter((m) => recipientOf(m) === 'pickup@test.com')
  check(
    r.status === 302 && decodeURIComponent(r.location).includes('重发交付邮件') && db.prepare('SELECT mail_status FROM orders WHERE id=?').get(pickOrder.id).mail_status === 'sent' && retrySent.length >= 1,
    '定时维护任务自动重试发送失败 / 未尝试的订单交付邮件',
  )
  db.prepare("UPDATE orders SET mail_status='failed', mail_error='模拟发信失败' WHERE id=?").run(pickOrder.id)
  const msgBeforeResend = autoSmtp.state.messages.length
  r = await admin.req(`/admin/orders/${pickOrder.id}/resend`, { method: 'POST', form: { back: '/admin/orders' } })
  check(
    r.status === 302 && decodeURIComponent(r.location).includes('ok=') && db.prepare('SELECT mail_status FROM orders WHERE id=?').get(pickOrder.id).mail_status === 'sent' && autoSmtp.state.messages.length === msgBeforeResend + 1,
    '后台补发邮件成功后订单邮件状态更新为已发送',
  )
  r = await admin.req('/admin/orders/export.csv?q=' + encodeURIComponent(pickOrder.order_no))
  check(r.status === 200 && r.text.includes('邮件状态') && r.text.includes('邮件发送时间') && r.text.includes('sent'), '订单 CSV 导出包含邮件状态与发送时间')

  // 退款后：提货作废、不能重发、补发被拒绝
  r = await admin.req(`/admin/orders/${pickOrder.id}/refund`, { method: 'POST', form: { note: '提货测试退款', back: '/admin/orders' } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('ok=') && db.prepare('SELECT status FROM orders WHERE id=?').get(pickOrder.id).status === 'refunded', '后台退款提货测试订单')
  r = await pickAnon.req(`/pickup?order=${pickOrder.order_no}`)
  check(r.status === 200 && r.text.includes('已退款') && r.text.includes('交付内容已作废') && !r.text.includes('AUTO-DELIVER-KEY-778899'), '已退款订单在提货页显示作废提示且不展示交付内容')
  r = await pickAnon.req('/pickup/mail', { method: 'POST', form: { order_no: pickOrder.order_no } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('已退款'), '已退款订单不能从提货页重发邮件')
  r = await pickUser.req(`/me/orders/${pickOrder.id}/mail`, { method: 'POST' })
  check(r.status === 302 && decodeURIComponent(r.location).includes('已退款'), '已退款订单不能从订单详情重发邮件')
  r = await admin.req(`/admin/orders/${pickOrder.id}/resend`, { method: 'POST', form: { back: '/admin/orders' } })
  check(r.status === 302 && decodeURIComponent(r.location).includes('已退款') && decodeURIComponent(r.location).includes('不能再补发'), '后台不能给已退款订单补发交付邮件')

  // ---- 清理：恢复未配置邮件服务并关闭假 SMTP ----
  r = await admin.req('/admin/settings', {
    method: 'POST',
    form: { mail_provider: 'resend', smtp_host: '', smtp_port: '465', smtp_secure: 'tls', smtp_user: '', smtp_pass: '', smtp_pass_clear: '1', mail_from: '' },
  })
  check(r.status === 302 && kv('smtp_host') === '', '清理自动发货测试用 SMTP 配置')
  await autoSmtp.close()

  // 13. Logout
  r = await user.req('/logout', { method: 'POST' })
  check(r.status === 302 && user.cookie === '', '退出登录清除 Cookie')
} catch (e) {
  console.error('TEST CRASH', e)
  failed++
} finally {
  await s.close()
}
const fails = results.filter((x) => !x.ok)
console.log(`\n${results.length - fails.length}/${results.length} passed`)
if (fails.length) { console.log('FAILED:', fails.map((f) => f.msg)); process.exitCode = 1 }
