/**
 * 预览里的代码高亮。
 *
 * 零依赖的单遍扫描：目标是「让人能一眼扫出结构」，不追求编译器级正确。
 * 只做词法层面的着色（注释、字符串、数字、关键字、字面量、函数名、标签、
 * 属性），不做语义分析，也不会为了配色去解析真实语法。
 *
 * 一条硬约束：`tokens.map(t => t.text).join('')` 必须与输入逐字相等——
 * 高亮只是加 span，绝不能吞掉或多出字符，否则复制的代码就和文件不一致了。
 */

export type TokenKind =
  | 'plain'
  | 'comment'
  | 'string'
  | 'number'
  | 'keyword'
  | 'literal'
  | 'function'
  | 'tag'
  | 'attr'
  | 'heading'
  | 'emphasis'
  | 'inlineCode'
  | 'link'
  | 'bullet'

export interface SyntaxToken {
  text: string
  kind: TokenKind
}

/**
 * 扫描前的粗筛：几 MB 的日志切出几十万个 token 也只能白扫一遍再丢掉，
 * 而且那种文件本来也不适合读。锁文件（几百 KB）要能进来，所以不能卡得太低。
 */
export const MAX_HIGHLIGHT_CHARS = 2_000_000

/**
 * 决定打开耗时的是 DOM 节点数，不是字符数：JSON 里短字符串密集，
 * 200KB 就能切出一万多个 span。实测在 Chromium 里插入并布局：
 * 12.5k span ≈ 30ms、20k ≈ 58ms、40k 已经到 200ms，所以卡在 2 万。
 * 超过就回退纯文本，宁可不着色也不让面板卡一下。
 */
export const MAX_HIGHLIGHT_TOKENS = 20_000

/** 扩展名 → 语言。多个扩展名共用同一套词法。 */
const EXTENSION_LANGUAGE: Record<string, string> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'css',
  less: 'css',
  html: 'html',
  htm: 'html',
  xml: 'html',
  svg: 'html',
  vue: 'html',
  svelte: 'html',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  py: 'python',
  go: 'go',
  rs: 'rust',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
}

/**
 * 没有扩展名、但内容语言确定的文件名（小写比较）。
 *
 * lock 文件是这类里最常见的：`bun.lock` 是 JSONC（bun 的文本锁文件），
 * `Cargo.lock` 是 TOML。它们的最后一个 dot 后面是 `lock`，按扩展名走只会得到 null。
 */
const FILE_LANGUAGE: Record<string, string> = {
  'bun.lock': 'json',
  'cargo.lock': 'toml',
}

/** 按文件名或路径推断语言；未知扩展名与无扩展名（如 .gitignore）返回 null。 */
export function detectLanguage(nameOrPath: string): string | null {
  const base = nameOrPath.split(/[\\/]/).filter(Boolean).pop() ?? nameOrPath
  const byName = FILE_LANGUAGE[base.toLowerCase()]
  if (byName) return byName
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return null
  return EXTENSION_LANGUAGE[base.slice(dot + 1).toLowerCase()] ?? null
}

/* ------------------------------------------------------------------ */
/* 通用扫描器：注释 / 字符串 / 数字 / 关键字 / 字面量 / 函数调用        */
/* ------------------------------------------------------------------ */

interface LanguageSpec {
  keywords: string[]
  literals?: string[]
  lineComments: string[]
  blockComment?: [string, string]
  /** 成对引号；反引号允许跨行。 */
  quotes: string[]
  /**
   * 在字符串规则之前匹配的「键」规则（JSON 属性名这类）。
   *
   * 必须排在引号前面：`"name":` 整段会被字符串规则吃掉，键值同色，
   * 读锁文件时就看不出哪个是包名、哪个是版本号。
   */
  keys?: string
  /** 额外的具名规则（比如 CSS 的 @media、TOML 的 [section]）。 */
  extra?: Array<[TokenKind, string]>
}

