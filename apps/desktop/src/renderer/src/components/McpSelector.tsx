import { useEffect, useRef, useState } from 'react'
import type { McpServerConfig, McpSessionChoice } from '@nioma/protocol'
import { Checkbox, Portal, Tooltip } from '../ui'
import { useAnchoredPosition, useOutsideClick } from '../ui/hooks'
import {
  mcpActiveServerNames,
  mcpTriggerLabel,
  withMcpServerToggled,
} from '../lib/mcp-choice'

function PlugIcon(): React.JSX.Element {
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
      <path d="M9 3v5M15 3v5" />
      <path d="M6 8h12v3a6 6 0 0 1-12 0z" />
      <path d="M12 17v4" />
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
      className={`model-chevron${open ? ' open' : ''}`}
    >
      <path d="m6 15 6-6 6 6" />
    </svg>
  )
}

interface McpSelectorProps {
  servers: McpServerConfig[]
  choice: McpSessionChoice
  /** Chat mode has no tools at all, so the control is inert there. */
  disabled?: boolean
  busy?: boolean
  onSelect: (choice: McpSessionChoice) => void
}

/**
 * Composer control for one conversation's MCP usage.
 *
 * Self-rolled like `ModelSelector` rather than built from `ui/Select`: the
 * options are a radio group whose third row owns a nested checkbox list, which
 * a flat option list cannot express. Every interactive part still comes from the
 * kit (`Checkbox`), and the popover follows the same keyboard/close contract.
 */
export function McpSelector({
  servers,
  choice,
  disabled = false,
  busy = false,
  onSelect,
}: McpSelectorProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  // 「指定服务器」 is a mode the user can enter before ticking any box; it stays
  // local until the first tick, so an empty pick never reaches the session.
  const [picking, setPicking] = useState(choice.mode === 'picked')
  const rootRef = useRef<HTMLDivElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)

  // The composer sits inside clipping ancestors (the chat shell hides overflow),
  // so the popover renders through a portal and is positioned by the kit's
  // anchored-position hook — the same combination `Menu` uses. The hook flips it
  // above the trigger, which is where it belongs at the bottom of the window.
  const position = useAnchoredPosition({
    open,
    triggerRef: rootRef,
    popupRef,
    placement: 'bottom-end',
    gap: 8,
    minWidth: 296,
    maxWidth: 320,
    maxHeight: 420,
    viewportPadding: 12,
  })
  useOutsideClick([rootRef, popupRef], open, () => setOpen(false))

  const enabledServers = servers.filter((server) => server.enabled !== false)
  const active = mcpActiveServerNames(choice, servers)
  const label = mcpTriggerLabel(choice, servers)

  useEffect(() => {
    setPicking(choice.mode === 'picked')
  }, [choice.mode])

  useEffect(() => {
    if (!open) return

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setOpen(false)
    }

    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  function chooseMode(mode: 'off' | 'auto' | 'picked'): void {
    if (mode === 'picked') {
      setPicking(true)
      if (choice.mode === 'picked') return
      // Nothing selected yet: the choice stays as it is until a box is ticked.
      return
    }
    setPicking(false)
    if (choice.mode === mode) return
    onSelect({ mode })
  }

  function toggleServer(name: string, checked: boolean): void {
    onSelect(withMcpServerToggled(choice, name, checked))
  }

  return (
    <div className="mcp-picker" ref={rootRef}>
      <Tooltip
        label={
          disabled
            ? '纯对话模式不使用工具，因此不加载 MCP'
            : servers.length === 0
              ? '还没有配置 MCP 服务器：设置 → MCP 服务器'
              : `MCP：${label}（切换后从下一轮消息生效）`
        }
      >
        <button
          type="button"
          className={`mcp-trigger${open ? ' open' : ''}${
            choice.mode === 'off' ? ' is-off' : choice.mode === 'auto' ? ' is-auto' : ' is-picked'
          }`}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled || busy}
          onClick={() => setOpen((previous) => !previous)}
        >
          <PlugIcon />
          <span className="mcp-trigger-name">{label}</span>
          <ChevronIcon open={open} />
        </button>
      </Tooltip>

      {open && !disabled ? (
        <Portal>
          <div
            className="mcp-popover"
            role="dialog"
            aria-label="MCP 设置"
            ref={popupRef}
            style={position}
          >
            {servers.length === 0 ? (
              <p className="mcp-popover-note">
                还没有配置服务器。添加后可以在这里选择，或在「自动」模式下让 Agent
                自己检索需要的工具。
              </p>
            ) : null}

            <div role="radiogroup" aria-label="MCP 模式">
              <button
                type="button"
                role="radio"
                aria-checked={choice.mode === 'off'}
                className={`mcp-option${choice.mode === 'off' ? ' selected' : ''}`}
                onClick={() => chooseMode('off')}
              >
                <span className="mcp-option-radio" aria-hidden="true" />
                <span className="mcp-option-text">
                  <span className="mcp-option-name">关闭</span>
                  <span className="mcp-option-desc">不加载任何 MCP 工具</span>
                </span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={choice.mode === 'auto'}
                className={`mcp-option${choice.mode === 'auto' ? ' selected' : ''}`}
                onClick={() => chooseMode('auto')}
                disabled={servers.length === 0}
              >
                <span className="mcp-option-radio" aria-hidden="true" />
                <span className="mcp-option-text">
                  <span className="mcp-option-name">自动（Agent 自主判断）</span>
                  <span className="mcp-option-desc">
                    工具不预先塞进上下文，Agent 需要时用 tool_search 检索
                  </span>
                </span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={picking}
                className={`mcp-option${picking ? ' selected' : ''}`}
                onClick={() => chooseMode('picked')}
                disabled={enabledServers.length === 0}
              >
                <span className="mcp-option-radio" aria-hidden="true" />
                <span className="mcp-option-text">
                  <span className="mcp-option-name">指定服务器</span>
                  <span className="mcp-option-desc">只加载勾选的服务器，工具直接可用</span>
                </span>
              </button>
            </div>

            {picking && enabledServers.length > 0 ? (
              <div className="mcp-server-picks">
                {active.length === 0 ? (
                  <p className="mcp-popover-note">勾选要在这个会话里加载的服务器。</p>
                ) : null}
                {enabledServers.map((server) => (
                  <Checkbox
                    key={server.name}
                    checked={active.includes(server.name)}
                    onChange={(checked) => toggleServer(server.name, checked)}
                    description={
                      server.description ||
                      (server.transport === 'http' ? 'Streamable HTTP' : 'stdio')
                    }
                  >
                    {server.name}
                  </Checkbox>
                ))}
              </div>
            ) : null}

            <p className="mcp-popover-hint">
              {picking && active.length === 0
                ? '勾选服务器后生效'
                : choice.mode === 'off'
                  ? '本轮起不加载 MCP；配置仍保留在设置里'
                  : '切换后从下一轮消息生效'}
            </p>
          </div>
        </Portal>
      ) : null}
    </div>
  )
}
