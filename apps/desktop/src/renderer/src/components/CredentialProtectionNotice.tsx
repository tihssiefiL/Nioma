import { useEffect, useState } from 'react'
import type { CredentialProtectionStatus } from '@nioma/protocol'
import { formatIpcError } from '../lib/ipc-error'
import { Button } from '../ui'

interface CredentialsBridge {
  status(): Promise<CredentialProtectionStatus>
  retry(): Promise<CredentialProtectionStatus>
  onChanged(listener: (status: CredentialProtectionStatus) => void): () => void
}

function getBridge(): CredentialsBridge | undefined {
  const nioma = (window as { nioma?: { credentials?: CredentialsBridge } }).nioma
  return nioma?.credentials
}

/** 正常状态（已就绪 / 全新安装且无异常）不打扰用户。 */
function shouldShow(status: CredentialProtectionStatus): boolean {
  if (status.state === 'fresh') return false
  if (status.state === 'ready') {
    return status.unreadableEntries > 0 || status.legacyBackup
  }
  return true
}

function toneOf(status: CredentialProtectionStatus): 'error' | 'warn' {
  return status.state === 'key-missing' || status.state === 'corrupt' ? 'error' : 'warn'
}

function retryLabel(status: CredentialProtectionStatus): string {
  if (status.state === 'unavailable') return '重试解锁'
  if (status.state === 'ready' && status.legacyBackup && status.unreadableEntries === 0) {
    return '清理旧版副本'
  }
  return '重新检查'
}

/**
 * 凭据保护状态提示（模型渠道设置与引导页共用）。
 *
 * 只在系统保护不可用、密钥缺失/损坏、数据损坏、条目无法解密或旧版副本
 * 未清理时出现，提供重试/解锁入口。异常期间的临时凭据仅本次会话有效，
 * 不写盘；解锁/修复后也不会自动保存，需重新填写才能持久保存。
 */
export function CredentialProtectionNotice(): React.JSX.Element | null {
  const [status, setStatus] = useState<CredentialProtectionStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    const bridge = getBridge()
    if (!bridge) return
    void bridge
      .status()
      .then((next) => {
        if (active) setStatus(next)
      })
      .catch(() => undefined)
    const off =
      typeof bridge.onChanged === 'function'
        ? bridge.onChanged((next) => {
            if (active) setStatus(next)
          })
        : undefined
    return () => {
      active = false
      off?.()
    }
  }, [])

  if (!status || !shouldShow(status)) return null

  async function retry(): Promise<void> {
    if (busy) return
    const bridge = getBridge()
    if (!bridge) return
    setBusy(true)
    setError('')
    try {
      setStatus(await bridge.retry())
    } catch (cause) {
      setError(formatIpcError(cause, '重试凭据保护失败'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={`alert ${toneOf(status)} credential-notice`}
      role="status"
      data-credential-state={status.state}
      data-memory-only={status.memoryOnly ? 'true' : 'false'}
    >
      <div>{status.message}</div>
      {status.hint ? <div className="credential-notice-hint">{status.hint}</div> : null}
      {error ? <div className="credential-notice-error">{error}</div> : null}
      <div className="credential-notice-actions">
        <Button onClick={() => void retry()} disabled={busy}>
          {busy ? '检查中…' : retryLabel(status)}
        </Button>
      </div>
    </div>
  )
}
