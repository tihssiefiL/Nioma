import { useEffect, useId, useRef } from 'react'
import type { ReactNode } from 'react'
import { useControllableState } from './hooks'
import { CheckIcon, MinusIcon } from './icons'

/* ------------------------------------------------------------------ */
/* Checkbox                                                            */
/* ------------------------------------------------------------------ */

export interface CheckboxProps {
  checked?: boolean
  defaultChecked?: boolean
  /** Renders a dash: "some, but not all" children are selected. */
  indeterminate?: boolean
  disabled?: boolean
  onChange?: (checked: boolean) => void
  children?: ReactNode
  /** Second line under the label, muted. */
  description?: ReactNode
  className?: string
  id?: string
  name?: string
  'aria-label'?: string
}

export function Checkbox({
  checked,
  defaultChecked = false,
  indeterminate = false,
  disabled = false,
  onChange,
  children,
  description,
  className,
  id,
  name,
  'aria-label': ariaLabel,
}: CheckboxProps): React.JSX.Element {
  const [value, setValue] = useControllableState<boolean>({
    value: checked,
    defaultValue: defaultChecked,
    onChange,
  })
  const inputRef = useRef<HTMLInputElement>(null)
  const fallbackId = useId()
  const inputId = id ?? fallbackId

  // `indeterminate` is a DOM property, not an attribute, so it cannot be
  // expressed in JSX and has to be assigned on the input element.
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate
  }, [indeterminate])

  return (
    <label
      className={`ui-checkbox${disabled ? ' is-disabled' : ''}${className ? ` ${className}` : ''}`}
      htmlFor={inputId}
    >
      <input
        ref={inputRef}
        id={inputId}
        type="checkbox"
        name={name}
        className="ui-choice-input"
        checked={value}
        disabled={disabled}
        aria-label={ariaLabel ?? (typeof children === 'string' ? children : undefined)}
        onChange={(event) => setValue(event.target.checked)}
      />
      <span className="ui-checkbox-box" aria-hidden="true">
        {indeterminate ? <MinusIcon /> : value ? <CheckIcon /> : null}
      </span>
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
/* Checkbox group                                                      */
/* ------------------------------------------------------------------ */

export interface ChoiceOption {
  value: string
  label: ReactNode
  description?: ReactNode
  disabled?: boolean
}

export interface CheckboxGroupProps {
  options: ChoiceOption[]
  value?: string[]
  defaultValue?: string[]
  onChange?: (value: string[]) => void
  disabled?: boolean
  /** Stack (default) or wrap into a row. */
  direction?: 'vertical' | 'horizontal'
  className?: string
  'aria-label'?: string
}

export function CheckboxGroup({
  options,
  value,
  defaultValue = [],
  onChange,
  disabled = false,
  direction = 'vertical',
  className,
  'aria-label': ariaLabel,
}: CheckboxGroupProps): React.JSX.Element {
  const [selected, setSelected] = useControllableState<string[]>({
    value,
    defaultValue,
    onChange,
  })

  function toggle(option: ChoiceOption, next: boolean): void {
    if (next) {
      if (selected.includes(option.value)) return
      setSelected([...selected, option.value])
      return
    }
    setSelected(selected.filter((item) => item !== option.value))
  }

  return (
    <div
      className={`ui-choice-group ui-choice-group-${direction}${className ? ` ${className}` : ''}`}
      role="group"
      aria-label={ariaLabel}
    >
      {options.map((option) => (
        <Checkbox
          key={option.value}
          checked={selected.includes(option.value)}
          disabled={disabled || option.disabled}
          description={option.description}
          onChange={(next) => toggle(option, next)}
        >
          {option.label}
        </Checkbox>
      ))}
    </div>
  )
}
