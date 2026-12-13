import { useEffect, useState } from 'react'
import { useSetAtom } from 'jotai'
import type { DiagnosticsReport } from '@nioma/protocol'
import { notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'
import { settingsSectionAtom } from '../atoms/app-view-atoms'

/**
 * 诊断面板。
 *
 * 预览、复制、导出共用主进程那一份摘要：用户看到的、粘贴出去的、存到文件的
 * 必须是同一段文字。摘要本身不含提示词、文件内容与密钥，所以不需要“隐藏敏感
 * 信息”这一步开关。
 */
export function DiagnosticsPanel(): React.JSX.Element {
  const [report, setReport] = useState<DiagnosticsReport | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const setSettingsSection = useSetAtom(settingsSectionAtom)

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
        </div>
      </header>

      {error ? <div className="alert error">{error}</div> : null}

      <p className="muted">
        检查更新与安装包下载在
        <button type="button" className="link-button" onClick={() => setSettingsSection('about')}>
          设置 → 关于
        </button>
        。
      </p>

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
                  <span className="muted"> · 「{item.sessionTitle}」</span>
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
