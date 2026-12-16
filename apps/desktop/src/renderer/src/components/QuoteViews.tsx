import { selectionQuoteSourceLabel, type SelectionQuote } from '@nioma/protocol'
import type { QuoteDraft } from '../atoms/quote-drafts'

/**
 * 用户消息里的引用块：把「当时引用了哪段原文」随消息一起留在历史里。
 */
export function MessageQuotes({
  quotes,
}: {
  quotes?: readonly SelectionQuote[]
}): React.JSX.Element | null {
  if (!quotes || quotes.length === 0) return null
  return (
    <div className="message-quotes" aria-label="本轮引用的原文">
      {quotes.map((quote, index) => (
        <blockquote
          className="message-quote"
          key={`${index}-${quote.turnId ?? 'quote'}`}
        >
          <span className="message-quote-source">
            引用 · {selectionQuoteSourceLabel(quote)}
          </span>
          <span className="message-quote-text">{quote.text}</span>
        </blockquote>
      ))}
    </div>
  )
}

/**
 * 输入区上方的引用草稿：发送前可以核对原文并随时移除。
 */
export function ComposerQuoteChip({
  draft,
  index,
  onRemove,
}: {
  draft: QuoteDraft
  index: number
  onRemove: () => void
}): React.JSX.Element {
  return (
    <div className="quote-chip">
      <span className="quote-chip-bar" aria-hidden="true" />
      <div className="quote-chip-body">
        <span className="quote-chip-source">
          引用 · {selectionQuoteSourceLabel(draft)}
        </span>
        <span className="quote-chip-text" title={draft.text}>
          {draft.text}
        </span>
      </div>
      <button
        type="button"
        className="quote-chip-remove"
        onClick={onRemove}
        aria-label={`移除第 ${index + 1} 段引用`}
        title="移除这段引用"
      >
        ×
      </button>
    </div>
  )
}
