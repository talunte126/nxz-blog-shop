# 发布流水线（`scripts/publish/`）

把「写文章 / 上商品」的标准动作串成一条命令：

```
Markdown + 封面 HTML
  → 渲染 PNG（几何自检：溢出 / 裁切 / 出框 / 字体 / 图片）并导出轻量 WebP
  → 上传 R2（优先 WebP：/img/YYYY/MM/xxx.webp，PNG 仅留作本地母版）
  → 临时 MCP 密钥发布（create_post / update_post / create_product / update_product）
  → 吊销临时密钥并验证 401
  → 线上验收（200 / h1 / JSON-LD / 封面 / 列表收录）
```

纯本地工具，不参与站点构建与部署。仅依赖 Python 标准库 + Node（渲染用 Playwright 驱动本机 Chrome）。
WebP 压缩依赖 `sharp`（可选）：装了就自动把封面/正文图转成缩宽 WebP（默认封面最宽 1600、正文图 1400，质量 82），没装则回退上传原 PNG，流水线不会失败。

## 文件

| 文件 | 作用 |
| --- | --- |
| `publish.py` | CLI 主程序：`init / cover / upload / run / verify / call / revoke` |
| `render.mjs` | 通用 HTML→PNG 渲染 + 几何自检（Playwright + 本机 Chrome，自动探测路径）；默认顺带导出 `.webp`（`--no-webp` 关闭） |
| `to-webp.mjs` | 任意位图转 WebP（缩宽 + 去元数据 + 质量 82），供 `publish.py` 与批量迁移复用 |
| `templates/cover_base.html` | 封面骨架（站点同款「纸上终端 · 凭证美学」，`init` 时自动填文案并修正字体相对路径） |

## 快速开始

```bash
# 1. 生成工作目录（manifest + 正文 + 封面骨架）
python scripts/publish/publish.py init my-article --title "文章标题"

# 2. 编辑 tmp/publish/my-article/ 下的 publish.json / content.md / cover.html
# 3. 一条命令发布（渲染 → 上传 → 发布 → 吊销 → 验收）
python scripts/publish/publish.py run tmp/publish/my-article/publish.json
```

商品同理：`init my-product --type product --title "商品名"`，封面默认按 1200×900（列表 16:9 卡片会居中裁切，主体放在居中 16:9 带内）。

## 子命令

```bash
python scripts/publish/publish.py init <slug> [--type post|product] [--title ...] [--width 1200] [--height 675/900] [--dir tmp/publish/<slug>] [--force]
python scripts/publish/publish.py cover <cover.html> <out.png> [--width 1200] [--height 675] [--scale 2] [--require-fonts Bricolage,JBMono] [--bleed "<selector>"]
python scripts/publish/publish.py upload <file.png>
python scripts/publish/publish.py run <publish.json> [--no-render] [--no-verify] [--keep-key] [--json-out result.json]
python scripts/publish/publish.py verify <slug> [--type post|product] [--cover /img/...] [--json]
python scripts/publish/publish.py call <tool> '<json|@file.json>'
python scripts/publish/publish.py revoke <key_id>
```

- `run` 失败（渲染自检不过 / 发布报错）时仍会吊销本次创建的临时密钥；`--keep-key` 可保留调试。
- `call` 适合零散操作，例如删测试文章：`publish.py call delete_post '{"id": 5}'`。
- 草稿 / 隐藏内容（status 非 `published`/`active`）会跳过公开验收，这是预期行为。
- Git Bash 里命令行参数中的 `/img/...` 会被转成 `C:/Program Files/Git/img/...`，`verify --cover` 已做容错；其他场景可加 `MSYS_NO_PATHCONV=1`。

## manifest 字段

所有路径相对于 manifest 所在目录（也可写绝对路径）。

### `"type": "post"`

| 字段 | 说明 |
| --- | --- |
| `slug` / `title` | 必填；slug 决定线上地址 `/blog/<slug>` |
| `excerpt` / `tags` / `category` / `status` | 摘要、标签数组、分类名（不存在会自动创建）、`published`/`draft`/`scheduled` |
| `publish_at` | `status=scheduled` 时必填（ISO 8601 或 `YYYY-MM-DD HH:mm`，北京时间） |
| `content_file` 或 `content` | Markdown 正文文件 / 直接内联 |
| `cover_html` + `cover_png` | 给 HTML 就渲染后上传；只给 `cover_png` 就直接上传（有 `sharp` 时自动转 WebP 再上传）；都不给则无封面 |
| `cover_size` / `cover_scale` | 设计稿尺寸（默认 `[1200, 675]`）/ 输出倍率（默认 2 → 2400×1350） |
| `cover` | 直接用现成 URL，跳过上传 |
| `require_fonts` | 必须加载成功的字体族，如 `["Bricolage", "JBMono"]` |
| `pid` | 传了就走 `update_post`（改已有文章），否则 `create_post` |
| `key_name` | 临时密钥名（默认 `mcp-<slug>-temp`） |

