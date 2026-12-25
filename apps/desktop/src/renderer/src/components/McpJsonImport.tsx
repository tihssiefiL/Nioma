import { useEffect, useMemo, useState } from 'react'
import {
  describeMcpServer,
  parseMcpServersJson,
  type McpServerConfig,
  type McpServersSnapshot,
} from '@nioma/protocol'
import { Textarea } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

interface McpJsonImportProps {
  /** Names already stored, so the preview can mark entries that will be overwritten. */
  existing: readonly string[]
  onImported: (snapshot: McpServersSnapshot) => void
  onCancel: () => void
  /** 未保存修改上报：设置页据此在切分区/返回前拦截确认。 */
  onDirtyChange?: (dirty: boolean) => void
}

const PLACEHOLDER = `{
  "mcpServers": {
    "memory": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-memory"]
    }
  }
}`

type Preview = { servers: McpServerConfig[] } | { error: string } | null

/**
 * Add MCP servers by pasting JSON. The pasted text is parsed live with the same
 * protocol function the main process re-runs on submit, so the preview and the
 * stored result cannot disagree; nothing is written until「添加」.
 */
export function McpJsonImport({
  existing,
  onImported,
  onCancel,
  onDirtyChange,
}: McpJsonImportProps): React.JSX.Element {
  const [text, setText] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const dirty = text.trim().length > 0
  useEffect(() => {
    onDirtyChange?.(dirty)
    return () => onDirtyChange?.(false)
  }, [dirty, onDirtyChange])

  const preview = useMemo<Preview>(() => {
    if (!text.trim()) return null
    try {
      return { servers: parseMcpServersJson(text) }
    } catch (cause) {
      return { error: cause instanceof Error ? cause.message : String(cause) }
    }
  }, [text])

  const servers = preview && 'servers' in preview ? preview.servers : []
  const previewError = preview && 'error' in preview ? preview.error : ''

  async function submit(): Promise<void> {
    if (servers.length === 0 || saving) return
    setSaving(true)
    setError('')
    try {
      onImported(await window.nioma.mcp.importJson(text))
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="channel-form"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      {error ? <div className="alert error">{error}</div> : null}

      <div className="channel-field">
        <span>JSON</span>
        <Textarea
          aria-label="MCP 服务器 JSON"
          className="mcp-json-input"
          value={text}
          onChange={(value) => {
            setText(value)
            setError('')
          }}
          rows={12}
          spellCheck={false}
          placeholder={PLACEHOLDER}
        />
        <small className="field-hint">
          支持 <code>{'mcpServers'}</code> 包裹的对象（Claude Desktop、Cursor 等导出的格式）、以服务器名为键的对象，
          或单个服务器对象。<code>type</code> 可省略：有 <code>command</code> 按 stdio 处理，有 <code>url</code> 按
          HTTP 处理；<code>${'{NAME}'}</code> 仍引用本机环境变量。
        </small>
      </div>

      {previewError ? (
        <div className="alert error">{previewError}</div>
      ) : servers.length > 0 ? (
        <div className="mcp-import-preview">
          <p className="muted">将添加 {servers.length} 个服务器：</p>
          <ul className="mcp-tool-list" aria-label="待添加的服务器">
            {servers.map((server) => (
              <li key={server.name}>
                <code>{server.name}</code>
                <span>
                  {server.transport === 'http' ? 'HTTP' : 'stdio'} ·{' '}
                  {describeMcpServer(server) || '（未填写连接信息）'}
                </span>
                {existing.includes(server.name) ? (
                  <span className="key-warn">同名服务器已存在，将覆盖</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="form-actions">
        <button type="button" className="ghost" onClick={onCancel}>
          取消
        </button>
        <button type="submit" className="primary" disabled={servers.length === 0 || saving}>
          {saving ? '添加中…' : servers.length > 0 ? `添加 ${servers.length} 个服务器` : '添加'}
        </button>
      </div>
    </form>
  )
}
