import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSetAtom } from 'jotai'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import type {
  AnalysisProposal,
  AnalysisStage,
  AnalysisState,
  ExpertProfile,
  ImplementationTask,
  PlanVersion,
  SessionInfo,
} from '@nioma/protocol'
import { MAX_ANALYSIS_ROUNDS, MAX_EXPERTS_PER_ANALYSIS } from '@nioma/protocol'
import { Modal, Textarea, confirm, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'
import { MarkdownPreview } from './FilePreview'
import { Markdown } from './Markdown'
import { ExpertPicker } from './ExpertPicker'

const STAGE_LABEL: Record<AnalysisStage, string> = {
  analyzing: '专家评估',
  planning: '协调者汇总',
  awaiting_approval: '等待确认',
  approved: '计划已确认',
  executing: '执行中',
  verifying: '验收中',
  completed: '已完成',
  paused: '已暂停',
  cancelled: '已取消',
  failed: '失败',
}

const TASK_STATUS_LABEL: Record<ImplementationTask['status'], string> = {
  pending: '待开始',
  queued: '排队中',
  running: '进行中',
  verifying: '验收中',
  blocked: '阻塞',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
}

function taskTone(status: ImplementationTask['status']): string {
  if (status === 'succeeded') return 'ok'
  if (status === 'failed' || status === 'blocked') return 'danger'
  if (status === 'running' || status === 'queued' || status === 'verifying') return 'active'
  return 'muted'
}

const FITNESS_LABEL: Record<AnalysisProposal['fitness'], string> = {
  suitable: '适合',
  collaborative: '可协作',
  unsuitable: '不适合',
}

/**
 * 已用时秒数；`since` 为 null 时停表。
 *
 * 只用来给「正在忙」一个活着的证据：数字不精确到毫秒，也不参与任何判断。
 */
function useElapsed(since: number | null): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (since === null) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [since])
  return since === null ? 0 : Math.max(0, Math.round((now - since) / 1000))
}

/** 执行进度计数条：待开始 / 进行中 / 成功 / 失败 / 阻塞。 */
function TaskStatusSummary({ tasks }: { tasks: ImplementationTask[] }): React.JSX.Element {
  const count = (status: ImplementationTask['status']): number =>
    tasks.filter((task) => task.status === status).length
  const pending = tasks.filter(
    (task) => task.status === 'pending' || task.status === 'queued',
  ).length
  const running = count('running') + count('verifying')
  const ok = count('succeeded')
  const failed = count('failed') + count('blocked')
  const cancelled = count('cancelled')

  const cells: Array<{ label: string; value: number; tone: string }> = [
    { label: '待开始', value: pending, tone: 'muted' },
    { label: '进行中', value: running, tone: 'active' },
    { label: '成功', value: ok, tone: 'ok' },
    { label: '失败/阻塞', value: failed, tone: 'danger' },
    ...(cancelled > 0 ? [{ label: '已取消', value: cancelled, tone: 'muted' }] : []),
  ]

  return (
    <div className="analysis-status-summary" role="status">
      {cells.map((cell) => (
        <span key={cell.label} className={`analysis-status-cell ${cell.tone}`}>
          <strong>{cell.value}</strong>
          {cell.label}
        </span>
      ))}
    </div>
  )
}

/**
 * 拆分分析失败信息。
 *
 * 主进程把「计划解析失败：原因」和「模型原文」用空行拼在一起（见
 * analysis-service），这里按第一个空行切开：结论留在一行里先读，
 * 原文动辄上千字、还带 JSON 围栏，塞进可展开区更合适。
 */
function splitAnalysisError(message: string): { summary: string; raw: string } {
  const text = message.trim()
  if (!text) return { summary: '', raw: '' }
  const cut = text.indexOf('\n\n')
  if (cut < 0) {
    // 没有空行时，只有单行结论就直接当结论；多行就取首行，其余算原文。
    const [first, ...rest] = text.split('\n')
    return rest.length === 0
      ? { summary: text, raw: '' }
      : { summary: (first ?? '').trim(), raw: rest.join('\n').trim() }
  }
  return { summary: text.slice(0, cut).trim(), raw: text.slice(cut + 2).trim() }
}

