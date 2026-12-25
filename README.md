# nxz-blog-shop

逆行者AI 的「博客 + 积分商城」一体化系统。一个 Cloudflare Worker + 一个 D1 数据库，不需要服务器；不接第三方支付，采用**兑换码换积分、积分兑换商品**的模式：站长在后台生成兑换码批次，导出 CSV 到闲鱼等渠道售卖，买家注册后到个人中心兑换积分，再用积分兑换商品（卡密自动发货 / 固定内容）。

内置 **MCP（Model Context Protocol）** 服务端，AI 客户端可以通过 MCP 直接发博客、上架商品、导入卡密、生成兑换码。

- 线上地址：https://shop.piaoliu.ccwu.cc （备用 https://nxz-blog-shop.talunte.workers.dev ）
- 初始管理员通过 `/setup`（校验 `SETUP_KEY`）创建；登录入口 `/login`

## 功能

**博客**
- 文章发布 / 草稿、Markdown 正文（GFM 表格、代码块）、封面图、标签筛选、摘要、阅读数
- 文章分类：后台「分类」管理（增删改、排序、文章数统计），发文可归类；前台博客页分类筛选条与文章分类标签，支持分类 + 标签组合筛选
- 文章置顶、后台按状态/分类筛选 + 标题/slug/标签/分类名搜索、列表页一键发布/转草稿/置顶与置顶勾选
- 首页：重构版落地页（票根视觉 + 三步流程 + 分类入口 + 头条文章 + 积分好物 + 联系方式）
- 文章详情：上一篇 / 下一篇、同分类或同标签的「相关阅读」、阅读进度条
- 全站搜索 `/search`（同时搜文章标题/摘要/正文/标签/分类与商品）、RSS `/rss.xml`、Sitemap `/sitemap.xml`
- 404 页（带站内搜索框与快捷入口）、返回顶部按钮
- 标签云 `/tags`、标签页 `/tag/:tag`、分类页 `/category/:slug`；博客列表分页
- 文章列表两种版面（后台「站点设置 → 主题外观 → 文章列表版面」可选，保存即生效）：`A · 对齐三列`（首篇横排主卡 + 三列等高卡片，每行排满不留孤卡）与 `C · 头条大图`（通栏头条 + 两列大卡）；分类页、标签页同样生效，≤900px 自动单列
- 文章目录（TOC）：桌面端固定右侧跟随（随滚动高亮当前章节、可点锚点跳转），窄屏折叠为「本文目录」；代码块高亮与一键复制、正文图片点击放大（Esc / 遮罩关闭）
- 定时发布（北京时间）、文章修订版本（保留最近 20 版，可一键恢复）、草稿预览链接（`?preview=<token>` 带 noindex）
- 文章评论：默认待审核或自动通过（站点设置可调），蜜罐防机器人 + IP 限流 + Turnstile（可选），后台批量审核/删除
- 文章互动：点赞 / 收藏（登录后可用，个人中心有「我的收藏」）、评论支持一层回复（后台也可用管理员身份回复）；评论通过审核、以及被回复时自动邮件通知（需配置邮件服务）
- 文章归档页 `/archive`（按月分组，显示每日篇数）
- JSON-LD 结构化数据（Article + BreadcrumbList）、RSS（全文输出）、sitemap、robots.txt 由 Worker 动态输出
- 合规页 `/about` `/shipping` `/privacy` `/terms`（文案在后台设置里改）