### `"type": "product"`

| 字段 | 说明 |
| --- | --- |
| `slug` / `title` / `price_points` | 必填；线上地址 `/shop/<slug>` |
| `summary` / `category` / `status` / `sort` / `limit_per_user` | 卖点、分类、`active`/`hidden`、排序、每人限兑（0 不限） |
| `description_file` 或 `description` | Markdown 详情 |
| `delivery_type` | `text`（固定交付文本）或 `card`（卡密自动发货） |
| `delivery_text_file` 或 `delivery_text` | `text` 类型的交付内容 |
| `stock` | `text` 类型库存，`-1` 不限 |
| `images` | 正文配图数组：`[{"file": "img-02.png", "placeholder": "__IMG2__"}]`，占位符替换为上传后文件名（配合 `/img/2026/12/__IMG2__` 使用） |
| `cover_html` / `cover_png` / `cover_size` / `cover` | 同文章；默认尺寸 `[1200, 900]` |
| `pid` | 传了走 `update_product` |
| `key_name` | 临时密钥名 |

可参考 `init` 生成的 `publish.json`，字段一目了然。

## 封面骨架

`init` 会把 `templates/cover_base.html` 复制成 `cover.html` 并替换：

- `{{FONT_DIR}}` → 到 `public/fonts` 的相对路径（自动算好，别改）
- 文案占位符：`MAST_TITLE` `VOL_DATE` `KICKER` `TITLE_HTML` `SUB` `LEDE` `CHIPS` `PROOF` `CARD_TITLE` `CARD_LABEL` `LIST_ITEMS` `NOTE` `STAMP_BIG` `STAMP_SMALL` `FOOT_LEFT` `FOOT_RIGHT`

生成后所有占位符都已替换成示例文案，直接改文字即可；要换布局就改内联 `<style>`，或照 `tmp/cover_deploy.html`、`tmp/sell_01_cover.html` 那几份成稿写。

## 渲染自检规则（`render.mjs`，任一不满足退出码 1）

- 页面不能被滚动撑大（`scrollWidth/Height` 不得超出视口）
- 任何可见元素不得越出视口（可用 `--bleed "<selector>"` 放行装饰元素，默认 `[data-bleed], .bleed`）
- 声明 `overflow: hidden/clip` 的元素文字不得被裁切（`--ellipsis` 可放行省略号截断，默认 `[data-ellipsis]`）
- 所有 `<img>` 必须加载成功
- `--require-fonts` 列出的字体必须 `loaded`，任何字体 `error` 都失败

stdout 最后一行是 JSON 结果，`publish.py` 会解析它并决定是否继续；单独跑：

```bash
node scripts/publish/render.mjs cover.html cover.png --width 1200 --height 675 --require-fonts Bricolage,JBMono
```

Playwright / Chrome 探测顺序：`PLAYWRIGHT_PATH`、`require('playwright')`、npm `_npx` 缓存；Chrome 用 `CHROME_PATH` 或常见安装路径，找不到则用 Playwright 自带 chromium。

## 凭据与站点

- 管理员账号：`E:/wordbuddy/.secrets/blog-shop.env`（`ADMIN_EMAIL` / `ADMIN_PASSWORD`），也可用 `NXZ_ENV_FILE` 指定，其次读仓库 `.dev.vars`
- 站点：`NXZ_SITE`，默认 `https://shop.piaoliu.ccwu.cc`
- 走系统 `HTTPS_PROXY`（如设置）
- 临时密钥写到 `tmp/.mcp_key`，吊销后改名为 `.mcp_key.revoked`；每次 `run` 结束都会用旧 key 调一次 `/mcp` 确认返回 401

## 清理与注意

- `tmp/` 下的工作目录、渲染产物不入 Git；`scripts/publish/` 可正常随仓库提交。
- 删测试文章：`publish.py call delete_post '{"id": <id>}'`。
- 删测试商品（MCP 无删除工具）：`npx wrangler d1 execute nxz-blog-shop --remote --command "DELETE FROM products WHERE id=<id>"`；测试上传的图在后台「图片管理」删，或 `POST /admin/images/delete`（表单 `key=img/2026/12/xxx.png`）。
