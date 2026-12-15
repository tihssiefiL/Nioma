import { useId } from 'react'
import type { ReactNode } from 'react'
import { useControllableState } from './hooks'

export interface SwitchProps {
  checked?: boolean
  defaultChecked?: boolean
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

/**
 * 二元开关。视觉上是滑动开关，语义仍是 `role="switch"` 的原生 checkbox，
 * 保留空格键切换、禁用态与读屏支持。
 */
export function Switch({
  checked,
  defaultChecked = false,
  disabled = false,
  onChange,
  children,
  description,
  className,
  id,
  name,
  'aria-label': ariaLabel,
}: SwitchProps): React.JSX.Element {
  const [value, setValue] = useControllableState<boolean>({
    value: checked,
    defaultValue: defaultChecked,
    onChange,
  })
  const fallbackId = useId()
  const inputId = id ?? fallbackId

  return (
    <label
      className={`ui-switch${disabled ? ' is-disabled' : ''}${className ? ` ${className}` : ''}`}
      htmlFor={inputId}
    >
      <input
        id={inputId}
        type="checkbox"
        role="switch"
        name={name}
        className="ui-switch-input"
        checked={value}
        disabled={disabled}
        aria-checked={value}
        aria-label={ariaLabel ?? (typeof children === 'string' ? children : undefined)}
        onChange={(event) => setValue(event.target.checked)}
      />
      <span className="ui-switch-track" aria-hidden="true">
        <span className="ui-switch-thumb" />
      </span>
      {children !== undefined || description !== undefined ? (
        <span className="ui-choice-text">
          {children !== undefined ? <span className="ui-choice-label">{children}</span> : null}
          {description !== undefined ? <span className="ui-choice-desc">{description}</span> : null}
        </span>
      ) : null}
    </label>
  )
}
