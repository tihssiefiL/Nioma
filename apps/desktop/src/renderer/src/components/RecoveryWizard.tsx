import { useEffect, useState } from 'react'
import type { StoreRebuildCandidate, StoreRecoveryStatus } from '@nioma/protocol'
import { Modal, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

function formatAt(at: number): string {
  return new Date(at).toLocaleString('zh-CN', { hour12: false })
}

/**
 * 项目/会话索引损坏时的恢复向导。
 *
 * 损坏状态下主进程拒绝一切写入，原文件已另存；这里只提供两种显式恢复方式：
 * 使用上一次正常副本，或从会话日志与 Pi transcript 重建索引。应用后重启界面
 * 重新加载数据。
 */
export function RecoveryWizard(): React.JSX.Element | null {
  const [status, setStatus] = useState<StoreRecoveryStatus | null>(null)
  const [candidate, setCandidate] = useState<StoreRebuildCandidate | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    void window.nioma.storeRecovery
      .status()
      .then(setStatus)
      .catch(() => setStatus(null))
  }, [])

  if (!status || status.health !== 'corrupt') return null

  async function restoreBackup(): Promise<void> {
    if (busy) return
    setBusy('backup')
    setError('')
    try {
      await window.nioma.storeRecovery.restoreBackup()
      notify.success({ title: '已恢复项目索引', description: '正在重新加载…' })
      window.location.reload()
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(null)
    }
  }

  async function previewRebuild(): Promise<void> {
    if (busy) return
    setBusy('preview')
    setError('')
    try {
      setCandidate(await window.nioma.storeRecovery.previewRebuild())
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(null)
    }
  }

  async function applyRebuild(): Promise<void> {
    if (busy) return
    setBusy('apply')
    setError('')
    try {
      await window.nioma.storeRecovery.applyRebuild()
      notify.success({ title: '已重建项目索引', description: '正在重新加载…' })
      window.location.reload()
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Modal
      open
      onClose={() => undefined}
      title="项目索引需要恢复"
      description="projects.json 无法解析，原文件已完整保留，应用现在处于只读状态，不会用空数据覆盖它。"
      size="lg"
      showClose={false}
      closeOnBackdrop={false}
      closeOnEscape={false}
      footer={
        <>
          {status.backupPath ? (
            <button type="button" className="primary" onClick={() => void restoreBackup()} disabled={busy !== null}>
              {busy === 'backup' ? '恢复中…' : '从上次正常副本恢复'}
            </button>
          ) : null}
          <button type="button" onClick={() => void previewRebuild()} disabled={busy !== null}>
            {busy === 'preview' ? '读取中…' : '从会话日志重建索引'}
          </button>
        </>
      }
    >
      <div className="recovery-wizard">
        {status.corruptPath ? (
          <p>
            损坏文件副本：<code>{status.corruptPath}</code>
          </p>
        ) : null}
        {status.backupPath && status.backupAt ? (
          <p>
            上次正常副本：<code>{status.backupPath}</code>（{formatAt(status.backupAt)}）
          </p>
        ) : (
          <p className="muted">没有可用的上次正常副本，只能从会话日志重建。</p>
        )}
        {status.message ? <p className="muted">原因：{status.message}</p> : null}

        {candidate ? (
          <section className="recovery-preview">
            <h4>重建预览</h4>
            <p>
              识别到 {candidate.projects.length} 个项目、{candidate.sessions.length} 个会话。
            </p>
            {candidate.projects.length > 0 ? (
              <ul>
                {candidate.projects.map((project) => (
                  <li key={project.id}>
                    {project.name} — <code>{project.root}</code>
                  </li>
                ))}
              </ul>
            ) : null}
            {candidate.unresolvedSessionIds.length > 0 ? (
              <p className="muted">
                其中 {candidate.unresolvedSessionIds.length} 个会话无法从记录确定所属项目，重建后暂不挂到任何项目下：
                {candidate.unresolvedSessionIds.slice(0, 10).join('、')}
                {candidate.unresolvedSessionIds.length > 10 ? '…' : ''}
              </p>
            ) : null}
            <button
              type="button"
              className="primary"
              onClick={() => void applyRebuild()}
              disabled={busy !== null}
            >
              {busy === 'apply' ? '应用中…' : '应用重建结果'}
            </button>
          </section>
        ) : null}

        {error ? <div className="alert error">{error}</div> : null}
      </div>
    </Modal>
  )
}
