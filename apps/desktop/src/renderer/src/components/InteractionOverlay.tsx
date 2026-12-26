import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useAtomValue } from 'jotai'
import { useBlockingOverlay } from '../ui/hooks'
import type {
  ApprovalPayload,
  AskUserPayload,
  AskUserQuestion,
  InteractionRequest,
  InteractionTiming,
  PlanPayload,
} from '@nioma/protocol'
import {
  applyInteractionTimings,
  interactionTimingsAtom,
  pendingInteractionsAtom,
  removeInteraction,
} from '../atoms/interaction-atoms'
import { projectsAtom } from '../atoms/project-atoms'
import { sessionsAtom } from '../atoms/session-atoms'
import {
  clearInteractionDrafts,
  getInteractionDraft,
  type AskDraftMode,
} from '../lib/interaction-drafts'
import {
  beginInteractionSubmit,
  clearInteractionSubmits,
  sendInteractionReply,
} from '../lib/interaction-submit'

/**
 * 上一条审批结束、下一条展示时的防误触窗口：约 400ms 内所有决策按钮禁用，
 * 避免连续点击 / 键盘连发落到新弹窗上。首次正常展示不加这段延时。
 */
export const INTERACTION_SWITCH_GUARD_MS = 400
/** 只有「紧接着上一条关闭」的切换才加防误触；空闲很久后的首次新请求不延迟。 */
const INTERACTION_SWITCH_WINDOW_MS = 2_000

function kindLabel(kind: InteractionRequest['kind']): string {
  if (kind === 'approval') return '危险操作授权'
  if (kind === 'plan') return '执行方案'
  return '补充信息'
}

function payloadSessionId(request: InteractionRequest): string {
  if (request.kind === 'approval') return request.approval.sessionId
  if (request.kind === 'plan') return request.plan.sessionId
  return request.askUser.sessionId
}

/**
 * 交互来自哪个项目与会话。
 *
 * 多会话并发时同一个弹层会依次承载不同会话的审批：不标清楚归属，用户可能把
 * A 会话的授权当成 B 会话的。子会话也在这里标出来。
 */
function InteractionTarget({ sessionId }: { sessionId: string }): React.JSX.Element {
  const sessions = useAtomValue(sessionsAtom)
  const projects = useAtomValue(projectsAtom)
  const session = sessions.find((item) => item.id === sessionId)
  const project = session?.projectId
    ? projects.find((item) => item.id === session.projectId)
    : undefined
  const title = session?.title?.trim() || '未命名会话'
  return (
    <p className="interaction-source">
      <span>{project ? `项目「${project.name}」` : '未归属项目'}</span>
      <span className="interaction-source-sep"> · </span>
      <span>会话「{title}」</span>
      {session?.origin === 'child' ? <span> · 子会话</span> : null}
    </p>
  )
}

function WarningIcon(): React.JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M12 3 2.8 19.2a1 1 0 0 0 .9 1.5h16.6a1 1 0 0 0 .9-1.5L12 3Z" />
      <path d="M12 9v5" />
      <path d="M12 17.5v.5" />
    </svg>
  )
}

function formatRemaining(seconds: number): string {
  const safe = Math.max(0, seconds)
  const minutes = Math.floor(safe / 60)
  const rest = safe % 60
  return `${minutes}:${String(rest).padStart(2, '0')}`
}

/**
 * 倒计时只展示主进程给的权威时间：
 * - 激活时按 `expiresAt` 走表；
 * - 排队/暂停时 `remainingMs` 是冻结值，只展示不递减；
 * - 测试或兼容旧 payload 时回退到 payload 自带的 expiresAt。
 */
