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
 * 超过这个长度就不着色：1MB 的日志拆成几万个 span 会让面板明显卡顿，
 * 而那种文件本来也不适合读。
 */
export const MAX_HIGHLIGHT_CHARS = 80_000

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

/** 按文件名或路径推断语言；未知扩展名与无扩展名（如 .gitignore）返回 null。 */
export function detectLanguage(nameOrPath: string): string | null {
  const base = nameOrPath.split(/[\\/]/).filter(Boolean).pop() ?? nameOrPath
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

/**
 * 把源码切成带类型的片段。
 *
 * 未知语言或超出长度上限时返回单个 plain 片段，调用方无需分支判断。
 */
export function highlightSyntax(content: string, language: string | null): SyntaxToken[] {
  if (!content) return []
  if (!language) return [{ text: content, kind: 'plain' }]
  if (content.length > MAX_HIGHLIGHT_CHARS) return [{ text: content, kind: 'plain' }]

  if (language === 'html') return scanHtml(content)
  if (language === 'markdown') return scanMarkdown(content)

  const spec = SPECS[language]
  if (!spec) return [{ text: content, kind: 'plain' }]

  const compiled = compiledCache.get(language) ?? compile(language, spec)
  return scan(content, compiled)
}

/** 供测试与调试：当前支持高亮的语言列表。 */
export function supportedLanguages(): string[] {
  return [...Object.keys(SPECS), 'html', 'markdown'].sort()
}
