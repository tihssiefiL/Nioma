import { useState } from 'react'
import { Button, notify } from '../ui'
import {
  deriveTurnError,
  formatRunErrorDiagnostic,
  interruptedWorkText,
  redactDiagnosticText,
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
}: {
  message: ChatMessage
  sessionId?: string | null
  runBusy?: boolean
  continuing?: boolean
  onContinue?: (turnId: string) => void | Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null)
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
  const canContinue = error.resumable && Boolean(turnId) && Boolean(onContinue)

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
      <div className="turn-error-actions">
        {canContinue ? (
          <Button
            variant="primary"
            className="turn-error-continue"
            disabled={runBusy || continuing}
            onClick={() => void onContinue?.(turnId!)}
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
