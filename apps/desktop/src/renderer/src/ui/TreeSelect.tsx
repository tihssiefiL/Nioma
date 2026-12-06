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
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CloseIcon, SearchIcon } from './icons'

export interface TreeNode {
  key: string
  label: ReactNode
  children?: TreeNode[]
  disabled?: boolean
  description?: ReactNode
}

interface BaseTreeSelectProps {
  treeData: TreeNode[]
  placeholder?: string
  disabled?: boolean
  searchable?: boolean
  clearable?: boolean
  size?: 'sm' | 'md'
  className?: string
  'aria-label'?: string
  placement?: PopoverPlacement
  emptyText?: string
  defaultExpandAll?: boolean
  maxTagCount?: number
  /** Parent check drives descendants (and vice versa). Default true. */
  cascade?: boolean
}

export interface SingleTreeSelectProps extends BaseTreeSelectProps {
  multiple?: false
  value?: string
  defaultValue?: string
  onChange?: (value: string, node: TreeNode | null) => void
}

export interface MultiTreeSelectProps extends BaseTreeSelectProps {
  multiple: true
  value?: string[]
  defaultValue?: string[]
  onChange?: (value: string[], nodes: TreeNode[]) => void
}

export type TreeSelectProps = SingleTreeSelectProps | MultiTreeSelectProps

interface TreeIndex {
  byKey: Map<string, TreeNode>
  parentOf: Map<string, string | null>
  order: string[]
  roots: TreeNode[]
}

function labelText(label: ReactNode): string {
  return typeof label === 'string' || typeof label === 'number' ? String(label) : ''
}

function buildIndex(treeData: TreeNode[]): TreeIndex {
  const byKey = new Map<string, TreeNode>()
  const parentOf = new Map<string, string | null>()
  const order: string[] = []
  const walk = (nodes: TreeNode[], parent: string | null): void => {
    for (const node of nodes) {
      byKey.set(node.key, node)
      parentOf.set(node.key, parent)
      order.push(node.key)
      if (node.children?.length) walk(node.children, node.key)
    }
  }
  walk(treeData, null)
  return { byKey, parentOf, order, roots: treeData }
}

function filterTree(nodes: TreeNode[], query: string): TreeNode[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return nodes
  const walk = (list: TreeNode[]): TreeNode[] => {
    const result: TreeNode[] = []
    for (const node of list) {
      const selfMatch =
        labelText(node.label).toLowerCase().includes(needle) ||
        labelText(node.description).toLowerCase().includes(needle)
      if (selfMatch) {
        // Keep the whole subtree: the user may be looking for the branch.
        result.push(node)
        continue
      }
      const children = node.children ? walk(node.children) : []
      if (children.length > 0) result.push({ ...node, children })
    }
    return result
  }
  return walk(nodes)
}

interface Row {
  node: TreeNode
  depth: number
  hasChildren: boolean
}

function flattenRows(nodes: TreeNode[], expanded: Set<string>, forceExpand: boolean, depth = 0): Row[] {
  const rows: Row[] = []
  for (const node of nodes) {
    const hasChildren = Boolean(node.children?.length)
    rows.push({ node, depth, hasChildren })
    if (hasChildren && (forceExpand || expanded.has(node.key))) {
      rows.push(...flattenRows(node.children ?? [], expanded, forceExpand, depth + 1))
    }
  }
  return rows
}

function collectKeys(node: TreeNode, output: string[]): void {
  if (!node.disabled) output.push(node.key)
  for (const child of node.children ?? []) collectKeys(child, output)
}

/**
 * Tree dropdown. Single mode selects one node; multiple mode adds checkboxes
 * with optional parent/child cascade, and renders only top-most checked tags
 * so a fully checked branch reads as one entry instead of every leaf.
 */