const KEYWORDS = {
  javascript: [
    'await', 'async', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'default', 'delete', 'do', 'else', 'export', 'extends', 'finally', 'for', 'from', 'function',
    'get', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'of', 'return', 'set', 'static',
    'super', 'switch', 'this', 'throw', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  ],
  typescript: [
    'abstract', 'any', 'as', 'asserts', 'async', 'await', 'boolean', 'break', 'case', 'catch',
    'class', 'const', 'continue', 'declare', 'default', 'delete', 'do', 'else', 'enum', 'export',
    'extends', 'finally', 'for', 'from', 'function', 'get', 'if', 'implements', 'import', 'in',
    'infer', 'instanceof', 'interface', 'is', 'keyof', 'let', 'namespace', 'never', 'new', 'null',
    'number', 'object', 'of', 'private', 'protected', 'public', 'readonly', 'return', 'satisfies',
    'set', 'static', 'string', 'super', 'switch', 'this', 'throw', 'try', 'type', 'typeof',
    'undefined', 'unknown', 'var', 'void', 'while', 'yield',
  ],
  json: ['true', 'false', 'null'],
  css: ['important'],
  shell: [
    'case', 'do', 'done', 'elif', 'else', 'esac', 'fi', 'for', 'function', 'if', 'in', 'local',
    'return', 'then', 'until', 'while',
  ],
  python: [
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif',
    'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda',
    'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
  ],
  go: [
    'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough',
    'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range',
    'return', 'select', 'struct', 'switch', 'type', 'var',
  ],
  rust: [
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum',
    'extern', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut',
    'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'type',
    'unsafe', 'use', 'where', 'while',
  ],
  yaml: ['true', 'false', 'null', 'yes', 'no'],
  toml: ['true', 'false'],
} as const

const SPECS: Record<string, LanguageSpec> = {
  javascript: {
    keywords: [...KEYWORDS.javascript],
    literals: ['true', 'false', 'null', 'undefined', 'NaN', 'Infinity'],
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: ['"', "'", '`'],
  },
  typescript: {
    keywords: [...KEYWORDS.typescript],
    literals: ['true', 'false', 'null', 'undefined'],
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: ['"', "'", '`'],
  },
  json: {
    keywords: [...KEYWORDS.json],
    lineComments: ['//'],
    quotes: ['"'],
    // 后面紧跟冒号的字符串才是键；数组元素、值不受影响。
    keys: '"(?:\\\\[\\s\\S]|[^"\\\\\\n])*"(?=\\s*:)',
  },
  css: {
    keywords: [...KEYWORDS.css],
    lineComments: [],
    blockComment: ['/*', '*/'],
    quotes: ['"', "'"],
    extra: [
      // @media / @import 之类的指令与普通属性名区分开
      ['keyword', '@[\\w-]+'],
      ['attr', '[a-zA-Z-]+(?=\\s*:)'],
    ],
  },
  shell: {
    keywords: [...KEYWORDS.shell],
    lineComments: ['#'],
    quotes: ['"', "'"],
    extra: [
      // $VAR / ${VAR}
      ['literal', '\\$\\{[^}]*\\}|\\$[A-Za-z_][\\w]*'],
    ],
  },
  python: {
    keywords: [...KEYWORDS.python],
    literals: ['True', 'False', 'None', 'self', 'cls'],
    lineComments: ['#'],
    // 三引号先于单引号匹配，避免长字符串被切成碎片
    quotes: ['"""', "'''", '"', "'"],
  },
  go: {
    keywords: [...KEYWORDS.go],
    literals: ['true', 'false', 'nil', 'iota'],
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: ['"', '`'],
  },
  rust: {
    keywords: [...KEYWORDS.rust],
    literals: ['true', 'false', 'None', 'Some', 'Ok', 'Err'],
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: ['"', "'"],
  },
  yaml: {
    keywords: [...KEYWORDS.yaml],
    lineComments: ['#'],
    quotes: ['"', "'"],
    extra: [['attr', '[A-Za-z_][\\w.-]*(?=\\s*:)']],
  },
  toml: {
    keywords: [...KEYWORDS.toml],
    lineComments: ['#'],
    quotes: ['"""', '"', "'"],
    extra: [
      ['tag', '\\[[^\\]\\n]+\\]'],
      ['attr', '[A-Za-z_][\\w.-]*(?=\\s*=)'],
    ],
  },
}