**积分商城**
- 商品管理（积分定价、封面、详情、排序、一键上下架、按在售/售罄/下架筛选与搜索）
- 卡密库存页：可用/已售/停用统计、批量导入、导出全部卡密 CSV
- 图片上传：后台发文/商品页可上传封面图、编辑器一键插入 Markdown 图片，文件存 Cloudflare R2，通过 `/img/...` 访问（长缓存）；也兼容直接填写外部图片 URL
- 图片库（后台「图片」）：按月筛选、分页、缩略图网格、总张数与总占用、多选/拖拽批量上传（逐张进度）、复制链接、删除；删除后原图 URL 立即失效
- 两种交付：`card` 卡密自动发货（批量导入、自动去重、库存自动计算）、`text` 固定内容
- **按订单号自动发货**：下单成功后自动把订单号 + 交付内容 + 免登录提货链接发到买家邮箱（订单上记录 `mail_status`（已发送 / 发送失败 / 未发送）与发送时间；未配邮件服务时记为未发送）；定时任务每小时重试最近 3 天内失败 / 未尝试的交付邮件（每单最多 3 次），后台订单页可看到每单的邮件状态、按邮件状态筛选、一键补发或打开提货页
- **订单提货页 `/pickup`**：无需登录，输入订单号（`NX` + 8 位日期 + 8 位字符，忽略大小写与空格）即可提取交付内容并复制；页面展示脱敏邮箱与邮件状态，可把交付内容重发到下单邮箱（同一订单 10 分钟最多 3 次）；已退款订单显示作废提示且不展示内容；订单号格式错误 / 不存在统一提示并限流；也可直接访问 `/pickup?order=订单号` 作为提货链接
- 个人中心「我的订单」与订单详情：展示邮件发货状态，提供「重新发送到邮箱」（本人限频 5 次 / 10 分钟）与「打开提货页（免登录）」入口；页脚、商城页、发货说明页均有提货入口
- 原子扣积分 + 原子分配卡密，并发安全；积分不足 / 售罄自动回退不扣分
- 卡密售出后不可删除；库存不足时退款（积分原路退回）
- 商城前台：关键词搜索、分类筛选、积分区间、只看我能兑的、排序（默认 / 积分从低到高 / 从高到低 / 最早上架）、分页；商品详情页带面包屑、库存紧张提示、分享复制链接、相关商品与 JSON-LD

**兑换码 / 积分**
- 后台按批次生成兑换码（`NZ-XXXX-XXXX-XXXX`，去混淆字符集），可设有效期
- 一键导出 CSV（带 BOM，Excel 直接打开）、停用单个 / 整批
- 用户个人中心输入兑换码即时到账，重复使用 / 过期 / 停用均拒绝
- 完整积分流水（兑换码、兑换商品、管理员调整），个人中心可导出 CSV
- 每日签到（连续天数统计）、邀请注册（双方得积分，个人中心有邀请链接）
- 优惠券：后台创建（满减积分 / 指定商品、限总量、有效期），下单页预检并立减，每人限用一次
- 到货提醒：售罄商品可留邮箱订阅，补货后由定时任务发送提醒邮件（后台配置邮件服务后生效）
- 订单退款（返还积分并记录流水）、后台补发内容（已退款订单不再补发）、订单筛选（含按邮件发货状态）与 CSV 导出（含邮件状态 / 发送时间）

