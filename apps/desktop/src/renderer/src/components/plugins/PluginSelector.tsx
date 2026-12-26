import { useEffect, useMemo, useRef, useState } from 'react'
import type { PluginInfo } from '@nioma/protocol'
import { Checkbox, Portal, Tooltip } from '../../ui'
import { useAnchoredPosition, useOutsideClick } from '../../ui/hooks'
import {
  isPluginUsable,
  PLUGIN_STATUS_LABEL,
} from './plugin-meta'

function PluginIcon(): React.JSX.Element {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3 3 7.5v9L12 21l9-4.5v-9L12 3Z" />
      <path d="M3 7.5 12 12l9-4.5" />
      <path d="M12 12v9" />
    </svg>
  )
}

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
      className={`plugin-chevron${open ? ' open' : ''}`}
    >
      <path d="m6 15 6-6 6 6" />
    </svg>
  )
}

export interface PluginSelectorProps {
  /** 插件中心快照里的全部插件（含已禁用）。 */
  plugins: PluginInfo[]
  /** 当前会话指定的插件 id。 */
  pins: string[]
  busy?: boolean
  onSelect: (ids: string[]) => void
  /** 点击快捷指令时把 `/name ` 插入输入框。 */
  onInsertCommand: (name: string) => void
}

interface PluginCommandEntry {
  name: string
  title: string
  description?: string
  pluginName: string
}

function pinHint(plugin: PluginInfo): string | null {
  if (plugin.status === 'enabled') return null
  if (plugin.status === 'disabled') return '未启用'
  return PLUGIN_STATUS_LABEL[plugin.status]
}

/**
 * 输入区工具栏控件：会话级插件指定 + 插件快捷指令。
 *
 * 指定插件写在会话 `plugins` 上：即使插件未全局启用或被项目禁用，指定后
 * 仍在本次会话生效（显式指定优先）。弹层结构照 SkillPinSelector，同样是
 * portal + 锚点定位 + outside-click。
 */
export function PluginSelector({
  plugins,
  pins,
  busy = false,
  onSelect,
  onInsertCommand,
}: PluginSelectorProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)

  const position = useAnchoredPosition({
    open,
    triggerRef: rootRef,
    popupRef,
    placement: 'bottom-start',
    gap: 8,
    minWidth: 310,
    maxWidth: 340,
    maxHeight: 460,
    viewportPadding: 12,
  })
  useOutsideClick([rootRef, popupRef], open, () => setOpen(false))

  useEffect(() => {
    if (!open) return
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  // 指定的排前面，其余按名称排序。
  const ordered = useMemo(
    () =>
      [...plugins].sort((a, b) => {
        const ap = pins.includes(a.manifest.id) ? 0 : 1
        const bp = pins.includes(b.manifest.id) ? 0 : 1
        return ap - bp || a.manifest.name.localeCompare(b.manifest.name)
      }),
    [plugins, pins],
  )

  const missing = pins.filter((id) => !plugins.some((plugin) => plugin.manifest.id === id))

  // 快捷指令来自本次会话生效的插件：默认生效（enabled/unconfigured）或已被指定
  // 且不是 error/incompatible（宿主运行计划会跳过这两类）。重名以先到者为准。
  const commands = useMemo<PluginCommandEntry[]>(() => {
    const seen = new Set<string>()
    const list: PluginCommandEntry[] = []
    for (const plugin of ordered) {
      const pinned = pins.includes(plugin.manifest.id)
      const blocked = plugin.status === 'error' || plugin.status === 'incompatible'
      const effective = isPluginUsable(plugin) || (pinned && !blocked)
      if (!effective) continue
      for (const command of plugin.capabilities.commands) {
        if (seen.has(command.name)) continue
        seen.add(command.name)
        list.push({
          name: command.name,
          title: command.title,
          ...(command.description ? { description: command.description } : {}),
          pluginName: plugin.manifest.name,
        })
      }
    }
    return list
  }, [ordered, pins])

  const label = pins.length > 0 ? `插件 · ${pins.length}` : '插件'
  const pinnedNames = pins.map(
    (id) => plugins.find((plugin) => plugin.manifest.id === id)?.manifest.name ?? id,
  )

  function toggle(id: string, checked: boolean): void {
    const next = checked
      ? [...pins.filter((item) => item !== id), id]
      : pins.filter((item) => item !== id)
    onSelect(next)
  }

  return (
    <div className="plugin-picker" ref={rootRef}>
      <Tooltip
        disabled={open}
        label={
          plugins.length === 0
            ? '还没有可用插件：到插件中心导入或启用'
            : `指定插件：${pinnedNames.length > 0 ? pinnedNames.join('、') : '未指定'}（会话级，下一轮生效）`
        }
      >
        <button
          type="button"
          className={`plugin-trigger${open ? ' open' : ''}${pins.length > 0 ? ' is-picked' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={busy}
          onClick={() => setOpen((previous) => !previous)}
        >
          <PluginIcon />
          <span className="plugin-trigger-name">{label}</span>
          <ChevronIcon open={open} />
        </button>
      </Tooltip>

      {open ? (
        <Portal>
          <div
            className="plugin-popover"
            role="dialog"
            aria-label="指定插件"
            ref={popupRef}
            style={position}
          >
            {plugins.length === 0 ? (
              <p className="plugin-popover-note">
                还没有可用插件。到「插件中心」导入或启用插件后，可在这里为当前会话指定。
              </p>
            ) : (
              <>
                <p className="plugin-popover-section-title">会话插件</p>
                <div className="plugin-pin-picks">
                  {ordered.map((plugin) => {
                    const hint = pinHint(plugin)
                    return (
                      <Checkbox
                        key={plugin.manifest.id}
                        checked={pins.includes(plugin.manifest.id)}
                        onChange={(checked) => toggle(plugin.manifest.id, checked)}
                        aria-label={plugin.manifest.name}
                      >
                        {plugin.manifest.name}
                        <span className="plugin-pin-meta">v{plugin.activeVersion}</span>
                        {hint ? <span className="plugin-pin-inactive">{hint}</span> : null}
                      </Checkbox>
                    )
                  })}
                </div>
              </>
            )}
            {missing.length > 0 ? (
              <p className="plugin-popover-warn">
                {missing.length} 个已指定插件不在列表中（{missing.join('、')}），本轮自动跳过。
              </p>
            ) : null}

            <p className="plugin-popover-section-title">快捷指令</p>
            {commands.length === 0 ? (
              <p className="plugin-popover-note">
                已启用或指定的插件没有提供快捷指令。
              </p>
            ) : (
              <div className="plugin-command-list">
                {commands.map((command) => (
                  <button
                    key={command.name}
                    type="button"
                    className="plugin-command-item"
                    aria-label={`插入指令 /${command.name}`}
                    onClick={() => {
                      onInsertCommand(command.name)
                      setOpen(false)
                    }}
                  >
                    <span className="plugin-command-name">/{command.name}</span>
                    <span className="plugin-command-title">
                      {command.title} · {command.pluginName}
                    </span>
                    {command.description ? (
                      <span className="plugin-command-desc">{command.description}</span>
                    ) : null}
                  </button>
                ))}
              </div>
            )}
            <p className="plugin-popover-hint">
              点击指令插入输入框 · 指定插件在本次会话生效，下一轮生效
            </p>
          </div>
        </Portal>
      ) : null}
    </div>
  )
}