interface CompiledLanguage {
  regex: RegExp
  kinds: TokenKind[]
}

const compiledCache = new Map<string, CompiledLanguage>()

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 字符串字面量的正则。
 *
 * 反引号（模板字符串）与多字符引号（Python 三引号）允许跨行；普通单/双引号
 * 必须在换行处终止，否则一个未闭合的引号会把后面整个文件吞进同一个字符串。
 *
 * 这里刻意不把引号写进字符类：那样要为每个引号单独拼接与转义，很容易写错；
 * 改用惰性匹配 + 显式闭合，语义一样但不需要动态构造字符类。
 */
function stringPattern(quote: string): string {
  const escaped = escapeRegExp(quote)
  const multiline = quote.length > 1 || quote === '`'
  const body = multiline ? '[\\s\\S]' : '[^\\n]'
  return `${escaped}(?:\\\\[\\s\\S]|${body})*?${escaped}`
}

function compile(language: string, spec: LanguageSpec): CompiledLanguage {
  const entries: Array<[TokenKind, string]> = []

  if (spec.blockComment) {
    const [open, close] = spec.blockComment
    entries.push(['comment', `${escapeRegExp(open)}[\\s\\S]*?(?:${escapeRegExp(close)}|$)`])
  }
  if (spec.lineComments.length > 0) {
    entries.push(['comment', `(?:${spec.lineComments.map(escapeRegExp).join('|')})[^\\n]*`])
  }
  // 键必须排到引号规则之前：否则 JSON 的键会被整段当成字符串。
  if (spec.keys) entries.push(['attr', spec.keys])
  // 长的引号（""" 与 '''、三引号）必须排在短的前面，否则会被拆成空串对。
  for (const quote of [...spec.quotes].sort((a, b) => b.length - a.length)) {
    entries.push(['string', stringPattern(quote)])
  }
  entries.push(['number', '\\b(?:0[xX][0-9a-fA-F]+|0[bB][01]+|\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b'])
  if (spec.keywords.length > 0) {
    entries.push(['keyword', `\\b(?:${spec.keywords.map(escapeRegExp).join('|')})\\b`])
  }
  if (spec.literals && spec.literals.length > 0) {
    entries.push(['literal', `\\b(?:${spec.literals.map(escapeRegExp).join('|')})\\b`])
  }
  if (spec.extra) entries.push(...spec.extra)
  entries.push(['function', '[A-Za-z_$][\\w$]*(?=\\s*\\()'])

  const regex = new RegExp(entries.map(([, pattern]) => `(${pattern})`).join('|'), 'g')
  const compiled = { regex, kinds: entries.map(([kind]) => kind) }
  compiledCache.set(language, compiled)
  return compiled
}

function scan(code: string, compiled: CompiledLanguage): SyntaxToken[] {
  const tokens: SyntaxToken[] = []
  // 复用缓存里的 source，但每次扫描都从 0 开始（lastIndex 是可变状态）。
  const regex = new RegExp(compiled.regex.source, compiled.regex.flags)
  let lastIndex = 0
  let match = regex.exec(code)

  while (match) {
    if (match.index > lastIndex) {
      tokens.push({ text: code.slice(lastIndex, match.index), kind: 'plain' })
    }
    const group = match.slice(1).findIndex((value) => value !== undefined)
    tokens.push({ text: match[0], kind: compiled.kinds[group] ?? 'plain' })
    lastIndex = match.index + match[0].length
    if (match[0].length === 0) regex.lastIndex += 1
    match = regex.exec(code)
  }

  if (lastIndex < code.length) tokens.push({ text: code.slice(lastIndex), kind: 'plain' })
  return tokens
}

