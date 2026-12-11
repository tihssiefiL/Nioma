import { useEffect, useRef, useState } from 'react'
import { RELEASES_URL, type UpdateCheckResult, type UpdateDownloadPush } from '@nioma/protocol'
import { notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

/**
 * 关于面板。
 *
 * 版本、更新检查与安装包下载放在一起：这三件事都是「这个应用是什么、够不够新」，
 * 拆到两个页面反而要来回跳。诊断只留排障内容，不再挂检查更新入口。
 *
 * 下载进度来自主进程推送（update:push）：面板可能开着也可能没开，订阅是
 * 组件级的，卸载即退订；下载本身在主进程，关掉面板不中断。
 */
export function AboutPanel(): React.JSX.Element {
  const [report, setReport] = useState<{ version: string; platform: string; electron: string } | null>(
    null,
  )
  const [update, setUpdate] = useState<UpdateCheckResult | null>(null)
  const [updateError, setUpdateError] = useState('')
  const [checking, setChecking] = useState(false)
  const [downloading, setDownloading] = useState<{ received: number; total: number } | null>(null)
  const [downloadError, setDownloadError] = useState('')
  const busyRef = useRef(false)

  // 版本信息走 diagnostics（里面本来就有环境摘要），不另开 IPC。
  useEffect(() => {
    let cancelled = false
    void window.nioma.diagnostics
      .get()
      .then((report) => {
        if (cancelled) return
        setReport({
          version: report.environment.appVersion,
          platform: `${report.environment.platform} / ${report.environment.arch}`,
          electron: report.environment.electron,
        })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    const unsubscribe = window.nioma.update.onPush((push: UpdateDownloadPush) => {
      if (push.type === 'progress') {
        setDownloadError('')
        setDownloading({ received: push.received, total: push.total })
      } else if (push.type === 'done') {
        setDownloading(null)
        notify.success({ title: '安装包已下载', description: push.path ?? '' })
      } else {
        setDownloading(null)
        setDownloadError(push.reason ?? '下载失败')
      }
    })
    return unsubscribe
  }, [])

  async function checkUpdate(): Promise<void> {
    if (busyRef.current) return
    busyRef.current = true
    setChecking(true)
    setUpdateError('')
    try {
      setUpdate(await window.nioma.update.check())
    } catch (cause) {
      setUpdateError(formatIpcError(cause))
    } finally {
      busyRef.current = false
      setChecking(false)
    }
  }

  async function downloadInstaller(): Promise<void> {
    const installer = update?.installer
    if (!installer || downloading) return
    setDownloadError('')
    const downloadId = await window.nioma.update.download(installer.url, installer.name)
    if (downloadId === null) {
      setDownloadError('已有下载在进行，完成后再试。')
    }
  }

  async function open(url: string): Promise<void> {
    const ok = await window.nioma.update.open(url)
    if (!ok) notify.error({ title: '打开失败', description: '地址校验未通过。' })
  }

  const pct =
    downloading && downloading.total > 0
      ? Math.min(100, Math.round((downloading.received / downloading.total) * 100))
      : null
  const sizeText =
    downloading === null
      ? ''
      : `${(downloading.received / 1024 / 1024).toFixed(1)}${
          downloading.total > 0 ? ` / ${(downloading.total / 1024 / 1024).toFixed(1)} MB` : ' MB'
        }`

  return (
    <section className="settings-panel">
      <header className="settings-head">
        <div>
          <h2>关于</h2>
          <p className="muted">
            本地优先的桌面 Agent：项目 → 会话 → 对话 → 工具 → 改动 → 验收。
            检查更新只对比 GitHub Releases；未签名应用不做静默自动更新。
          </p>
        </div>
      </header>

      <dl className="diagnostics-grid">
        <div>
          <dt>版本</dt>
          <dd>{report?.version ?? '…'}</dd>
        </div>
        <div>
          <dt>平台</dt>
          <dd>{report?.platform ?? '…'}</dd>
        </div>
        <div>
          <dt>Electron</dt>
          <dd>{report?.electron ?? '…'}</dd>
        </div>
      </dl>

      <h3>更新</h3>
      <div className="settings-actions" style={{ marginBottom: 12 }}>
        <button type="button" className="ghost" onClick={() => void checkUpdate()} disabled={checking}>
          {checking ? '检查中…' : '检查更新'}
        </button>
        {update?.status !== 'no-release' ? (
          <button type="button" className="ghost" onClick={() => void open(update?.releasesUrl ?? RELEASES_URL.page)}>
            打开 Releases 页
          </button>
        ) : null}
        {update?.installer ? (
          <button
            type="button"
            className="primary"
            onClick={() => void downloadInstaller()}
            disabled={downloading !== null}
          >
            {downloading ? '下载中…' : `下载 ${update.installer.name}`}
          </button>
        ) : null}
      </div>

      {updateError ? <div className="alert error">{updateError}</div> : null}
      {downloadError ? <div className="alert error">{downloadError}</div> : null}

      {update?.status === 'available' ? (
        <p>
          有新版本：<strong>{update.latestVersion}</strong>（当前 {update.currentVersion}）。
          {update.installer
            ? '点上面直接下载到「下载」文件夹，完成后运行安装包覆盖安装。'
            : 'Release 里没找到本机平台的安装包，请到 Releases 页手动选择。'}
        </p>
      ) : null}
      {update?.status === 'up-to-date' ? (
        <p className="muted">已是最新版本（{update.currentVersion}）。</p>
      ) : null}
      {update?.status === 'no-release' ? (
        <p className="muted">仓库还没有正式发布。</p>
      ) : null}

      {pct !== null ? (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
            <span className="muted">{sizeText}</span>
            <span className="muted">{pct}%</span>
          </div>
          <div
            role="progressbar"
            aria-label="下载进度"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            style={{
              height: 6,
              borderRadius: 3,
              background: 'var(--border-color, rgba(128,128,128,.3))',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                width: `${pct}%`,
                height: '100%',
                background: 'var(--accent-color, #4c8dff)',
                transition: 'width .2s linear',
              }}
            />
          </div>
        </div>
      ) : null}

      <h3>项目</h3>
      <div className="settings-actions">
        <button type="button" className="ghost" onClick={() => void open(RELEASES_URL.repo)}>
          仓库首页
        </button>
        <button type="button" className="ghost" onClick={() => void open(RELEASES_URL.issues)}>
          反馈问题
        </button>
        <button type="button" className="ghost" onClick={() => void open(RELEASES_URL.page)}>
          全部 Release
        </button>
      </div>
      <p className="muted" style={{ marginTop: 8 }}>
        以 MIT 协议开源。Electron {report?.electron}；运行时 Pi SDK。
      </p>
    </section>
  )
}
