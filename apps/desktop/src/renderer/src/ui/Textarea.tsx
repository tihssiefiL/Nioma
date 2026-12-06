import { useControllableState } from './hooks'

export interface TextareaProps {
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
  /** Visible rows; the control still grows with `resize="vertical"`. */
  rows?: number
  /** `md` matches form fields, `sm` matches panel and inline editors. */
  size?: 'sm' | 'md'
  /** `none` removes the resize grip, for short fixed-height editors. */
  resize?: 'vertical' | 'none'
  placeholder?: string
  disabled?: boolean
  readOnly?: boolean
  maxLength?: number
  className?: string
  id?: string
  name?: string
  spellCheck?: boolean
  'aria-label'?: string
  'aria-describedby'?: string
  onFocus?: () => void
  onBlur?: () => void
}

/**
 * Multi-line text field.
 *
 * Forms styled `input` and `select` through shared rules but left `textarea` to
 * the browser, so every multi-line box shipped default gray chrome and a resize
 * grip that ignored the theme. This primitive is the single place that owns that
 * appearance; keyboard behaviour is the native textarea's, which is what users
 * expect from a text field.
 */
export function Textarea({
  value,
  defaultValue,
  onChange,
  rows = 3,
  size = 'md',
  resize = 'vertical',
  placeholder,
  disabled = false,
  readOnly = false,
  maxLength,
  className,
  id,
  name,
  spellCheck,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  onFocus,
  onBlur,
}: TextareaProps): React.JSX.Element {
  const [text, setText] = useControllableState<string>({
    value,
    defaultValue: defaultValue ?? '',
    onChange,
  })

  return (
    <textarea
      id={id}
      name={name}
      className={`ui-textarea${size === 'sm' ? ' ui-textarea-sm' : ''}${
        resize === 'none' ? ' ui-textarea-fixed' : ''
      }${className ? ` ${className}` : ''}`}
      value={text}
      rows={rows}
      placeholder={placeholder}
      disabled={disabled}
      readOnly={readOnly}
      maxLength={maxLength}
      spellCheck={spellCheck}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      onChange={(event) => setText(event.target.value)}
      onFocus={onFocus}
      onBlur={onBlur}
    />
  )
}