/* ------------------------------------------------------------------ */
/* HTML / XML                                                          */
/* ------------------------------------------------------------------ */

const HTML_TOKENS: Array<[TokenKind, string]> = [
  ['comment', '<!--[\\s\\S]*?(?:-->|$)'],
  ['tag', '</?[A-Za-z][\\w:.-]*'],
  ['tag', '/?>'],
  ['attr', '[A-Za-z_:][\\w:.-]*(?=\\s*=)'],
  ['string', '"[^"\\n]*"|\'[^\'\\n]*\''],
]

function scanHtml(code: string): SyntaxToken[] {
  const regex = new RegExp(HTML_TOKENS.map(([, pattern]) => `(${pattern})`).join('|'), 'g')
  const tokens: SyntaxToken[] = []
  let lastIndex = 0
  let match = regex.exec(code)

  while (match) {
    if (match.index > lastIndex) {
      tokens.push({ text: code.slice(lastIndex, match.index), kind: 'plain' })
    }
    const group = match.slice(1).findIndex((value) => value !== undefined)
    tokens.push({ text: match[0], kind: HTML_TOKENS[group]?.[0] ?? 'plain' })
    lastIndex = match.index + match[0].length
    match = regex.exec(code)
  }

  if (lastIndex < code.length) tokens.push({ text: code.slice(lastIndex), kind: 'plain' })
  return tokens
}

/* ------------------------------------------------------------------ */
/* Markdown                                                            */
/* ------------------------------------------------------------------ */

const MARKDOWN_INLINE: Array<[TokenKind, string]> = [
  ['inlineCode', '`[^`\\n]+`'],
  ['emphasis', '\\*\\*[^*\\n]+\\*\\*|__[^_\\n]+__'],
  ['emphasis', '\\*[^*\\n]+\\*|_[^_\\n]+_'],
  ['link', '!?\\[[^\\]\\n]*\\]\\([^)\\n]*\\)'],
  ['link', '<https?://[^>\\n]+>'],
]

function scanMarkdownInline(text: string): SyntaxToken[] {
  const regex = new RegExp(MARKDOWN_INLINE.map(([, pattern]) => `(${pattern})`).join('|'), 'g')
  const tokens: SyntaxToken[] = []
  let lastIndex = 0
  let match = regex.exec(text)

  while (match) {
    if (match.index > lastIndex) tokens.push({ text: text.slice(lastIndex, match.index), kind: 'plain' })
    const group = match.slice(1).findIndex((value) => value !== undefined)
    tokens.push({ text: match[0], kind: MARKDOWN_INLINE[group]?.[0] ?? 'plain' })
    lastIndex = match.index + match[0].length
    match = regex.exec(text)
  }
  if (lastIndex < text.length) tokens.push({ text: text.slice(lastIndex), kind: 'plain' })
  return tokens
}

