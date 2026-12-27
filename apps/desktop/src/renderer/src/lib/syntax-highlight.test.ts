import { describe, expect, it } from 'vitest'
import {
  MAX_HIGHLIGHT_CHARS,
  MAX_HIGHLIGHT_TOKENS,
  detectLanguage,
  highlightSyntax,
  supportedLanguages,
  type TokenKind,
} from './syntax-highlight'

/** 高亮的硬约束：切分只加标签，绝不改动文本本身。 */
function expectLossless(code: string, language: string | null): TokenKind[] {
  const tokens = highlightSyntax(code, language)
  expect(tokens.map((token) => token.text).join('')).toBe(code)
  return tokens.map((token) => token.kind)
}

describe('detectLanguage', () => {
  it('maps common extensions to a language family', () => {
    expect(detectLanguage('src/app.tsx')).toBe('typescript')
    expect(detectLanguage('README.md')).toBe('markdown')
    expect(detectLanguage('package.json')).toBe('json')
    expect(detectLanguage('/tmp/notes.MD')).toBe('markdown')
    expect(detectLanguage('deploy.sh')).toBe('shell')
  })

  it('returns null for unknown or extension-less names', () => {
    expect(detectLanguage('archive.unknownext')).toBeNull()
    expect(detectLanguage('.gitignore')).toBeNull()
    expect(detectLanguage('Makefile')).toBeNull()
    expect(detectLanguage('trailingdot.')).toBeNull()
  })

  it('识得没有扩展名的锁文件', () => {
    // `bun.lock` 的最后一个 dot 后面是 lock，按扩展名走只会得到 null。
    expect(detectLanguage('bun.lock')).toBe('json')
    expect(detectLanguage('Cargo.lock')).toBe('toml')
    expect(detectLanguage('/tmp/demo/bun.lock')).toBe('json')
    // 二进制锁文件靠内容判定二进制，不应该被当成 JSON 去着色。
    expect(detectLanguage('bun.lockb')).toBeNull()
  })

  it('covers every advertised language with a real sample', () => {
    // supportedLanguages 与 detectLanguage 的映射必须对得上，避免文档说支持却没接上。
    const samples: Record<string, string> = {
      javascript: 'a.js',
      typescript: 'a.ts',
      json: 'a.json',
      css: 'a.css',
      shell: 'a.sh',
      python: 'a.py',
      go: 'a.go',
      rust: 'a.rs',
      yaml: 'a.yml',
      toml: 'a.toml',
      html: 'a.html',
      markdown: 'a.md',
    }
    for (const language of supportedLanguages()) {
      const file = samples[language]
      expect(file, `缺少 ${language} 的样例文件`).toBeTruthy()
      expect(detectLanguage(file ?? '')).toBe(language)
    }
  })
})

