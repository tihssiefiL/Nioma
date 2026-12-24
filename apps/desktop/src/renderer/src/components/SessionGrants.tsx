import { useEffect, useState } from 'react'
import { useAtomValue } from 'jotai'
import type { DirectoryGrantInfo, SessionGrant, SessionGrantKind } from '@nioma/protocol'
import { bumpGrantsRevision, grantsRevisionAtom } from '../atoms/interaction-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { formatRelativeTime } from '../lib/relative-time'
import { redactHomePath } from '../lib/redact-path'
import { Modal, Tooltip, notify } from '../ui'

/**
 * 本会话的授权清单。
 *
 * 审批弹层里的「本会话」是一次可以被遗忘的承诺：弹窗关掉之后，用户只剩
 * “我刚才是不是放行了什么”的印象。这个入口把还在生效的条目摆出来，并允许
 * 逐条撤回——撤回只决定“下一次还问不问”，不会回滚已经执行过的命令。
 */

const KIND_LABEL: Record<SessionGrantKind, string> = {
  command: '命令',
  'write-scope': '写入',
  'plan-bypass': '方案',
  'auto-all': '完全自动',
}

function kindTone(kind: SessionGrantKind): string {
  if (kind === 'plan-bypass') return 'calm'
  if (kind === 'auto-all') return 'danger'
  return kind === 'write-scope' ? 'warn' : 'danger'
}

