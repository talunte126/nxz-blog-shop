#!/usr/bin/env node
/**
 * 通用 HTML → PNG 渲染器（Playwright + 本机 Chrome），带几何自检。
 *
 * 用法:
 *   node scripts/publish/render.mjs <in.html> <out.png>
 *        [--width 1200] [--height 675] [--scale 2]
 *        [--require-fonts Bricolage,JBMono]
 *        [--bleed "<css selector>"]      允许出框的元素（装饰/出血），默认 "[data-bleed]"
 *        [--ellipsis "<css selector>"]   允许省略号截断的元素，默认 "[data-ellipsis]"
 *
 * 自检规则（任一不满足 → 退出码 1，stdout 仍输出 JSON）:
 *   - 页面本身不能被滚动撑大（scrollWidth/Height 超出视口）
 *   - 任何可见元素不得越出视口（除非在 --bleed 选择器内）
 *   - 声明 overflow:hidden/clip 的元素，文字不能被裁切（scroll 尺寸 > client 尺寸）
 *   - 所有 <img> 必须加载成功（complete && naturalWidth > 0）
 *   - --require-fonts 中列出的字体必须处于 loaded 状态；任何字体 status=error 都算失败
 *
 * stdout: 最后一行是 JSON 结果 { ok, png, width, height, scale, issues, fonts, overflow, elements }
 * stderr: 人类可读摘要
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const require = createRequire(import.meta.url);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

function fail(msg) {
  console.error('[render] ' + msg);
  console.log(JSON.stringify({ ok: false, issues: [msg] }));
  process.exit(1);
}

function findPlaywright() {
  const tried = [];
  const add = (p) => tried.push(p);
  if (process.env.PLAYWRIGHT_PATH) {
    try {
      return require(process.env.PLAYWRIGHT_PATH);
    } catch {
      add(process.env.PLAYWRIGHT_PATH);
    }
  }
  try {
    return require('playwright');
  } catch {
    add('playwright');
  }
  const caches = [
    path.join(os.homedir(), 'AppData', 'Local', 'npm-cache', '_npx'),
    path.join(os.homedir(), '.npm', '_npx'),
    path.join(os.homedir(), 'AppData', 'Local', 'npm-cache', '_npx', 'node_modules'),
  ];
  for (const dir of caches) {
    let subs = [];
    try {
      subs = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const s of subs) {
      const cand = path.join(dir, s, 'node_modules', 'playwright');
      if (fs.existsSync(path.join(cand, 'package.json'))) {
        try {
          return require(cand);
        } catch {
          add(cand);
        }
      }
    }
  }
  fail('找不到 playwright，可用 PLAYWRIGHT_PATH 指定模块目录。已尝试: ' + tried.join(' | '));
}

function findChrome() {
  const env = process.env.CHROME_PATH;
  const cands = [
    env,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of cands) {
    if (fs.existsSync(c)) return c;
  }
  return undefined; // 交给 playwright 自带的 chromium
}

const args = parseArgs(process.argv.slice(2));
const [htmlArg, pngArg] = args._;
if (!htmlArg || !pngArg) {
  fail('用法: node render.mjs <in.html> <out.png> [--width 1200] [--height 675] [--scale 2]');
}

const htmlPath = path.resolve(htmlArg);
const pngPath = path.resolve(pngArg);
if (!fs.existsSync(htmlPath)) fail('HTML 不存在: ' + htmlPath);

const width = parseInt(args.width || '1200', 10);
const height = parseInt(args.height || '675', 10);
const scale = parseFloat(args.scale || '2');
if (!Number.isFinite(width) || !Number.isFinite(height) || width < 100 || height < 100) fail('宽高参数无效');
if (!Number.isFinite(scale) || scale <= 0 || scale > 4) fail('scale 参数无效（0~4）');

const requireFonts = String(args['require-fonts'] || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const allowBleed = typeof args.bleed === 'string' ? args.bleed : '[data-bleed], .bleed';
const allowEllipsis = typeof args.ellipsis === 'string' ? args.ellipsis : '[data-ellipsis]';

const { chromium } = findPlaywright();
const launchOpts = { headless: true };
const chrome = findChrome();
if (chrome) launchOpts.executablePath = chrome;

let browser;
try {
  browser = await chromium.launch(launchOpts);
} catch (e) {
  fail('启动浏览器失败: ' + (e && e.message ? e.message : e));
}

try {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale });
  await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(250); // 等一帧渲染稳定

  const info = await page.evaluate(
    ({ allowBleed, allowEllipsis }) => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const issues = [];
      const desc = (el) => {
        const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
        return el.tagName.toLowerCase() + (cls ? '.' + cls : '');
      };
      const doc = document.documentElement;
      if (doc.scrollWidth > vw + 1) issues.push(`页面横向溢出 ${doc.scrollWidth}>${vw}`);
      if (doc.scrollHeight > vh + 1) issues.push(`页面纵向溢出 ${doc.scrollHeight}>${vh}`);

      const allow = (el, sel) => {
        if (!sel) return false;
        try {
          return !!el.closest(sel);
        } catch {
          return false;
        }
      };

      const all = document.querySelectorAll('body *');
      for (const el of all) {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        if (!allow(el, allowBleed) && (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1)) {
          issues.push(`出框 ${desc(el)} [${Math.round(r.left)},${Math.round(r.top)} → ${Math.round(r.right)},${Math.round(r.bottom)}]`);
        }
        const clipX = st.overflowX === 'hidden' || st.overflowX === 'clip';
        const clipY = st.overflowY === 'hidden' || st.overflowY === 'clip';
        if (clipX && el.scrollWidth > el.clientWidth + 1) issues.push(`文字横向裁切 ${desc(el)} ${el.scrollWidth}>${el.clientWidth}`);
        if (clipY && el.scrollHeight > el.clientHeight + 1 && !allow(el, allowEllipsis)) {
          issues.push(`文字纵向裁切 ${desc(el)} ${el.scrollHeight}>${el.clientHeight}`);
        }
      }

      for (const img of document.images) {
        if (!img.complete || !img.naturalWidth) issues.push(`图片未加载 ${img.getAttribute('src') || ''}`);
      }

      const fonts = [...document.fonts].map((f) => ({ family: f.family.replace(/['"]/g, ''), status: f.status }));
      return {
        issues,
        fonts,
        overflow: [doc.scrollWidth - vw, doc.scrollHeight - vh],
        elements: all.length,
      };
    },
    { allowBleed, allowEllipsis }
  );

  // 字体检查
  for (const f of info.fonts) {
    if (f.status === 'error') info.issues.push(`字体加载失败 ${f.family}`);
  }
  for (const req of requireFonts) {
    const hit = info.fonts.some((f) => f.status === 'loaded' && f.family.toLowerCase().includes(req));
    if (!hit) {
      info.issues.push(
        `字体未生效 ${req}（已声明: ${info.fonts.map((f) => `${f.family}:${f.status}`).join(', ') || '无'}）`
      );
    }
  }

  await page.screenshot({ path: pngPath, clip: { x: 0, y: 0, width, height } });

  // 额外导出一份轻量 WebP（封面线上实际引用它；PNG 保留作为本地母版）
  let webpPath = null;
  if (!args['no-webp']) {
    try {
      const sharp = require('sharp');
      const maxW = parseInt(args['webp-width'] || '1600', 10) || 1600;
      const q = parseInt(args['webp-quality'] || '82', 10) || 82;
      webpPath = pngPath.replace(/\.png$/i, '') + '.webp';
      await sharp(pngPath)
        .resize({ width: Math.min(maxW, Math.round(width * scale)), withoutEnlargement: true })
        .webp({ quality: q, effort: 5 })
        .toFile(webpPath);
      console.error(`[render] webp ${path.basename(webpPath)} ${fs.statSync(webpPath).size}B (原 PNG ${fs.statSync(pngPath).size}B)`);
    } catch (e) {
      webpPath = null;
      console.error('[render] 跳过 WebP（未安装 sharp 或转换失败）: ' + (e && e.message ? e.message : e));
    }
  }

  const out = {
    ok: info.issues.length === 0 && info.overflow[0] <= 0 && info.overflow[1] <= 0,
    png: pngPath,
    webp: webpPath,
    width: width * scale,
    height: height * scale,
    scale,
    issues: info.issues,
    fonts: info.fonts.map((f) => `${f.family}:${f.status}`),
    overflow: info.overflow,
    elements: info.elements,
  };
  console.error(
    `[render] ${path.basename(pngPath)} ${out.width}x${out.height} @${scale}x · 元素 ${out.elements} · 问题 ${out.issues.length}` +
      (out.issues.length ? '\n  - ' + out.issues.join('\n  - ') : '')
  );
  console.log(JSON.stringify(out));
  process.exitCode = out.ok ? 0 : 1;
} catch (e) {
  fail('渲染失败: ' + (e && e.stack ? e.stack : e));
} finally {
  await browser.close();
}
