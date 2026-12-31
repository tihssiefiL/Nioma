import { PiSdkPanel } from './PiSdkPanel'
import { useEffect, useRef, useState } from 'react'
import { useAtom, useAtomValue } from 'jotai'
import { RELEASES_URL, type UpdateCheckResult, type UpdateDownloadPush } from '@nioma/protocol'
import { checkUpdateOnOpenAtom, startupUpdateAtom } from '../atoms/update-atoms'
import { Changelog, ReleaseNotes } from './Changelog'
import { notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

/**
 * 关于面板。
 *
 * 版本、更新检查与安装包下载放在一起：这三件事都是「这个应用是什么、够不够新」，
 * 拆到两个页面反而要来回跳。诊断只留排障内容，不再挂检查更新入口。
 *
 * 启动时那次检查的结论由 App 写进 startupUpdateAtom（发现有新版时应用会直接跳到
 * 这一页），面板拿它作为初始结论，首帧就能显示「有新版本」；仅从底栏版本号进入时重新检查。
 *
 * 下载进度来自主进程推送（update:push）：面板可能开着也可能没开，订阅是
 * 组件级的，卸载即退订；下载本身在主进程，关掉面板不中断。
 */
export function AboutPanel(): React.JSX.Element {
  const [report, setReport] = useState<{ version: string; platform: string; electron: string } | null>(
    null,
  )
  const startupUpdate = useAtomValue(startupUpdateAtom)
  const [update, setUpdate] = useState<UpdateCheckResult | null>(startupUpdate)
  const [updateError, setUpdateError] = useState('')
  const [checking, setChecking] = useState(false)
  const [downloading, setDownloading] = useState<{ received: number; total: number } | null>(null)
  const [downloadError, setDownloadError] = useState('')
  // 最近一次完成的安装包路径：用于「打开下载目录」「在文件夹中显示」。新一轮下载开始即作废。
  const [donePath, setDonePath] = useState('')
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

  // 启动那次检查可能比面板晚到（网络慢时用户先自己打开了设置）：面板还没有结论
  // 就补上，已经有（用户点过检查）就以面板为准，不把用户刚看到的结果冲掉。
  useEffect(() => {
    if (!startupUpdate) return
    setUpdate((current) => current ?? startupUpdate)
  }, [startupUpdate])

  useEffect(() => {
    const unsubscribe = window.nioma.update.onPush((push: UpdateDownloadPush) => {
      if (push.type === 'progress') {
        setDownloadError('')
        setDonePath('')
        setDownloading({ received: push.received, total: push.total })
      } else if (push.type === 'done') {
        setDownloading(null)
        setDonePath(push.path ?? '')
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

  const [checkOnOpen, setCheckOnOpen] = useAtom(checkUpdateOnOpenAtom)
  useEffect(() => {
    if (!checkOnOpen) return
    setCheckOnOpen(false)
    void checkUpdate()
  }, [checkOnOpen, setCheckOnOpen])

  async function downloadInstaller(): Promise<void> {
    const installer = update?.installer
    if (!installer || downloading) return
    setDownloadError('')
    setDonePath('')
    const downloadId = await window.nioma.update.download(installer.url, installer.name)
    if (downloadId === null) {
      setDownloadError('已有下载在进行，完成后再试。')
    }
  }

  async function open(url: string): Promise<void> {
    const ok = await window.nioma.update.open(url)
    if (!ok) notify.error({ title: '打开失败', description: '地址校验未通过。' })
  }

  async function openDownloads(): Promise<void> {
    const ok = await window.nioma.update.openDownloads()
    if (!ok) notify.error({ title: '打开失败', description: '系统文件管理器没能打开下载目录。' })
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
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>关于</h2>
          <p className="muted">
            本地优先的桌面 Agent：项目 → 会话 → 对话 → 工具 → 改动 → 验收。
            每次打开应用会自动检查一次更新，有新版就停在这一页。
            新版说明来自 GitHub Releases，历史更新日志可离线查看。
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
      <div className="settings-actions about-update-actions">
        {donePath ? (
          <button type="button" className="ghost" onClick={() => void openDownloads()}>
            打开下载目录
          </button>
        ) : null}
        {donePath ? (
          <button
            type="button"
            className="ghost"
            onClick={() => {
              void window.nioma.update.reveal(donePath).then((ok) => {
                if (!ok) notify.error({ title: '打开失败', description: '路径校验未通过。' })
              })
            }}
          >
            在文件夹中显示
          </button>
        ) : null}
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
            : '请打开 Releases 页，选择适合本机的安装包。'}
        </p>
      ) : null}
      {update?.status === 'up-to-date' ? (
        <p className="muted">已是最新版本（{update.currentVersion}）。</p>
      ) : null}
      {update?.status === 'no-release' ? (
        <p className="muted">仓库还没有正式发布。</p>
      ) : null}

      {pct !== null ? (
        <div className="update-progress-wrap">
          <div className="update-progress-meta">
            <span className="muted">{sizeText}</span>
            <span className="muted">{pct}%</span>
          </div>
          <div
            role="progressbar"
            aria-label="下载进度"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            className="update-progress"
          >
            <div className="update-progress-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
      ) : null}

      {update?.status === 'available' && update.releaseNotes ? (
        <ReleaseNotes text={update.releaseNotes} />
      ) : null}
      <Changelog version={report?.version ?? update?.currentVersion} />

      <PiSdkPanel />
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
      <p className="muted about-license-note">
        以 MIT 协议开源。Electron {report?.electron}；运行时 Pi SDK。
      </p>
    </section>
  )
}