**账户与后台**
- 邮箱 + 密码注册登录（PBKDF2-SHA256 10 万次、会话 Cookie HttpOnly/SameSite=Lax、登录失败限流）
- 两步验证（TOTP，兼容常见验证器）+ 8 个一次性恢复码；邮箱验证码（6 位数字，仅存 SHA-256 哈希，默认 10 分钟有效、最多尝试 5 次）：可在后台开启「注册时验证邮箱」「登录时邮箱二步验证（已开 TOTP 的账号仍走身份验证器）」；找回密码支持「邮箱验证码」或「一次性重置链接（30 分钟）」两种方式（未配置邮件服务时提示联系站长），管理员也可在「用户」里生成一次性重置链接（60 分钟）传给用户
- 退出所有设备、修改密码（需验证当前密码）、批量操作限流；弱密码校验（长度 / 纯数字 / 全重复 / 常见弱口令）
- 个人中心：资料与头像、修改邮箱（需当前密码）、登录设备列表（可逐个退出）、优惠券（可用 / 已使用 / 已过期）、我的收藏、订单详情页、注销账号（需当前密码并输入「注销」确认；邮箱 / 昵称 / 头像 / 密码 / 2FA / 会话 / 令牌 / 点赞收藏全部清除，评论作者改「已注销用户」，订单与积分流水保留；唯一管理员不能自助注销）
- 首个注册用户自动成为管理员，或用 `SETUP_KEY` 在 `/setup` 初始化
- 后台：概览统计、文章（含定时/修订/预览）、分类、商品、图片（alt/尺寸元数据）、卡密、兑换码、订单（状态 / 关键词筛选、部分退款）、用户管理（搜索 / 状态筛选 / 分页、详情页含订单流水评论会话、封禁与解封、设为 / 取消管理员、注销、手动调积分、生成重置链接）、评论审核与回复、优惠券、MCP 密钥（读写 scope / 调用日志）、审计日志、站点设置、数据与运维（手动备份/维护任务/孤儿图清理/数据导出）
- 站点设置（分组表单，保存即生效）：基础信息与 Logo 字标、首页/商城文案、顶部公告、主题外观（含界面皮肤与文章列表版面）、邮件服务、邮箱验证码、互动与积分（邀请奖励每日上限）、全站开关（维护模式 / 暂停注册 / 暂停商城）、页脚与 SEO（含默认社交分享图）
- 邮件服务（后台「站点设置 → 邮件服务」）：发信方式可选 **Resend（API Key）** 或 **SMTP（QQ / 163 / 企业邮箱等，465 SSL/TLS 或 587 STARTTLS，授权码登录，内置原生 SMTP 客户端：AUTH PLAIN/LOGIN、UTF-8 主题正文、超时与 1 次网络重试；Cloudflare Workers 出站 25 端口不可用）**，另填发件人、管理员通知邮箱、通知 Webhook 即可发信（验证码 / 找回密码 / 订单补发 / 到货提醒 / 新订单与低库存提醒）；带「发送测试邮件」按钮即时校验并原样回显失败原因（如 SMTP 535 授权码错误）；Key 与授权码保存后不回显、留空保持原值、可勾选清除；全部留空时回退到 Worker 环境变量 `RESEND_API_KEY` / `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` / `MAIL_FROM` / `NOTIFY_EMAIL` / `NOTIFY_WEBHOOK`；「数据与运维」页展示发信方式、发件人、SMTP 主机端口与账号（不泄露 Key / 授权码，Webhook 密钥脱敏）
- 主题外观：默认主题（浅色 / 深色 / 跟随系统）、5 套强调色、界面皮肤（`paper` 纸上终端 / `mist` 雾蓝手帖 / `sage` 沙绿工作室 / `lilac` 淡紫小铺，整站生效，保存即切换）、标准/宽屏布局、文章列表版面（A 对齐三列 / C 头条大图）；访客可在导航栏一键切换深浅色
- SEO：canonical、Open Graph / Twitter Card、description/keywords 元信息、RSS、sitemap、`/manifest.json`、apple-touch-icon；文章改 slug 后旧地址自动 301 跳到新地址
- 全站开关：维护模式（仅放行管理员 / 后台 / 登录 / MCP / 静态资源）、暂停注册、暂停商城（隐藏入口并停止兑换）
- 视觉与可访问性：自托管字体（Bricolage Grotesque / JetBrains Mono，`public/fonts`，无外部字体请求）、暗色主题、响应式（手机导航横向滚动）、跳转到正文链接、`prefers-reduced-motion` 降级

**MCP 服务端**
- 端点：`POST /mcp`（Streamable HTTP / JSON-RPC 2.0），鉴权 `Authorization: Bearer <密钥>`
- 密钥在后台「MCP 密钥」生成（只显示一次，存 SHA-256 哈希，可吊销），可设 `read` / `write` 权限范围；每次调用写入调用日志（工具名、成败、耗时）
- `create_post` / `update_post` 支持 `scheduled` + `publish_at` 定时发布、自动生成预览令牌与修订版本；商品支持 `category` 与 `limit_per_user`

| 工具 | 作用 |
| --- | --- |
| `get_stats` | 站点统计 |
| `list_posts` / `get_post` | 查文章（可按分类筛选，返回分类名） |
| `create_post` / `update_post` / `delete_post` | 发博客、改文章、删文章（`category` 传分类名或 slug，不存在自动创建） |
| `list_categories` / `create_category` | 查看/新建文章分类 |
| `list_products` / `get_product` | 查商品 |
| `create_product` / `update_product` | 上架/修改商品 |
| `add_product_cards` | 给卡密商品批量导入卡密 |
| `list_orders` | 查看订单 |
| `list_redeem_batches` / `generate_redeem_codes` | 查看/生成兑换码批次 |

