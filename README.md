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

**积分商城**
- 商品管理（积分定价、封面、详情、排序、一键上下架、按在售/售罄/下架筛选与搜索）
- 卡密库存页：可用/已售/停用统计、批量导入、导出全部卡密 CSV
- 图片上传：后台发文/商品页可上传封面图、编辑器一键插入 Markdown 图片，文件存 Cloudflare R2，通过 `/img/...` 访问（长缓存）；也兼容直接填写外部图片 URL
- 图片库（后台「图片」）：按月筛选、分页、缩略图网格、总张数与总占用、多选/拖拽批量上传（逐张进度）、复制链接、删除；删除后原图 URL 立即失效
- 两种交付：`card` 卡密自动发货（批量导入、自动去重、库存自动计算）、`text` 固定内容
- 原子扣积分 + 原子分配卡密，并发安全；积分不足 / 售罄自动回退不扣分
- 卡密售出后不可删除；库存不足时退款（积分原路退回）

**兑换码 / 积分**
- 后台按批次生成兑换码（`NZ-XXXX-XXXX-XXXX`，去混淆字符集），可设有效期
- 一键导出 CSV（带 BOM，Excel 直接打开）、停用单个 / 整批
- 用户个人中心输入兑换码即时到账，重复使用 / 过期 / 停用均拒绝
- 完整积分流水（兑换码、兑换商品、管理员调整）

**账户与后台**
- 邮箱 + 密码注册登录（PBKDF2-SHA256 10 万次、会话 Cookie HttpOnly/SameSite=Lax、登录失败限流）
- 首个注册用户自动成为管理员，或用 `SETUP_KEY` 在 `/setup` 初始化
- 后台：概览统计、文章、分类、商品、图片、卡密、兑换码、订单、用户（手动调积分）、站点设置、MCP 密钥
- 站点设置（分组表单，保存即生效）：基础信息与 Logo 字标、首页/商城文案、顶部公告、页脚与 SEO
- 主题外观：默认主题（浅色 / 深色 / 跟随系统）、5 套强调色、标准/宽屏布局；访客可在导航栏一键切换深浅色
- SEO：canonical、Open Graph / Twitter Card、description/keywords 元信息、RSS、sitemap
- 视觉与可访问性：自托管字体（Bricolage Grotesque / JetBrains Mono，`public/fonts`，无外部字体请求）、暗色主题、响应式（手机导航横向滚动）、跳转到正文链接、`prefers-reduced-motion` 降级

**MCP 服务端**
- 端点：`POST /mcp`（Streamable HTTP / JSON-RPC 2.0），鉴权 `Authorization: Bearer <密钥>`
- 密钥在后台「MCP 密钥」生成（只显示一次，存 SHA-256 哈希，可吊销）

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
  routes/
    pages.tsx        前台：首页、博客、商城、登录注册、个人中心
    admin.tsx        管理后台
    mcp.ts           MCP JSON-RPC 端点与工具实现
migrations/0001_init.sql   初始表结构（后续 0002 置顶/主题、0003 文章分类）
public/                    样式、脚本、图标、自托管字体（fonts/）
scripts/
  node-server.mjs    本地 Node 预览（模拟 D1 / R2 / Workers Assets，绕开 workerd 的兼容方案）
  test-flow.mjs      端到端流程测试（140 项断言）
```

## 本地运行

```bash
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local    # 本地 D1 建表
npm run dev                 # http://127.0.0.1:8787
```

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
5. 买家在积分商城用积分兑换商品 → 卡密/内容立即出现在「我的订单」
6. 需要 AI 自动化时：后台「MCP 密钥」生成密钥 → 配到 MCP 客户端

## 安全说明

- 密码仅存 PBKDF2 哈希；会话 token 只存 SHA-256 哈希
- 所有状态变更 POST 均校验 `Origin`（非浏览器客户端无 Origin 头时放行）
- 后台接口强制管理员角色；MCP 密钥只展示一次、只存哈希、可吊销
- 兑换码核销、积分扣减、卡密分配均用条件 UPDATE 保证原子性，库存不为负
- D1 查询全部参数化绑定

## License

MIT
