/**
 * 流式 Markdown 增量解析器（第十四轮）。
 *
 * 第十三轮的 `splitStableMarkdown(text)` 每个增量都完整 split/扫描全部文本，
 * 长文本（5 万 / 10 万 / 50 万字符）会退化成 O(n²)。这里改为持久化扫描状态：
 * - 追加式更新只扫描新增字符，已扫描过的稳定块不再重扫；
 * - 仅在代码围栏外空行处切分稳定块，且保持列表/表格/引用连续块不被切断；
 * - 未闭合代码围栏单独记录起点/语言，只把围栏内容作为代码块渲染，不再每次让
 *   Markdown 解析器重解析整段增长中的代码；
 * - 文本被替换/回退（分叉、撤销、重新生成）时自动重置扫描状态；
 * - 单个组件只持有一个解析器实例，不引入跨会话/无限缓存。
 */

export interface StableBlock {
  key: number
  text: string
}

export interface OpenFence {
  /** 围栏前仍在尾部里的普通 Markdown 文本（可能为空）。 */
  prefix: string
  language: string
  code: string
}

export interface StreamingSplit {
  blocks: StableBlock[]
  tail: string
  openFence: OpenFence | null
}

const MIN_STABLE_BLOCK_CHARS = 2048

function isListStart(line: string): boolean {
  return /^\s{0,3}(?:[-*+]|\d+[.)])\s+/.test(line)
}

export class IncrementalMarkdownSplitter {
  private text = ''
  private blocks: StableBlock[] = []
  private key = 0
  private tailStart = 0
  private scanOffset = 0
  private pendingLineSearchFrom = 0
  private inFence = false
  private fenceChar = ''
  private fenceLength = 0
  private lastNonBlank = ''
  private pendingBlank = false
  private openFenceStart = -1
  private openFenceLanguage = ''
  private openFenceLineLength = 0
  /** 累计处理过的字符数（诊断/测试用：增量解析应接近总长度而不是 n²）。 */
  scannedCharacters = 0

  reset(): void {
    this.text = ''
    this.blocks = []
    this.key = 0
    this.tailStart = 0
    this.scanOffset = 0
    this.pendingLineSearchFrom = 0
    this.inFence = false
    this.fenceChar = ''
    this.fenceLength = 0
    this.lastNonBlank = ''
    this.pendingBlank = false
    this.openFenceStart = -1
    this.openFenceLanguage = ''
    this.openFenceLineLength = 0
    this.scannedCharacters = 0
  }

  /**
   * 追加更新：`text` 必须是上次文本的超集（否则重置）。
   * `final=true` 用于一次性解析（把最后一行未以换行结尾的内容也纳入判断）。
   */
  update(text: string, final = false): StreamingSplit {
    if (this.text.length > 0 && (!text.startsWith(this.text) || text.length < this.text.length)) {
      this.reset()
    }
    const previousLength = this.text.length
    this.text = text

    let searchFrom = Math.max(this.scanOffset, Math.min(previousLength, text.length))
    if (searchFrom < this.scanOffset) searchFrom = this.scanOffset
    let lineStart = this.scanOffset
    while (true) {
      const newline = text.indexOf('\n', searchFrom)
      if (newline < 0) break
      const line = text.slice(lineStart, newline)
      this.processLine(line, lineStart, newline + 1)
      lineStart = newline + 1
      this.scanOffset = lineStart
      searchFrom = lineStart
    }
    if (final && this.scanOffset < text.length) {
      const start = this.scanOffset
      this.processLine(text.slice(start), start, text.length)
      this.scanOffset = text.length
    }
    this.pendingLineSearchFrom = Math.max(this.scanOffset, text.length)
    return this.result()
  }

  private processLine(line: string, lineStart: number, _nextOffset: number): void {
    this.scannedCharacters += line.length + 1
    if (this.pendingBlank) {
      const trimmed = line.trim()
      if (trimmed === '') return
      this.pendingBlank = false
      const keepTogether =
        isListStart(line) ||
        trimmed.startsWith('|') ||
        trimmed.startsWith('>') ||
        (isListStart(this.lastNonBlank) && /^\s{2,}/.test(line))
      if (!keepTogether) {
        const candidateLength = lineStart - this.tailStart
        if (candidateLength >= MIN_STABLE_BLOCK_CHARS) {
          const blockText = this.text.slice(this.tailStart, lineStart)
          if (blockText.trim()) this.blocks.push({ key: this.key, text: blockText })
          this.key += 1
          this.tailStart = lineStart
          this.lastNonBlank = ''
        }
      }
    }
    if (!this.inFence) {
      const opening = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
      if (opening?.[1]) {
        this.inFence = true
        this.fenceChar = opening[1][0] ?? '`'
        this.fenceLength = opening[1].length
        this.openFenceStart = lineStart
        this.openFenceLanguage =
          /^\s{0,3}(?:`{3,}|~{3,})\s*([^\s`]*)/.exec(line)?.[1]?.trim() ?? ''
        this.openFenceLineLength = line.length
      }
    } else if (this.isClosingFence(line)) {
      this.inFence = false
      this.openFenceStart = -1
    }
    if (line.trim()) this.lastNonBlank = line.trim()
    if (!this.inFence && line.trim() === '') this.pendingBlank = true
  }

  private isClosingFence(line: string): boolean {
    // 只允许行首最多 3 个空格 + 全同围栏字符 + 行尾空白。
    const match = /^\s{0,3}(`+|~+)\s*$/.exec(line)
    if (!match?.[1]) return false
    const run = match[1]
    if (run[0] !== this.fenceChar) return false
    return run.length >= this.fenceLength
  }

  private result(): StreamingSplit {
    const text = this.text
    const tail = text.slice(this.tailStart)
    let openFence: OpenFence | null = null
    if (this.inFence && this.openFenceStart >= this.tailStart) {
      const codeStart = Math.min(text.length, this.openFenceStart + this.openFenceLineLength + 1)
      openFence = {
        prefix: text.slice(this.tailStart, this.openFenceStart),
        language: this.openFenceLanguage,
        code: text.slice(codeStart),
      }
    }
    return { blocks: this.blocks, tail, openFence }
  }
}

/** 纯函数版本（兼容旧调用/测试）：一次性切分已闭合稳定块与尾部。 */
export function splitStableMarkdown(text: string): { blocks: StableBlock[]; tail: string } {
  const splitter = new IncrementalMarkdownSplitter()
  const result = splitter.update(text, true)
  return { blocks: result.blocks, tail: result.tail }
}
