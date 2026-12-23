// 把 public/style.css 与 public/app.js 复制成带内容哈希的文件名，并生成 src/lib/asset-version.ts。
// 用法：node scripts/stamp-assets.mjs（每次改动 style.css / app.js 后、部署前运行一次）
import { readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync, copyFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const hashOf = (p) => createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 10)
const cssHash = hashOf(join(root, 'public/style.css'))
const jsHash = hashOf(join(root, 'public/app.js'))
const cssName = `style.${cssHash}.css`
const jsName = `app.${jsHash}.js`
const dir = join(root, 'public/assets')
mkdirSync(dir, { recursive: true })
copyFileSync(join(root, 'public/style.css'), join(dir, cssName))
copyFileSync(join(root, 'public/app.js'), join(dir, jsName))
for (const f of readdirSync(dir)) {
  if (/^(style|app)\.[0-9a-f]{10}\.(css|js)$/.test(f) && f !== cssName && f !== jsName) unlinkSync(join(dir, f))
}
writeFileSync(
  join(root, 'src/lib/asset-version.ts'),
  `// 由 scripts/stamp-assets.mjs 生成，请勿手改。\n// 修改 public/style.css 或 public/app.js 后重新运行：node scripts/stamp-assets.mjs\nexport const STYLE_ASSET = '/assets/${cssName}'\nexport const APP_ASSET = '/assets/${jsName}'\n/** 资源版本：页面边缘缓存 key 带上它，重新构建后旧 HTML 缓存自动失效 */\nexport const ASSET_VERSION = '${cssHash}-${jsHash}'\n`,
)
console.log(`stamped: ${cssName} ${jsName}`)
