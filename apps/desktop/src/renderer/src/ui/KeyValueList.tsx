import { useMemo, useRef } from 'react'
import { Input } from './Input'

export interface KeyValueEntry {
  key: string
  value: string
}

export interface KeyValueListProps {
  value: KeyValueEntry[]
  onChange: (next: KeyValueEntry[]) => void
  keyPlaceholder?: string
  valuePlaceholder?: string
  addLabel?: string
  emptyLabel?: string
  /** `md` matches form fields, `sm` matches panel and inline editors. */
  size?: 'sm' | 'md'
  disabled?: boolean
  'aria-label'?: string
}

/** `KEY=VALUE` on each line becomes one row; anything without `=` is kept as a key. */
function parsePasted(text: string): KeyValueEntry[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const separator = line.indexOf('=')
      if (separator < 0) return { key: line, value: '' }
      return { key: line.slice(0, separator).trim(), value: line.slice(separator + 1).trim() }
    })
}

/**
 * Editable list of key/value pairs (environment variables, HTTP headers).
 *
 * The previous `KEY=VALUE` per line textarea could not show a malformed line,
 * silently accepted duplicates, and made a row's removal a text edit. Rows give
 * each pair its own fields and one delete button, and duplicates are marked
 * before saving instead of overwriting one another.
 */
export function KeyValueList({
  value,
  onChange,
  keyPlaceholder = 'KEY',
  valuePlaceholder = 'VALUE',
  addLabel = '添加一行',
  emptyLabel,
  size = 'md',
  disabled = false,
  'aria-label': ariaLabel,
}: KeyValueListProps): React.JSX.Element {
  const keyInputs = useRef<Array<HTMLInputElement | null>>([])
  const valueInputs = useRef<Array<HTMLInputElement | null>>([])

  /** Keys used more than once; both rows are marked, saving is refused. */
  const duplicates = useMemo(() => {
    const counts = new Map<string, number>()
    for (const entry of value) {
      const key = entry.key.trim()
      if (!key) continue
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([key]) => key))
  }, [value])

  function add(focusIndex = value.length): void {
    onChange([...value, { key: '', value: '' }])
    requestAnimationFrame(() => keyInputs.current[focusIndex]?.focus())
  }

  function update(index: number, patch: Partial<KeyValueEntry>): void {
    onChange(value.map((entry, entryIndex) => (entryIndex === index ? { ...entry, ...patch } : entry)))
  }

  function remove(index: number): void {
    onChange(value.filter((_, entryIndex) => entryIndex !== index))
    const next = Math.min(index, value.length - 2)
    if (next >= 0) requestAnimationFrame(() => keyInputs.current[next]?.focus())
  }

  function onPaste(event: React.ClipboardEvent<HTMLInputElement>, index: number): void {
    const text = event.clipboardData.getData('text')
    if (!text.includes('\n')) return
    const rows = parsePasted(text)
    if (rows.length === 0) return

    event.preventDefault()
    const next = [...value]
    next.splice(index, 1, ...rows)
    onChange(next)
  }

  return (
    <div className={`ui-list ui-kv-list ui-list-${size}`} role="group" aria-label={ariaLabel}>
      {value.length === 0 && emptyLabel ? <p className="ui-list-empty">{emptyLabel}</p> : null}

      {value.map((entry, index) => {
        const key = entry.key.trim()
        const duplicated = key !== '' && duplicates.has(key)
        const missingKey = key === '' && entry.value.trim() !== ''
        return (
          <div className="ui-list-row ui-kv-row" key={index}>
            <Input
              ref={(node) => {
                keyInputs.current[index] = node
              }}
              className="ui-kv-key"
              size={size}
              value={entry.key}
              disabled={disabled}
              placeholder={keyPlaceholder}
              aria-label={ariaLabel ? `${ariaLabel}第 ${index + 1} 行名称` : undefined}
              aria-invalid={duplicated || missingKey}
              spellCheck={false}
              onChange={(text) => update(index, { key: text })}
              onPaste={(event) => onPaste(event, index)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                valueInputs.current[index]?.focus()
              }}
            />
            <Input
              ref={(node) => {
                valueInputs.current[index] = node
              }}
              className="ui-kv-value"
              size={size}
              value={entry.value}
              disabled={disabled}
              placeholder={valuePlaceholder}
              aria-label={ariaLabel ? `${ariaLabel}第 ${index + 1} 行取值` : undefined}
              aria-invalid={duplicated || missingKey}
              spellCheck={false}
              onChange={(text) => update(index, { value: text })}
              onPaste={(event) => onPaste(event, index)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                // Enter on the last row appends; elsewhere it walks the list.
                event.preventDefault()
                if (index === value.length - 1) add()
                else keyInputs.current[index + 1]?.focus()
              }}
            />
            <button
              type="button"
              className="ui-list-remove"
              disabled={disabled}
              aria-label={ariaLabel ? `删除${ariaLabel}第 ${index + 1} 行` : '删除这一行'}
              title="删除这一行"
              onClick={() => remove(index)}
            >
              ×
            </button>
          </div>
        )
      })}

      {duplicates.size > 0 ? (
        <p className="ui-list-error" role="alert">
          名称重复：{[...duplicates].join('、')}——换成不同的名称才能保存
        </p>
      ) : null}

      <button type="button" className="ui-list-add" disabled={disabled} onClick={() => add()}>
        + {addLabel}
      </button>
    </div>
  )
}
