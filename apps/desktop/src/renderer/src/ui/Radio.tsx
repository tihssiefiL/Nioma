import { useId } from 'react'
import type { ReactNode } from 'react'
import { useControllableState } from './hooks'
import type { ChoiceOption } from './Checkbox'

/* ------------------------------------------------------------------ */
/* Radio                                                               */
/* ------------------------------------------------------------------ */

export interface RadioProps {
  value: string
  checked?: boolean
  defaultChecked?: boolean
  disabled?: boolean
  name?: string
  onChange?: (value: string) => void
  children?: ReactNode
  description?: ReactNode
  className?: string
  'aria-label'?: string
}

export function Radio({
  value,
  checked,
  defaultChecked = false,
  disabled = false,
  name,
  onChange,
  children,
  description,
  className,
  'aria-label': ariaLabel,
}: RadioProps): React.JSX.Element {
  const [selected, setSelected] = useControllableState<boolean>({
    value: checked,
    defaultValue: defaultChecked,
    onChange: (next) => {
      if (next) onChange?.(value)
    },
  })
  const fallbackId = useId()
  const inputId = `ui-radio-${value}-${fallbackId}`

  return (
    <label
      className={`ui-radio${disabled ? ' is-disabled' : ''}${className ? ` ${className}` : ''}`}
      htmlFor={inputId}
    >
      <input
        id={inputId}
        type="radio"
        className="ui-choice-input"
        name={name}
        value={value}
        checked={selected}
        disabled={disabled}
        aria-label={ariaLabel ?? (typeof children === 'string' ? children : undefined)}
        onChange={(event) => setSelected(event.target.checked)}
      />
      <span className="ui-radio-dot" aria-hidden="true" />
      {children !== undefined || description !== undefined ? (
        <span className="ui-choice-text">
          <span className="ui-choice-label">{children}</span>
          {description !== undefined ? <span className="ui-choice-desc">{description}</span> : null}
        </span>
      ) : null}
    </label>
  )
}

/* ------------------------------------------------------------------ */
/* Radio group                                                         */
/* ------------------------------------------------------------------ */

export interface RadioGroupProps {
  options: ChoiceOption[]
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
  disabled?: boolean
  direction?: 'vertical' | 'horizontal'
  /** Shared native name; auto-generated when omitted. */
  name?: string
  className?: string
  'aria-label'?: string
}

export function RadioGroup({
  options,
  value,
  defaultValue,
  onChange,
  disabled = false,
  direction = 'vertical',
  name,
  className,
  'aria-label': ariaLabel,
}: RadioGroupProps): React.JSX.Element {
  const fallbackName = useId()
  const [selected, setSelected] = useControllableState<string>({
    value,
    defaultValue: defaultValue ?? '',
    onChange,
  })

  return (
    <div
      className={`ui-choice-group ui-choice-group-${direction}${className ? ` ${className}` : ''}`}
      role="radiogroup"
      aria-label={ariaLabel}
    >
      {options.map((option) => (
        <Radio
          key={option.value}
          value={option.value}
          name={name ?? `ui-radio-${fallbackName}`}
          checked={selected === option.value}
          disabled={disabled || option.disabled}
          description={option.description}
          onChange={setSelected}
        >
          {option.label}
        </Radio>
      ))}
    </div>
  )
}
