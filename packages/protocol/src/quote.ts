/**
 * 会话内「划词引用」的数据形状。
 *
 * 用户在一轮对话里划选一段原文，随下一条消息一起发送：
 * 既用于界面展示「这条消息引用了哪一段」，也用于把这部分原文作为上下文
 * 注入本轮提示词。它只对这一轮成立，不改变后续轮次的上下文。
 */

/** 单轮最多引用几段：再多就不是追问，而是把整段对话搬进输入框。 */
export const MAX_SELECTION_QUOTES = 6

/** 单段引用原文的最大字符数；超出的部分截断，避免一条引用吃掉整个上下文窗口。 */
export const MAX_SELECTION_QUOTE_CHARS = 2000

export interface SelectionQuote {
  /** 被引用的原文（已去除首尾空白；超长部分由 {@link clampSelectionQuoteText} 截断）。 */
  text: string
  /** 来源消息的角色；跨消息选段时缺省。 */
  role?: 'user' | 'assistant'
  /** 来源轮次 id；仅作追溯标记，不要求一定能在当前分支上找到。 */
  turnId?: string
  /** 第几轮（从 1 开始），仅用于展示。 */
  turnNumber?: number
  /** 来源类型；缺省为对话里的划词引用，'terminal' 表示内置终端里选中的可见文本。 */
  source?: 'terminal' | 'service'
}

/** 引用来源的展示文案，界面与提示词共用同一套说法。 */
export function selectionQuoteSourceLabel(
  quote: Pick<SelectionQuote, 'role' | 'turnNumber' | 'source'>,
): string {
  if (quote.source === 'service') return '本地服务'
  if (quote.source === 'terminal') return '终端选中'
  const who = quote.role === 'assistant' ? 'Nioma' : quote.role === 'user' ? '你' : '对话节选'
  return quote.turnNumber ? `${who} · 第 ${quote.turnNumber} 轮` : who
}

/** 统一换行并去掉首尾空白；保留选区内部的空行与缩进。 */
export function normalizeSelectionQuoteText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim()
}

/**
 * 把选区文本裁到引用上限。
 *
 * 截断后的文本会带一个省略号，调用方据 `truncated` 决定要不要提示用户
 * 「选中内容较长，只引用了前面一部分」。
 */
export function clampSelectionQuoteText(
  text: string,
  max: number = MAX_SELECTION_QUOTE_CHARS,
): { text: string; truncated: boolean } {
  const normalized = normalizeSelectionQuoteText(text)
  if (normalized.length <= max) return { text: normalized, truncated: false }
  return { text: `${normalized.slice(0, max).trimEnd()}…`, truncated: true }
}

/**
 * 清洗来自 IPC 或持久化日志的引用数组。
 *
 * 只接受形状正确的项：文本必须是非空字符串，其余字段只接受已知取值；
 * 数量与长度都按协议上限收紧，不让一条伪造记录撑爆提示词。
 */
export function sanitizeSelectionQuotes(raw: unknown): SelectionQuote[] {
  if (!Array.isArray(raw)) return []
  const quotes: SelectionQuote[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    if (typeof record.text !== 'string') continue
    const { text } = clampSelectionQuoteText(record.text)
    if (!text) continue
    const role =
      record.role === 'user' || record.role === 'assistant' ? record.role : undefined
    const turnId =
      typeof record.turnId === 'string' && record.turnId.trim()
        ? record.turnId.trim()
        : undefined
    const turnNumber =
      typeof record.turnNumber === 'number' &&
      Number.isInteger(record.turnNumber) &&
      record.turnNumber > 0
        ? record.turnNumber
        : undefined
    const source: SelectionQuote['source'] = record.source === 'terminal' || record.source === 'service' ? record.source : undefined
    quotes.push({
      text,
      ...(role ? { role } : {}),
      ...(turnId ? { turnId } : {}),
      ...(turnNumber ? { turnNumber } : {}),
      ...(source ? { source } : {}),
    })
    if (quotes.length >= MAX_SELECTION_QUOTES) break
  }
  return quotes
}
