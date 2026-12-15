import {
  WORKER_TOKEN_ENV,
  buildWorkerClientSnippet,
  type WorkerSnippetTarget,
} from '@nioma/protocol'
import { Button, Select } from '../ui'

const TARGETS = [
  { value: 'codex', label: 'Codex 桌面端' },
  { value: 'codex-cli', label: 'Codex CLI' },
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'generic', label: '通用 MCP 客户端' },
] satisfies Array<{ value: WorkerSnippetTarget; label: string }>

// 终端等待用户粘贴 Token，命令本身可保留在 shell 历史里。
const READ_TOKEN = `read -rs ${WORKER_TOKEN_ENV} && export ${WORKER_TOKEN_ENV}`

interface WorkerSetupGuideProps {
  target: WorkerSnippetTarget
  onChange: (target: WorkerSnippetTarget) => void
  address: string
  token?: string
  onCopy: (text: string, label: string) => void
}

export function WorkerSetupGuide({
  target,
  onChange,
  address,
  token,
  onCopy,
}: WorkerSetupGuideProps): React.JSX.Element {
  const snippet = buildWorkerClientSnippet(target, address, token)
  const desktop = target === 'codex'
  const cli = target === 'codex-cli'
  const shell = cli || target === 'claude-code'
  const format = desktop || cli ? 'TOML' : shell ? 'Claude Code 命令' : 'JSON'

  return (
    <div className="worker-guide">
      <div className="worker-guide-bar">
        <Select
          size="sm"
          aria-label="接入方式"
          options={TARGETS}
          value={target}
          onChange={(value) => {
            const selected = TARGETS.find((item) => item.value === value)
            if (selected) onChange(selected.value)
          }}
        />
        {desktop && token ? <Button variant="ghost" onClick={() => onCopy(address, '地址')}>复制地址</Button> : null}
      </div>
      {desktop ? (
        <>
          <p>选择 Streamable HTTP 并填写服务地址。「Bearer Token 环境变量」留空。</p>
          <div className="worker-guide-bar">
            <p>在 HTTP Headers 中添加 <code>Authorization</code>，值为 <code>Bearer &lt;YOUR_TOKEN&gt;</code>。</p>
            {token ? (
              <Button onClick={() => onCopy(`Bearer ${token}`, 'Authorization 值')}>复制 Authorization 值</Button>
            ) : null}
          </div>
        </>
      ) : null}
      {shell ? (
        <>
          <p>在 Bash 或 Zsh 中运行下方命令，粘贴 Token 后按回车。输入时不会显示字符。</p>
          <div className="worker-guide-bar">
            <code>{READ_TOKEN}</code>
            <Button variant="ghost" onClick={() => onCopy(READ_TOKEN, '环境变量命令')}>复制命令</Button>
          </div>
          {cli ? (
            <p>
              将下方配置写入 <code>~/.codex/config.toml</code>。环境变量名保持为
              <code>{WORKER_TOKEN_ENV}</code>，从同一终端启动 Codex。新终端需要重新设置变量。
            </p>
          ) : <p>在同一终端运行以下命令，客户端配置会保存展开后的 Token。</p>}
        </>
      ) : null}
      {target === 'cursor' ? (
        <p>先为启动 Cursor 的环境设置 <code>{WORKER_TOKEN_ENV}</code>，再添加以下 MCP 配置。</p>
      ) : null}
      <div className="worker-guide-bar">
        <span>{desktop ? '也可直接配置 ~/.codex/config.toml' : format}</span>
        <Button onClick={() => onCopy(snippet, format)}>复制 {format}</Button>
      </div>
      <pre className="worker-snippet">{snippet}</pre>
      {desktop || target === 'generic' ? (
        <p className="muted">
          {token ? '此配置含明文 Token，请妥善保管。' : '将 <YOUR_TOKEN> 换成真实 Token。此方式会明文保存 Token。'}
          {desktop ? '已有此服务时，请替换原配置并重新连接。' : null}
        </p>
      ) : null}
    </div>
  )
}
