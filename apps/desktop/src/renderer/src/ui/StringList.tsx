import { useRef } from 'react'
import { Input } from './Input'

export interface StringListProps {
  value: string[]
  onChange: (next: string[]) => void
  placeholder?: string
  /** Label of the append button. */
  addLabel?: string
  /** Text shown when the list is empty; the add button still appears. */
  emptyLabel?: string
  /** `md` matches form fields, `sm` matches panel and inline editors. */
  size?: 'sm' | 'md'
  disabled?: boolean
  'aria-label'?: string
}

/**
 * Ordered list of plain strings.
 *
 * A multi-line textarea can hold the same data, but it cannot show which item
 * is which: a blank line, a pasted comment or a stray space silently becomes an
 * argument. One row per value makes each entry visible, removable and focused
 * on its own, and Enter extends the list the way such editors are expected to.
 */
export function StringList({
  value,
  onChange,
  placeholder,
  addLabel = '添加一项',
  emptyLabel,
  size = 'md',
  disabled = false,
  'aria-label': ariaLabel,
}: StringListProps): React.JSX.Element {
  const inputs = useRef<Array<HTMLInputElement | null>>([])

  function add(focusIndex = value.length): void {
    onChange([...value, ''])
    requestAnimationFrame(() => inputs.current[focusIndex]?.focus())
  }

  function update(index: number, text: string): void {
    onChange(value.map((item, itemIndex) => (itemIndex === index ? text : item)))
  }

  function remove(index: number): void {
    onChange(value.filter((_, itemIndex) => itemIndex !== index))
    // Focus the field that took its place, or the previous one at the end.
    const next = Math.min(index, value.length - 2)
    if (next >= 0) requestAnimationFrame(() => inputs.current[next]?.focus())
  }

  /** Pasting several lines fills several rows instead of one long value. */
  function onPaste(event: React.ClipboardEvent<HTMLInputElement>, index: number): void {
    const text = event.clipboardData.getData('text')
    if (!text.includes('\n')) return
    const lines = text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    if (lines.length === 0) return

    event.preventDefault()
    const next = [...value]
    next.splice(index, 1, ...lines)
    onChange(next)
  }

  return (
    <div className={`ui-list ui-list-${size}`} role="group" aria-label={ariaLabel}>
      {value.length === 0 && emptyLabel ? <p className="ui-list-empty">{emptyLabel}</p> : null}

      {value.map((item, index) => (
        <div className="ui-list-row" key={index}>
          <Input
            ref={(node) => {
              inputs.current[index] = node
            }}
            size={size}
            value={item}
            disabled={disabled}
            placeholder={placeholder}
            aria-label={ariaLabel ? `${ariaLabel} 第 ${index + 1} 项` : undefined}
            spellCheck={false}
            onChange={(text) => update(index, text)}
            onPaste={(event) => onPaste(event, index)}
            onKeyDown={(event) => {
              // Enter must never submit the surrounding form from a list cell.
              if (event.key !== 'Enter') return
              event.preventDefault()
              if (index === value.length - 1) add()
              else inputs.current[index + 1]?.focus()
            }}
          />
          <button
            type="button"
            className="ui-list-remove"
            disabled={disabled}
            aria-label={ariaLabel ? `删除${ariaLabel}第 ${index + 1} 项` : '删除这一项'}
            title="删除这一项"
            onClick={() => remove(index)}
          >
            ×
          </button>
        </div>
      ))}

      <button
        type="button"
        className="ui-list-add"
        disabled={disabled}
        onClick={() => add()}
      >
        + {addLabel}
      </button>
    </div>
  )
}
