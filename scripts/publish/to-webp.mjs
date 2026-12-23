#!/usr/bin/env node
// 把任意位图转成 WebP（尽量缩放 + 去元数据 + 高质量压缩），供发布流水线复用。
// 用法: node to-webp.mjs <in.png|jpg|webp> [out.webp] [--max-width 1600] [--quality 82]
// 输出最后一行 JSON: { ok, webp, bytes, width, height, from }
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const argv = process.argv.slice(2)
const pos = []
let maxWidth = 1600
let quality = 82
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--max-width') maxWidth = parseInt(argv[++i], 10) || maxWidth
  else if (a === '--quality') quality = parseInt(argv[++i], 10) || quality
  else pos.push(a)
}
const [src, dstArg] = pos
if (!src) {
  console.error('[to-webp] 用法: node to-webp.mjs <in> [out.webp] [--max-width 1600] [--quality 82]')
  process.exit(2)
}
const srcPath = path.resolve(src)
const dst = path.resolve(dstArg || srcPath.replace(/\.[^.]+$/, '') + '.webp')
try {
  const sharp = require('sharp')
  const meta = await sharp(srcPath).metadata()
  const target = Math.min(maxWidth, meta.width || maxWidth)
  const info = await sharp(srcPath)
    .rotate()
    .resize({ width: target, withoutEnlargement: true })
    .webp({ quality, effort: 5 })
    .toFile(dst)
  const out = { ok: true, webp: dst, bytes: info.size, width: info.width, height: info.height, from: srcPath }
  console.error(`[to-webp] ${path.basename(dst)} ${info.width}x${info.height} ${info.size}B (源 ${fs.statSync(srcPath).size}B)`)
  console.log(JSON.stringify(out))
} catch (e) {
  console.error('[to-webp] 失败: ' + (e && e.stack ? e.stack : e))
  console.log(JSON.stringify({ ok: false, error: String((e && e.message) || e) }))
  process.exit(1)
}