export function TreeSelect(props: TreeSelectProps): React.JSX.Element {
  const {
    treeData,
    placeholder = '请选择',
    disabled = false,
    searchable = false,
    clearable = false,
    size = 'md',
    className,
    'aria-label': ariaLabel,
    placement = 'bottom-start',
    emptyText = '没有匹配项',
    defaultExpandAll = false,
    maxTagCount = 3,
    cascade = true,
  } = props
  const multiple = props.multiple === true

  const [selectedRaw, setSelected] = useControllableState<string | string[]>({
    value: props.value as string | string[] | undefined,
    defaultValue: multiple
      ? ((props.defaultValue as string[] | undefined) ?? [])
      : ((props.defaultValue as string | undefined) ?? ''),
  })

  const selectedValues = useMemo<string[]>(() => {
    if (multiple) return Array.isArray(selectedRaw) ? selectedRaw : []
    return typeof selectedRaw === 'string' && selectedRaw !== '' ? [selectedRaw] : []
  }, [multiple, selectedRaw])

  const checked = useMemo(() => new Set(selectedValues), [selectedValues])
  const index = useMemo(() => buildIndex(treeData), [treeData])

  /**
   * Cascade consistency: a controlled value may contain only a parent key. For
   * rendering and toggling we treat every descendant of a checked node as
   * checked too, so the panel never shows a checked parent with empty children.
   */
  const effectiveChecked = useMemo(() => {
    const set = new Set<string>()
    const walk = (nodes: TreeNode[], inherited: boolean): void => {
      for (const node of nodes) {
        const on = inherited || checked.has(node.key)
        if (on && !node.disabled) set.add(node.key)
        walk(node.children ?? [], on)
      }
    }
    walk(treeData, false)
    return set
  }, [checked, treeData])

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    if (defaultExpandAll) return new Set(index.order)
    return new Set(treeData.map((node) => node.key))
  })
  const [activeIndex, setActiveIndex] = useState(-1)

  const triggerRef = useRef<HTMLDivElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const baseId = useId()

  const position = useAnchoredPosition({
    open,
    triggerRef,
    popupRef,
    placement,
    matchWidth: true,
    maxHeight: 340,
  })

  const filtered = useMemo(() => filterTree(treeData, query), [treeData, query])
  const forceExpand = query.trim().length > 0
  const rows = useMemo(() => flattenRows(filtered, expanded, forceExpand), [filtered, expanded, forceExpand])

  const selectedNodes = useMemo(
    () =>
      selectedValues
        .map((key) => index.byKey.get(key))
        .filter((node): node is TreeNode => Boolean(node)),
    [selectedValues, index],
  )

  /** Hide a node whose ancestor is also checked: the ancestor speaks for it. */
  function hasCheckedAncestor(key: string): boolean {
    let parent = index.parentOf.get(key) ?? null
    while (parent) {
      if (effectiveChecked.has(parent)) return true
      parent = index.parentOf.get(parent) ?? null
    }
    return false
  }

  function hasCheckedDescendant(node: TreeNode): boolean {
    for (const child of node.children ?? []) {
      if (effectiveChecked.has(child.key) || hasCheckedDescendant(child)) return true
    }
    return false
  }

  const shownTags = multiple ? selectedNodes.filter((node) => !hasCheckedAncestor(node.key)) : []

  function commitSingle(key: string): void {
    setSelected(key)
    ;(props as SingleTreeSelectProps).onChange?.(key, key ? index.byKey.get(key) ?? null : null)
  }

  function commitMultiple(keys: string[]): void {
    const ordered = index.order.filter((key) => keys.includes(key))
    setSelected(ordered)
    const nodes = ordered
      .map((key) => index.byKey.get(key))
      .filter((node): node is TreeNode => Boolean(node))
    ;(props as MultiTreeSelectProps).onChange?.(ordered, nodes)
  }

  function toggleCheck(node: TreeNode): void {
    if (node.disabled) return
    if (!cascade) {
      const next = new Set(effectiveChecked)
      if (next.has(node.key)) next.delete(node.key)
      else next.add(node.key)
      commitMultiple([...next])
      return
    }

    const next = new Set(effectiveChecked)
    const willCheck = !next.has(node.key)
    const targets: string[] = []
    collectKeys(node, targets)
    for (const key of targets) {
      if (willCheck) next.add(key)
      else next.delete(key)
    }

    // Recompute each ancestor: checked iff every enabled child is checked.
    let parentKey = index.parentOf.get(node.key) ?? null
    while (parentKey) {
      const parentNode = index.byKey.get(parentKey)
      if (parentNode) {
        const enabledChildren = (parentNode.children ?? []).filter((child) => !child.disabled)
        const allChecked = enabledChildren.length > 0 && enabledChildren.every((child) => next.has(child.key))
        if (allChecked) next.add(parentKey)
        else next.delete(parentKey)
      }
      parentKey = index.parentOf.get(parentKey) ?? null
    }

    commitMultiple([...next])
  }

  function selectRow(node: TreeNode): void {
    if (node.disabled) return
    if (multiple) {
      toggleCheck(node)
      return
    }
    commitSingle(node.key)
    closePopup()
  }

  function toggleExpand(node: TreeNode): void {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(node.key)) next.delete(node.key)
      else next.add(node.key)
      return next
    })
  }

  function openPopup(): void {
    if (disabled) return
    setOpen(true)
    setQuery('')
    setActiveIndex(rows.length > 0 ? 0 : -1)
  }

  function closePopup(refocus = true): void {
    setOpen(false)
    setQuery('')
    setActiveIndex(-1)
    if (refocus) triggerRef.current?.focus()
  }

  function moveActive(delta: number): void {
    if (rows.length === 0) return
    let next = activeIndex
    for (let step = 0; step < rows.length; step += 1) {
      next = (next + delta + rows.length) % rows.length
      if (!rows[next]?.node.disabled) {
        setActiveIndex(next)
        return
      }
    }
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
    const row = rows[activeIndex]
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        moveActive(1)
        break
      case 'ArrowUp':
        event.preventDefault()
        moveActive(-1)
        break
      case 'ArrowRight':
        if (row?.hasChildren) {
          event.preventDefault()
          setExpanded((current) => new Set(current).add(row.node.key))
        }
        break
      case 'ArrowLeft':
        if (row) {
          event.preventDefault()
          if (row.hasChildren && expanded.has(row.node.key)) toggleExpand(row.node)
          else {
            const parentKey = index.parentOf.get(row.node.key) ?? null
            const parentIndex = parentKey ? rows.findIndex((item) => item.node.key === parentKey) : -1
            if (parentIndex >= 0) setActiveIndex(parentIndex)
          }
        }
        break
      case 'Enter':
        event.preventDefault()
        if (row) selectRow(row.node)
        break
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
      const frame = window.requestAnimationFrame(() => searchRef.current?.focus())
      return () => window.cancelAnimationFrame(frame)
    }
    triggerRef.current?.focus()
    return undefined
  }, [open, searchable])

  useEffect(() => {
    if (!open) return
    const node = popupRef.current?.querySelector<HTMLElement>(`[data-tree-index="${activeIndex}"]`)
    node?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, open])

  useEffect(() => {
    if (!open) return
    setActiveIndex(rows.length > 0 ? 0 : -1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query])

  const hasValue = selectedValues.length > 0

  function renderTrigger(): ReactNode {
    if (!hasValue) return <span className="ui-select-placeholder">{placeholder}</span>
    if (!multiple) {
      const node = selectedNodes[0]
      return (
        <span className="ui-select-value">
          <span className="ui-select-value-text">{node?.label ?? selectedValues[0]}</span>
        </span>
      )
    }
    const shown = shownTags.slice(0, maxTagCount)
    const overflow = shownTags.length - shown.length
    return (
      <span className="ui-select-tags">
        {shown.map((node) => (
          <span key={node.key} className="ui-select-tag" title={labelText(node.label)}>
            <span className="ui-select-tag-text">{node.label}</span>
            <button
              type="button"
              className="ui-select-tag-remove"
              aria-label={`移除 ${labelText(node.label) || node.key}`}
              onClick={(event) => {
                event.stopPropagation()
                const next = new Set(effectiveChecked)
                const targets: string[] = []
                collectKeys(node, targets)
                for (const key of targets) next.delete(key)
                commitMultiple([...next])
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
        className={[
          'ui-select',
          'ui-tree-select',
          `ui-select-${size}`,
          open ? 'is-open' : '',
          disabled ? 'is-disabled' : '',
          className ?? '',
        ]
          .filter(Boolean)
          .join(' ')}
        role="combobox"
        aria-expanded={open}
        aria-haspopup="tree"
        aria-label={ariaLabel}
        aria-disabled={disabled || undefined}
        tabIndex={disabled ? -1 : 0}
        onClick={() => (open ? closePopup() : openPopup())}
        onKeyDown={handleKeyDown}
      >
        <div className="ui-select-values">{renderTrigger()}</div>
        <span className="ui-select-affix">
          {clearable && hasValue && !disabled ? (
            <button
              type="button"
              className="ui-select-clear"
              aria-label="清除选择"
              title="清除"
              onClick={(event) => {
                event.stopPropagation()
                if (multiple) commitMultiple([])
                else commitSingle('')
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
          <div ref={popupRef} className="ui-popover ui-tree-popover" style={position}>
            {searchable ? (
              <div className="ui-select-search">
                <SearchIcon />
                <input
                  ref={searchRef}
                  value={query}
                  placeholder="搜索节点…"
                  aria-label="搜索节点"
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>
            ) : null}

            <div className="ui-tree-list" role="tree" aria-label={ariaLabel} aria-multiselectable={multiple || undefined}>
              {rows.length === 0 ? (
                <div className="ui-select-empty">{emptyText}</div>
              ) : (
                rows.map((row, rowIndex) => {
                  const isChecked = effectiveChecked.has(row.node.key)
                  const indeterminate = multiple && !isChecked && hasCheckedDescendant(row.node)
                  const isExpanded = forceExpand || expanded.has(row.node.key)
                  return (
                    <div
                      key={row.node.key}
                      className={[
                        'ui-tree-row',
                        rowIndex === activeIndex ? 'is-active' : '',
                        isChecked ? 'is-checked' : '',
                        row.node.disabled ? 'is-disabled' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      role="treeitem"
                      aria-selected={multiple ? isChecked : selectedValues[0] === row.node.key}
                      aria-disabled={row.node.disabled || undefined}
                      aria-expanded={row.hasChildren ? isExpanded : undefined}
                      aria-level={row.depth + 1}
                      data-tree-index={rowIndex}
                      style={{ paddingLeft: 8 + row.depth * 16 }}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => setActiveIndex(rowIndex)}
                      onClick={() => selectRow(row.node)}
                    >
                      {row.hasChildren ? (
                        <button
                          type="button"
                          className={`ui-tree-toggle${isExpanded ? ' is-open' : ''}`}
                          tabIndex={-1}
                          aria-label={isExpanded ? '收起' : '展开'}
                          onClick={(event) => {
                            event.stopPropagation()
                            toggleExpand(row.node)
                          }}
                        >
                          <ChevronRightIcon />
                        </button>
                      ) : (
                        <span className="ui-tree-toggle-placeholder" aria-hidden="true" />
                      )}

                      {multiple ? (
                        <span className={`ui-tree-check${isChecked ? ' is-checked' : ''}${indeterminate ? ' is-indeterminate' : ''}`} aria-hidden="true">
                          {indeterminate ? <span className="ui-tree-check-dash" /> : isChecked ? <CheckIcon /> : null}
                        </span>
                      ) : null}

                      <span className="ui-tree-text">
                        <span className="ui-tree-label">{row.node.label}</span>
                        {row.node.description !== undefined ? (
                          <span className="ui-tree-desc">{row.node.description}</span>
                        ) : null}
                      </span>
                    </div>
                  )
                })
              )}
            </div>
          </div>
        </Portal>
      ) : null}
    </>
  )
}
