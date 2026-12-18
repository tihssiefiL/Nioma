import { useEffect, useState } from 'react'
import type { TerminalLogSnapshot } from '@nioma/protocol'
import { Button, Select } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

const sources = { terminal: '项目终端', bash: 'Agent 命令', shell_run: '持久 Shell', resolver: 'Shell 检测' }
const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false })

export function TerminalLogsPanel(): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<TerminalLogSnapshot>()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const entries = snapshot?.entries ?? []
  const types = new Map(entries.map(entry => [entry.code, entry.description]))
  const visible = entries.filter(entry => !code || entry.code === code)

  async function action(kind: 'refresh' | 'open' | 'export'): Promise<void> {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const api = window.nioma.diagnostics
      if (kind === 'refresh') {
        const data = await api.logs()
        setSnapshot(data)
        if (!data.entries.some(entry => entry.code === code)) setCode('')
      } else if (kind === 'open') {
        await api.openLogs()
      } else if (await api.exportLogs(code)) {
        setMessage('已导出脱敏诊断包')
      }
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => { void action('refresh') }, [])

  return (
    <section className="settings-block terminal-logs" aria-busy={busy}>
      <header className="settings-block-header">
        <div>
          <h2>终端与 Agent 日志</h2>
          <p className="muted">显示最近 500 条异常和 Shell 检测记录。手动终端只记录进程异常，不记录输入和输出。</p>
        </div>
        <Button disabled={busy} onClick={() => action('refresh')}>刷新</Button>
      </header>
      <div className="terminal-log-actions">
        <Select aria-label="错误类型" value={code} disabled={busy || !entries.length}
          options={[{ value: '', label: '全部类型' }, ...Array.from(types, ([value, label]) => ({ value, label, description: value }))]}
          onChange={value => { setCode(value); setMessage('') }} />
        <span className="muted" role="status">{busy ? '处理中…' : message || (visible.length + ' 条')}</span>
        <Button disabled={busy} onClick={() => action('open')}>打开日志目录</Button>
        <Button disabled={busy || !visible.length} onClick={() => action('export')}>导出脱敏诊断包</Button>
      </div>
      <p className="muted">导出当前筛选的记录和系统版本（JSON）。会话和终端以匿名编号显示，不包含命令、路径或环境变量。</p>
      {error && <p role="alert">{error}</p>}
      {!!snapshot?.skipped && <p className="muted">已跳过 {snapshot.skipped} 条损坏或无法识别的记录。</p>}
      {snapshot?.truncated && <p className="muted">仅显示最近的记录，较早的日志可在目录中查看。</p>}
      {snapshot && !visible.length && <p>暂无日志记录</p>}
      {visible.length > 0 && <ol aria-label="终端日志">
        {visible.map((entry, i) => (
          <li key={entry.ts + '-' + i}>
            <div><strong>{entry.description}</strong> <code>{entry.code}</code></div>
            <time dateTime={new Date(entry.ts).toISOString()}>{time.format(entry.ts)}</time>
            <span className="muted">{[sources[entry.source], entry.shell, entry.reference,
              entry.exitCode != null ? '退出码 ' + entry.exitCode : null].filter(Boolean).join(' · ')}</span>
          </li>
        ))}
      </ol>}
    </section>
  )
}
