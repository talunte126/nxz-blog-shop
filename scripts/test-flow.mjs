// End-to-end flow test against the Node preview server (same Worker source).
// Run: node scripts/test-flow.mjs
import { readFileSync } from 'node:fs'
import { startServer } from './node-server.mjs'

const results = []
function check(cond, msg) {
  results.push({ ok: !!cond, msg })
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + msg)
}

function client(base) {
  let cookie = ''
  return {
    get cookie() { return cookie },
    async req(path, { method = 'GET', form, json, body: rawBody, headers = {}, bearer } = {}) {
      const h = { ...headers }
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
        if (first.startsWith('nxz_sid=')) cookie = first.endsWith('=') ? '' : first
      }
      const text = await res.text()
      return { status: res.status, location: res.headers.get('location') || '', text, headers: res.headers }
    },
  }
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
  check(r.status === 302 && r.location === '/' && admin.cookie.startsWith('nxz_sid='), '管理员登录成功并拿到会话 Cookie')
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
  check(r.status === 302 && user.cookie.startsWith('nxz_sid='), '注册普通用户成功')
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
  r = await admin.req('/admin/settings')
  check(r.status === 200 && r.text.includes('主题外观') && r.text.includes('默认主题模式') && r.text.includes('强调色'), '站点设置页包含分组与主题选项')
  r = await admin.req('/admin/settings', { method: 'POST', form: { theme_mode: 'hacker', accent_preset: 'blue' } })
  check(db.prepare("SELECT value FROM settings WHERE key='theme_mode'").get().value === 'dark', '非法主题值被忽略（不覆盖原值）')
  await admin.req('/admin/settings', { method: 'POST', form: { theme_mode: 'light', accent_preset: 'orange', layout_width: 'standard', logo_mark: '逆', hero_badge: '逆行者AI · 博客 + 积分商城', site_url: '' } })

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
