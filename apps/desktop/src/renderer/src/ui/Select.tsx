import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Portal } from './Portal'
import {
  useAnchoredPosition,
  useControllableState,
  useDismissLayer,
  useOutsideClick,
  type PopoverPlacement,
} from './hooks'
import { CheckIcon, ChevronDownIcon, CloseIcon, SearchIcon } from './icons'

export interface SelectOption {
  value: string
  label: ReactNode
  /** Secondary text, muted, under the label. */
  description?: ReactNode
  disabled?: boolean
  /** Leading glyph (file/folder icon, color dot…). */
  icon?: ReactNode
}

export interface SelectGroup {
  label: string
  options: SelectOption[]
}

export type SelectItem = SelectOption | SelectGroup

function isGroup(item: SelectItem): item is SelectGroup {
  return Array.isArray((item as SelectGroup).options)
}

interface BaseSelectProps {
  /** Flat options, or a mix of options and groups. */
  options: SelectItem[]
  placeholder?: string
  disabled?: boolean
  /** Adds a search field and filters on the label by default. */
  searchable?: boolean
  clearable?: boolean
  size?: 'sm' | 'md'
  className?: string
  id?: string
  'aria-label'?: string
  placement?: PopoverPlacement
  emptyText?: string
  /** Chips shown before collapsing into "+N"; defaults to 3. */
  maxTagCount?: number
  filterOption?: (option: SelectOption, query: string) => boolean
}

export interface SingleSelectProps extends BaseSelectProps {
  multiple?: false
  value?: string
  defaultValue?: string
  onChange?: (value: string, option: SelectOption | null) => void
}

export interface MultiSelectProps extends BaseSelectProps {
  multiple: true
  value?: string[]
  defaultValue?: string[]
  onChange?: (value: string[], options: SelectOption[]) => void
}

export type SelectProps = SingleSelectProps | MultiSelectProps

interface NormalizedGroup {
  label?: ReactNode
  options: SelectOption[]
}

function labelToText(label: ReactNode): string {
  if (typeof label === 'string') return label
  if (typeof label === 'number') return String(label)
  return ''
}

function defaultFilter(option: SelectOption, query: string): boolean {
  const text = `${labelToText(option.label)} ${labelToText(option.description)}`.toLowerCase()
  return text.includes(query.trim().toLowerCase())
}

/**
 * Dropdown with one implementation covering single, multiple, searchable and
 * grouped use. The popup is portalled and anchored to the trigger, so it works
 * inside scrolled panels and dialogs without being clipped.
 */
