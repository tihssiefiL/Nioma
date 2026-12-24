import { useEffect, useMemo, useState } from 'react'
import { useAtomValue } from 'jotai'
import { useBlockingOverlay } from '../ui/hooks'
import type { ApprovalPayload, AskUserPayload, AskUserQuestion, PlanPayload } from '@nioma/protocol'
import { pendingInteractionsAtom, removeInteraction } from '../atoms/interaction-atoms'
import { sessionsAtom } from '../atoms/session-atoms'

/**
 * 交互来自哪个会话。
 *
 * 子会话的审批和提问会占用同一个弹层：不标出来，用户会以为主会话在问，
 * 而主会话其实正卡在等子会话。只在子会话时标注，主会话不增噪音。
 */
function InteractionSource({ sessionId }: { sessionId: string }): React.JSX.Element | null {
  const sessions = useAtomValue(sessionsAtom)
  const session = sessions.find((item) => item.id === sessionId)
  if (!session || session.origin !== 'child') return null
  return <p className="interaction-source">来自子会话「{session.title}」</p>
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

function useCountdown(expiresAt: number | undefined): number | null {
  const initial = useMemo(
    () => (expiresAt ? Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)) : null),
    [expiresAt],
  )
  const [remaining, setRemaining] = useState<number | null>(initial)

  useEffect(() => {
    setRemaining(initial)
    if (initial === null) return
    const timer = window.setInterval(() => {
      setRemaining((current) => {
        if (current === null) return null
        const next = Math.max(0, current - 1)
        return next
      })
    }, 1000)
    return () => window.clearInterval(timer)
  }, [initial])

  return remaining
}

function ApprovalDialog({
  interactionId,
  payload,
}: {
  interactionId: string
  payload: ApprovalPayload
}): React.JSX.Element {
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const remaining = useCountdown(payload.expiresAt)

  async function answer(decision: 'once' | 'session' | 'deny'): Promise<void> {
    if (busy) return
    setBusy(true)
    try {
      const ok = await window.nioma.agent.respond(interactionId, {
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

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault()
        void answer('deny')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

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
            <InteractionSource sessionId={payload.sessionId} />
          </div>
          {remaining !== null ? (
            <span className={`interaction-countdown${remaining <= 10 ? ' urgent' : ''}`}>
              {formatRemaining(remaining)} 后自动拒绝
            </span>
          ) : null}
        </header>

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
          <button type="button" className="danger" onClick={() => void answer('deny')} disabled={busy}>
            拒绝
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => void answer('session')}
            disabled={busy}
            title={
              isWriteScope
                ? '本会话期间，写入该目录不再询问'
                : '本次运行期间，相同命令 + 相同目录不再询问'
            }
          >
            {isWriteScope ? '本会话允许该目录' : '本会话允许相同命令'}
          </button>
          <button type="button" className="primary" onClick={() => void answer('once')} disabled={busy}>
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
}: {
  interactionId: string
  payload: AskUserPayload
}): React.JSX.Element {
  const [selected, setSelected] = useState<Record<string, string[]>>({})
  const [custom, setCustom] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  /** 一次只显示一题：题多了堆在一个滚动区里，用户很难看出自己答了哪几题。 */
  const [step, setStep] = useState(0)
  /**
   * ask：逐题作答；review：提交前复核；skip：全部跳过的确认。
   *
   * 跳过与提交都是“交卷”，都先过一道确认。确认放在卡片内部而不是弹 ui 的
   * confirm：那个弹层的 z-index 低于本弹层的遮罩，会被盖住点不到。
   */
  const [mode, setMode] = useState<'ask' | 'review' | 'skip'>('ask')
  const reviewing = mode === 'review'
  const remaining = useCountdown(payload.expiresAt)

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
    if (busy) return
    setBusy(true)
    try {
      const ok = await window.nioma.agent.respond(interactionId, { answers: rows })
      if (ok) removeInteraction(interactionId)
    } catch {
      // Keep the form visible on transport errors.
    } finally {
      setBusy(false)
    }
  }

  /** 全部跳过也是一次提交，同样先确认：跳过的含义是“一题都不答”。 */
  function skipAll(): void {
    setMode('skip')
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
            <InteractionSource sessionId={payload.sessionId} />
          </div>
          {remaining !== null ? (
            <span className={`interaction-countdown${remaining <= 10 ? ' urgent' : ''}`}>
              {formatRemaining(remaining)} 后自动跳过
            </span>
          ) : null}
        </header>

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
                disabled={busy}
              >
                返回修改
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => void submit(answers)}
                disabled={busy}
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
                disabled={busy}
              >
                返回修改
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => void submit(questions.map(() => []))}
                disabled={busy}
              >
                确认跳过
              </button>
            </>
          ) : (
            <>
              <button type="button" className="ghost" onClick={() => skipAll()} disabled={busy}>
                全部跳过
              </button>
              <button
                type="button"
                className="ghost"
                onClick={() => setStep(index - 1)}
                disabled={busy || index === 0}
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
                disabled={busy}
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
}: {
  interactionId: string
  payload: PlanPayload
}): React.JSX.Element {
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const remaining = useCountdown(payload.expiresAt)

  async function answer(decision: 'approve' | 'reject' | 'skip-session'): Promise<void> {
    if (busy) return
    setBusy(true)
    try {
      const ok = await window.nioma.agent.respond(interactionId, {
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

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault()
        void answer('reject')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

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
            <InteractionSource sessionId={payload.sessionId} />
          </div>
          {remaining !== null ? (
            <span className={`interaction-countdown${remaining <= 30 ? ' urgent' : ''}`}>
              {formatRemaining(remaining)} 后自动不批准
            </span>
          ) : null}
        </header>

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
          <button type="button" className="danger" onClick={() => void answer('reject')} disabled={busy}>
            调整后重来
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => void answer('skip-session')}
            disabled={busy}
            title="本会话期间不再要求方案，直接改文件；危险命令仍会单独询问"
          >
            本会话不用再问
          </button>
          <button type="button" className="primary" onClick={() => void answer('approve')} disabled={busy}>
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
  const current = pending[0]
  // 审批/提问弹窗是全屏模态：原生页面视图必须让位（它永远绘制在 DOM 之上）。
  useBlockingOverlay(current !== undefined)
  if (!current) return null

  if (current.kind === 'plan') {
    return (
      <PlanDialog
        key={current.interactionId}
        interactionId={current.interactionId}
        payload={current.plan}
      />
    )
  }

  return current.kind === 'approval' ? (
    <ApprovalDialog
      key={current.interactionId}
      interactionId={current.interactionId}
      payload={current.approval}
    />
  ) : (
    <AskUserDialog
      key={current.interactionId}
      interactionId={current.interactionId}
      payload={current.askUser}
    />
  )
}