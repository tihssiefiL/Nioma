import { useEffect, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { describeMcpServer, type McpProbeResult, type McpServerConfig } from '@nioma/protocol'
import {
  applyMcpSnapshotAtom,
  mcpSnapshotAtom,
  refreshMcpAtom,
} from '../atoms/mcp-atoms'
import { createEmptyMcpForm, formFromServer, type McpFormState } from '../lib/mcp-form'
import { Button, Checkbox, confirm } from '../ui'
import { McpServerForm } from './McpServerForm'
import { McpJsonImport } from './McpJsonImport'
import { settingsFormDirtyAtom } from '../atoms/app-view-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { confirmDiscardUnsaved } from '../lib/settings-feedback'

/**
 * MCP server management. Like the channel panel, the list is one page and
 * adding/editing opens its own sub-page. 「测试连接」 is the only place that
 * shows what a server actually offers, since tools are discovered over a real
 * connection rather than stored.
 */
export function McpPanel(): React.JSX.Element {
  const { servers, errors: fileErrors, loaded } = useAtomValue(mcpSnapshotAtom)
  const refreshMcp = useSetAtom(refreshMcpAtom)
  const applySnapshot = useSetAtom(applyMcpSnapshotAtom)
  const [form, setForm] = useState<McpFormState | null>(null)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState('')
  const [testingName, setTestingName] = useState<string | null>(null)
  const [probes, setProbes] = useState<Record<string, McpProbeResult>>({})
  const formDirty = useAtomValue(settingsFormDirtyAtom)
  const setFormDirty = useSetAtom(settingsFormDirtyAtom)

  useEffect(() => {
    void refresh()
  }, [])

  async function refresh(): Promise<void> {
    try {
      await refreshMcp()
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  /** 子页返回/取消：脏表单先确认，不能静默丢草稿。 */
  async function closeSubpage(close: () => void): Promise<void> {
    if (formDirty) {
      const ok = await confirmDiscardUnsaved()
      if (!ok) return
      setFormDirty(false)
    }
    close()
  }

  function clearProbe(name: string): void {
    setProbes((previous) => {
      const next = { ...previous }
      delete next[name]
      return next
    })
  }

  async function toggle(server: McpServerConfig, enabled: boolean): Promise<void> {
    setError('')
    try {
      applySnapshot(await window.nioma.mcp.save({ ...server, enabled }))
      clearProbe(server.name)
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  async function remove(server: McpServerConfig): Promise<void> {
    const ok = await confirm({
      title: `删除「${server.name}」？`,
      content: '已选这个服务器的会话会回落到「自动」；服务器本身不做任何改动。',
      tone: 'danger',
      okText: '删除',
    })
    if (!ok) return

    setError('')
    try {
      applySnapshot(await window.nioma.mcp.remove(server.name))
      clearProbe(server.name)
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  async function test(server: McpServerConfig): Promise<void> {
    if (server.enabled === false) return
    setTestingName(server.name)
    try {
      const result = await window.nioma.mcp.test(server)
      setProbes((previous) => ({ ...previous, [server.name]: result }))
    } catch (cause) {
      setProbes((previous) => ({
        ...previous,
        [server.name]: { ok: false, message: formatIpcError(cause), tools: [] },
      }))
    } finally {
      setTestingName(null)
    }
  }

  if (form) {
    return (
      <section className="settings">
        <header className="settings-header settings-subpage">
          <div>
            <button
              type="button"
              className="ghost settings-back-link"
              onClick={() => void closeSubpage(() => setForm(null))}
            >
              ← MCP 服务器
            </button>
            <h1>{form.original ? '编辑服务器' : '添加服务器'}</h1>
            <p className="muted">
              一个服务器是一段本地命令或一个远程端点。对话输入框里可以选「关闭 / 自动 /
              指定服务器」，选择只对当前会话生效。
            </p>
          </div>
        </header>

        <McpServerForm
          key={form.original ?? 'create'}
          initial={form}
          onSaved={() => {
            if (form.original) clearProbe(form.original)
            setForm(null)
            void refresh()
          }}
          onCancel={() => void closeSubpage(() => setForm(null))}
          onDirtyChange={setFormDirty}
        />
      </section>
    )
  }

  if (importing) {
    return (
      <section className="settings">
        <header className="settings-header settings-subpage">
          <div>
            <button
              type="button"
              className="ghost settings-back-link"
              onClick={() => void closeSubpage(() => setImporting(false))}
            >
              ← MCP 服务器
            </button>
            <h1>从 JSON 添加服务器</h1>
            <p className="muted">
              粘贴其他客户端（Claude Desktop、Cursor 等）的 mcpServers 配置，可以一次添加多个服务器；
              同名服务器会被覆盖。
            </p>
          </div>
        </header>

        <McpJsonImport
          existing={servers.map((server) => server.name)}
          onImported={(snapshot) => {
            applySnapshot(snapshot)
            setFormDirty(false)
            setImporting(false)
          }}
          onCancel={() => void closeSubpage(() => setImporting(false))}
          onDirtyChange={setFormDirty}
        />
      </section>
    )
  }

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>MCP 服务器</h2>
          <p className="muted">
            配置保存在 <code>~/.nioma/mcp.json</code>（标准 mcpServers 结构，可从其他客户端复制）。
            对话里「自动」会按需检索工具，「指定」只加载勾选的服务器，「关闭」则完全不加载。
          </p>
        </div>
        <div className="settings-actions">
          <button
            type="button"
            onClick={() => {
              setError('')
              setImporting(true)
            }}
          >
            从 JSON 添加
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => {
              setError('')
              setForm(createEmptyMcpForm())
            }}
          >
            添加服务器
          </button>
        </div>
      </header>

      {error ? <div className="alert error">{error}</div> : null}
      {fileErrors.length > 0 ? (
        <div className="alert error">
          <p>配置文件里有无法识别的内容：</p>
          <ul className="mcp-probe-warnings">
            {fileErrors.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {!loaded ? (
        <p className="muted">正在读取 MCP 服务器…</p>
      ) : servers.length === 0 ? (
        <div className="empty">
          <p>还没有配置 MCP 服务器。</p>
          <p className="muted">
            常见起点：<code>npx -y @modelcontextprotocol/server-memory</code>（本地记忆）、
            <code>npx -y @modelcontextprotocol/server-filesystem /path</code>（文件访问）。
          </p>
        </div>
      ) : (
        <div className="channel-list">
          {servers.map((server) => {
            const probe = server.enabled === false ? undefined : probes[server.name]
            return (
              <article className="channel-card mcp-card" key={server.name}>
                <div className="channel-main">
                  <div className="channel-title">
                    <strong>{server.name}</strong>
                    <span className="badge">{server.transport === 'http' ? 'HTTP' : 'stdio'}</span>
                    {/* The toggle lives here, not in the action cluster: a card
                        with four buttons overflows the settings column at
                        narrow window widths (the channel cards already sit at
                        that limit with three). */}
                    <Checkbox
                      checked={server.enabled !== false}
                      onChange={(checked) => void toggle(server, checked)}
                      aria-label={`启用 ${server.name}`}
                      className="mcp-enable"
                    />
                    <span className={server.enabled === false ? 'key-warn' : 'key-ok'}>
                      {server.enabled === false ? '已停用' : '已启用'}
                    </span>
                  </div>
                  <div className="muted">{describeMcpServer(server) || '（未填写连接信息）'}</div>
                  {server.description ? <div className="muted">{server.description}</div> : null}
                  {probe ? (
                    <div className={probe.ok ? 'test-ok' : 'test-fail'}>
                      <span>{probe.message}</span>
                      {probe.tools.length > 0 ? (
                        <ul className="mcp-tool-list" aria-label={`${server.name} 的工具`}>
                          {probe.tools.map((tool) => (
                            <li key={tool.name}>
                              <code>{tool.name}</code>
                              {tool.description ? <span>{tool.description}</span> : null}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {probe.warnings && probe.warnings.length > 0 ? (
                        <ul className="mcp-probe-warnings">
                          {probe.warnings.map((warning) => (
                            <li key={warning}>{warning}</li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <div className="channel-actions mcp-actions">
                  <Button
                    title={server.enabled === false ? '请先启用服务器再测试' : undefined}
                    onClick={() => void test(server)}
                    disabled={server.enabled === false || testingName === server.name}
                  >
                    {testingName === server.name ? '测试中…' : '测试连接'}
                  </Button>
                  <button
                    type="button"
                    onClick={() => {
                      setError('')
                      setForm(formFromServer(server))
                    }}
                  >
                    编辑
                  </button>
                  <button type="button" className="danger" onClick={() => void remove(server)}>
                    删除
                  </button>
                </div>
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