export function Select(props: SelectProps): React.JSX.Element {
  const {
    options,
    placeholder = '请选择',
    disabled = false,
    searchable = false,
    clearable = false,
    size = 'md',
    className,
    id,
    'aria-label': ariaLabel,
    placement = 'bottom-start',
    emptyText = '没有匹配项',
    maxTagCount = 3,
    filterOption = defaultFilter,
  } = props
  const multiple = props.multiple === true

  const [selectedRaw, setSelected] = useControllableState<string | string[]>({
    value: props.value as string | string[] | undefined,
    defaultValue: multiple
      ? ((props.defaultValue as string[] | undefined) ?? [])
      : ((props.defaultValue as string | undefined) ?? ''),
    // onChange is emitted by `commit` below, which can also resolve options.
  })

  const selectedValues = useMemo<string[]>(() => {
    if (multiple) return Array.isArray(selectedRaw) ? selectedRaw : []
    return typeof selectedRaw === 'string' && selectedRaw !== '' ? [selectedRaw] : []
  }, [multiple, selectedRaw])

  const normalized = useMemo<NormalizedGroup[]>(
    () => options.map((item) => (isGroup(item) ? item : { options: [item] })),
    [options],
  )

  const allOptions = useMemo(() => normalized.flatMap((group) => group.options), [normalized])
  const optionByValue = useMemo(
    () => new Map(allOptions.map((option) => [option.value, option])),
    [allOptions],
  )

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)

  const triggerRef = useRef<HTMLDivElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const baseId = useId()
  const listId = `${baseId}-list`
  const selectId = id ?? `${baseId}-select`

  const filteredGroups = useMemo<NormalizedGroup[]>(() => {
    const needle = query.trim()
    if (!needle) return normalized
    const groups: NormalizedGroup[] = []
    for (const group of normalized) {
      const matches = group.options.filter((option) => filterOption(option, needle))
      if (matches.length > 0) groups.push({ ...(group.label !== undefined ? { label: group.label } : {}), options: matches })
    }
    return groups
  }, [normalized, query, filterOption])

  const rows = useMemo(() => {
    const output: Array<
      | { kind: 'group'; key: string; label: ReactNode }
      | { kind: 'option'; key: string; option: SelectOption; index: number }
    > = []
    let index = 0
    filteredGroups.forEach((group, groupIndex) => {
      if (group.label !== undefined) output.push({ kind: 'group', key: `group-${groupIndex}`, label: group.label })
      for (const option of group.options) {
        output.push({ kind: 'option', key: option.value, option, index })
        index += 1
      }
    })
    return output
  }, [filteredGroups])

  const visibleOptions = useMemo(
    () => filteredGroups.flatMap((group) => group.options),
    [filteredGroups],
  )

  const position = useAnchoredPosition({
    open,
    triggerRef,
    popupRef,
    placement,
    matchWidth: true,
    maxHeight: 300,
  })

  const selectedOptions = useMemo(
    () => selectedValues.map((value) => optionByValue.get(value)).filter((option): option is SelectOption => Boolean(option)),
    [selectedValues, optionByValue],
  )
  const singleOption = multiple ? undefined : optionByValue.get(selectedValues[0] ?? '')
  const hasValue = selectedValues.length > 0

  function commit(nextValues: string[]): void {
    if (multiple) {
      setSelected(nextValues)
      const resolved = nextValues
        .map((value) => optionByValue.get(value))
        .filter((option): option is SelectOption => Boolean(option))
      ;(props as MultiSelectProps).onChange?.(nextValues, resolved)
      return
    }
    const next = nextValues[0] ?? ''
    setSelected(next)
    ;(props as SingleSelectProps).onChange?.(next, next ? optionByValue.get(next) ?? null : null)
  }

  function firstEnabledIndex(list: SelectOption[]): number {
    return list.findIndex((option) => !option.disabled)
  }

  function openPopup(): void {
    if (disabled) return
    setOpen(true)
    setQuery('')
    const first = firstEnabledIndex(visibleOptions)
    setActiveIndex(first)
  }

  function closePopup(refocus = true): void {
    setOpen(false)
    setQuery('')
    setActiveIndex(-1)
    if (refocus) triggerRef.current?.focus()
  }

  function moveActive(delta: number): void {
    if (visibleOptions.length === 0) return
    let index = activeIndex
    for (let step = 0; step < visibleOptions.length; step += 1) {
      index = (index + delta + visibleOptions.length) % visibleOptions.length
      if (!visibleOptions[index]?.disabled) {
        setActiveIndex(index)
        return
      }
    }
  }

  function choose(option: SelectOption): void {
    if (option.disabled) return
    if (multiple) {
      const next = selectedValues.includes(option.value)
        ? selectedValues.filter((value) => value !== option.value)
        : [...selectedValues, option.value]
      commit(next)
      return
    }
    commit([option.value])
    closePopup()
  }

  function handleKeyDown(event: React.KeyboardEvent): void {
    if (disabled) return
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        openPopup()
      }
      return
    }
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        moveActive(1)
        break
      case 'ArrowUp':
        event.preventDefault()
        moveActive(-1)
        break
      case 'Home':
        event.preventDefault()
        setActiveIndex(firstEnabledIndex(visibleOptions))
        break
      case 'End': {
        event.preventDefault()
        for (let index = visibleOptions.length - 1; index >= 0; index -= 1) {
          if (!visibleOptions[index]?.disabled) {
            setActiveIndex(index)
            break
          }
        }
        break
      }
      case 'Enter': {
        event.preventDefault()
        const option = visibleOptions[activeIndex]
        if (option) choose(option)
        break
      }
      case 'Escape':
        event.preventDefault()
        closePopup()
        break
      case 'Tab':
        closePopup(false)
        break
      default:
        break
    }
  }

  useOutsideClick([triggerRef, popupRef], open, () => closePopup(false))
  useDismissLayer(open, () => closePopup())

  useEffect(() => {
    if (!open) return
    if (searchable) {
      // Focus the field on the next frame so the popup has measured.
      const frame = window.requestAnimationFrame(() => searchRef.current?.focus())
      return () => window.cancelAnimationFrame(frame)
    }
    triggerRef.current?.focus()
    return undefined
  }, [open, searchable])

  useEffect(() => {
    if (!open) return
    const node = popupRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
    node?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, open])

  useEffect(() => {
    if (!open) return
    setActiveIndex(firstEnabledIndex(visibleOptions))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query])

  const activeOption = visibleOptions[activeIndex]

  function renderTriggerValue(): ReactNode {
    if (!hasValue) return <span className="ui-select-placeholder">{placeholder}</span>
    if (!multiple) {
      const option = singleOption
      return (
        <span className="ui-select-value">
          {option?.icon ? <span className="ui-select-option-icon">{option.icon}</span> : null}
          <span className="ui-select-value-text">{option?.label ?? selectedValues[0]}</span>
        </span>
      )
    }
    const shown = selectedOptions.slice(0, maxTagCount)
    const overflow = selectedOptions.length - shown.length
    return (
      <span className="ui-select-tags">
        {shown.map((option) => (
          <span key={option.value} className="ui-select-tag" title={labelToText(option.label)}>
            <span className="ui-select-tag-text">{option.label}</span>
            <button
              type="button"
              className="ui-select-tag-remove"
              aria-label={`移除 ${labelToText(option.label) || option.value}`}
              onClick={(event) => {
                event.stopPropagation()
                commit(selectedValues.filter((value) => value !== option.value))
              }}
            >
              <CloseIcon />
            </button>
          </span>
        ))}
        {overflow > 0 ? <span className="ui-select-tag ui-select-tag-count">+{overflow}</span> : null}
      </span>
    )
  }

  return (
    <>
      <div
        ref={triggerRef}
        id={selectId}
        className={[
          'ui-select',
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
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        aria-disabled={disabled || undefined}
        aria-activedescendant={open && activeOption ? `${baseId}-option-${activeIndex}` : undefined}
        tabIndex={disabled ? -1 : 0}
        onClick={() => (open ? closePopup() : openPopup())}
        onKeyDown={handleKeyDown}
      >
        <div className="ui-select-values">{renderTriggerValue()}</div>
        <span className="ui-select-affix">
          {clearable && hasValue && !disabled ? (
            <button
              type="button"
              className="ui-select-clear"
              aria-label="清除选择"
              title="清除"
              onClick={(event) => {
                event.stopPropagation()
                commit([])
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
          <div
            ref={popupRef}
            className="ui-popover ui-select-popover"
            style={position}
            onKeyDown={handleKeyDown}
          >
            {searchable ? (
              <div className="ui-select-search">
                <SearchIcon />
                <input
                  ref={searchRef}
                  value={query}
                  placeholder="搜索…"
                  aria-label="搜索选项"
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>
            ) : null}

            <div
              className="ui-select-list"
              id={listId}
              role="listbox"
              aria-multiselectable={multiple || undefined}
              aria-label={ariaLabel}
            >
              {rows.length === 0 ? (
                <div className="ui-select-empty">{emptyText}</div>
              ) : (
                rows.map((row) =>
                  row.kind === 'group' ? (
                    <div key={row.key} className="ui-select-group">
                      {row.label}
                    </div>
                  ) : (
                    <div
                      key={row.key}
                      id={`${baseId}-option-${row.index}`}
                      className={[
                        'ui-select-option',
                        row.index === activeIndex ? 'is-active' : '',
                        selectedValues.includes(row.option.value) ? 'is-selected' : '',
                        row.option.disabled ? 'is-disabled' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      role="option"
                      aria-selected={selectedValues.includes(row.option.value)}
                      aria-disabled={row.option.disabled || undefined}
                      data-index={row.index}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => setActiveIndex(row.index)}
                      onClick={() => choose(row.option)}
                    >
                      {multiple ? (
                        <span className="ui-select-check" aria-hidden="true">
                          {selectedValues.includes(row.option.value) ? <CheckIcon /> : null}
                        </span>
                      ) : null}
                      {row.option.icon ? <span className="ui-select-option-icon">{row.option.icon}</span> : null}
                      <span className="ui-select-option-text">
                        <span className="ui-select-option-label">{row.option.label}</span>
                        {row.option.description !== undefined ? (
                          <span className="ui-select-option-desc">{row.option.description}</span>
                        ) : null}
                      </span>
                      {!multiple && selectedValues.includes(row.option.value) ? (
                        <span className="ui-select-check" aria-hidden="true">
                          <CheckIcon />
                        </span>
                      ) : null}
                    </div>
                  ),
                )
              )}
            </div>
          </div>
        </Portal>
      ) : null}
    </>
  )
}
