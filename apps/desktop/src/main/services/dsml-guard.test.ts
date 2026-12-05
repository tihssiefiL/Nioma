import { describe, expect, it } from 'vitest'
import { DsmlStreamFilter, stripDsmlBlocks, tidyStrippedText } from './dsml-guard'

/** The exact leak observed in the wild (turn chat screenshot). */
const LEAKED = [
  '好的，我来看一下目录内容：',
  '<|DSML|calls>',
  '<|DSML|invoke name="bash">',
  '<|DSML|parameter name="command" string="true">ls /Users/demo/project && head -40 /Users/demo/project/package.json</|DSML|parameter>',
  '</|DSML|invoke>',
  '</|DSML|calls>',
  '',
  '以上是目录内容。',
].join('\n')

describe('stripDsmlBlocks', () => {
  it('removes a complete leaked block and keeps surrounding prose', () => {
    const cleaned = stripDsmlBlocks(LEAKED)
    expect(cleaned).not.toContain('|DSML')
    expect(cleaned).toContain('好的，我来看一下目录内容：')
    expect(cleaned).toContain('以上是目录内容。')
    expect(cleaned).not.toContain('ls /Users/demo')
  })

  it('removes an unterminated block up to the end of the text', () => {
    // The newline before the block is prose and stays; the orphan blank line
    // it leaves behind is tidied separately by tidyStrippedText.
    const cleaned = stripDsmlBlocks('前缀文本\n<|DSML|calls>\n<|DSML|invoke name="read">')
    expect(cleaned).toBe('前缀文本\n')
    expect(tidyStrippedText(cleaned)).toBe('前缀文本')
  })

  it('swallows stray close tags appearing outside any block', () => {
    const cleaned = stripDsmlBlocks('A</|DSML|parameter>B')
    expect(cleaned).toBe('AB')
  })

  it('treats markup-lookalike prose as ordinary text', () => {
    const prose = 'less 与 cat：a < b 且 2>&1 重定向，标记 <div> 不是工具调用。'
    expect(stripDsmlBlocks(prose)).toBe(prose)
  })

  it('handles multiple consecutive blocks', () => {
    const cleaned = stripDsmlBlocks(
      '第一段<|DSML|invoke name="a">x</|DSML|invoke>中间<|DSML|invoke name="b">y</|DSML|invoke>第二段',
    )
    expect(cleaned).toBe('第一段中间第二段')
  })

  it('suppresses nested structures by matching the outer name only', () => {
    const cleaned = stripDsmlBlocks('A<|DSML|calls><|DSML|parameter name="q">v</|DSML|parameter></|DSML|calls>B')
    expect(cleaned).toBe('AB')
  })
})

describe('DsmlStreamFilter', () => {
  it('passes clean text straight through', () => {
    const filter = new DsmlStreamFilter()
    expect(filter.push('你好，我是 Nioma')).toBe('你好，我是 Nioma')
    expect(filter.flush()).toBe('')
  })

  it('holds back a partial marker tail and releases it once disproven', () => {
    const filter = new DsmlStreamFilter()
    // '<' could still start '<|DSML|' — held; '3' disproves it, so the held
    // text plus the new delta flow out together.
    expect(filter.push('a <')).toBe('a ')
    expect(filter.push('3 是质数')).toBe('<3 是质数')
    expect(filter.flush()).toBe('')
  })

  it('matches the strip result for every possible single split point', () => {
    const expected = stripDsmlBlocks(LEAKED)
    for (let cut = 0; cut <= LEAKED.length; cut += 1) {
      const filter = new DsmlStreamFilter()
      const first = filter.push(LEAKED.slice(0, cut))
      const second = filter.push(LEAKED.slice(cut))
      const total = first + second + filter.flush()
      expect(`${total} (cut=${cut})`).toBe(`${expected} (cut=${cut})`)
    }
  })

  it('matches the strip result for random three-way splits', () => {
    const expected = stripDsmlBlocks(LEAKED)
    let seed = 20261204
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    for (let trial = 0; trial < 500; trial += 1) {
      const a = Math.floor(random() * LEAKED.length)
      const b = Math.floor(random() * LEAKED.length)
      const [x, y] = a <= b ? [a, b] : [b, a]
      const filter = new DsmlStreamFilter()
      const total =
        filter.push(LEAKED.slice(0, x)) +
        filter.push(LEAKED.slice(x, y)) +
        filter.push(LEAKED.slice(y)) +
        filter.flush()
      expect(`${total} (trial=${trial})`).toBe(`${expected} (trial=${trial})`)
    }
  })

  it('emits nothing while a block is being swallowed, even mid-delta', () => {
    const filter = new DsmlStreamFilter()
    let out = filter.push('开始<|DSML|calls>\n<|DSML|invoke')
    out += filter.push(' name="bash"><|DSML|parameter name="command">rm -rf /</|DSML|parameter>')
    out += filter.push('</|DSML|invoke></|DSML|calls>结束')
    expect(out).toBe('开始结束')
    expect(filter.flush()).toBe('')
  })
})

describe('tidyStrippedText', () => {
  it('collapses blank-line runs and trailing padding a block left behind', () => {
    expect(tidyStrippedText('前文\n\n\n\n后文\n\n')).toBe('前文\n\n后文')
    expect(tidyStrippedText('行尾空白   \n下一行')).toBe('行尾空白\n下一行')
  })
})