MCP 客户端配置示例（Cursor / Claude 等支持远程 HTTP MCP 的客户端）：

```json
{
  "mcpServers": {
    "nxz-blog-shop": {
      "url": "https://shop.piaoliu.ccwu.cc/mcp",
      "headers": { "Authorization": "Bearer nxz_xxxxxxxxxxxxxxxx" }
    }
  }
}
```

## 技术栈

- [Hono](https://hono.dev) + TypeScript + Hono JSX（SSR）
- Cloudflare Workers（静态资源 + API 同一个 Worker）+ D1（SQLite）+ R2（图片）
- `marked` 渲染 Markdown
- 无前端构建步骤，CSS/JS/字体在 `public/` 下直接由 Workers Assets 托管
- Cron Trigger（每小时）：定时发布文章、清理过期会话/令牌/验证码/日志、每日备份数据库与内容到 R2、孤儿图清理、优惠券临期提醒、到货提醒邮件、重试发送失败 / 未发送的订单交付邮件（最近 3 天、每单最多 3 次）

## 目录结构

```
src/
  index.tsx          入口：会话中间件、/setup、404、错误处理
  lib/
    core.ts          类型、默认站点配置、工具函数
    auth.ts          PBKDF2 密码哈希、会话、登录限流、Origin 校验
    layout.tsx       公共布局（头部/公告/页脚）
    markdown.ts      Markdown 渲染
    shop.ts          兑换码核销、积分兑换（原子操作）、库存同步
    ops.ts           审计日志、限流、一次性令牌、邮箱验证码、缓存版本、图片尺寸解析、邮件
    smtp.ts          原生 SMTP 客户端（cloudflare:sockets：465 TLS / 587 STARTTLS / AUTH PLAIN·LOGIN，Node 预览走 scripts/sockets-node.mjs）
    totp.ts          TOTP 两步验证、恢复码
    highlight.ts     代码块语法高亮
  routes/
    pages.tsx        前台：首页、博客、商城、登录注册、个人中心
    admin.tsx        管理后台
    mcp.ts           MCP JSON-RPC 端点与工具实现
migrations/0001~0007      初始表结构、置顶/主题、文章分类、优化扩展（评论/优惠券/签到/版本/令牌/审计等）、邮箱验证码、用户状态/评论回复/积分统计等全面补齐、订单交付邮件状态（mail_status/mail_sent_at/mail_error/mail_attempts）
.github/workflows/ci.yml   CI：类型检查 + 端到端测试，main 分支自动部署（需配置 CF Secrets）
public/                    样式、脚本、图标、自托管字体（fonts/）、指纹资源（assets/）
scripts/
  node-server.mjs    本地 Node 预览（模拟 D1 / R2 / Workers Assets：_headers 缓存头 + br/gzip 压缩）
  stamp-assets.mjs   给 style.css / app.js 生成带内容哈希的副本到 public/assets/ 并写入 src/lib/asset-version.ts
  test-flow.mjs      端到端流程测试（447 项断言，含本地假 SMTP 服务器）
  publish/           本地发布工具：封面渲染自检 + WebP 压缩 + 上传 R2 + MCP 发布 + 吊销密钥 + 线上验收（见 scripts/publish/README.md）
```

## 本地运行

```bash
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local    # 本地 D1 建表
npm run dev                 # http://127.0.0.1:8787
```

## 静态资源与缓存

- `public/style.css` / `public/app.js` 是源文件；`npm run stamp` 会把它们复制成 `public/assets/style.<hash>.css`、`app.<hash>.js` 并生成 `src/lib/asset-version.ts`，页面只引用带指纹的地址（`/assets/*` 为 `immutable` 一年强缓存）。
- **改了样式或脚本后、部署前请运行 `npm run stamp`**（`npm run deploy` 与 CI 已自动执行）；匿名页面的边缘缓存 key 带上了资源版本，重新构建后旧 HTML 缓存自动失效。
- 样式/脚本在本地 Node 预览与线上都会按 `Accept-Encoding` 返回 br/gzip；等宽字体 JetBrains Mono 只用于 `code / pre / 代码块` 等元素，正文页面不会额外下载。

如果本机 `workerd` 无法启动（部分 Windows 环境会栈溢出崩溃），可以用 Node 预览：

```bash
npm run preview:node        # http://127.0.0.1:8787
npm test                    # 端到端测试
```

本地 `.dev.vars` 示例：

```
SETUP_KEY=换成你自己的随机串
SITE_URL=http://127.0.0.1:8787
```

## 部署到 Cloudflare

```bash
# 1. 登录
npx wrangler login

# 2. 创建 D1 数据库，把返回的 database_id 填进 wrangler.jsonc
npx wrangler d1 create nxz-blog-shop

# 3. 执行线上迁移
npx wrangler d1 migrations apply nxz-blog-shop --remote

# 4. 设置初始化密钥（/setup 页面用它创建管理员）
npx wrangler secret put SETUP_KEY

# 5. R2 图片上传：需先在 Cloudflare 控制台 Storage & Databases → R2 开通 R2
npx wrangler r2 bucket create nxz-blog-shop-images
# wrangler.jsonc 已内置 r2_buckets 绑定（绑定名 IMAGES，桶 nxz-blog-shop-images）

# 6. 部署
npx wrangler deploy
```

> 线上已启用 R2（`nxz-blog-shop-images`）；本地 `npm test` 用内存 R2 stub 跑同一份上传/读取逻辑。若某环境未绑定 R2，系统照常运行，只是上传会提示未启用，封面仍可填写外部图片链接。
> 上传限制：JPG / PNG / WebP / GIF / AVIF，单张 ≤ 5MB，存储键为 `img/YYYY/MM/<随机>.<扩展名>`。

随后打开 `https://<worker地址>/setup` 输入 `SETUP_KEY` 创建管理员 → 登录 → 后台配置站点设置、上架商品、导入卡密、生成兑换码。

绑定自定义域名（如 `shop.nxz.cc`）：

- 域名 DNS 在 Cloudflare：直接给 Worker 添加 Custom Domain `shop.nxz.cc`；
- 或 `wrangler.jsonc` 里加 `routes: [{ "pattern": "shop.nxz.cc", "custom_domain": true }]` 后重新 deploy。

## 使用流程

1. 站长后台「商品」建商品（卡密类）→「卡密」页批量导入卡密
2. 后台「兑换码」生成批次 → 导出 CSV
3. 到闲鱼等渠道售卖兑换码
4. 买家在首页注册登录 → 个人中心输入兑换码换积分
5. 买家在积分商城用积分兑换商品 → 卡密/内容立即出现在「我的订单」，同时自动发送到注册邮箱；买家也可凭订单号在「订单提货」页（`/pickup`）免登录提取或重发到邮箱
6. 需要 AI 自动化时：后台「MCP 密钥」生成密钥 → 配到 MCP 客户端

## 安全说明

- 密码仅存 PBKDF2 哈希；会话 token 只存 SHA-256 哈希
- 所有状态变更 POST 均校验 `Origin`（非浏览器客户端无 Origin 头时放行）
- 后台接口强制管理员角色；MCP 密钥只展示一次、只存哈希、可吊销
- 兑换码核销、积分扣减、卡密分配均用条件 UPDATE 保证原子性，库存不为负
- D1 查询全部参数化绑定
- 2FA（TOTP + 恢复码）、一次性令牌（重置密码/2FA 均只存哈希、限时、用后作废）
- CSP：脚本仅允许带 nonce 的内联脚本，样式仅 `'self'`（无 `unsafe-inline`）
- 审计日志记录管理员关键操作（登录、改密、退款、优惠券、配置变更等）
- 每日自动备份数据库（不含密码哈希与 2FA 密钥）与内容到 R2

## License

MIT
