import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Portal } from './Portal'
import {
  useAnchoredPosition,
  useControllableState,
  useDismissLayer,
  useOutsideClick,
  type PopoverPlacement,
} from './hooks'
import { ChevronDownIcon, ChevronRightIcon, CloseIcon } from './icons'

export interface CascaderOption {
  value: string
  label: ReactNode
  children?: CascaderOption[]
  disabled?: boolean
}

export interface CascaderProps {
  options: CascaderOption[]
  /** Selected path of values, root first. */
  value?: string[]
  defaultValue?: string[]
  onChange?: (value: string[], nodes: CascaderOption[]) => void
  placeholder?: string
  disabled?: boolean
  clearable?: boolean
  size?: 'sm' | 'md'
  className?: string
  'aria-label'?: string
  placement?: PopoverPlacement
  /** Commit intermediate levels too, not just leaves. */
  changeOnSelect?: boolean
  /** Expand a level on hover instead of click. */
  expandTrigger?: 'click' | 'hover'
  separator?: string
}

function labelText(label: ReactNode): string {
  return typeof label === 'string' || typeof label === 'number' ? String(label) : ''
}

function findNode(options: CascaderOption[], path: string[]): CascaderOption[] {
  const nodes: CascaderOption[] = []
  let level: CascaderOption[] | undefined = options
  for (const value of path) {
    const node: CascaderOption | undefined = level?.find((option) => option.value === value)
    if (!node) break
    nodes.push(node)
    level = node.children
  }
  return nodes
}

/**
 * Column-by-column cascading picker. Each click drills into the next level;
 * a leaf commits and closes. Shows the chosen path, joined by a separator.
 */
export function Cascader({
  options,
  value,
  defaultValue = [],
  onChange,
  placeholder = '请选择',
  disabled = false,
  clearable = false,
  size = 'md',
  className,
  'aria-label': ariaLabel,
  placement = 'bottom-start',
  changeOnSelect = false,
  expandTrigger = 'click',
  separator = ' / ',
}: CascaderProps): React.JSX.Element {
  const [selected, setSelected] = useControllableState<string[]>({ value, defaultValue })
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState<string[]>(selected)
  const triggerRef = useRef<HTMLDivElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const baseId = useId()

  const position = useAnchoredPosition({ open, triggerRef, popupRef, placement, matchWidth: true, maxHeight: 320 })

  const columns = useMemo(() => {
    const result: CascaderOption[][] = [options]
    let level = options
    for (const step of expanded) {
      const node = level.find((option) => option.value === step)
      if (!node?.children?.length) break
      level = node.children
      result.push(level)
    }
    return result
  }, [options, expanded])

  const selectedNodes = useMemo(() => findNode(options, selected), [options, selected])

  function commit(path: string[]): void {
    setSelected(path)
    onChange?.(path, findNode(options, path))
  }

  function openPopup(): void {
    if (disabled) return
    setExpanded(selected)
    setOpen(true)
  }

  function closePopup(refocus = true): void {
    setOpen(false)
    if (refocus) triggerRef.current?.focus()
  }

  function pick(option: CascaderOption, depth: number): void {
    if (option.disabled) return
    const nextPath = [...expanded.slice(0, depth), option.value]
    const hasChildren = Boolean(option.children?.length)
    if (hasChildren) {
      setExpanded(nextPath)
      if (changeOnSelect) commit(nextPath)
      return
    }
    setExpanded(nextPath)
    commit(nextPath)
    closePopup()
  }

  useOutsideClick([triggerRef, popupRef], open, () => closePopup(false))
  useDismissLayer(open, () => closePopup())

  useEffect(() => {
    if (open) triggerRef.current?.focus()
  }, [open])

  const display = selectedNodes.map((node) => node.label)

  return (
    <>
      <div
        ref={triggerRef}
        className={[
          'ui-select',
          'ui-cascader',
          `ui-select-${size}`,
          open ? 'is-open' : '',
          disabled ? 'is-disabled' : '',
          className ?? '',
        ]
          .filter(Boolean)
          .join(' ')}
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        aria-disabled={disabled || undefined}
        tabIndex={disabled ? -1 : 0}
        onClick={() => (open ? closePopup() : openPopup())}
        onKeyDown={(event) => {
          if (disabled) return
          if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown') {
            event.preventDefault()
            if (open) closePopup()
            else openPopup()
          }
        }}
      >
        <div className="ui-select-values">
          {display.length === 0 ? (
            <span className="ui-select-placeholder">{placeholder}</span>
          ) : (
            <span className="ui-cascader-path">
              {display.map((label, index) => (
                <span key={`${selected[index]}-${index}`} className="ui-cascader-crumb">
                  {index > 0 ? <span className="ui-cascader-sep">{separator.trim()}</span> : null}
                  {label}
                </span>
              ))}
            </span>
          )}
        </div>
        <span className="ui-select-affix">
          {clearable && display.length > 0 && !disabled ? (
            <button
              type="button"
              className="ui-select-clear"
              aria-label="清除选择"
              title="清除"
              onClick={(event) => {
                event.stopPropagation()
                commit([])
                setExpanded([])
              }}
            >
              <CloseIcon />
            </button>
          ) : null}
          <span className="ui-select-chevron" aria-hidden="true">
            <ChevronDownIcon />
          </span>
        </span>
      </div>

      {open ? (
        <Portal>
          <div ref={popupRef} className="ui-popover ui-cascader-popover" style={position}>
            <div className="ui-cascader-columns" role="listbox" aria-label={ariaLabel}>
              {columns.map((column, depth) => (
                <div key={`${baseId}-col-${depth}`} className="ui-cascader-column" role="group">
                  {column.map((option) => {
                    const active = expanded[depth] === option.value
                    const hasChildren = Boolean(option.children?.length)
                    return (
                      <div
                        key={option.value}
                        className={[
                          'ui-cascader-option',
                          active ? 'is-active' : '',
                          option.disabled ? 'is-disabled' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        role="option"
                        aria-selected={active}
                        aria-disabled={option.disabled || undefined}
                        onClick={() => pick(option, depth)}
                        onMouseEnter={() => {
                          if (expandTrigger === 'hover' && hasChildren && !option.disabled) {
                            setExpanded([...expanded.slice(0, depth), option.value])
                          }
                        }}
                      >
                        <span className="ui-cascader-option-label">{option.label}</span>
                        {hasChildren ? (
                          <span className="ui-cascader-arrow" aria-hidden="true">
                            <ChevronRightIcon />
                          </span>
                        ) : null}
                      </div>
                    )
                  })}
                  {column.length === 0 ? <div className="ui-select-empty">暂无选项</div> : null}
                </div>
              ))}
            </div>
            <div className="ui-cascader-hint">
              {selectedNodes.length > 0 ? (
                <span>
                  当前：{selectedNodes.map((node) => labelText(node.label) || '…').join(separator.trim())}
                </span>
              ) : (
                <span>逐级选择{changeOnSelect ? '，也可直接选中中间层' : '到末级'}</span>
              )}
            </div>
          </div>
        </Portal>
      ) : null}
    </>
  )
}
