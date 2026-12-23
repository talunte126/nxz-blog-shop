import { marked } from 'marked'
import { highlightCode, normalizeLang } from './highlight'

marked.setOptions({ gfm: true, breaks: true })

function unescapeHtml(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Add ids to h2/h3 and collect a table of contents. */
function buildToc(html: string): { html: string; toc: Array<{ id: string; text: string; level: number }> } {
  const toc: Array<{ id: string; text: string; level: number }> = []
  let n = 0
  const out = html.replace(/<(h2|h3)([^>]*)>([\s\S]*?)<\/\1>/g, (full, tag: string, attrs: string, inner: string) => {
    if (/\sid=/.test(attrs)) return full
    n++
    const id = `sec-${n}`
    const text = unescapeHtml(inner.replace(/<[^>]+>/g, '')).trim()
    if (text) toc.push({ id, text, level: tag === 'h2' ? 2 : 3 })
    return `<${tag}${attrs} id="${id}">${inner}</${tag}>`
  })
  return { html: out, toc }
}

/** Turn marked's <pre><code> blocks into a highlighted card with a copy button. */
function decorateCodeBlocks(html: string): string {
  return html.replace(/<pre><code(?: class="language-([\w+#-]+)")?>([\s\S]*?)<\/code><\/pre>/g, (_full, langRaw: string | undefined, inner: string) => {
    const lang = normalizeLang(langRaw || '')
    const raw = unescapeHtml(inner).replace(/\n$/, '')
    const highlighted = highlightCode(raw, lang)
    const label = escapeHtml(lang ? lang.toUpperCase() : 'TEXT')
    return (
      `<div class="codeblock" data-lang="${escapeHtml(lang || 'text')}">` +
      `<div class="codeblock-bar"><span class="codeblock-lang">${label}</span>` +
      `<button type="button" class="codeblock-copy copy-btn" data-copy-code="1" aria-label="复制代码">复制</button></div>` +
      `<pre><code${lang ? ` class="language-${escapeHtml(lang)}"` : ''}>${highlighted}</code></pre></div>`
    )
  })
}

/** Lazy-load images inside article bodies (and decode asynchronously). */
function decorateImages(html: string): string {
  return html.replace(/<img\b([^>]*?)\/?>/g, (full, attrs: string) => {
    let a = attrs
    if (!/\sloading=/.test(a)) a += ' loading="lazy"'
    if (!/\sdecoding=/.test(a)) a += ' decoding="async"'
    return `<img${a} />`
  })
}

function baseRender(markdown: string): string {
  const cleaned = String(markdown ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  return String(marked.parse(cleaned, { async: false }))
}

/** Render stored markdown (admin / MCP authored, trusted) into HTML with ids, code highlighting and lazy images. */
export function renderMarkdown(markdown: string): string {
  const html = decorateImages(decorateCodeBlocks(baseRender(markdown)))
  return buildToc(html).html
}

/** Render markdown and return the extracted TOC alongside the HTML. */
export function renderMarkdownWithToc(markdown: string): { html: string; toc: Array<{ id: string; text: string; level: number }> } {
  const html = decorateImages(decorateCodeBlocks(baseRender(markdown)))
  return buildToc(html)
}

/** Short inline-safe text without markdown syntax. */
export function mdToText(markdown: string): string {
  return String(markdown ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}