function stageTone(stage: AnalysisStage): string {
  if (stage === 'failed') return 'danger'
  if (stage === 'approved' || stage === 'completed') return 'ok'
  if (stage === 'cancelled' || stage === 'paused') return 'muted'
  return 'active'
}

function WriteScopeLabel({ task }: { task: ImplementationTask }): React.JSX.Element {
  return (
    <span className={task.writeScope === 'project' ? 'analysis-tag warn' : 'analysis-tag'}>
      {task.writeScope === 'project' ? '可写项目' : '只读'}
    </span>
  )
}

function ProposalCard({
  proposal,
  wide = false,
}: {
  proposal: AnalysisProposal
  wide?: boolean
}): React.JSX.Element {
  const isOk = proposal.status === 'ok'
  return (
    <article className={`analysis-proposal${isOk ? '' : ' is-incomplete'}${wide ? ' is-wide' : ''}`}>
      <header className="analysis-proposal-head">
        <span className="analysis-proposal-name">{proposal.expertName}</span>
        {isOk ? (
          <span className={`analysis-tag${proposal.fitness === 'suitable' ? ' ok' : ''}`}>
            {FITNESS_LABEL[proposal.fitness]}
          </span>
        ) : (
          <span className="analysis-tag danger">
            {proposal.status === 'timeout' ? '超时' : '未完成'}
          </span>
        )}
      </header>
      {isOk ? (
        <>
          {proposal.understanding ? (
            <p className="analysis-text">{proposal.understanding}</p>
          ) : null}
          <dl className="analysis-kv">
            {proposal.scope.length > 0 ? (
              <>
                <dt>可承担</dt>
                <dd>
                  <ul className="analysis-list">
                    {proposal.scope.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </dd>
              </>
            ) : null}
            {proposal.expectedOutput ? (
              <>
                <dt>预期产出</dt>
                <dd className="analysis-text">{proposal.expectedOutput}</dd>
              </>
            ) : null}
            {proposal.risks.length > 0 ? (
              <>
                <dt>风险</dt>
                <dd>
                  <ul className="analysis-list">
                    {proposal.risks.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </dd>
              </>
            ) : null}
            {proposal.dependencies.length > 0 ? (
              <>
                <dt>依赖</dt>
                <dd>
                  <ul className="analysis-list">
                    {proposal.dependencies.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </dd>
              </>
            ) : null}
            {proposal.verification.length > 0 ? (
              <>
                <dt>验证</dt>
                <dd>
                  <ul className="analysis-list">
                    {proposal.verification.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </dd>
              </>
            ) : null}
          </dl>
        </>
      ) : proposal.reason ? (
        /* 失败/超时的原文动辄几百字且带 Markdown 标记，裸铺会把卡片摊开；
            结论（状态标签）已经在头部，原文收进折叠区按需展开。 */
        <details className="analysis-raw-details">
          <summary>查看回应原文</summary>
          <div className="message-text markdown analysis-md">
            <Markdown text={proposal.reason} />
          </div>
        </details>
      ) : (
        <p className="muted">没有可用的回应。</p>
      )}
    </article>
  )
}

function PlanBody({ version }: { version: PlanVersion }): React.JSX.Element {
  const plan = version.plan
  return (
    <div className="analysis-plan">
      <div className="analysis-plan-head">
        <strong>实施计划 v{version.version}</strong>
        <span className="muted">基于 {version.rounds} 轮讨论</span>
      </div>

      <section className="analysis-section">
        <h4>目标与范围</h4>
        <p>{plan.goal}</p>
        {plan.scope.length > 0 ? (
          <ul>
            {plan.scope.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        ) : null}
        {plan.outOfScope.length > 0 ? (
          <>
            <p className="muted">明确不做</p>
            <ul>
              {plan.outOfScope.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </>
        ) : null}
      </section>

      {plan.approach ? (
        <section className="analysis-section">
          <h4>方案</h4>
          <p>{plan.approach}</p>
          {plan.alternatives.length > 0 ? (
            <ul>
              {plan.alternatives.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}

      {plan.roles.length > 0 ? (
        <section className="analysis-section">
          <h4>专家分工</h4>
          <ul>
            {plan.roles.map((role) => (
              <li key={role.name}>
                <strong>{role.name}</strong>：{role.responsibility || '未填写'}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="analysis-section">
        <h4>实施任务（{plan.tasks.length}）</h4>
        {plan.tasks.length === 0 ? (
          <p className="muted">计划里没有任务，可能需要重新生成。</p>
        ) : (
          <ol className="analysis-tasks">
            {plan.tasks.map((task) => (
              <li key={task.id}>
                <div className="analysis-task-head">
                  <span className="analysis-task-id">{task.id}</span>
                  <span>{task.title}</span>
                  <span className={`analysis-tag ${taskTone(task.status)}`}>
                    {TASK_STATUS_LABEL[task.status]}
                  </span>
                  <WriteScopeLabel task={task} />
                </div>
                <p className="muted">{task.objective}</p>
                {/* 预期产出与验收分条列出：join('；') 会把四五条挤成一坨，
                    扫读时找不到边界。reason 是子会话的排障原文，可能带
                    Markdown 标记，默认收起在 details 里，需要排查再展开。 */}
                {task.expectedOutputs.length > 0 ? (
                  <ul className="analysis-list">
                    {task.expectedOutputs.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                ) : null}
                {task.reason ? (
                  <details className="analysis-raw-details">
                    <summary>原因说明</summary>
                    <div className="message-text markdown analysis-md">
                      <Markdown text={task.reason} />
                    </div>
                  </details>
                ) : null}
                <dl className="analysis-kv">
                  <dt>负责人</dt>
                  <dd>{task.ownerAgentId || '未指定'}</dd>
                  <dt>依赖</dt>
                  <dd>{task.dependencies.length > 0 ? task.dependencies.join('、') : '无'}</dd>
                  {task.acceptanceCriteria.length > 0 ? (
                    <>
                      <dt>验收</dt>
                      <dd>
                        <ul className="analysis-list">
                          {task.acceptanceCriteria.map((item) => (
                            <li key={item}>{item}</li>
                          ))}
                        </ul>
                      </dd>
                    </>
                  ) : null}
                </dl>
              </li>
            ))}
          </ol>
        )}
      </section>

      {plan.assumptions.length > 0 ? (
        <section className="analysis-section">
          <h4>假设与待确认</h4>
          <ul>
            {plan.assumptions.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {plan.risks.length > 0 ? (
        <section className="analysis-section">
          <h4>风险与边界</h4>
          <ul>
            {plan.risks.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {plan.verification.length > 0 ? (
        <section className="analysis-section">
          <h4>测试与回归</h4>
          <ul>
            {plan.verification.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {plan.strategy ? (
        <section className="analysis-section">
          <h4>执行策略</h4>
          <p>{plan.strategy}</p>
        </section>
      ) : null}
    </div>
  )
}

export interface AnalysisFlowProps {
  session: SessionInfo
}

/**
 * 需求分析会话的主面板。
 *
 * 与 `ChatView` 分开而不是混进消息流：这里的「消息」是有类型的编排事件
 * （提案 / 计划版本 / 审批），塞进普通对话会同时污染两边的渲染与滚动逻辑。
 */
export function AnalysisFlow({ session }: AnalysisFlowProps): React.JSX.Element {
  const [state, setState] = useState<AnalysisState | null>(null)
  /** 任务行点击 → 切到该任务的执行子会话。 */
  const openChildSession = useSetAtom(activeSessionIdAtom)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [question, setQuestion] = useState('')
  /** 专家调整弹窗里勾选的阵容；null 表示未打开。 */
  const [rosterDraft, setRosterDraft] = useState<string[] | null>(null)
  const [note, setNote] = useState('')
  const [showNote, setShowNote] = useState(false)
  const [experts, setExperts] = useState<Record<string, ExpertProfile>>({})
  const [activeExpertId, setActiveExpertId] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setState(await window.nioma.analysis.state(session.id))
      setError(null)
    } catch (failure) {
      setError(formatIpcError(failure, '读取分析状态失败'))
    }
  }, [session.id])

  useEffect(() => {
    void load()
  }, [load])

  // 专家配置用于展示「谁在评估」：里只存 id，名字不在分析状态里。
  useEffect(() => {
    let cancelled = false
    void window.nioma.analysis.experts
      .list()
      .then((list) => {
        if (cancelled) return
        const map: Record<string, ExpertProfile> = {}
        for (const expert of list) map[expert.id] = expert
        setExperts(map)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  // 阶段变化由主进程推信号：这里只重拉，不拼装增量。
  useEffect(
    () =>
      window.nioma.analysis.onChanged((push) => {
        if (push.sessionId === session.id) void load()
      }),
    [session.id, load],
  )

  const act = useCallback(
    async (run: () => Promise<AnalysisState>) => {
      setBusy(true)
      setError(null)
      try {
        setState(await run())
      } catch (failure) {
        setError(formatIpcError(failure))
      } finally {
        setBusy(false)
        void load()
      }
    },
    [load],
  )

  const stage = state?.stage ?? 'analyzing'
  /** 失败原因拆成「结论」和「模型原文」两段，原文默认收起。 */
  const failure = splitAnalysisError(state?.error ?? '')
  const working = busy || stage === 'planning'
  const rounds = state?.rounds ?? 0
  // completed 也能继续讨论：执行完带着结果回炉（发现验收问题、要追加二期），
  // 否则完成后的面板只剩导出与一个没有意义的「取消」，没有下一步可走。
  const canAsk =
    stage === 'analyzing' || stage === 'awaiting_approval' || stage === 'failed' || stage === 'completed'
  const evidence = useMemo(
    () => (state?.proposals ?? []).filter((proposal) => proposal.status === 'ok').length,
    [state],
  )
  const proposalsById = useMemo(() => {
    const map = new Map<string, AnalysisProposal>()
    for (const proposal of state?.proposals ?? []) map.set(proposal.expertId, proposal)
    return map
  }, [state])
  /** 当前查看的专家提案；选中的专家被移除或还没选时回到第一位。 */
  const selectedExpertId = useMemo(() => {
    const ids = state?.expertIds ?? []
    if (activeExpertId && ids.includes(activeExpertId)) return activeExpertId
    // 默认停在第一份可用提案上：用户最关心的是结论，不是空位。
    const firstWithProposal = ids.find((id) => proposalsById.get(id)?.status === 'ok')
    return firstWithProposal ?? ids[0] ?? null
  }, [state, activeExpertId, proposalsById])
  const selectedProposal = selectedExpertId ? proposalsById.get(selectedExpertId) : undefined
  /** 还没回话的专家：他们就是「正在评估」的那几位。 */
  const pendingExpertIds = useMemo(
    () => (state?.expertIds ?? []).filter((id) => !proposalsById.has(id)),
    [state, proposalsById],
  )
  const live = state?.stage === 'analyzing' || state?.stage === 'planning'
  /**
   * 是否真的有人在干活。
   *
   * `analyzing` 阶段在「专家全部回话之后、用户点生成计划之前」也成立，那时不能
   * 还说「正在评估」——界面必须和实际状态一致，否则用户会一直等一个已经结束的事。
   */
  const inProgress = state?.stage === 'planning' || pendingExpertIds.length > 0
  const elapsed = useElapsed(live && inProgress && state ? state.updatedAt : null)
  const retryable = useMemo(
    () =>
      (state?.plan?.plan.tasks ?? []).filter(
        (task) => task.status === 'failed' || task.status === 'blocked',
      ).length,
    [state],
  )

  async function approve(): Promise<void> {
    if (!state?.plan) return
    const ok = await confirm({
      title: `确认实施计划 v${state.plan.version}？`,
      content:
        '确认后这一版会被锁定，之后的修改必须生成新版本并重新确认。本版只记录确认，不会派发执行任务，也不会改动项目文件。',
      okText: '确认计划',
      tone: 'warn',
    })
    if (!ok) return
    await act(() => window.nioma.analysis.approve(session.id, state.plan!.version))
  }

  async function ask(): Promise<void> {
    const trimmed = question.trim()
    if (!trimmed) return
    await act(() => window.nioma.analysis.ask({ sessionId: session.id, question: trimmed }))
    setQuestion('')
  }

  async function continuePlan(): Promise<void> {
    const trimmed = note.trim()
    setShowNote(false)
    const ok = await confirm({
      title: '生成下一期计划？',
      content:
        '协调者会基于已确认的方案与一期执行结果追加新任务；一期任务及其状态原样保留，新计划生成后需要重新确认才会派发执行。',
      okText: '生成',
    })
    if (!ok) return
    await act(() => window.nioma.analysis.continuePlan(session.id, trimmed))
    setNote('')
  }

  async function applyRoster(): Promise<void> {
    if (!rosterDraft) return
    await act(() => window.nioma.analysis.setExperts(session.id, rosterDraft))
    setRosterDraft(null)
  }

  async function requestChanges(): Promise<void> {
    const trimmed = note.trim()
    setShowNote(false)
    await act(() => window.nioma.analysis.requestChanges(session.id, trimmed))
    setNote('')
  }

  async function cancel(): Promise<void> {
    const ok = await confirm({
      title: '取消这次需求分析？',
      content: '已产生的专家提案与计划版本会保留，不会自动删除。',
      okText: '取消分析',
      cancelText: '继续',
      tone: 'danger',
    })
    if (!ok) return
    await act(() => window.nioma.analysis.cancel(session.id))
  }

  async function startExecution(): Promise<void> {
    if (!state?.plan) return
    const ok = await confirm({
      title: '开始按计划实施？',
      content: `会为 ${state.plan.plan.tasks.length} 项任务创建执行子会话。同一时间只允许一个可写任务运行，其余只读任务可以并行。`,
      okText: '开始实施',
      tone: 'warn',
    })
    if (!ok) return
    await act(() => window.nioma.analysis.startExecution(session.id))
  }

  async function retryTasks(): Promise<void> {
    await act(() => window.nioma.analysis.retryTasks(session.id))
  }

  async function exportPlan(): Promise<void> {
    try {
      const result = await window.nioma.analysis.exportMarkdown(session.id)
      if (result.saved) notify.success({ title: '已导出', description: result.path })
    } catch (failure) {
      notify.error({ title: '导出失败', description: formatIpcError(failure) })
    }
  }

  return (
    <div className="analysis-flow">
      <header className="analysis-header">
        <div className="analysis-header-main">
          <span className={`analysis-stage ${stageTone(stage)}`}>{STAGE_LABEL[stage]}</span>
          <h3 title={state?.requirement}>{session.title}</h3>
        </div>
        <div className="analysis-header-meta">
          <span className="muted">
            {state ? `${state.expertIds.length} 位专家 · ${evidence} 份可用提案 · 讨论 ${rounds}/${MAX_ANALYSIS_ROUNDS} 轮` : ''}
          </span>
        </div>
      </header>

      <div className="analysis-body">
        {error ? <p className="analysis-error">{error}</p> : null}

        {!state ? (
          <p className="muted">正在读取…</p>
        ) : (
          <>
            <section className="analysis-section">
              <h4>需求</h4>
              <p className="analysis-requirement">{state.requirement}</p>
            </section>

            {state.stage === 'failed' && state.error ? (
              <section className="analysis-section">
                <h4>出错了</h4>
                {/* 错误里前半段是结论（「计划解析失败：…」），后半段是模型原文。
                    原文动辄上千字并带 JSON 围栏，直接铺开会把整页占满；
                    结论先给出来，原文收进可展开区，需要排查时再打开。 */}
                <p className="analysis-error">{failure.summary}</p>
                {failure.raw ? (
                  <details className="analysis-raw-details">
                    <summary>查看模型原始输出</summary>
                    <div className="message-text markdown analysis-md">
                      <Markdown text={failure.raw} />
                    </div>
                  </details>
                ) : null}
              </section>
            ) : null}

            {live ? (
              <section className="analysis-live" aria-live="polite">
                <div className="analysis-live-head">
                  <span
                    className={`analysis-live-dot${inProgress ? '' : ' is-done'}`}
                    aria-hidden="true"
                  />
                  <strong>
                    {state.stage === 'planning'
                      ? '协调者正在汇总实施计划'
                      : inProgress
                        ? `${pendingExpertIds.length} 位专家正在评估需求`
                        : `${state.expertIds.length} 位专家已完成评估`}
                  </strong>
                  {inProgress ? <span className="muted analysis-live-clock">{elapsed}s</span> : null}
                </div>
                <p className="muted analysis-live-note">
                  {state.stage === 'planning'
                    ? '把各家的结论按任务边界归并，补上依赖、验收标准与风险，形成可审阅的计划。'
                    : inProgress
                      ? '每位专家先独立阅读需求与项目背景并各自给出结论，不先看别人的判断，避免从众和重复复述。'
                      : '可以点下方「生成实施计划」，或先追问补上还没说清楚的部分。'}
                </p>
                <p className="muted analysis-live-foot">
                  分析阶段只读：专家可以读代码，但不会修改项目文件，也不会派发执行任务。
                </p>
              </section>
            ) : null}

            {state.stage === 'executing' || state.stage === 'verifying' ? (
              <section className="analysis-section">
                <h4>执行进度（{state.plan?.plan.tasks.length ?? 0} 项任务）</h4>
                <TaskStatusSummary tasks={state.plan?.plan.tasks ?? []} />
                <ul className="analysis-tasks analysis-tasks-live">
                  {(state.plan?.plan.tasks ?? []).map((task) => (
                    <li key={task.id}>
                      <button
                        type="button"
                        className={`analysis-task-row${task.childSessionId ? ' clickable' : ''}`}
                        onClick={() => {
                          if (task.childSessionId) openChildSession(task.childSessionId)
                        }}
                        title={task.childSessionId ? '打开该任务的执行子会话' : undefined}
                        disabled={!task.childSessionId}
                      >
                        <span className="analysis-task-id">{task.id}</span>
                        <span className="analysis-task-title">{task.title}</span>
                        <span className={`analysis-tag ${taskTone(task.status)}`}>
                          {TASK_STATUS_LABEL[task.status]}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                <p className="muted analysis-live-foot">
                  点击任务行可以打开对应的执行子会话查看过程与产物。
                </p>
              </section>
            ) : null}

            <section className="analysis-section">
              <h4>专家提案（{state.proposals.filter((item) => item.status === 'ok').length}/{state.expertIds.length}）</h4>
              <div className="analysis-tabs" role="tablist" aria-label="专家提案">
                {state.expertIds.map((id) => {
                  const proposal = proposalsById.get(id)
                  const expert = experts[id]
                  const label = proposal?.expertName ?? expert?.name ?? '专家'
                  const selected = id === selectedExpertId
                  const tone = proposal
                    ? proposal.status === 'ok'
                      ? ' is-done'
                      : ' is-failed'
                    : ' is-running'
                  return (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className={`analysis-tab${selected ? ' is-active' : ''}`}
                      onClick={() => setActiveExpertId(id)}
                      title={
                        proposal
                          ? proposal.status === 'ok'
                            ? '已完成'
                            : proposal.status === 'timeout'
                              ? '超时'
                              : '未完成'
                          : '正在评估'
                      }
                    >
                      <span className={`analysis-tab-dot${tone}`} aria-hidden="true" />
                      <span className="analysis-tab-label">{label}</span>
                    </button>
                  )
                })}
              </div>
              <div role="tabpanel" className="analysis-tab-panel">
                {selectedProposal ? (
                  <ProposalCard proposal={selectedProposal} wide />
                ) : (
                  <p className="muted">
                    {live
                      ? '这位专家正在评估需求，结论出来后会自动出现在这里。'
                      : '这位专家没有给出可用结论。'}
                  </p>
                )}
              </div>
            </section>

            {state.plan ? (
              <section className="analysis-section">
                <PlanBody version={state.plan} />
              </section>
            ) : null}

            {state.approval ? (
              <section className="analysis-section">
                <h4>确认记录</h4>
                <p>
                  已确认 <strong>v{state.approval.version}</strong>：{state.approval.summary}
                  <br />
                  <span className="muted">
                    确认时间 {new Date(state.approval.at).toLocaleString()}。本版只记录确认，尚未派发执行。
                  </span>
                </p>
              </section>
            ) : null}

            {state.report ? (
              <section className="analysis-section">
                <h4>执行报告</h4>
                {/* 报告是结构化 Markdown（标题/列表/未执行验证项），按 Markdown 渲染；
                    analysis-raw 只留给真正的模型原文。 */}
                <MarkdownPreview content={state.report} name="执行报告" />
              </section>
            ) : null}

            {state.versions.length > 1 ? (
              <section className="analysis-section">
                <h4>历史版本</h4>
                <ul className="analysis-versions">
                  {state.versions.map((version) => (
                    <li key={version.version}>
                      v{version.version} · {version.plan.tasks.length} 项任务 ·{' '}
                      {new Date(version.createdAt).toLocaleString()}
                      {state.plan?.version === version.version ? '（当前）' : ''}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </>
        )}
      </div>

      <footer className="analysis-actions">
        {/* 退回意见是多行输入，必须与按钮行分开：塞进 action-row 会挤成一坨。 */}
        {stage === 'awaiting_approval' && showNote ? (
          <div className="analysis-ask analysis-note-ask">
            <Textarea
              value={note}
              onChange={setNote}
              placeholder="说明要改什么（会作为退回意见交给协调者，重新生成一版计划）"
              rows={2}
              size="sm"
              resize="none"
              disabled={working}
            />
            <button type="button" className="ghost" onClick={() => void requestChanges()} disabled={working}>
              提交修改
            </button>
            <button type="button" className="ghost" onClick={() => setShowNote(false)} disabled={working}>
              收起
            </button>
          </div>
        ) : null}

        {stage === 'completed' && showNote ? (
          <div className="analysis-ask analysis-note-ask">
            <Textarea
              value={note}
              onChange={setNote}
              placeholder="下一期要做什么（留空则由协调者按既定方案推进）"
              rows={2}
              size="sm"
              resize="none"
              disabled={working}
            />
            <button type="button" className="ghost" onClick={() => void continuePlan()} disabled={working}>
              生成下一期计划
            </button>
            <button type="button" className="ghost" onClick={() => setShowNote(false)} disabled={working}>
              收起
            </button>
          </div>
        ) : null}

        {canAsk ? (
          <div className="analysis-ask">
            <Textarea
              value={question}
              onChange={setQuestion}
              placeholder={
                rounds >= MAX_ANALYSIS_ROUNDS
                  ? '讨论轮次已用完，请生成计划或结束分析'
                  : stage === 'completed'
                    ? '基于执行结果继续讨论：提出问题或追加需求（旧计划会作废，重新评估后生成新版本）'
                    : '追问某个问题，或要求专家重新评估（会作废当前草案）'
              }
              rows={2}
              size="sm"
              resize="none"
              disabled={working || rounds >= MAX_ANALYSIS_ROUNDS}
            />
            <button
              type="button"
              className="ghost"
              onClick={() => setRosterDraft([...(state?.expertIds ?? [])])}
              disabled={working}
              title="调整参与评估的专家阵容"
            >
              专家（{state?.expertIds.length ?? 0}）
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => void ask()}
              disabled={working || !question.trim() || rounds >= MAX_ANALYSIS_ROUNDS}
            >
              追问
            </button>
          </div>
        ) : null}

        <div className="analysis-action-row">
          {stage === 'analyzing' || stage === 'failed' ? (
            <button
              type="button"
              className="primary"
              onClick={() => void act(() => window.nioma.analysis.draftPlan(session.id))}
              disabled={working || evidence === 0}
              title={evidence === 0 ? '还没有可用提案' : undefined}
            >
              {stage === 'failed' ? '重新生成计划' : '生成实施计划'}
            </button>
          ) : null}

          {stage === 'planning' ? <span className="muted">协调者正在汇总计划…</span> : null}

          {stage === 'awaiting_approval' ? (
            <>
              {showNote ? null : (
                <button type="button" className="ghost" onClick={() => setShowNote(true)} disabled={working}>
                  要求修改
                </button>
              )}
              <button type="button" className="ghost" onClick={() => void exportPlan()}>
                导出计划
              </button>
              <button type="button" className="primary" onClick={() => void approve()} disabled={working}>
                确认计划
              </button>
            </>
          ) : null}

          {stage === 'approved' ? (
            <>
              <button type="button" className="ghost" onClick={() => void exportPlan()}>
                导出计划
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => void startExecution()}
                disabled={busy}
                title="按已确认的计划派发执行子会话"
              >
                开始实施
              </button>
            </>
          ) : null}

          {stage === 'executing' ? <span className="muted">正在按计划派发执行任务…</span> : null}

          {stage === 'failed' || stage === 'completed' ? (
            <>
              {stage === 'completed' && !showNote ? (
                <button type="button" className="ghost" onClick={() => setShowNote(true)} disabled={working}>
                  继续下一期…
                </button>
              ) : null}
              <button type="button" className="ghost" onClick={() => void exportPlan()}>
                导出计划
              </button>
            </>
          ) : null}

          {retryable > 0 ? (
            <button
              type="button"
              className="ghost"
              onClick={() => void retryTasks()}
              disabled={busy}
              title="重试失败或阻塞的任务；不会自动重试"
            >
              重试失败任务（{retryable}）
            </button>
          ) : null}

          {stage !== 'cancelled' && stage !== 'approved' && stage !== 'completed' ? (
            <button type="button" className="ghost danger" onClick={() => void cancel()} disabled={busy}>
              {stage === 'executing' || stage === 'verifying' ? '终止执行' : '取消分析'}
            </button>
          ) : null}
        </div>
      </footer>

      <Modal
        open={rosterDraft !== null}
        onClose={() => setRosterDraft(null)}
        title="调整参与专家"
        description="改动只影响之后的讨论与计划生成；已有提案会保留，分析阶段始终只读。"
        size="lg"
        footer={
          <>
            <button
              type="button"
              className="ui-button ui-button-ghost"
              onClick={() => setRosterDraft(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="ui-button ui-button-primary"
              disabled={busy || !rosterDraft || rosterDraft.length === 0}
              onClick={() => void applyRoster()}
            >
              保存阵容
            </button>
          </>
        }
      >
        {rosterDraft ? (
          <div className="roster-editor">
            <div className="analysis-field-row">
              <span className="muted">
                已选 {rosterDraft.length} / {MAX_EXPERTS_PER_ANALYSIS}
              </span>
            </div>
            <ExpertPicker
              experts={Object.values(experts)}
              selected={rosterDraft}
              onChange={setRosterDraft}
              rosterIds={state?.expertIds ?? []}
              disabled={busy}
            />
          </div>
        ) : null}
      </Modal>
    </div>
  )
}