function useCountdown(
  timing: InteractionTiming | undefined,
  fallbackExpiresAt?: number,
): { seconds: number | null; active: boolean } {
  const deadline =
    timing?.active && typeof timing.expiresAt === 'number'
      ? timing.expiresAt
      : timing === undefined && typeof fallbackExpiresAt === 'number'
        ? fallbackExpiresAt
        : null
  const active = deadline !== null
  const frozenSeconds =
    !active && timing ? Math.max(0, Math.ceil(timing.remainingMs / 1000)) : null
  const [seconds, setSeconds] = useState<number | null>(() => {
    if (deadline !== null) return Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
    return frozenSeconds
  })

  useEffect(() => {
    if (deadline === null) {
      setSeconds(frozenSeconds)
      return
    }
    const update = (): void => {
      setSeconds(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)))
    }
    update()
    const timer = window.setInterval(update, 500)
    return () => window.clearInterval(timer)
  }, [deadline, frozenSeconds])

  return { seconds, active }
}

function CountdownBadge({
  timing,
  fallbackExpiresAt,
  urgentBelow,
  suffix,
}: {
  timing: InteractionTiming | undefined
  fallbackExpiresAt?: number
  urgentBelow: number
  suffix: string
}): React.JSX.Element | null {
  const { seconds, active } = useCountdown(timing, fallbackExpiresAt)
  if (seconds === null) return null
  return (
    <span
      className={`interaction-countdown${active && seconds <= urgentBelow ? ' urgent' : ''}${active ? '' : ' paused'}`}
    >
      {active
        ? `${formatRemaining(seconds)} ${suffix}`
        : `已暂停 · 剩余 ${formatRemaining(seconds)}`}
    </span>
  )
}

/**
 * 待处理队列条：显示当前是第几条、共几条，并可切换到其它待审批请求。
 * 切换只改变展示（不提交裁决），各请求的输入与剩余时间由草稿/主进程计时保留。
 */
