// Tiny dependency-free syntax highlighter for fenced code blocks.
// Server-side rendering keeps CSP strict (no external highlight libs).

const JS_KW = 'const let var function return if else for while do switch case break continue new class extends super import export from default async await try catch finally throw typeof instanceof in of delete void yield static get set this true false null undefined'
const TS_EXTRA = 'interface type enum implements declare namespace readonly public private protected abstract as is keyof infer'
const PY_KW = 'def class return if elif else for while in not and or import from as with try except finally raise lambda pass break continue True False None async await yield global nonlocal assert is del'
const SQL_KW = 'select from where insert into values update set delete create table alter drop index join left right inner outer on group by order limit offset having and or not null is like as distinct count sum min max union all primary key default unique references'
const BASH_KW = 'if then else elif fi for while do done case esac function return export local readonly echo cd set unset source exit sudo npm npx node python'
const GO_KW = 'func package import var const type struct interface return if else for range switch case break continue defer go chan map make new nil true false'
const JSON_KW = 'true false null'

const SETS: Record<string, Set<string>> = {
  js: new Set((JS_KW + ' ' + TS_EXTRA).split(/\s+/)),
  ts: new Set((JS_KW + ' ' + TS_EXTRA).split(/\s+/)),
  jsx: new Set((JS_KW + ' ' + TS_EXTRA).split(/\s+/)),
  tsx: new Set((JS_KW + ' ' + TS_EXTRA).split(/\s+/)),
  json: new Set(JSON_KW.split(' ')),
  py: new Set(PY_KW.split(/\s+/)),
  python: new Set(PY_KW.split(/\s+/)),
  sql: new Set(SQL_KW.split(/\s+/)),
  sh: new Set(BASH_KW.split(/\s+/)),
  bash: new Set(BASH_KW.split(/\s+/)),
  shell: new Set(BASH_KW.split(/\s+/)),
  go: new Set(GO_KW.split(/\s+/)),
}

const HASH_COMMENT = new Set(['py', 'python', 'sh', 'bash', 'shell', 'yaml', 'yml', 'toml'])
const SLASH_COMMENT = new Set(['js', 'ts', 'jsx', 'tsx', 'go', 'css', 'scss', 'java', 'c', 'cpp', 'rs', 'rust'])
const DASH_COMMENT = new Set(['sql'])

export function normalizeLang(raw: string): string {
  const l = String(raw || '').trim().toLowerCase()
  if (l === 'javascript' || l === 'mjs' || l === 'cjs') return 'js'
  if (l === 'typescript') return 'ts'
  if (l === 'shell' || l === 'zsh' || l === 'console') return 'bash'
  if (l === 'yml') return 'yaml'
  if (l === 'postgres' || l === 'mysql' || l === 'sqlite') return 'sql'
  return l
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Wrap raw code into highlighted HTML (output is safe: every matched chunk is escaped). */
export function highlightCode(code: string, langRaw: string): string {
  const lang = normalizeLang(langRaw)
  const src = String(code ?? '')
  const kws = SETS[lang]
  const commentAlts: string[] = []
  if (HASH_COMMENT.has(lang)) commentAlts.push('#[^\\n]*')
  if (SLASH_COMMENT.has(lang)) commentAlts.push('//[^\\n]*', '/\\*[\\s\\S]*?\\*/')
  if (DASH_COMMENT.has(lang)) commentAlts.push('--[^\\n]*')
  // Unknown languages: only strings/numbers get colored, no comments (keeps output predictable).
  const commentGroup = commentAlts.length ? `(?:${commentAlts.join('|')})` : '(?!)'
  const re = new RegExp(
    `(${commentGroup})|("(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`)|(\\b\\d+(?:\\.\\d+)?\\b)|([A-Za-z_$][A-Za-z0-9_$]*)`,
    'g',
  )
  let out = ''
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    if (m.index > last) out += esc(src.slice(last, m.index))
    const [full, comment, str, num, word] = m
    if (comment) out += `<span class="tok-c">${esc(comment)}</span>`
    else if (str) out += `<span class="tok-s">${esc(str)}</span>`
    else if (num) out += `<span class="tok-n">${esc(num)}</span>`
    else if (word && kws && kws.has(lang === 'sql' ? word.toLowerCase() : word)) out += `<span class="tok-k">${esc(word)}</span>`
    else out += esc(full)
    last = m.index + full.length
  }
  if (last < src.length) out += esc(src.slice(last))
  return out
}