describe('highlightSyntax', () => {
  it('returns plain text for unknown languages', () => {
    const code = 'const a = 1\n'
    expect(highlightSyntax(code, null)).toEqual([{ text: code, kind: 'plain' }])
    expect(highlightSyntax(code, 'brainfuck')).toEqual([{ text: code, kind: 'plain' }])
  })

  it('skips highlighting for very large content so the panel stays responsive', () => {
    const huge = 'x'.repeat(MAX_HIGHLIGHT_CHARS + 1)
    const tokens = highlightSyntax(huge, 'typescript')
    expect(tokens).toHaveLength(1)
    expect(tokens[0]!.kind).toBe('plain')
    expect(tokens[0]!.text).toHaveLength(huge.length)
  })

  it('falls back to plain text when the span count would be too high', () => {
    // 字符数远没到上限，但 JSON 的短字符串切得很密：span 一多，DOM 就贵。
    const dense = Array.from({ length: MAX_HIGHLIGHT_TOKENS }, () => '"a": "b"').join(', ')
    expect(dense.length).toBeLessThan(MAX_HIGHLIGHT_CHARS)

    const tokens = highlightSyntax(dense, 'json')
    expect(tokens).toHaveLength(1)
    expect(tokens[0]!.kind).toBe('plain')
    expect(tokens[0]!.text).toBe(dense)
  })

  it('still highlights a lock file sized payload', () => {
    // 锁文件动辄几百 KB，按旧的 80k 字符门槛会整体变成纯文本。
    // 它们字符串虽短但行数有限，span 数在上限内，应当正常着色。
    const entries = Array.from(
      { length: 900 },
      (_, i) => `    "pkg-${i}": ["pkg-${i}@1.0.${i}", "", {}, "sha512-${'a'.repeat(40)}"],`,
    ).join('\n')
    const lock = `{\n  "lockfileVersion": 1,\n  "packages": {\n${entries}\n  }\n}`
    expect(lock.length).toBeGreaterThan(80_000)

    const tokens = highlightSyntax(lock, 'json')
    expect(tokens.length).toBeGreaterThan(100)
    expect(tokens.map((token) => token.text).join('')).toBe(lock)
  })

  it('colors JSON keys and values differently', () => {
    // 锁文件基本就是一堆「包名 → 版本」，键值同色等于没高亮。
    const code = [
      '{',
      '  "name": "nioma",',
      '  "deps": ["react", "jotai"],',
      '  "count": 3',
      '}',
    ].join('\n')
    expectLossless(code, 'json')

    const tokens = highlightSyntax(code, 'json')
    const kindOf = (text: string): string | undefined =>
      tokens.find((token) => token.text === text)?.kind
    expect(kindOf('"name"')).toBe('attr')
    expect(kindOf('"nioma"')).toBe('string')
    // 数组元素后面没有冒号，不能被当成键。
    expect(kindOf('"react"')).toBe('string')
    expect(kindOf('3')).toBe('number')
  })

  it('marks comments, strings, numbers and keywords in TypeScript', () => {
    const code = [
      '// 说明',
      'const answer: number = 42',
      'const name = "nioma"',
      '/* 块注释 */',
      'if (answer) { return answer }',
    ].join('\n')
    const kinds = expectLossless(code, 'typescript')
    expect(kinds).toContain('comment')
    expect(kinds).toContain('string')
    expect(kinds).toContain('number')
    expect(kinds).toContain('keyword')

    const tokens = highlightSyntax(code, 'typescript')
    expect(tokens.find((token) => token.text === '42')?.kind).toBe('number')
    expect(tokens.find((token) => token.text === '"nioma"')?.kind).toBe('string')
    expect(tokens.find((token) => token.text === '// 说明')?.kind).toBe('comment')
    // 字符串里的 // 不能被当成注释起点
    const urlTokens = highlightSyntax('const u = "http://x.dev"', 'typescript')
    expect(urlTokens.some((token) => token.kind === 'comment')).toBe(false)
    expect(urlTokens.find((token) => token.kind === 'string')?.text).toBe('"http://x.dev"')
    expect(urlTokens.find((token) => token.text === 'const')?.kind).toBe('keyword')
  })

  it('handles template literals spanning lines without swallowing the rest of the file', () => {
    const code = ['const q = `line1', 'line2`', 'const after = 7'].join('\n')
    expectLossless(code, 'typescript')
    const tokens = highlightSyntax(code, 'typescript')
    expect(tokens.find((token) => token.text.includes('line2`'))?.kind).toBe('string')
    expect(tokens.find((token) => token.text === '7')?.kind).toBe('number')
  })

  it('highlights python triple-quoted strings as one token', () => {
    const code = 'def run():\n    """doc\n    string"""\n    return None\n'
    expectLossless(code, 'python')
    const tokens = highlightSyntax(code, 'python')
    expect(tokens.some((token) => token.kind === 'string' && token.text.includes('doc'))).toBe(true)
    expect(tokens.find((token) => token.text === 'def')?.kind).toBe('keyword')
    expect(tokens.find((token) => token.text === 'None')?.kind).toBe('literal')
  })

  it('marks html tags, attributes and values', () => {
    const code = '<div class="card" id=\'x\'>text</div>\n<!-- c -->'
    expectLossless(code, 'html')
    const tokens = highlightSyntax(code, 'html')
    expect(tokens.find((token) => token.text === '<div')?.kind).toBe('tag')
    expect(tokens.find((token) => token.text === 'class')?.kind).toBe('attr')
    expect(tokens.find((token) => token.text === '"card"')?.kind).toBe('string')
    expect(tokens.find((token) => token.text === '<!-- c -->')?.kind).toBe('comment')
  })

  it('marks markdown headings, list bullets, links, emphasis and fenced code', () => {
    const code = [
      '# 标题',
      '',
      '- 列表项',
      '1. 有序项',
      '> 引用',
      '看 [链接](https://example.com) 与 **粗体** 和 `code`',
      '```ts',
      'const a = 1',
      '```',
    ].join('\n')
    expectLossless(code, 'markdown')
    const tokens = highlightSyntax(code, 'markdown')
    expect(tokens.find((token) => token.text === '# ')?.kind).toBe('heading')
    expect(tokens.find((token) => token.text === '- ')?.kind).toBe('bullet')
    expect(tokens.find((token) => token.text === '1. ')?.kind).toBe('bullet')
    expect(tokens.find((token) => token.text === '> ')?.kind).toBe('bullet')
    expect(tokens.find((token) => token.text.startsWith('[链接]'))?.kind).toBe('link')
    expect(tokens.find((token) => token.text === '**粗体**')?.kind).toBe('emphasis')
    expect(tokens.find((token) => token.text === '`code`')?.kind).toBe('inlineCode')
    // 围栏内的代码整体当作代码片段，不做别的切分
    expect(tokens.find((token) => token.text === 'const a = 1')?.kind).toBe('inlineCode')
  })

  it('marks css at-rules and property names', () => {
    const code = '@media (min-width: 720px) {\n  color: #fff;\n}'
    expectLossless(code, 'css')
    const tokens = highlightSyntax(code, 'css')
    expect(tokens.find((token) => token.text === '@media')?.kind).toBe('keyword')
    expect(tokens.find((token) => token.text === 'color')?.kind).toBe('attr')
  })

  it('marks yaml keys and toml sections', () => {
    expectLossless('name: nioma\nenabled: true\n', 'yaml')
    const yaml = highlightSyntax('name: nioma\nenabled: true\n', 'yaml')
    expect(yaml.find((token) => token.text === 'name')?.kind).toBe('attr')
    expect(yaml.find((token) => token.text === 'true')?.kind).toBe('keyword')

    expectLossless('[core]\nport = 8080\n', 'toml')
    const toml = highlightSyntax('[core]\nport = 8080\n', 'toml')
    expect(toml.find((token) => token.text === '[core]')?.kind).toBe('tag')
    expect(toml.find((token) => token.text === 'port')?.kind).toBe('attr')
  })

  it('keeps shell variables visible as their own token', () => {
    const code = 'echo "${HOME}/bin" && ls $PWD\n'
    expectLossless(code, 'shell')
    const tokens = highlightSyntax(code, 'shell')
    expect(tokens.map((token) => token.kind)).toContain('literal')
  })

  it('handles windows and unix line endings without losing a byte', () => {
    for (const code of ['a = 1\r\nb = 2\r\n', 'a = 1\nb = 2\n', 'a = 1\nb = 2']) {
      expectLossless(code, 'javascript')
    }
  })

  it('returns nothing for empty content', () => {
    expect(highlightSyntax('', 'typescript')).toEqual([])
  })

  it('never throws on pathological input', () => {
    const samples = ['/* unterminated', '"unterminated', '`unterminated', '```\nunclosed fence', '<div class="x']
    for (const sample of samples) {
      for (const language of supportedLanguages()) {
        expectLossless(sample, language)
      }
    }
  })
})

describe('高亮结果缓存（第十五轮）', () => {
  it('相同语言与内容返回缓存结果，清空后仍可重新计算', async () => {
    const { highlightSyntax, clearHighlightCache, highlightCacheSize } = await import('./syntax-highlight')
    clearHighlightCache()
    const code = 'const value = 42 // cache\n'.repeat(20)
    const first = highlightSyntax(code, 'ts')
    const second = highlightSyntax(code, 'ts')
    expect(second).toBe(first)
    expect(highlightCacheSize()).toBe(1)
    clearHighlightCache()
    expect(highlightCacheSize()).toBe(0)
    const again = highlightSyntax(code, 'ts')
    expect(again.map((t) => t.text).join('')).toBe(code)
  })

  it('不缓存超大内容，避免长期占用内存', async () => {
    const { highlightSyntax, clearHighlightCache, highlightCacheSize } = await import('./syntax-highlight')
    clearHighlightCache()
    const big = 'const x = 1\n'.repeat(12_000) // > 128KB
    highlightSyntax(big, 'ts')
    expect(highlightCacheSize()).toBe(0)
  })
})
