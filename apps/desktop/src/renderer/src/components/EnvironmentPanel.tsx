import { useEffect, useState } from 'react'
import type { EnvironmentReport } from '@nioma/protocol'
import { Button } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

export function EnvironmentPanel(): React.JSX.Element {
  const [report, setReport] = useState<EnvironmentReport>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)

  async function refresh(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      setReport(await window.nioma.diagnostics.environment())
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => { void refresh() }, [])

  return (
    <section className="settings-block environment-panel" aria-busy={busy}>
      <header className="settings-block-header">
        <div>
          <h2>命令行工具</h2>
          <p className="muted">按 Nioma 启动时继承的 PATH 检查，结果可能与终端不同。修改环境变量后请重启 Nioma。</p>
        </div>
        <Button onClick={refresh} disabled={busy}>{busy ? '检查中…' : '重新检查'}</Button>
      </header>
      {error && <p role="alert">{error}</p>}
      {busy && !report ? (
        <p className="muted">正在检查命令行工具与环境变量…</p>
      ) : null}
      {report && (
        <div className={busy ? 'environment-result is-checking' : 'environment-result'}>
          <table aria-label="命令行工具">
            <thead><tr><th>命令</th><th>版本</th><th>可执行文件路径</th></tr></thead>
            <tbody>{report.tools.map(({ command, path, version }) => (
              <tr key={command}>
                <th scope="row">{command === 'javac' ? 'javac (JDK)' : command}</th>
                <td className={version ? undefined : 'muted'}>{version ?? (path ? '版本读取失败' : '未找到')}</td>
                <td>{path ?? '—'}</td>
              </tr>
            ))}</tbody>
          </table>
          <h2>环境变量</h2>
          <p className="muted">仅显示常用变量，PATH 按查找顺序逐行展示。检查结果不会写入诊断摘要。</p>
          <table aria-label="环境变量">
            <tbody>{report.variables.map(({ name, value }) => (
              <tr key={name}>
                <th scope="row">{name}</th>
                <td className={value ? undefined : 'muted'}>{value ?? '未设置'}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </section>
  )
}
