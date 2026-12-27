import { describe, expect, it } from 'vitest'
import { IncrementalMarkdownSplitter, splitStableMarkdown } from './streaming-markdown'

function chunked(parts: string[], chunkSize = 37): string[] {
  const full = parts.join('')
  const chunks: string[] = []
  for (let i = 0; i < full.length; i += chunkSize) chunks.push(full.slice(0, i + chunkSize))
  return chunks
}

describe('IncrementalMarkdownSplitter', () => {
  it('任意前缀增量解析的最终结果与一次性完整切分一致', () => {
    const blocks: string[] = []
    for (let i = 0; i < 80; i += 1) {
      blocks.push(
        `## 小节 ${i}\n\n说明段落 ${i}，带 \`code\`。\n\n| a | b |\n| --- | --- |\n| ${i} | ${i + 1} |\n\n\`\`\`ts\nconst value${i} = ${i}\n\`\`\`\n`,
      )
    }
    const text = blocks.join('\n')
    const expected = splitStableMarkdown(text)
    const splitter = new IncrementalMarkdownSplitter()
    let last = splitter.update('')
    for (const prefix of chunked([text], 53)) last = splitter.update(prefix)
    expect(last.blocks.map((block) => block.text)).toEqual(expected.blocks.map((block) => block.text))
    expect(last.tail).toBe(expected.tail)
    // 拼接无损
    expect([...last.blocks.map((b) => b.text), last.tail].join('')).toBe(text)
    // 每个稳定块里的代码围栏成对闭合
    for (const block of last.blocks) {
      const fences = (block.text.match(/^\s*```/gm) ?? []).length
      expect(fences % 2).toBe(0)
    }
  })

  it('列表/表格/引用连续块不被空行切断', () => {
    const text = `${'前言说明。'.repeat(500)}\n\n- 列表一\n- 列表二\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n> 引用一\n> 引用二\n\n收尾段落。`
    const result = splitStableMarkdown(text)
    expect(result.blocks.length).toBeGreaterThan(0)
    const first = result.blocks[0]?.text ?? ''
    expect(first).toContain('- 列表一')
    expect(first).toContain('| a | b |')
    expect(first).toContain('> 引用二')
  })

  it('长文本逐字符流式追加只扫描新字符（非 O(n²)）', () => {
    const splitter = new IncrementalMarkdownSplitter()
    const unit = '这是流式 Markdown 段落内容，包含 **强调** 与 `code`。\n\n'
    const text = unit.repeat(300) // 约 1.5 万字符
    for (let i = 0; i < text.length; i += 1) {
      splitter.update(text.slice(0, i + 1))
    }
    expect(splitter.scannedCharacters).toBeLessThan(text.length * 2)
  })

  it('未闭合代码围栏单独识别，围栏内容增长不重复扫描', () => {
    const splitter = new IncrementalMarkdownSplitter()
    const lines = Array.from({ length: 2000 }, (_, i) => `const line${i} = ${i} + "代码内容"`)
    const prefix = '说明文字。\n\n```ts\n'
    const body = lines.join('\n')
    let result = splitter.update(`${prefix}${body}`)
    expect(result.openFence?.language).toBe('ts')
    expect(result.openFence?.prefix).toContain('说明文字')
    expect(result.openFence?.code).toBe(body)
    // 继续追加代码：openFence 内容更新但扫描量近似新增长度
    const before = splitter.scannedCharacters
    result = splitter.update(`${prefix}${body}\nconst extra = 1`)
    expect(result.openFence?.code.endsWith('const extra = 1')).toBe(true)
    expect(splitter.scannedCharacters - before).toBeLessThan(200)
    // 闭合围栏后不再是未闭合围栏；尾部包含完整围栏
    result = splitter.update(`${prefix}${body}\n\`\`\`\n`)
    expect(result.openFence).toBeNull()
  })

  it('文本替换/回退时重置解析状态', () => {
    const splitter = new IncrementalMarkdownSplitter()
    const text = 'A'.repeat(3000) + '\n\n下一段'
    splitter.update(text)
    const replaced = splitter.update('```js\nconsole.log(1)\n```\n')
    expect(replaced.blocks).toHaveLength(0)
    expect(replaced.tail).toBe('```js\nconsole.log(1)\n```\n')
    expect(replaced.openFence).toBeNull()
  })

  it('同一稳定块在后续增量中保持同一对象/文本（React 引用复用基础）', () => {
    const splitter = new IncrementalMarkdownSplitter()
    const base = '第一段。'.repeat(700) + '\n\n' + '第二段。'.repeat(700) + '\n\n'
    const first = splitter.update(base)
    expect(first.blocks).toHaveLength(1)
    const blockText = first.blocks[0]!.text
    // 追加大量内容后旧稳定块仍是同一段文本，且不会重新切分/替换
    const second = splitter.update(base + '第三段。'.repeat(700) + '\n\n' + '第四段')
    expect(second.blocks[0]!.text).toBe(blockText)
  })
})
