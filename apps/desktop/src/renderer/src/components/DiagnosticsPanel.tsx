import { ResourceMonitor } from './ResourceMonitor'
import { InputPerformance } from './InputPerformance'
import { useEffect, useRef, useState } from 'react'
import type { DiagnosticsReport } from '@nioma/protocol'
import { notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'
import { compareDiagnosticsReports } from '../lib/diagnostics-compare'

/**
 * 诊断面板。
 *
 * 预览、复制、导出共用主进程那一份摘要：用户看到的、粘贴出去的、存到文件的
 * 必须是同一段文字。摘要本身不含提示词、文件内容与密钥，所以不需要“隐藏敏感
 * 信息”这一步开关。
 */
function formatSignedBytes(bytes: number): string {
  const sign = bytes > 0 ? '+' : bytes < 0 ? '-' : ''
  return `${sign}${formatDiagnosticBytes(Math.abs(bytes))}`
}

function formatCompactMetric(label: string, value: number): string {
  if (label.includes('字节') || label.includes('体量') || label.includes('RSS')) return formatDiagnosticBytes(value)
  return String(Math.round(value))
}

function formatDeltaMetric(label: string, value: number): string {
  const sign = value > 0 ? '+' : value < 0 ? '-' : ''
  return label.includes('字节') || label.includes('体量') || label.includes('RSS')
    ? `${sign}${formatDiagnosticBytes(Math.abs(value))}`
    : `${sign}${Math.round(value)}`
}

function formatDiagnosticBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${Math.round(bytes)} B`
}

export function DiagnosticsPanel(): React.JSX.Element {
  const [report, setReport] = useState<DiagnosticsReport | null>(null)
  const [baseline, setBaseline] = useState<{ report: DiagnosticsReport; name: string } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const baselineInputRef = useRef<HTMLInputElement | null>(null)

  async function refresh(): Promise<void> {
    try {
      setReport(await window.nioma.diagnostics.get())
      setError('')
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  async function copy(): Promise<void> {
    if (busy) return
    setBusy(true)
    try {
      await window.nioma.diagnostics.copy()
      notify.success({ title: '已复制诊断摘要', description: '不含提示词、文件内容或密钥。' })
    } catch (cause) {
      notify.error({ title: '复制失败', description: formatIpcError(cause) })
    } finally {
      setBusy(false)
    }
  }

  async function exportFile(): Promise<void> {
    if (busy) return
    setBusy(true)
    try {
      const result = await window.nioma.diagnostics.export()
      if (result.saved && result.path) {
        notify.success({ title: '已导出诊断摘要', description: result.path })
      }
    } catch (cause) {
      notify.error({ title: '导出失败', description: formatIpcError(cause) })
    } finally {
      setBusy(false)
    }
  }

  async function exportSnapshot(): Promise<void> {
    if (busy) return
    setBusy(true)
    try {
      const result = await window.nioma.diagnostics.exportSnapshot()
      if (result.saved && result.path) {
        notify.success({ title: '已导出诊断快照 JSON', description: result.path })
      }
    } catch (cause) {
      notify.error({ title: '导出失败', description: formatIpcError(cause) })
    } finally {
      setBusy(false)
    }
  }

  async function importBaseline(file: File | undefined): Promise<void> {
    if (!file) return
    try {
      const parsed = JSON.parse(await file.text()) as unknown
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        !('counts' in parsed) ||
        typeof (parsed as { counts?: unknown }).counts !== 'object'
      ) {
        throw new Error('不是有效的诊断快照 JSON')
      }
      setBaseline({ report: parsed as DiagnosticsReport, name: file.name })
      notify.success({ title: '已导入对比基线', description: file.name })
    } catch (cause) {
      notify.error({ title: '导入基线失败', description: formatIpcError(cause) })
    }
  }

  const comparison = baseline && report ? compareDiagnosticsReports(baseline.report, report) : null

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>诊断</h2>
          <p className="muted">
            排查问题用：环境、会话/渠道/定时任务计数、带错误码的失败统计与最近失败轮次。
            不含提示词、文件内容、命令参数或密钥；本地生成，不上传。
          </p>
        </div>
        <div className="settings-actions">
          <button type="button" className="ghost" onClick={() => void refresh()} disabled={busy}>
            刷新
          </button>
          <button type="button" className="ghost" onClick={() => void copy()} disabled={busy}>
            复制
          </button>
          <button type="button" className="primary" onClick={() => void exportFile()} disabled={busy}>
            导出
          </button>
          <button type="button" className="ghost" onClick={() => void exportSnapshot()} disabled={busy}>
            导出快照 JSON
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => baselineInputRef.current?.click()}
            disabled={busy}
          >
            {baseline ? '更换对比基线' : '导入对比基线'}
          </button>
          <input
            ref={baselineInputRef}
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={(event) => {
              void importBaseline(event.target.files?.[0])
              event.target.value = ''
            }}
          />
        </div>
      </header>

      <ResourceMonitor />
      {error ? <div className="alert error">{error}</div> : null}

      {report ? (
        <div className="diagnostics">
          <dl className="diagnostics-grid">
            <div>
              <dt>版本</dt>
              <dd>{report.environment.appVersion}</dd>
            </div>
            <div>
              <dt>平台</dt>
              <dd>
                {report.environment.platform} / {report.environment.arch}
              </dd>
            </div>
            <div>
              <dt>Electron / Node</dt>
              <dd>
                {report.environment.electron} / {report.environment.node}
              </dd>
            </div>
            <div>
              <dt>本次运行</dt>
              <dd>{report.environment.uptimeMinutes} 分钟</dd>
            </div>
            <div>
              <dt>运行时</dt>
              <dd>{report.runtime}</dd>
            </div>
            <div>
              <dt>会话</dt>
              <dd>
                {report.counts.sessions}（运行中 {report.counts.runningSessions}）
              </dd>
            </div>
            {report.resources ? (
              <div>
                <dt>后台作业 / shell</dt>
                <dd>
                  运行中 {report.resources.backgroundJobsRunning} / 共{' '}
                  {report.resources.backgroundJobsTotal} · {report.resources.shells}
                </dd>
              </div>
            ) : null}
            <div>
              <dt>渠道 / 定时任务</dt>
              <dd>
                {report.counts.channels} / {report.counts.schedules}（启用{' '}
                {report.counts.enabledSchedules}）
              </dd>
            </div>
          </dl>

          <InputPerformance environment={report.environment} />

          {report.startup && report.startup.points.length > 0 ? (
            <>
              <h3>启动阶段</h3>
              <table className="diagnostics-startup">
                <thead>
                  <tr>
                    <th>阶段</th>
                    <th>耗时</th>
                    <th>RSS</th>
                    <th>Heap</th>
                  </tr>
                </thead>
                <tbody>
                  {report.startup.points.map((point, index) => (
                    <tr key={`${point.phase}-${index}`}>
                      <td>{point.phase}</td>
                      <td>{Math.round(point.ms)} ms</td>
                      <td>{formatDiagnosticBytes(point.rss)}</td>
                      <td>{formatDiagnosticBytes(point.heapUsed)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : null}

          {report.rendererStats ? (
            <>
              <h3>渲染层缓存</h3>
              <p className="muted">
                会话缓存 {report.rendererStats.chatCacheSize} 个 /{' '}
                {formatDiagnosticBytes(report.rendererStats.chatCacheWeight)} · 高亮{' '}
                {report.rendererStats.highlightEntries} 条 · 高度缓存{' '}
                {report.rendererStats.heightCacheSessions} 会话 / {report.rendererStats.heightCacheEntries} 条 ·
                DOM 节点 {report.rendererStats.domNodes} · 可见消息 {report.rendererStats.visibleMessages}
              </p>
            </>
          ) : null}

          {baseline ? (
            <p className="muted">
              对比基线：{baseline.name}
              <button type="button" className="ghost" onClick={() => setBaseline(null)}>
                清除
              </button>
            </p>
          ) : null}

          {comparison ? (
            <>
              <h3>与基线对比</h3>
              {comparison.metrics.length > 0 ? (
                <table className="diagnostics-compare">
                  <thead>
                    <tr>
                      <th>指标</th>
                      <th>基线</th>
                      <th>当前</th>
                      <th>变化</th>
                    </tr>
                  </thead>
                  <tbody>
                    {comparison.metrics.map((row) => (
                      <tr key={row.label}>
                        <td>{row.label}</td>
                        <td>{row.baseline !== undefined ? formatCompactMetric(row.label, row.baseline) : '—'}</td>
                        <td>{row.current !== undefined ? formatCompactMetric(row.label, row.current) : '—'}</td>
                        <td>{row.delta !== undefined ? formatDeltaMetric(row.label, row.delta) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}
              {comparison.startup.length > 0 ? (
                <table className="diagnostics-compare">
                  <thead>
                    <tr>
                      <th>启动阶段</th>
                      <th>基线耗时</th>
                      <th>当前耗时</th>
                      <th>耗时变化</th>
                      <th>RSS 变化</th>
                    </tr>
                  </thead>
                  <tbody>
                    {comparison.startup.map((row) => (
                      <tr key={row.phase}>
                        <td>{row.phase}</td>
                        <td>{row.baselineMs !== undefined ? `${Math.round(row.baselineMs)} ms` : '—'}</td>
                        <td>{row.currentMs !== undefined ? `${Math.round(row.currentMs)} ms` : '—'}</td>
                        <td>{row.deltaMs !== undefined ? `${Math.round(row.deltaMs)} ms` : '—'}</td>
                        <td>{row.deltaRss !== undefined ? formatSignedBytes(row.deltaRss) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}
            </>
          ) : null}

          <h3>错误码</h3>
          {report.errorCodes.length === 0 ? (
            <p className="muted">未记录到带错误码的失败。</p>
          ) : (
            <ul className="diagnostics-list">
              {report.errorCodes.map((item) => (
                <li key={item.code}>
                  <code>{item.code}</code> × {item.count}
                  <span className="muted">
                    {' '}
                    · 最近 {new Date(item.lastAt).toLocaleString('zh-CN')}
                  </span>
                </li>
              ))}
            </ul>
          )}

          <h3>最近失败</h3>
          {report.recentFailures.length === 0 ? (
            <p className="muted">没有失败或中断的轮次。</p>
          ) : (
            <ul className="diagnostics-list">
              {report.recentFailures.map((item, index) => (
                <li key={`${item.at}-${index}`}>
                  {new Date(item.at).toLocaleString('zh-CN')} ·{' '}
                  {item.status === 'failed' ? '失败' : item.status === 'stopped' ? '已停止' : '已中断'}
                  {item.code ? (
                    <>
                      {' '}
                      · <code>{item.code}</code>
                    </>
                  ) : null}
                  <span className="muted"> · {item.sessionLabel}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <p className="muted">正在收集…</p>
      )}
    </section>
  )
}
