import { useEffect, useState } from 'react'
import type { McpProbeResult } from '@nioma/protocol'
import { Button, Checkbox, Input, KeyValueList, Select, StringList } from '../ui'
import { buildMcpConfig, type McpFormState } from '../lib/mcp-form'
import { formatIpcError } from '../lib/ipc-error'

interface McpServerFormProps {
  initial: McpFormState
  onSaved: () => void
  onCancel: () => void
  /** 未保存修改上报：设置页据此在切分区/返回前拦截确认。 */
  onDirtyChange?: (dirty: boolean) => void
}

/**
 * Create/edit page for one MCP server. Name is immutable once saved because it
 * is also the `mcp__<name>__<tool>` namespace; 「测试连接」 works on the form's
 * current values, so a definition can be checked before it is stored.
 */
export function McpServerForm({ initial, onSaved, onCancel, onDirtyChange }: McpServerFormProps): React.JSX.Element {
  const [form, setForm] = useState<McpFormState>(initial)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const [probe, setProbe] = useState<McpProbeResult | null>(null)

  // 与打开时的快照逐字段比：没动过就不算脏，空表单切走不该拦人。
  const dirty = JSON.stringify(form) !== JSON.stringify(initial)
  useEffect(() => {
    onDirtyChange?.(dirty)
    return () => onDirtyChange?.(false)
  }, [dirty, onDirtyChange])

  const editing = Boolean(form.original)
  const canTest = form.enabled && initial.enabled

  function patch(next: Partial<McpFormState>): void {
    setForm((previous) => ({ ...previous, ...next }))
    // A result belongs to the values that produced it.
    setProbe(null)
    setError('')
  }

  async function test(): Promise<void> {
    if (!canTest) return
    setTesting(true)
    setError('')
    setProbe(null)
    try {
      setProbe(await window.nioma.mcp.test(buildMcpConfig(form)))
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setTesting(false)
    }
  }

  async function save(): Promise<void> {
    setError('')
    setSaving(true)
    try {
      await window.nioma.mcp.save(buildMcpConfig(form))
      onSaved()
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
        void save()
      }}
    >
      {error ? <div className="alert error">{error}</div> : null}

      <label>
        <span>名称</span>
        <Input
          aria-label="名称"
          value={form.name}
          // The name is the tool prefix; renaming would orphan a session choice.
          disabled={editing}
          onChange={(value) => patch({ name: value })}
          placeholder="小写字母、数字、- 或 _，例如 memory"
          spellCheck={false}
        />
        <small className="field-hint">
          也是工具前缀：工具会显示为 <code>mcp__{form.name.trim() || '名称'}__工具名</code>，
          {editing ? '保存后不可改名。' : '只能使用小写字母、数字、- 和 _。'}
        </small>
      </label>

      <div className="channel-field">
        <span>传输方式</span>
        <Select
          aria-label="传输方式"
          value={form.transport}
          onChange={(value) => patch({ transport: value === 'http' ? 'http' : 'stdio' })}
          options={[
            {
              value: 'stdio',
              label: 'stdio（本地进程）',
              description: '在本机启动命令，通过标准输入输出通信',
            },
            {
              value: 'http',
              label: 'Streamable HTTP（远程）',
              description: '连接一个 http(s) 端点',
            },
          ]}
        />
      </div>

      {form.transport === 'stdio' ? (
        <>
          <label>
            <span>启动命令</span>
            <Input
              aria-label="启动命令"
              value={form.command}
              onChange={(value) => patch({ command: value })}
              placeholder="npx"
              spellCheck={false}
            />
            <small className="field-hint">支持 ~ 展开；命令本身不会经过 shell。</small>
          </label>

          <div className="channel-field">
            <span>参数（按顺序传递）</span>
            <StringList
              aria-label="参数"
              value={form.args}
              onChange={(args) => patch({ args })}
              placeholder="-y"
              addLabel="添加参数"
              emptyLabel="还没有参数。多数服务器至少需要一个包名或路径。"
            />
            <small className="field-hint">
              Enter 跳到下一项，最后一项再按 Enter 新增一项；粘贴多行会按行拆成多个参数。
            </small>
          </div>

          <label>
            <span>工作目录（可选）</span>
            <Input
              aria-label="工作目录"
              value={form.cwd}
              onChange={(value) => patch({ cwd: value })}
              placeholder="相对路径按会话的项目目录解析"
              spellCheck={false}
            />
          </label>

          <div className="channel-field">
            <span>环境变量（可选）</span>
            <KeyValueList
              aria-label="环境变量"
              value={form.env}
              onChange={(env) => patch({ env })}
              keyPlaceholder="TOKEN"
              valuePlaceholder="${MY_TOKEN}"
              addLabel="添加变量"
              emptyLabel="没有环境变量。需要时逐行添加名称与取值。"
            />
            <small className="field-hint">
              取值里可用 <code>{'${NAME}'}</code> 引用本机环境变量，密钥不必写进配置；
              粘贴多行 <code>KEY=VALUE</code> 会自动拆成多行。
            </small>
          </div>
        </>
      ) : (
        <>
          <label>
            <span>URL</span>
            <Input
              aria-label="URL"
              value={form.url}
              onChange={(value) => patch({ url: value })}
              placeholder="https://example.com/mcp"
              spellCheck={false}
            />
          </label>

          <div className="channel-field">
            <span>Header（可选）</span>
            <KeyValueList
              aria-label="Header"
              value={form.headers}
              onChange={(headers) => patch({ headers })}
              keyPlaceholder="Authorization"
              valuePlaceholder="Bearer ${MY_TOKEN}"
              addLabel="添加 Header"
              emptyLabel="没有自定义 Header。"
            />
          </div>
        </>
      )}

      <label>
        <span>说明（可选）</span>
        <Input
          aria-label="说明"
          value={form.description}
          onChange={(value) => patch({ description: value })}
          placeholder="一句话说明这个服务器提供什么，会展示给模型"
        />
      </label>

      <label>
        <span>超时（秒）</span>
        <Input
          aria-label="超时"
          value={form.timeout}
          onChange={(value) => patch({ timeout: value })}
          inputMode="numeric"
        />
      </label>

      <Checkbox
        checked={form.enabled}
        onChange={(checked) => patch({ enabled: checked })}
        description={initial.enabled
          ? '停用后保留配置，对话不会加载该服务器，也无法测试连接'
          : '服务器已停用，请先启用并保存后再测试连接'}
      >
        启用
      </Checkbox>

      {canTest && probe ? (
        <div className={probe.ok ? 'test-ok mcp-probe' : 'test-fail mcp-probe'}>
          <p>{probe.message}</p>
          {probe.warnings && probe.warnings.length > 0 ? (
            <ul className="mcp-probe-warnings">
              {probe.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : null}
          {probe.tools.length > 0 ? (
            <ul className="mcp-tool-list" aria-label="服务器提供的工具">
              {probe.tools.map((tool) => (
                <li key={tool.name}>
                  <code>{tool.name}</code>
                  {tool.description ? <span>{tool.description}</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div className="form-actions">
        <button type="button" className="ghost" onClick={onCancel}>
          取消
        </button>
        <Button onClick={() => void test()} disabled={!canTest || testing || saving}>
          {testing ? '测试中…' : '测试连接'}
        </Button>
        <button type="submit" className="primary" disabled={saving || testing}>
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
    </form>
  )
}
