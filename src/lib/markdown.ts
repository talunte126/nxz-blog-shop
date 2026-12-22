import { marked } from 'marked'

marked.setOptions({ gfm: true, breaks: true })

/** Render stored markdown (admin / MCP authored, trusted) into HTML. */
export function renderMarkdown(markdown: string): string {
  const cleaned = String(markdown ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  return String(marked.parse(cleaned, { async: false }))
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
