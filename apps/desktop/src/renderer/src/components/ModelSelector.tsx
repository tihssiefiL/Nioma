import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChannelPublic } from '@nioma/protocol'
import { Portal, Tooltip } from '../ui'
import { useAnchoredPosition, useOutsideClick } from '../ui/hooks'
import {
  PROVIDER_LABELS,
  expandModelOptions,
  filterGroups,
  findSelectedOption,
  flattenGroups,
  groupModelOptions,
  providerInitial,
  type ModelOption,
} from '../lib/model-channels'

function ChevronIcon({ open }: { open: boolean }): React.JSX.Element {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`model-chevron${open ? ' open' : ''}`}
    >
      <path d="m6 15 6-6 6 6" />
    </svg>
  )
}

function CheckIcon(): React.JSX.Element {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 12.5 9.5 18 20 6" />
    </svg>
  )
}

function SearchIcon(): React.JSX.Element {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.6-3.6" />
    </svg>
  )
}

function ProviderBadge({ channel }: { channel: ChannelPublic }): React.JSX.Element {
  return (
    <span
      className={`model-badge provider-${channel.provider}`}
      aria-hidden="true"
      title={PROVIDER_LABELS[channel.provider] ?? channel.provider}
    >
      {providerInitial(channel.provider)}
    </span>
  )
}

export function ModelSelector({
  channels,
  selectedChannelId,
  selectedModelId,
  disabled = false,
  disabledReason,
  onSelect,
}: {
  channels: ChannelPublic[] | null
  selectedChannelId: string | null
  /** Model currently bound to the session (or the draft, before it exists). */
  selectedModelId?: string | null
  disabled?: boolean
  /** 禁用时给用户看的原因（运行中 / 等待交互 / 有排队轮次）。 */
  disabledReason?: string
  onSelect: (channelId: string, modelId: string) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(-1)
  const rootRef = useRef<HTMLDivElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map())

  const list = channels ?? []
  // One row per model: a channel that exposes five models contributes five.
  const options = useMemo(() => expandModelOptions(list), [list])
  const selected = findSelectedOption(options, selectedChannelId, selectedModelId ?? null)

  const groups = useMemo(
    () => filterGroups(groupModelOptions(options), query),
    [options, query],
  )
  const flat = useMemo(() => flattenGroups(groups), [groups])

  // A stale index would point at a row the search just hid.
  useEffect(() => {
    setHighlight(-1)
  }, [query])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setHighlight(-1)
    const frame = requestAnimationFrame(() => searchRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [open])

  // The composer/chat shell clips overflow, so the popover renders through a
  // portal and is positioned by the shared anchored-position hook: it flips
  // above the trigger and clamps horizontally instead of widening the page.
  const position = useAnchoredPosition({
    open,
    triggerRef: rootRef,
    popupRef,
    placement: 'bottom-start',
    gap: 8,
    minWidth: 300,
    maxWidth: 340,
    maxHeight: 400,
    viewportPadding: 12,
  })
  useOutsideClick([rootRef, popupRef], open, () => setOpen(false))

  useEffect(() => {
    if (highlight < 0) return
    itemRefs.current.get(highlight)?.scrollIntoView({ block: 'nearest' })
  }, [highlight])

  function choose(option: ModelOption): void {
    onSelect(option.channel.id, option.modelId)
    setOpen(false)
  }

  function onSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      setOpen(false)
      return
    }
    if (flat.length === 0) return

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setHighlight((previous) => (previous < flat.length - 1 ? previous + 1 : 0))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setHighlight((previous) => (previous > 0 ? previous - 1 : flat.length - 1))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const target = flat[highlight >= 0 ? highlight : 0]
      if (target) choose(target)
    }
  }

  const triggerDisabled = disabled || options.length === 0

  return (
    <div className="model-picker" ref={rootRef}>
      <Tooltip
        disabled={open}
        label={
          triggerDisabled
            ? options.length === 0
              ? '先在「设置 → 模型渠道」添加渠道与模型'
              : (disabledReason ?? '当前状态下不可切换模型')
            : selected
              ? `${selected.modelId} · ${selected.channel.label} · 切换后从下一轮生效`
              : '选择模型'
        }
      >
      <button
        type="button"
        className={`model-trigger${open ? ' open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={triggerDisabled}
        onClick={() => setOpen((previous) => !previous)}
      >
        {selected ? <ProviderBadge channel={selected.channel} /> : null}
        <span className="model-trigger-name">
          {selected ? selected.modelId : options.length === 0 ? '未配置模型' : '选择模型'}
        </span>
        <ChevronIcon open={open} />
      </button>
      </Tooltip>

      {open ? (
        <Portal>
          <div
            className="model-popover"
            role="dialog"
            aria-label="选择模型"
            ref={popupRef}
            style={position}
          >
            <div className="model-search">
              <SearchIcon />
              <input
                ref={searchRef}
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={onSearchKeyDown}
                placeholder="搜索模型或渠道…"
                aria-label="搜索模型"
                spellCheck={false}
              />
            </div>

            <div className="model-list" role="listbox" aria-label="可用模型">
              {groups.length === 0 ? (
                <p className="model-empty">没有匹配的模型</p>
              ) : (
                (() => {
                  let index = 0
                  return groups.map((group) => (
                    <div key={group.provider} className="model-group" role="group" aria-label={group.label}>
                      <p className="model-group-title">{group.label}</p>
                      {group.options.map((option) => {
                        const current = index++
                        const isSelected = option.key === selected?.key
                        const channel = option.channel
                        return (
                          <button
                            key={option.key}
                            ref={(node) => {
                              if (node) itemRefs.current.set(current, node)
                              else itemRefs.current.delete(current)
                            }}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            className={`model-option${isSelected ? ' selected' : ''}${
                              current === highlight ? ' highlighted' : ''
                            }`}
                            onMouseEnter={() => setHighlight(current)}
                            onClick={() => choose(option)}
                            title={`${channel.baseUrl}\n${option.modelId}`}
                          >
                            <ProviderBadge channel={channel} />
                            <span className="model-option-text">
                              <span className="model-option-name">{option.modelId}</span>
                              <span className="model-option-label">{channel.label}</span>
                            </span>
                            <span className="model-option-check" aria-hidden="true">
                              {isSelected ? <CheckIcon /> : null}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  ))
                })()
              )}
            </div>

            <p className="model-popover-hint">切换后从下一轮消息生效</p>
          </div>
        </Portal>
      ) : null}
    </div>
  )
}