export function SessionGrants({ sessionId }: { sessionId: string | null }): React.JSX.Element | null {
  const revision = useAtomValue(grantsRevisionAtom)
  const [grants, setGrants] = useState<SessionGrant[]>([])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  /** 临时目录授权（B1）：只存在于主进程内存，重启即失效。 */
  const [dirGrants, setDirGrants] = useState<DirectoryGrantInfo[]>([])

  useEffect(() => {
    if (!sessionId) {
      setGrants([])
      setOpen(false)
      return
    }
    let cancelled = false
    void window.nioma.agent
      .grants(sessionId)
      .then((list) => {
        if (!cancelled) setGrants(list)
      })
      .catch(() => {
        // 列表读不到不影响对话；用户下次打开弹层会再试一次。
        if (!cancelled) setGrants([])
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, revision])

  // 临时目录授权清单：与审批里记住的授权一样，随时可查看、随时可撤销。
  useEffect(() => {
    if (!sessionId || !window.nioma?.grants) {
      setDirGrants([])
      return
    }
    let cancelled = false
    void window.nioma.grants
      .list(sessionId)
      .then((list) => {
        if (!cancelled) setDirGrants(list.filter((grant) => grant.active))
      })
      .catch(() => {
        if (!cancelled) setDirGrants([])
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, revision])

  async function revokeDir(grant: DirectoryGrantInfo): Promise<void> {
    if (!sessionId || busy) return
    setBusy(grant.id)
    setError('')
    try {
      await window.nioma.grants.revoke(sessionId, grant.id)
      setDirGrants((current) => current.filter((item) => item.id !== grant.id))
      bumpGrantsRevision()
    } catch (cause) {
      setError(formatIpcError(cause))
      setDirGrants(
        (await window.nioma.grants.list(sessionId).catch(() => []))
          .filter((item) => item.active),
      )
    } finally {
      setBusy(null)
    }
  }

  // 弹层讲的是“这一个会话”的授权，切换会话时不能悄悄换成另一份清单。
  useEffect(() => {
    setOpen(false)
  }, [sessionId])

  // 没有会话时没有任何可授权的对象。有会话但清单为空时仍继续渲染：撤掉最后
  // 一条授权正好会把组件里的弹层一起卸载，用户就看不到刚发生的变化。
  if (!sessionId) return null

  async function revoke(grant: SessionGrant): Promise<void> {
    if (!sessionId || busy) return
    setBusy(grant.signature)
    setError('')
    try {
      const removed = await window.nioma.agent.revokeGrant(sessionId, grant.signature)
      if (removed) {
        setGrants((current) => current.filter((item) => item.signature !== grant.signature))
        // 撤回全自动后，输入框上的标记要跟着灭：同一个事实只能有一个开关。
        bumpGrantsRevision()
        return
      }
      // 主进程已经不认这条（会话被删、应用重开过）：以主进程的清单为准。
      setGrants(await window.nioma.agent.grants(sessionId))
    } catch (cause) {
      setError(formatIpcError(cause))
      // 失败时以主进程为准，避免界面和真实允许列表分叉。
      setGrants(await window.nioma.agent.grants(sessionId).catch(() => []))
    } finally {
      setBusy(null)
    }
  }

  async function revokeAll(): Promise<void> {
    if (!sessionId || busy) return
    setBusy('*')
    setError('')
    try {
      for (const grant of grants) {
        await window.nioma.agent.revokeGrant(sessionId, grant.signature)
      }
      setGrants([])
      bumpGrantsRevision()
      notify.success({ title: '已撤回本会话的全部授权' })
    } catch (cause) {
      setError(formatIpcError(cause))
      setGrants(await window.nioma.agent.grants(sessionId).catch(() => []))
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      {/* 触发按钮只在真有授权时出现：没有承诺需要收回时，头部不必多一个空入口。 */}
      {grants.length + dirGrants.length > 0 ? (
        <Tooltip label="本会话已经记住的授权，可随时撤回">
          <button
            type="button"
            className="ghost session-grants-trigger"
            onClick={() => setOpen(true)}
            aria-label={`查看本会话授权（${grants.length + dirGrants.length} 条）`}
          >
            授权
            <span className="session-grants-count">{grants.length + dirGrants.length}</span>
          </button>
        </Tooltip>
      ) : null}

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="本会话授权"
        description="这些是你在审批里选择「本会话」后记住的条目。撤回只影响下一次是否再询问，已经执行的命令不会回滚。"
        size="md"
        footer={
          <>
            <button
              type="button"
              className="ghost danger"
              onClick={() => void revokeAll()}
              disabled={busy !== null || grants.length === 0}
            >
              {busy === '*' ? '撤回中…' : '全部撤回'}
            </button>
            <button type="button" className="primary" onClick={() => setOpen(false)}>
              关闭
            </button>
          </>
        }
      >
        {error ? <div className="alert error">{error}</div> : null}
        {dirGrants.length > 0 ? (
          <section className="session-dir-grants" aria-label="临时目录授权">
            <h3 className="session-grant-section">临时目录授权</h3>
            <p className="muted session-grant-hint">
              只在本次运行期间有效；撤销后不会清除已经进入对话历史的内容。
            </p>
            <ul className="session-grant-list">
              {dirGrants.map((grant) => (
                <li className="session-grant-row" key={grant.id}>
                  <span className={`session-grant-kind tone-${grant.mode === 'write' ? 'warn' : 'calm'}`}>
                    {grant.mode === 'write' ? '读写' : '只读'}
                  </span>
                  <div className="session-grant-body">
                    <p className="session-grant-detail" title={redactHomePath(grant.root)}>
                      {grant.name} · {grant.scope === 'turn' ? '本轮' : '本会话'}
                    </p>
                    <p className="session-grant-meta">{redactHomePath(grant.root)}</p>
                    {grant.protection ? (
                      <p className="session-grant-meta session-grant-protection">
                        {grant.protection.message}
                      </p>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="ghost session-grant-revoke"
                    onClick={() => void revokeDir(grant)}
                    disabled={busy !== null}
                  >
                    {busy === grant.id ? '撤销中…' : '撤销'}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {grants.length === 0 && dirGrants.length === 0 ? (
          <p className="muted">没有仍然生效的授权。之后的审批会重新询问。</p>
        ) : grants.length === 0 ? null : (
          <ul className="session-grant-list">
            {grants.map((grant) => (
              <li className="session-grant-row" key={grant.signature}>
                <span className={`session-grant-kind tone-${kindTone(grant.kind)}`}>
                  {KIND_LABEL[grant.kind]}
                </span>
                <div className="session-grant-body">
                  <p className="session-grant-detail" title={grant.detail}>
                    {grant.detail}
                  </p>
                  <p className="session-grant-meta">
                    {grant.ruleTitle}
                    {grant.cwd ? ` · ${redactHomePath(grant.cwd)}` : ''} · {formatRelativeTime(grant.grantedAt)}
                  </p>
                </div>
                <button
                  type="button"
                  className="ghost session-grant-revoke"
                  onClick={() => void revoke(grant)}
                  disabled={busy !== null}
                >
                  {busy === grant.signature ? '撤回中…' : '撤回'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </>
  )
}
