import type { ClipboardEvent, KeyboardEvent, Ref } from 'react'
import { useControllableState } from './hooks'

export interface InputProps {
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
  type?: 'text' | 'password' | 'url' | 'email' | 'search'
  inputMode?: 'text' | 'numeric' | 'decimal'
  /** `md` matches form fields, `sm` matches panel and inline editors. */
  size?: 'sm' | 'md'
  placeholder?: string
  disabled?: boolean
  readOnly?: boolean
  maxLength?: number
  spellCheck?: boolean
  autoComplete?: string
  autoFocus?: boolean
  className?: string
  id?: string
  name?: string
  'aria-label'?: string
  'aria-describedby'?: string
  'aria-invalid'?: boolean
  onFocus?: () => void
  onBlur?: () => void
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void
  onPaste?: (event: ClipboardEvent<HTMLInputElement>) => void
  /** Focus targets (dialogs that focus a field on open) still get the element. */
  ref?: Ref<HTMLInputElement>
}

/**
 * Single-line text field.
 *
 * Every form used to style a native `<input>` through its own contextual rule
 * (`.channel-form input`, `.side-todo-form input`, …), which is how the MCP form
 * ended up with an unstyled `textarea` next to styled inputs: appearance lived
 * in each container instead of the control. This primitive owns it once, so a
 * field looks the same wherever it is dropped.
 */
export function Input({
  value,
  defaultValue,
  onChange,
  type = 'text',
  inputMode,
  size = 'md',
  placeholder,
  disabled = false,
  readOnly = false,
  maxLength,
  spellCheck,
  autoComplete,
  autoFocus,
  className,
  id,
  name,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  onFocus,
  onBlur,
  onKeyDown,
  onPaste,
  ref,
}: InputProps): React.JSX.Element {
  const [text, setText] = useControllableState<string>({
    value,
    defaultValue: defaultValue ?? '',
    onChange,
  })

  return (
    <input
      ref={ref}
      id={id}
      name={name}
      type={type}
      inputMode={inputMode}
      className={`ui-input${size === 'sm' ? ' ui-input-sm' : ''}${
        className ? ` ${className}` : ''
      }`}
      value={text}
      placeholder={placeholder}
      disabled={disabled}
      readOnly={readOnly}
      maxLength={maxLength}
      spellCheck={spellCheck}
      autoComplete={autoComplete}
      autoFocus={autoFocus}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      aria-invalid={ariaInvalid}
      onChange={(event) => setText(event.target.value)}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
    />
  )
}