function scanMarkdown(code: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = []
  let inFence = false

  // 逐行处理：块级元素（标题、引用、列表、代码块）按行判断，行内再用小正则。
  for (const line of code.split(/(?<=\n)/)) {
    const bare = line.replace(/\n$/, '')

    if (/^\s*(```|~~~)/.test(bare)) {
      inFence = !inFence
      tokens.push({ text: bare, kind: 'bullet' })
      if (line.endsWith('\n')) tokens.push({ text: '\n', kind: 'plain' })
      continue
    }
    if (inFence) {
      tokens.push({ text: bare, kind: 'inlineCode' })
      if (line.endsWith('\n')) tokens.push({ text: '\n', kind: 'plain' })
      continue
    }

    const heading = /^\s{0,3}#{1,6}\s/.exec(bare)
    const quote = /^\s{0,3}>\s?/.exec(bare)
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s/.exec(bare)
    const prefix = heading?.[0] ?? quote?.[0] ?? bullet?.[0]

    if (prefix) {
      tokens.push({ text: prefix, kind: heading ? 'heading' : 'bullet' })
      tokens.push(...scanMarkdownInline(bare.slice(prefix.length)))
    } else {
      tokens.push(...scanMarkdownInline(bare))
    }
    if (line.endsWith('\n')) tokens.push({ text: '\n', kind: 'plain' })
  }

  return tokens
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

/** token 太密就整体回退：宁可不着色，也不让面板在打开的一瞬间卡一下。 */
function capped(content: string, tokens: SyntaxToken[]): SyntaxToken[] {
  return tokens.length > MAX_HIGHLIGHT_TOKENS ? [{ text: content, kind: 'plain' }] : tokens
}

/**
 * 高亮结果 LRU 缓存（第十五轮）：切换文件/会话或重复渲染同一段代码时避免
 * 重复扫描。键包含完整内容的 FNV-1a 哈希（避免采样碰撞导致显示错误代码），
 * 只缓存中等体量内容并有条数上限，防止长期占用内存。
 */
export const MAX_HIGHLIGHT_CACHE_CHARS = 128_000
export const MAX_HIGHLIGHT_CACHE_ENTRIES = 24
const highlightCache = new Map<string, SyntaxToken[]>()

function contentHash(content: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < content.length; i += 1) {
    hash ^= content.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${content.length}:${(hash >>> 0).toString(36)}`
}

function readCache(key: string): SyntaxToken[] | null {
  const hit = highlightCache.get(key)
  if (!hit) return null
  // 刷新 LRU 顺序。
  highlightCache.delete(key)
  highlightCache.set(key, hit)
  return hit
}

function writeCache(key: string, tokens: SyntaxToken[]): void {
  highlightCache.set(key, tokens)
  while (highlightCache.size > MAX_HIGHLIGHT_CACHE_ENTRIES) {
    const oldest = highlightCache.keys().next().value as string | undefined
    if (oldest === undefined) break
    highlightCache.delete(oldest)
  }
}

/** 仅测试/诊断：清空高亮缓存。 */
export function clearHighlightCache(): void {
  highlightCache.clear()
}

/** 仅测试/诊断：当前缓存条目数。 */
export function highlightCacheSize(): number {
  return highlightCache.size
}

function computeHighlight(content: string, language: string): SyntaxToken[] {
  if (language === 'html') return capped(content, scanHtml(content))
  if (language === 'markdown') return capped(content, scanMarkdown(content))

  const spec = SPECS[language]
  if (!spec) return [{ text: content, kind: 'plain' }]

  const compiled = compiledCache.get(language) ?? compile(language, spec)
  return capped(content, scan(content, compiled))
}

/**
 * 把源码切成带类型的片段。
 *
 * 未知语言、超出长度、超出 token 数上限或命中缓存时按结果返回；
 * 调用方无需分支判断。
 */
export function highlightSyntax(content: string, language: string | null): SyntaxToken[] {
  if (!content) return []
  if (!language) return [{ text: content, kind: 'plain' }]
  if (content.length > MAX_HIGHLIGHT_CHARS) return [{ text: content, kind: 'plain' }]
  const cacheable = content.length <= MAX_HIGHLIGHT_CACHE_CHARS
  const key = cacheable ? `${language}:${contentHash(content)}` : ''
  if (cacheable) {
    const hit = readCache(key)
    if (hit) return hit
  }
  const result = computeHighlight(content, language)
  if (cacheable) writeCache(key, result)
  return result
}

/** 供测试与调试：当前支持高亮的语言列表。 */
export function supportedLanguages(): string[] {
  return [...Object.keys(SPECS), 'html', 'markdown'].sort()
}
