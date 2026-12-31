import { useRef, useState } from 'react'
import { Button, notify } from '../ui'
import {
  deriveTurnError,
  formatRunErrorDiagnostic,
  interruptedWorkText,
  redactDiagnosticText,
  type TurnRecoveryState,
} from '@nioma/protocol'
import type { ChatMessage } from '../atoms/chat-atoms'

/**
 * 运行中断的错误提示区（第二十一轮）。
 *
 * 与助手正文分离：结构化展示「简洁标题 / 原因 / 已完成工作概况 / 恢复操作 /
 * 详细错误信息」，提供“继续任务”和脱敏诊断复制。既有 TurnOutcomeBadge 继续
 * 负责完成证据 badge，这里只负责错误本身。
 */
export function TurnErrorPanel({
  message,
  sessionId,
  runBusy,
  continuing,
  onContinue,
  recovery,
}: {
  message: ChatMessage
  sessionId?: string | null
  runBusy?: boolean
  continuing?: boolean
  onContinue?: (turnId: string) => void | Promise<void>
  /**
   * 主进程当前分支的恢复资格快照。
   * - 不传（undefined）：独立组件旧用法，按 error.resumable 做本地兜底；
   * - null：资格尚未加载，不显示继续按钮；
   * - 提供对象：只在该轮是主进程认定的最新可恢复轮次时显示按钮。
   */
  recovery?: TurnRecoveryState | null
}) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null)
  const continueLockRef = useRef(false)
  const error = message.error ?? deriveTurnError({ status: message.status, text: message.text })
  if (!error) return null
  if (message.role !== 'assistant') return null
  const work = interruptedWorkText({
    status: message.status,
    error,
    changes: message.changes,
    steps: message.steps,
    outcome: message.outcome,
  })
  const turnId = message.turnId
  const hasRemoteState = recovery !== undefined
  const state = hasRemoteState && recovery && (!sessionId || recovery.sessionId === sessionId) ? recovery : null
  const unavailableReason = state && turnId ? state.unavailableReasons[turnId] : undefined
  const blockedReason = state?.blockedReason
  const eligible =
    !hasRemoteState ||
    Boolean(state && turnId && state.eligibleTurnId === turnId && !unavailableReason)
  const canContinue = Boolean(error.resumable && turnId && onContinue && eligible)
  const historicalNote =
    error.resumable && turnId && onContinue && hasRemoteState && !eligible
      ? unavailableReason ?? (recovery === null ? undefined : '当前分支状态已变化，只能继续最近一个中断轮次')
      : undefined

  async function handleContinue(): Promise<void> {
    if (!turnId || !onContinue) return
    if (runBusy || continuing || blockedReason || continueLockRef.current) return
    continueLockRef.current = true
    try {
      await onContinue(turnId)
    } finally {
      continueLockRef.current = false
    }
  }

  async function copyDiagnostic(): Promise<void> {
    const text = formatRunErrorDiagnostic({
      ...(sessionId ? { sessionId } : {}),
      ...(turnId ? { turnId } : {}),
      ...(message.status ? { status: message.status } : {}),
      ...(message.modelId ? { modelId: message.modelId } : {}),
      error: error!,
      work: {
        status: message.status,
        changes: message.changes,
        steps: message.steps,
        outcome: message.outcome,
      },
    })
    try {
      await window.nioma.clipboard.write(text)
      setCopied('ok')
    } catch {
      setCopied('fail')
      notify.error({ title: '复制诊断信息失败' })
    }
    window.setTimeout(() => setCopied(null), 1500)
  }

  return (
    <section
      className="turn-error"
      role="alert"
      data-error-category={error.category}
      data-error-code={error.code}
      data-error-resumable={error.resumable ? 'true' : 'false'}
      aria-label="运行中断提示"
    >
      <div className="turn-error-head">
        <span className="turn-error-mark" aria-hidden="true">
          !
        </span>
        <div className="turn-error-summary">
          <div className="turn-error-title">{error.title}</div>
          <div className="turn-error-message">{error.message}</div>
        </div>
      </div>
      <p className="turn-error-work">{work}</p>
      {historicalNote ? (
        <p className="turn-error-work turn-error-recovery-note" role="note" data-recovery-note="unavailable">
          {historicalNote}
        </p>
      ) : null}
      {canContinue && blockedReason ? (
        <p className="turn-error-work turn-error-recovery-note" role="note" data-recovery-note="blocked">
          {blockedReason}
        </p>
      ) : null}
      <div className="turn-error-actions">
        {canContinue ? (
          <Button
            variant="primary"
            className="turn-error-continue"
            disabled={runBusy || continuing || Boolean(blockedReason)}
            title={blockedReason}
            onClick={() => void handleContinue()}
          >
            {continuing ? '正在继续…' : '继续任务'}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          className="turn-error-details-toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? '收起详情' : '查看详情'}
        </Button>
        <Button variant="ghost" className="turn-error-copy" onClick={() => void copyDiagnostic()}>
          {copied === 'ok' ? '已复制诊断' : copied === 'fail' ? '复制失败' : '复制脱敏诊断信息'}
        </Button>
      </div>
      {open ? (
        <div className="turn-error-detail">
          <dl>
            <div>
              <dt>分类</dt>
              <dd>{error.category}</dd>
            </div>
            <div>
              <dt>错误码</dt>
              <dd>{error.code}</dd>
            </div>
            {error.rawCode ? (
              <div>
                <dt>原始码</dt>
                <dd>{error.rawCode}</dd>
              </div>
            ) : null}
            {error.incompleteToolCalls?.length ? (
              <div>
                <dt>未执行工具</dt>
                <dd>
                  {error.incompleteToolCalls
                    .map((call) => `${call.name}（${call.reason}）`)
                    .join('、')}
                </dd>
              </div>
            ) : null}
            {error.unknownSideEffects?.length ? (
              <div>
                <dt>结果未知</dt>
                <dd>{error.unknownSideEffects.join('、')}</dd>
              </div>
            ) : null}
          </dl>
          {error.raw ? (
            <pre className="turn-error-raw">{redactDiagnosticText(error.raw)}</pre>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