function InteractionQueueBar({
  pending,
  currentId,
  timings,
  onSelect,
}: {
  pending: InteractionRequest[]
  currentId: string
  timings: Record<string, InteractionTiming>
  onSelect: (interactionId: string) => void
}): React.JSX.Element {
  const sessions = useAtomValue(sessionsAtom)
  const index = Math.max(
    0,
    pending.findIndex((item) => item.interactionId === currentId),
  )
  const total = pending.length
  const sessionTitle = (sessionId: string): string => {
    const session = sessions.find((item) => item.id === sessionId)
    return session?.title?.trim() || '未命名会话'
  }

  return (
    <div className="interaction-queue">
      <span className="interaction-queue-count">
        待处理 {index + 1}/{total}
      </span>
      {total > 1 ? (
        <div className="interaction-queue-tabs" role="tablist" aria-label="其它待处理请求">
          {pending.map((item, position) => {
            const selected = item.interactionId === currentId
            const timing = timings[item.interactionId]
            const remaining =
              timing && !timing.active
                ? ` · 剩余 ${formatRemaining(Math.max(0, Math.ceil(timing.remainingMs / 1000)))}`
                : ''
            return (
              <button
                key={item.interactionId}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`interaction-queue-tab${selected ? ' active' : ''}`}
                onClick={() => onSelect(item.interactionId)}
                title={`${kindLabel(item.kind)} · ${sessionTitle(payloadSessionId(item))}${remaining}`}
              >
                <span className="interaction-queue-index">{position + 1}</span>
                <span className="interaction-queue-kind">{kindLabel(item.kind)}</span>
                <span className="interaction-queue-session">
                  {sessionTitle(payloadSessionId(item))}
                </span>
                {remaining ? <span className="interaction-queue-remaining">{remaining}</span> : null}
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function ApprovalDialog({
  interactionId,
  payload,
  timing,
  guardLocked,
  queueBar,
}: {
  interactionId: string
  payload: ApprovalPayload
  timing: InteractionTiming | undefined
  guardLocked: boolean
  queueBar: ReactNode
}): React.JSX.Element {
  const draft = getInteractionDraft(interactionId)
  const [feedback, setFeedbackState] = useState(draft.feedback)
  const [busy, setBusy] = useState(false)
  const locked = guardLocked || busy

  function setFeedback(value: string): void {
    draft.feedback = value
    setFeedbackState(value)
  }

  async function answer(decision: 'once' | 'session' | 'deny'): Promise<void> {
    if (locked) return
    if (!beginInteractionSubmit(interactionId)) return
    setBusy(true)
    try {
      const ok = await sendInteractionReply(interactionId, {
        decision,
        feedback: feedback.trim() || undefined,
      })
      if (ok) removeInteraction(interactionId)
    } catch {
      // Keep the dialog; the broker may still be waiting.
    } finally {
      setBusy(false)
    }
  }

  // 这里刻意没有 Esc → 拒绝：审批是宿主请求，用户可能只是想把别的浮层 / 菜单
  // 关掉，不能用一次 Esc 就把正在等着的操作默认拒掉；拒绝必须由按钮明确触发。

  // A write-scope request grants a directory, not a dangerous command, so the
  // wording must not imply the command itself is risky.
  const isWriteScope = payload.rule.id === 'sandbox-write-scope'

  return (
    <div className="interaction-backdrop" role="presentation">
      <section
        className="interaction-card approval"
        role="dialog"
        aria-modal="true"
        aria-label={isWriteScope ? '目录写入授权' : '危险操作授权'}
      >
        <header className="interaction-head">
          <span className="interaction-icon danger">
            <WarningIcon />
          </span>
          <div>
            <h2>{isWriteScope ? '需要写入授权' : '需要你的确认'}</h2>
            <p className="interaction-rule">
              {payload.rule.title}
              {isWriteScope ? ' · 目录授权' : ' · 高风险操作'}
            </p>
            <InteractionTarget sessionId={payload.sessionId} />
          </div>
          <CountdownBadge
            timing={timing}
            fallbackExpiresAt={payload.expiresAt}
            urgentBelow={10}
            suffix="后自动拒绝"
          />
        </header>

        {queueBar}

        <p className="interaction-reason">{payload.rule.reason}</p>

        <div className="interaction-command">
          <div className="interaction-command-head">
            <span>将执行的命令</span>
            <span className="interaction-cwd" title={payload.cwd}>
              {payload.cwd}
            </span>
          </div>
          <pre>{payload.command}</pre>
        </div>

        {payload.preview.length > 0 ? (
          <div className="interaction-preview">
            <div className="interaction-preview-title">影响预览</div>
            <ul>
              {payload.preview.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          </div>
        ) : null}

        <label className="interaction-feedback">
          <span>给模型的说明（可选）</span>
          <input
            type="text"
            value={feedback}
            placeholder={
              isWriteScope
                ? '例如：只允许写入这个目录，不要改其他路径'
                : '例如：不要杀其他进程，改用 PID'
            }
            onChange={(event) => setFeedback(event.target.value)}
            disabled={busy}
          />
        </label>

        <div className="interaction-actions">
          <button type="button" className="danger" onClick={() => void answer('deny')} disabled={locked}>
            拒绝
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => void answer('session')}
            disabled={locked}
            title={
              isWriteScope
                ? '本会话期间，写入该目录不再询问'
                : '本次运行期间，相同命令 + 相同目录不再询问'
            }
          >
            {isWriteScope ? '本会话允许该目录' : '本会话允许相同命令'}
          </button>
          <button type="button" className="primary" onClick={() => void answer('once')} disabled={locked}>
            仅本次允许
          </button>
        </div>

        {/* 会话级授权是一个可以忘记的承诺：告诉用户在哪里能收回它。 */}
        <p className="interaction-hint">
          选「本会话」后，可在对话顶部的「授权」里随时撤回。撤回只影响后续是否再询问，
          已经执行的命令不会回滚。
        </p>
      </section>
    </div>
  )
}

function AskUserDialog({
  interactionId,
  payload,
  timing,
  guardLocked,
  queueBar,
}: {
  interactionId: string
  payload: AskUserPayload
  timing: InteractionTiming | undefined
  guardLocked: boolean
  queueBar: ReactNode
}): React.JSX.Element {
  const draft = getInteractionDraft(interactionId)
  const [selected, setSelectedState] = useState<Record<string, string[]>>(() => ({
    ...draft.selected,
  }))
  const [custom, setCustomState] = useState<Record<string, string>>(() => ({ ...draft.custom }))
  const [busy, setBusy] = useState(false)
  const locked = guardLocked || busy
  /** 一次只显示一题：题多了堆在一个滚动区里，用户很难看出自己答了哪几题。 */
  const [step, setStepState] = useState(draft.step)
  /**
   * ask：逐题作答；review：提交前复核；skip：全部跳过的确认。
   *
   * 跳过与提交都是“交卷”，都先过一道确认。确认放在卡片内部而不是弹 ui 的
   * confirm：那个弹层的 z-index 低于本弹层的遮罩，会被盖住点不到。
   */
  const [mode, setModeState] = useState<AskDraftMode>(draft.mode)
  const reviewing = mode === 'review'

  function setSelected(update: (current: Record<string, string[]>) => Record<string, string[]>): void {
    setSelectedState((current) => {
      const next = update(current)
      draft.selected = next
      return next
    })
  }

  function setCustom(update: (current: Record<string, string>) => Record<string, string>): void {
    setCustomState((current) => {
      const next = update(current)
      draft.custom = next
      return next
    })
  }

  function setStep(next: number): void {
    draft.step = next
    setStepState(next)
  }

  function setMode(next: AskDraftMode): void {
    draft.mode = next
    setModeState(next)
  }

  const questions = payload.questions
  const total = questions.length
  const index = Math.min(step, Math.max(0, total - 1))
  const currentQuestion = questions[index]

  /** 某一题的最终答案：选中的选项 + 自定义输入（去重后）。 */
  function answerFor(question: AskUserQuestion): string[] {
    const row = [...(selected[question.id] ?? [])]
    const extra = (custom[question.id] ?? '').trim()
    if (extra && !row.includes(extra)) row.push(extra)
    return row
  }

  const answers = questions.map(answerFor)
  const unanswered = questions.filter((_question, position) => (answers[position] ?? []).length === 0)

  function toggle(question: AskUserQuestion, label: string): void {
    const row = selected[question.id] ?? []
    const next = question.multiple
      ? row.includes(label)
        ? row.filter((item) => item !== label)
        : [...row, label]
      : row.includes(label)
        ? []
        : [label]
    setSelected((current) => ({ ...current, [question.id]: next }))
    // 单选题点完就没有别的要填了，直接进下一题；多选要等用户自己点完，
    // 自定义输入也不能被抢跑。取消选择（next 为空）不前进。
    if (!question.multiple && next.length > 0 && index < total - 1) setStep(index + 1)
  }

  async function submit(rows: string[][]): Promise<void> {
    if (locked) return
    if (!beginInteractionSubmit(interactionId)) return
    setBusy(true)
    try {
      const ok = await sendInteractionReply(interactionId, { answers: rows })
      if (ok) removeInteraction(interactionId)
    } catch {
      // Keep the form visible on transport errors.
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="interaction-backdrop" role="presentation">
      <section className="interaction-card ask" role="dialog" aria-modal="true" aria-label="补充信息">
        <header className="interaction-head">
          <div>
            <h2>
              {mode === 'review'
                ? '确认提交回答'
                : mode === 'skip'
                  ? '跳过这些提问？'
                  : 'Nioma 想确认几件事'}
            </h2>
            <p className="interaction-rule">
              {mode === 'review'
                ? '确认前可以返回修改；未回答的题会明确标记给模型'
                : mode === 'skip'
                  ? '跳过等于一题都不答，模型不会替你假设'
                  : '回答会直接进入模型的下一轮思考'}
            </p>
            <InteractionTarget sessionId={payload.sessionId} />
          </div>
          <CountdownBadge
            timing={timing}
            fallbackExpiresAt={payload.expiresAt}
            urgentBelow={10}
            suffix="后自动跳过"
          />
        </header>

        {queueBar}

        {total > 1 ? (
          <nav className="interaction-steps" aria-label="问题进度">
            <ol>
              {questions.map((question, position) => {
                const done = (answers[position] ?? []).length > 0
                const active = position === index && mode === 'ask'
                return (
                  <li key={question.id}>
                    <button
                      type="button"
                      className={`interaction-step${active ? ' active' : ''}${done ? ' done' : ''}`}
                      aria-current={active ? 'step' : undefined}
                      aria-label={`第 ${position + 1} 题：${question.header}${done ? '（已回答）' : '（未回答）'}`}
                      onClick={() => {
                        setMode('ask')
                        setStep(position)
                      }}
                      disabled={busy}
                    >
                      {position + 1}
                    </button>
                  </li>
                )
              })}
            </ol>
            <span className="interaction-step-count">
              第 {index + 1} / {total} 题
            </span>
          </nav>
        ) : null}

        <div className="ask-scroll" key={`${mode}-${index}`}>
          {mode === 'skip' ? (
            <div className="interaction-review">
              <p className="interaction-review-warning">
                将不提交任何回答：{total} 个问题都会标记为未回答，模型会收到「用户跳过」。
              </p>
              <ul className="interaction-review-list">
                {questions.map((question) => (
                  <li key={question.id}>
                    <span className="interaction-review-head">{question.header}</span>
                    <span className="interaction-review-missing">未回答</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : reviewing ? (
            <div className="interaction-review">
              {unanswered.length > 0 ? (
                <p className="interaction-review-warning">
                  还有 {unanswered.length} 个问题没有回答：
                  {unanswered.map((item) => item.header).join('、')}。提交后这些题会以「未回答」
                  进入模型，模型不会替你假设。
                </p>
              ) : (
                <p className="interaction-review-ok">全部 {total} 个问题都已回答。</p>
              )}
              <ul className="interaction-review-list">
                {questions.map((question, position) => {
                  const row = answers[position] ?? []
                  return (
                    <li key={question.id}>
                      <span className="interaction-review-head">{question.header}</span>
                      {row.length > 0 ? (
                        <span className="interaction-review-values">{row.join('、')}</span>
                      ) : (
                        <span className="interaction-review-missing">未回答</span>
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>
          ) : currentQuestion ? (
            <fieldset className="interaction-question">
              <legend>{currentQuestion.header}</legend>
              <p>
                <span className="ask-kind">
                  {currentQuestion.options?.length ? (currentQuestion.multiple ? '多选' : '单选') : '填写'}
                </span>
                {currentQuestion.question}
              </p>
              {currentQuestion.options && currentQuestion.options.length > 0 ? (
                <div className="interaction-options" role="group" data-multiple={!!currentQuestion.multiple}
                  aria-label={`${currentQuestion.header}（${currentQuestion.multiple ? '多选' : '单选'}）`}>
                  {currentQuestion.options.map((option) => {
                    const active = (selected[currentQuestion.id] ?? []).includes(option.label)
                    return (
                      <button
                        key={option.label}
                        type="button"
                        className={`interaction-option${active ? ' active' : ''}`}
                        aria-pressed={active}
                        onClick={() => toggle(currentQuestion, option.label)}
                        disabled={busy}
                      >
                        <span className="interaction-option-label">{option.label}</span>
                        {option.description ? (
                          <span className="interaction-option-desc">{option.description}</span>
                        ) : null}
                      </button>
                    )
                  })}
                </div>
              ) : null}
              {currentQuestion.allowCustom !== false ? (
                <input
                  className="interaction-custom"
                  type="text"
                  value={custom[currentQuestion.id] ?? ''}
                  placeholder={currentQuestion.options?.length ? '或输入自定义答案' : '输入你的回答'}
                  onChange={(event) =>
                    setCustom((current) => ({ ...current, [currentQuestion.id]: event.target.value }))
                  }
                  disabled={busy}
                />
              ) : null}
            </fieldset>
          ) : null}
        </div>

        <div className="interaction-actions">
          {mode === 'review' ? (
            <>
              <button
                type="button"
                className="ghost"
                onClick={() => setMode('ask')}
                disabled={locked}
              >
                返回修改
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => void submit(answers)}
                disabled={locked}
              >
                确认提交
              </button>
            </>
          ) : mode === 'skip' ? (
            <>
              <button
                type="button"
                className="ghost"
                onClick={() => setMode('ask')}
                disabled={locked}
              >
                返回修改
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => void submit(questions.map(() => []))}
                disabled={locked}
              >
                确认跳过
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="ghost"
                onClick={() => setMode('skip')}
                disabled={locked}
              >
                全部跳过
              </button>
              <button
                type="button"
                className="ghost"
                onClick={() => setStep(index - 1)}
                disabled={locked || index === 0}
              >
                上一题
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  if (index < total - 1) setStep(index + 1)
                  else setMode('review')
                }}
                disabled={locked}
              >
                {index < total - 1 ? '下一题' : '提交回答'}
              </button>
            </>
          )}
        </div>
      </section>
    </div>
  )
}

/**
 * 执行方案弹层。
 *
 * 与审批弹层共用外壳，但问题不同：审批问“这条命令能不能跑”，方案问“这件事这么做
 * 行不行”。所以这里展示的是目标、步骤、范围与验收，而不是命令与影响预览。
 */
function PlanDialog({
  interactionId,
  payload,
  timing,
  guardLocked,
  queueBar,
}: {
  interactionId: string
  payload: PlanPayload
  timing: InteractionTiming | undefined
  guardLocked: boolean
  queueBar: ReactNode
}): React.JSX.Element {
  const draft = getInteractionDraft(interactionId)
  const [feedback, setFeedbackState] = useState(draft.feedback)
  const [busy, setBusy] = useState(false)
  const locked = guardLocked || busy

  function setFeedback(value: string): void {
    draft.feedback = value
    setFeedbackState(value)
  }

  async function answer(decision: 'approve' | 'reject' | 'skip-session'): Promise<void> {
    if (locked) return
    if (!beginInteractionSubmit(interactionId)) return
    setBusy(true)
    try {
      const ok = await sendInteractionReply(interactionId, {
        decision,
        feedback: feedback.trim() || undefined,
      })
      if (ok) removeInteraction(interactionId)
    } catch {
      // 保留弹层：broker 可能还在等这一条答复。
    } finally {
      setBusy(false)
    }
  }

  // 同上：方案审批不用 Esc 代替「拒绝」，避免关别的浮层时把它顺手否掉。

  return (
    <div className="interaction-backdrop" role="presentation">
      <section
        className="interaction-card plan"
        role="dialog"
        aria-modal="true"
        aria-label="执行方案"
      >
        <header className="interaction-head">
          <div>
            <h2>先确认执行方案</h2>
            <p className="interaction-rule">批准后本轮才允许改文件 · 一次性批准</p>
            <InteractionTarget sessionId={payload.sessionId} />
          </div>
          <CountdownBadge
            timing={timing}
            fallbackExpiresAt={payload.expiresAt}
            urgentBelow={30}
            suffix="后自动不批准"
          />
        </header>

        {queueBar}

        {/* 方案正文独立滚动：长方案只滚动这一块，底部按钮始终留在可视区。 */}
        <div className="plan-scroll">
          <p className="interaction-reason">{payload.goal}</p>

          <div className="interaction-preview">
            <div className="interaction-preview-title">步骤</div>
            <ol>
              {payload.steps.map((step, index) => (
                <li key={index}>{step}</li>
              ))}
            </ol>
          </div>

          {payload.scope.length > 0 ? (
            <div className="interaction-preview">
              <div className="interaction-preview-title">涉及范围</div>
              <ul>
                {payload.scope.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {payload.verification.length > 0 ? (
            <div className="interaction-preview">
              <div className="interaction-preview-title">验收方式</div>
              <ul>
                {payload.verification.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {payload.risks && payload.risks.length > 0 ? (
            <div className="interaction-preview">
              <div className="interaction-preview-title">风险与回滚</div>
              <ul>
                {payload.risks.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>

        <label className="interaction-feedback">
          <span>调整意见（可选）</span>
          <input
            type="text"
            value={feedback}
            placeholder="例如：不要动配置文件，先只改这一个页面"
            onChange={(event) => setFeedback(event.target.value)}
            disabled={busy}
          />
        </label>

        <div className="interaction-actions">
          <button type="button" className="danger" onClick={() => void answer('reject')} disabled={locked}>
            调整后重来
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => void answer('skip-session')}
            disabled={locked}
            title="本会话期间不再要求方案，直接改文件；危险命令仍会单独询问"
          >
            本会话不用再问
          </button>
          <button type="button" className="primary" onClick={() => void answer('approve')} disabled={locked}>
            批准执行
          </button>
        </div>
      </section>
    </div>
  )
}

/**
 * Global modal for human-in-the-loop requests. Rendered at the app root so a
 * pending approval is visible from any view (chat, settings, side panels).
 */
export function InteractionOverlay(): React.JSX.Element | null {
  const pending = useAtomValue(pendingInteractionsAtom)
  const timings = useAtomValue(interactionTimingsAtom)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const current =
    pending.find((item) => item.interactionId === selectedId) ?? pending[0]
  const currentId = current?.interactionId

  // 上一条结束、下一条展示时的防误触保护：之前展示过且刚刚结束/切换才加；
  // 首次正常展示不加无意义的延时。覆盖所有弹窗类型的决策按钮。
  const previousIdRef = useRef<string | null>(null)
  const endedAtRef = useRef<number | null>(null)
  const [guardLocked, setGuardLocked] = useState(false)

  useEffect(() => {
    if (!currentId) {
      setGuardLocked(false)
      return
    }
    const now = Date.now()
    const previousId = previousIdRef.current
    previousIdRef.current = currentId
    if (previousId === currentId) return
    const endedAt = endedAtRef.current
    const recentlySwitched = endedAt !== null && now - endedAt <= INTERACTION_SWITCH_WINDOW_MS
    if (!recentlySwitched) {
      setGuardLocked(false)
      return
    }
    setGuardLocked(true)
    const timer = window.setTimeout(() => setGuardLocked(false), INTERACTION_SWITCH_GUARD_MS)
    return () => window.clearTimeout(timer)
  }, [currentId])

  // 当前展示项变化（或卸载）时记录结束时刻，供下一条判断「是否紧接着切换」。
  useEffect(() => {
    return () => {
      endedAtRef.current = Date.now()
    }
  }, [currentId])

  // 向主进程声明当前展示的交互：只有这一条开始/恢复倒计时，其余冻结。
  useEffect(() => {
    if (!currentId) return
    const agent = window.nioma?.agent
    if (!agent || typeof agent.activate !== 'function') return
    let cancelled = false
    void agent
      .activate(currentId)
      .then((result) => {
        // 旧弹窗的迟到回调不得覆盖新弹窗的权威计时。
        if (!cancelled && result) applyInteractionTimings(result.timings)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [currentId])

  // 整个弹层卸载（应用关闭 / 测试清理）时清空按请求暂存的前端状态。
  useEffect(() => {
    return () => {
      clearInteractionDrafts()
      clearInteractionSubmits()
    }
  }, [])

  // 审批/提问弹窗是全屏模态：原生页面视图必须让位（它永远绘制在 DOM 之上）。
  useBlockingOverlay(current !== undefined)
  if (!current) return null

  const timing = timings[current.interactionId]
  const queueBar = (
    <InteractionQueueBar
      pending={pending}
      currentId={current.interactionId}
      timings={timings}
      onSelect={setSelectedId}
    />
  )

  if (current.kind === 'plan') {
    return (
      <PlanDialog
        key={current.interactionId}
        interactionId={current.interactionId}
        payload={current.plan}
        timing={timing}
        guardLocked={guardLocked}
        queueBar={queueBar}
      />
    )
  }

  return current.kind === 'approval' ? (
    <ApprovalDialog
      key={current.interactionId}
      interactionId={current.interactionId}
      payload={current.approval}
      timing={timing}
      guardLocked={guardLocked}
      queueBar={queueBar}
    />
  ) : (
    <AskUserDialog
      key={current.interactionId}
      interactionId={current.interactionId}
      payload={current.askUser}
      timing={timing}
      guardLocked={guardLocked}
      queueBar={queueBar}
    />
  )
}
