import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSetAtom } from 'jotai'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { setAnalysisAttention } from '../atoms/session-status-atoms'
import type {
  AnalysisBudget,
  AnalysisProposal,
  AnalysisStage,
  AnalysisState,
  AnalysisTaskPatch,
  ExpertProfile,
  ImplementationTask,
  PlanVersion,
  SessionInfo,
} from '@nioma/protocol'
import {
  DEFAULT_ANALYSIS_BUDGET,
  MAX_ANALYSIS_ROUNDS,
  MAX_EXPERTS_PER_ANALYSIS,
  TASK_CANCELLED_BY_ANALYSIS,
  resolveTaskOwnerId,
} from '@nioma/protocol'
import { Checkbox, CheckboxGroup, Input, Modal, Select, StringList, Textarea, confirm, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'
import { diffPlanTasks } from '../lib/plan-diff'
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

/**
 * 派发预估：开始实施前把「会开多少子会话、跑几波」摆出来。
 *
 * 波数给的是**下界**：可写任务一波只能一个（工作区没有隔离），只读任务按并发
 * 上限分批，依赖关系还可能把波次拉得更长。写「至少 N 波」而不是「共 N 波」，
 * 是因为精确值要模拟整张 DAG，而用户需要的是量级与成本预期，不是一个会错的数。
 */
function estimateDispatch(
  tasks: ImplementationTask[],
  perWave: number,
): { total: number; write: number; readonly: number; waves: number; perWave: number } {
  const write = tasks.filter((task) => task.writeScope === 'project').length
  const readonly = tasks.length - write
  const limit = Math.max(1, perWave)
  const waves = Math.max(write, Math.ceil(readonly / limit))
  return { total: tasks.length, write, readonly, waves, perWave: limit }
}

/** 任务编辑草稿：只包含用户可以改的字段。 */
interface TaskDraft {
  title: string
  objective: string
  ownerAgentId: string
  /** 负责人 id：下拉选的就是它，派发时宿主按 id 绑定角色。 */
  ownerExpertId: string
  writeScope: ImplementationTask['writeScope']
  allowedTools: string[]
  expectedOutputs: string[]
  acceptanceCriteria: string[]
}

/** 执行阶段常见工具；计划编辑只列这些，避免写出运行时没有的名字。 */
const EXECUTION_TOOLS = [
  'read',
  'grep',
  'find',
  'write',
  'edit',
  'bash',
  'web_search',
  'web_fetch',
  'skill',
  // 方案门禁的解锁工具：写任务（planApproval）必须能提交执行方案。
  'propose_plan',
]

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
  stale = false,
}: {
  proposal: AnalysisProposal
  wide?: boolean
  /** 这份结论形成于更早一轮，没有回应最新问题。 */
  stale?: boolean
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
        {stale ? (
          <span className="analysis-stale-tag">沿用第 {proposal.round + 1} 轮</span>
        ) : null}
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
            {proposal.evidence?.length ? (
              <>
                <dt>证据</dt>
                <dd>
                  {/* 核实状态必须显式标出来：一条编造的路径和一条真读过的路径
                      长得一样，不标就等于让提案凭空获得可信度。 */}
                  <ul className="analysis-list analysis-evidence">
                    {proposal.evidence.map((item) => (
                      <li key={item.path}>
                        <code>{item.path}</code>
                        <span className={item.verified ? 'analysis-tag ok' : 'analysis-tag warn'}>
                          {item.verified ? '已核实' : '未核实'}
                        </span>
                        {item.note ? <span className="muted">{item.note}</span> : null}
                      </li>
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

function PlanBody({
  version,
  experts,
  onEditTask,
  draftIds,
}: {
  version: PlanVersion
  /** 专家配置：用来判断任务负责人是否真的对应到一位角色。 */
  experts: Record<string, ExpertProfile>
  /** 提供时每个待派发任务显示「编辑」；只读查看历史版本时不传。 */
  onEditTask?: (task: ImplementationTask) => void
  /** 批量模式下已攒草稿的任务 id：标出来，免得用户忘了改过哪几项。 */
  draftIds?: string[]
}): React.JSX.Element {
  const plan = version.plan
  const expertList = Object.values(experts)
  const drafts = new Set(draftIds ?? [])
  // 长计划默认展开会把页面拉得很长；给一个「只看标题」开关，便于快速扫任务清单。
  const [compact, setCompact] = useState(false)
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
        <h4>
          实施任务（{plan.tasks.length}）
          {plan.tasks.length > 3 ? (
            <button
              type="button"
              className="link-button analysis-task-toggle"
              onClick={() => setCompact((value) => !value)}
            >
              {compact ? '展开详情' : '只看标题'}
            </button>
          ) : null}
        </h4>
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
                  {drafts.has(task.id) ? (
                    <span className="analysis-tag warn">已改待提交</span>
                  ) : null}
                  {onEditTask && task.status === 'pending' ? (
                    <button
                      type="button"
                      className="ghost analysis-task-edit"
                      onClick={() => onEditTask(task)}
                      title="编辑这一项；提交后生成新的计划版本，需要重新确认"
                    >
                      编辑
                    </button>
                  ) : null}
                </div>
                {compact ? null : (
                  <>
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
                  <dd>
                    {/* 优先按 id 显示：id 是派发时真正用的绑定，名字只是展示。
                        旧计划没有 id 时退回名字解析，并如实标出「未匹配专家」。 */}
                    {task.ownerExpertId && experts[task.ownerExpertId]
                      ? experts[task.ownerExpertId]?.name
                      : task.ownerAgentId || '未指定'}
                    {task.ownerExpertId && !experts[task.ownerExpertId] ? (
                      <span className="analysis-tag warn">专家已不在阵容</span>
                    ) : null}
                    {!task.ownerExpertId &&
                    task.ownerAgentId &&
                    expertList.length > 0 &&
                    !resolveTaskOwnerId(task.ownerAgentId, expertList) ? (
                      <span className="analysis-tag warn">未匹配专家</span>
                    ) : null}
                  </dd>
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
                  </>
                )}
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
  /** 本轮追问定向的专家；空数组表示问全部参与专家。 */
  const [askedIds, setAskedIds] = useState<string[]>([])
  /** 专家调整弹窗里勾选的阵容；null 表示未打开。 */
  const [rosterDraft, setRosterDraft] = useState<string[] | null>(null)
  /** 阵容弹窗内的错误：页面级错误会被弹窗盖住，保存失败必须就地显示。 */
  const [rosterError, setRosterError] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [showNote, setShowNote] = useState(false)
  const [experts, setExperts] = useState<Record<string, ExpertProfile>>({})
  const [activeExpertId, setActiveExpertId] = useState<string | null>(null)
  /** 历史版本对比弹窗里查看的版本号；null 表示关闭。 */
  const [versionView, setVersionView] = useState<number | null>(null)
  /** 正在编辑的任务草稿；null 表示关闭。 */
  const [taskEdit, setTaskEdit] = useState<{ taskId: string; draft: TaskDraft } | null>(null)
  /**
   * 批量编辑模式：草稿先攒在这里，一次提交生成一个新版本。
   *
   * 逐项保存会让「改 5 个任务」产生 5 个版本、5 次审批失效，历史里全是没人
   * 看过的中间态。攒批后用户看到的是一份改完的计划，审批也只失效一次。
   */
  const [batchMode, setBatchMode] = useState(false)
  const [batchDrafts, setBatchDrafts] = useState<Record<string, TaskDraft>>({})
  /** 宿主预算：派发预估与验收说明都要按真实上限说话，不能拿常量糊弄。 */
  const [budget, setBudget] = useState<AnalysisBudget | null>(null)
  /** 确认计划时勾选要执行的任务 id；null 表示未打开确认弹窗。 */
  const [approveDraft, setApproveDraft] = useState<string[] | null>(null)

  const load = useCallback(async () => {
    try {
      const next = await window.nioma.analysis.state(session.id)
      setState(next)
      setError(null)
      // 打开会话时也登记一次注意力阶段：重启后还没有推送，靠这里补上。
      // completed 例外：它只在「完成后还没被看过」时值得亮，既然用户已经把
      // 会话打开了，再登记就会变成看不完的常驻绿，所以这里要主动清掉。
      setAnalysisAttention(
        session.id,
        next.stage === 'awaiting_approval' ||
          next.stage === 'verifying' ||
          next.stage === 'failed'
          ? next.stage
          : null,
      )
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

  // 宿主预算：读失败不阻塞界面，预估退回协议默认值（与主进程缺省一致）。
  useEffect(() => {
    let cancelled = false
    void window.nioma.analysis
      .budget()
      .then((value) => {
        if (!cancelled) setBudget(value)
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

  // `act` 返回是否成功：失败时调用方不能把用户写的内容清空——
  // 一次分钟级操作已经失败，再丢掉刚写的追问/意见会直接劝退用户。
  const act = useCallback(
    async (run: () => Promise<AnalysisState>): Promise<boolean> => {
      setBusy(true)
      setError(null)
      try {
        setState(await run())
        return true
      } catch (failure) {
        setError(formatIpcError(failure))
        return false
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
  // 只数阵容内的可用提案：移除的专家提案仍保留作证据，但不是这一轮的评估结果。
  const evidence = useMemo(() => {
    const roster = new Set(state?.expertIds ?? [])
    return (state?.proposals ?? []).filter(
      (proposal) => proposal.status === 'ok' && roster.has(proposal.expertId),
    ).length
  }, [state])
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
  // 可恢复的任务：失败/阻塞，以及因整次分析被取消而停下（不是审批时跳过的）。
  // 可恢复的任务：失败/阻塞，以及因整次分析被取消而停下（不是审批时跳过的）。
  const retryableTasks = useMemo(
    () =>
      (state?.plan?.plan.tasks ?? []).filter(
        (task) =>
          task.status === 'failed' ||
          task.status === 'blocked' ||
          (task.status === 'cancelled' && task.reason === TASK_CANCELLED_BY_ANALYSIS),
      ),
    [state],
  )
  const retryable = retryableTasks.length
  // 快照与当前设置不一致的专家（改名/改指令）：提示，但不自动替换角色。
  const outdatedIds = useMemo(() => {
    const snapshot = new Map((state?.expertsSnapshot ?? []).map((item) => [item.id, item]))
    const out = new Set<string>()
    for (const [id, snap] of snapshot) {
      const current = experts[id]
      if (!current) continue
      if (current.name !== snap.name || current.systemPrompt !== snap.systemPrompt) out.add(id)
    }
    return out
  }, [state, experts])

  // 暂停时还有任务在跑：继续要先等这一波结束。
  const inFlightTasks = useMemo(
    () =>
      (state?.plan?.plan.tasks ?? []).filter(
        (task) => task.status === 'running' || task.status === 'queued',
      ).length,
    [state],
  )
  /** 版本对比弹窗：查看哪一版、与上一版的差异。 */
  const viewedIndex =
    versionView === null
      ? -1
      : (state?.versions ?? []).findIndex((item) => item.version === versionView)
  const viewedVersion = viewedIndex >= 0 ? (state?.versions ?? [])[viewedIndex] : undefined
  // 按数组里的前一条比，而不是按「版本号减一」：版本号可能不连续（v1 之后直接 v3）。
  const viewedPrevious = viewedIndex > 0 ? (state?.versions ?? [])[viewedIndex - 1] : undefined
  const viewedDiff = viewedVersion ? diffPlanTasks(viewedPrevious?.plan, viewedVersion.plan) : undefined

  /** 没回应最新一轮的专家：他们的提案仍然是旧的，界面必须说出来。 */
  const staleIds = useMemo(() => {
    const rounds = state?.rounds ?? 0
    const set = new Set<string>()
    for (const proposal of state?.proposals ?? []) {
      if (proposal.status === 'ok' && proposal.round < rounds) set.add(proposal.expertId)
    }
    return set
  }, [state])
  /** 已从阵容移除的专家：提案保留作历史证据，但不占主 tab、不参与计划。 */
  const retiredProposals = useMemo(() => {
    const roster = new Set(state?.expertIds ?? [])
    return (state?.proposals ?? []).filter((proposal) => !roster.has(proposal.expertId))
  }, [state])

  async function approve(): Promise<void> {
    if (!state?.plan) return
    // 默认全选待执行任务；用户取消勾选的就作为「跳过」提交。
    setApproveDraft(
      state.plan.plan.tasks.filter((task) => task.status === 'pending').map((task) => task.id),
    )
  }

  async function confirmApprove(): Promise<void> {
    if (!state?.plan || approveDraft === null) return
    const pendingIds = state.plan.plan.tasks
      .filter((task) => task.status === 'pending')
      .map((task) => task.id)
    const skipped = pendingIds.filter((id) => !approveDraft.includes(id))
    const done = await act(() =>
      window.nioma.analysis.approve(session.id, state.plan!.version, skipped),
    )
    if (done) setApproveDraft(null)
  }

  async function revokeApproval(): Promise<void> {
    const ok = await confirm({
      title: '撤销这次确认？',
      content: '计划与任务保持不变，回到待确认；重新确认后才可开始实施。',
      okText: '撤销确认',
    })
    if (!ok) return
    await act(() => window.nioma.analysis.revokeApproval(session.id))
  }

  async function ask(): Promise<void> {
    const trimmed = question.trim()
    if (!trimmed) return
    const done = await act(() =>
      window.nioma.analysis.ask({
        sessionId: session.id,
        question: trimmed,
        ...(askedIds.length > 0 ? { expertIds: askedIds } : {}),
      }),
    )
    if (!done) return
    setQuestion('')
    setAskedIds([])
  }

  async function continuePlan(): Promise<void> {
    const trimmed = note.trim()
    const ok = await confirm({
      title: '生成下一期计划？',
      content:
        '协调者会基于已确认的方案与一期执行结果追加新任务；一期任务及其状态原样保留，新计划生成后需要重新确认才会派发执行。',
      okText: '生成',
    })
    if (!ok) return
    setShowNote(false)
    const done = await act(() => window.nioma.analysis.continuePlan(session.id, trimmed))
    if (done) setNote('')
    else setShowNote(true)
  }

  async function applyRoster(): Promise<void> {
    if (!rosterDraft) return
    // 本地专家列表加载成功时，先剔掉已不存在的 id：服务端 resolveExperts 会
    // 因此报「专家不存在」，而那个错误原来被弹窗遮住，看起来就是「保存不了」。
    const known = Object.keys(experts)
    const next =
      known.length > 0 ? rosterDraft.filter((id) => known.includes(id)) : rosterDraft
    if (next.length === 0) {
      setRosterError('至少保留一位专家；阵容里剩下的专家可能已不存在。')
      return
    }

    setBusy(true)
    setRosterError(null)
    try {
      setState(await window.nioma.analysis.setExperts(session.id, next))
      setRosterDraft(null)
      setAskedIds([])
    } catch (failure) {
      setRosterError(formatIpcError(failure, '保存阵容失败'))
    } finally {
      setBusy(false)
      void load()
    }
  }

  function startTaskEdit(task: ImplementationTask): void {
    // 批量模式下重开同一项要接着上次的草稿改，而不是从计划原值重来。
    const saved = batchDrafts[task.id]
    setTaskEdit({
      taskId: task.id,
      draft: saved ?? {
        title: task.title,
        objective: task.objective,
        ownerAgentId: task.ownerAgentId,
        ownerExpertId: task.ownerExpertId ?? '',
        writeScope: task.writeScope,
        allowedTools: [...task.allowedTools],
        expectedOutputs: [...task.expectedOutputs],
        acceptanceCriteria: [...task.acceptanceCriteria],
      },
    })
  }

  /** 草稿 → IPC patch：两条保存路径共用，避免字段漏抄。 */
  function draftToPatch(draft: TaskDraft): AnalysisTaskPatch {
    return {
      title: draft.title.trim(),
      objective: draft.objective.trim(),
      ownerAgentId: draft.ownerAgentId.trim(),
      ownerExpertId: draft.ownerExpertId,
      writeScope: draft.writeScope,
      allowedTools: draft.allowedTools,
      expectedOutputs: draft.expectedOutputs,
      acceptanceCriteria: draft.acceptanceCriteria,
    }
  }

  async function saveTaskEdit(): Promise<void> {
    if (!taskEdit) return
    const { taskId, draft } = taskEdit

    // 批量模式：只攒草稿，不落库、不弹确认。提交时一次性生成新版本。
    if (batchMode) {
      setBatchDrafts((current) => ({ ...current, [taskId]: draft }))
      setTaskEdit(null)
      return
    }

    const ok = await confirm({
      title: '保存这项修改？',
      content: '会生成新的计划版本，原确认记录随之失效，需要重新确认后才能开始实施。',
      okText: '保存',
    })
    if (!ok) return
    const done = await act(() =>
      window.nioma.analysis.editTask({
        sessionId: session.id,
        taskId,
        patch: draftToPatch(draft),
      }),
    )
    // 保存失败时保住草稿：重新打开表单比让用户重填整张表便宜得多。
    if (done) setTaskEdit(null)
  }

  /** 提交攒下的整组修改：一个新版本、一次审批失效。 */
  async function submitBatch(): Promise<void> {
    const edits = Object.entries(batchDrafts).map(([taskId, draft]) => ({
      taskId,
      patch: draftToPatch(draft),
    }))
    if (edits.length === 0) return
    const ok = await confirm({
      title: `提交这 ${edits.length} 项修改？`,
      content:
        '整组修改会合成一个新的计划版本，原确认记录失效一次，需要重新确认后才能开始实施。' +
        '任一项不合法则整批拒绝，不会留下半改状态。',
      okText: '提交修改',
    })
    if (!ok) return
    const done = await act(() =>
      window.nioma.analysis.editTasks({ sessionId: session.id, edits }),
    )
    if (done) {
      setBatchDrafts({})
      setBatchMode(false)
    }
  }

  async function discardBatch(): Promise<void> {
    const count = Object.keys(batchDrafts).length
    if (count > 0) {
      const ok = await confirm({
        title: '放弃这些修改？',
        content: `已攒下 ${count} 项草稿，放弃后需要重新编辑。计划本身不会改变。`,
        okText: '放弃修改',
        tone: 'danger',
      })
      if (!ok) return
    }
    setBatchDrafts({})
    setBatchMode(false)
  }

  async function requestChanges(): Promise<void> {
    const trimmed = note.trim()
    if (!trimmed) return
    setShowNote(false)
    const done = await act(() => window.nioma.analysis.requestChanges(session.id, trimmed))
    if (done) setNote('')
    else setShowNote(true)
  }

  async function cancel(): Promise<void> {
    const running = stage === 'executing' || stage === 'verifying'
    const ok = await confirm({
      title: running ? '终止这次执行？' : '取消这次需求分析？',
      content: running
        ? '正在运行的任务会被中断，已经写入的项目文件不会回滚。已产生的提案与计划版本会保留；之后可以用「继续执行」接着做。'
        : '已产生的专家提案与计划版本会保留，不会自动删除；之后可以用「继续执行」接着做。',
      okText: running ? '终止执行' : '取消分析',
      cancelText: '继续',
      tone: 'danger',
    })
    if (!ok) return
    await act(() => window.nioma.analysis.cancel(session.id))
  }

  async function pauseExecution(): Promise<void> {
    await act(() => window.nioma.analysis.pause(session.id))
  }

  async function resumeExecution(): Promise<void> {
    await act(() => window.nioma.analysis.resume(session.id))
  }

  async function acceptVerification(): Promise<void> {
    const ok = await confirm({
      title: '确认验收？',
      content: '确认后这次分析标记为已完成。验收只改变分析状态，不改动项目文件。',
      okText: '确认验收',
    })
    if (!ok) return
    await act(() => window.nioma.analysis.acceptVerification(session.id))
  }

  async function startExecution(): Promise<void> {
    if (!state?.plan) return
    const pending = state.plan.plan.tasks.filter(
      (task) => task.status === 'pending' || task.status === 'queued',
    )
    const estimate = estimateDispatch(pending, budget?.maxPerWave ?? DEFAULT_ANALYSIS_BUDGET.maxPerWave)
    const ok = await confirm({
      title: '开始按计划实施？',
      content:
        `会为 ${estimate.total} 项任务创建执行子会话（可写 ${estimate.write} 项、只读 ${estimate.readonly} 项）。` +
        `同一时间只允许一个可写任务运行，只读任务最多 ${estimate.perWave} 项并行，预计至少 ${estimate.waves} 波。` +
        (budget?.runVerification === false
          ? '独立验收已在设置里停用，执行完成后不会另派验收子会话。'
          : `执行完成后另派 1 个独立验收子会话，只跑计划申报过的命令。`) +
        `单波等待上限 ${budget?.waveTimeoutMinutes ?? DEFAULT_ANALYSIS_BUDGET.waveTimeoutMinutes} 分钟。`,
      okText: '开始实施',
      tone: 'warn',
    })
    if (!ok) return
    await act(() => window.nioma.analysis.startExecution(session.id))
  }

  async function retryTasks(): Promise<void> {
    const titles = retryableTasks.map((task) => task.title)
    const listed =
      titles.length > 5
        ? `${titles.slice(0, 5).join('、')} 等 ${titles.length} 项`
        : titles.join('、')
    // 重跑不幂等：已执行过的任务可能已经把文件改了一半。这里不替你判断工作区，
    // 而是把「重跑哪些、哪几项跑过」摆出来，把判断交给你。
    const ranBefore = retryableTasks.filter((task) => task.childSessionId).length
    const ok = await confirm({
      title: stage === 'cancelled' ? '继续执行？' : '重试这些任务？',
      content:
        stage === 'cancelled'
          ? `会恢复这些任务并继续执行：${listed}。审批时跳过的任务不会恢复。`
          : `会重新派发：${listed}。${ranBefore > 0 ? `其中 ${ranBefore} 项此前已经执行过，产物可能已部分落地；` : ''}重试可能重复修改文件，建议先取消、点开任务行核对上一次的执行结果。旧执行会话会收进「归档」。`,
      okText: stage === 'cancelled' ? '继续执行' : '重试',
      tone: 'warn',
    })
    if (!ok) return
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
                  点击任务行可以打开对应的执行子会话查看过程与产物。任务按依赖分波派发：
                  同一波内只允许一个写任务，状态在每波结束时统一更新。
                </p>
              </section>
            ) : null}

            {state.retiredExperts && state.retiredExperts.length > 0 ? (
              <section className="analysis-section">
                <h4>已失效专家（{state.retiredExperts.length}）</h4>
                <p className="muted">
                  这些专家已从配置里删除或不再是内置角色，本次分析不再使用它们；它们的旧提案仍保留在下方「已移除专家」里。
                </p>
                <ul className="analysis-list">
                  {state.retiredExperts.map((item) => (
                    <li key={item.id}>
                      {item.name}
                      <span className="muted">
                        （
                        {item.reason === 'legacy'
                          ? '旧版内置专家'
                          : item.reason === 'disabled'
                            ? '已停用'
                            : '已删除'}
                        ）
                      </span>
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => {
                    setRosterError(null)
                    setRosterDraft([...state.expertIds])
                  }}
                >
                  重新选择专家
                </button>
              </section>
            ) : null}

            <section className="analysis-section">
              <h4>专家提案（{evidence}/{state.expertIds.length}）</h4>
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
                            ? staleIds.has(id)
                              ? `沿用第 ${proposal.round + 1} 轮结论，未回应最新问题`
                              : '已完成'
                            : proposal.status === 'timeout'
                              ? '超时'
                              : '未完成'
                          : '正在评估'
                      }
                    >
                      <span className={`analysis-tab-dot${tone}`} aria-hidden="true" />
                      <span className="analysis-tab-label">{label}</span>
                      {staleIds.has(id) ? (
                        <span className="analysis-tab-stale">沿用</span>
                      ) : null}
                      {outdatedIds.has(id) ? (
                        <span className="analysis-tab-stale">配置已更新</span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
              <div role="tabpanel" className="analysis-tab-panel">
                {selectedProposal ? (
                  <>
                    <ProposalCard
                      proposal={selectedProposal}
                      stale={staleIds.has(selectedProposal.expertId)}
                      wide
                    />
                    {selectedProposal.status !== 'ok' &&
                    (stage === 'analyzing' || stage === 'failed') ? (
                      <button
                        type="button"
                        className="ghost"
                        onClick={() =>
                          void act(() =>
                            window.nioma.analysis.retryProposal(
                              session.id,
                              selectedProposal.expertId,
                            ),
                          )
                        }
                        disabled={busy}
                        title="只重派这位专家，不消耗讨论轮次"
                      >
                        重新评估这位专家
                      </button>
                    ) : null}
                  </>
                ) : (
                  <p className="muted">
                    {live
                      ? '这位专家正在评估需求，结论出来后会自动出现在这里。'
                      : '这位专家没有给出可用结论。'}
                  </p>
                )}
              </div>
            </section>

            {state.questions !== undefined ? (
              <section className="analysis-section">
                <h4>待确认问题（{state.questions.length}）</h4>
                {state.questions.length === 0 ? (
                  <p className="muted">
                    协调者认为没有需要先确认的关键问题，可以直接生成计划。
                  </p>
                ) : (
                  <>
                    <p className="muted">
                      这些答案会改变范围或验收口径。点「带入追问」把它们发出去，或直接改用下面的追问框。
                    </p>
                    <ul className="analysis-questions">
                      {state.questions.map((item) => (
                        <li key={item}>
                          <span>{item}</span>
                          <button
                            type="button"
                            className="ghost"
                            disabled={!canAsk}
                            onClick={() => setQuestion(item)}
                            title="填入追问框，确认后发送"
                          >
                            带入追问
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </section>
            ) : null}

            {retiredProposals.length > 0 ? (
              <details className="analysis-raw-details">
                <summary>已移除专家的历史提案（{retiredProposals.length}）</summary>
                <p className="muted">
                  这些专家已不在当前阵容，提案仅作追溯；重新生成计划时不会使用它们的意见。
                </p>
                {retiredProposals.map((proposal) => (
                  <ProposalCard key={proposal.expertId} proposal={proposal} wide />
                ))}
              </details>
            ) : null}

            {state.plan ? (
              <section className="analysis-section">
                {stage === 'awaiting_approval' || stage === 'approved' ? (
                  <div className="analysis-batch-bar">
                    <Checkbox
                      checked={batchMode}
                      onChange={(checked) => {
                        if (checked) setBatchMode(true)
                        else void discardBatch()
                      }}
                      disabled={busy}
                    >
                      批量编辑：改完多项后一次提交，只生成一个新版本
                    </Checkbox>
                    {batchMode ? (
                      <div className="analysis-batch-actions">
                        <span className="muted">
                          已攒 {Object.keys(batchDrafts).length} 项修改
                        </span>
                        <button
                          type="button"
                          className="ghost"
                          onClick={() => void discardBatch()}
                          disabled={busy}
                        >
                          放弃修改
                        </button>
                        <button
                          type="button"
                          className="primary"
                          onClick={() => void submitBatch()}
                          disabled={busy || Object.keys(batchDrafts).length === 0}
                        >
                          提交修改
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <PlanBody
                  version={state.plan}
                  experts={experts}
                  {...(stage === 'awaiting_approval' || stage === 'approved'
                    ? { onEditTask: startTaskEdit, draftIds: Object.keys(batchDrafts) }
                    : {})}
                />
              </section>
            ) : null}

            {state.approval ? (
              <section className="analysis-section">
                <h4>确认记录</h4>
                <p>
                  已确认 <strong>v{state.approval.version}</strong>：{state.approval.summary}
                  <br />
                  <span className="muted">
                    确认时间 {new Date(state.approval.at).toLocaleString()}。确认本身不改动文件，
                    点「开始实施」后才会按任务授权派发。
                  </span>
                </p>
              </section>
            ) : null}

            {state.verification ? (
              <section className="analysis-section">
                <h4>独立验收</h4>
                {/* 验收结果按真实退出码呈现，与执行子会话的自报结论分开：
                    「跑完了」和「验过了」是两件事，混在一起用户会基于假证据接受交付。 */}
                <p className="muted">
                  {state.verification.status === 'ok'
                    ? '计划申报的命令都已真实执行，退出码全部为 0。'
                    : state.verification.status === 'skipped'
                      ? '没有可执行的验证命令，本次未做独立验收。'
                      : '有命令未通过或未执行，请核对下面的退出码再决定是否接受验收。'}
                  {state.verification.note ? ` ${state.verification.note}` : ''}
                </p>
                {state.verification.checks.length > 0 ? (
                  <ul className="analysis-list analysis-checks">
                    {state.verification.checks.map((check) => (
                      <li key={`${check.taskId ?? 'all'}-${check.command}`}>
                        <span
                          className={`analysis-tag ${check.passed ? 'ok' : check.executed ? 'danger' : 'warn'}`}
                        >
                          {check.passed ? '通过' : check.executed ? '失败' : '未执行'}
                        </span>
                        <code>{check.command}</code>
                        {check.taskId ? <span className="muted">{check.taskId}</span> : null}
                        <span className="muted">
                          {check.executed ? `退出码 ${check.exitCode ?? '未知'}` : '未执行'}
                        </span>
                        {check.summary ? <span className="muted">{check.summary}</span> : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ) : null}

            {state.report ? (
              <section className="analysis-section">
                <h4>执行报告</h4>
                {stage === 'verifying' ? (
                  <p className="muted">
                    子会话都已报完成，但「跑完」不等于「验收通过」：请按下面的报告核对结果，确认无误后点「确认验收」。
                  </p>
                ) : null}
                {/* 报告是结构化 Markdown（标题/列表/未执行验证项），按 Markdown 渲染；
                    analysis-raw 只留给真正的模型原文。 */}
                <MarkdownPreview content={state.report} name="执行报告" />
              </section>
            ) : null}

            {state.versions.length > 1 ? (
              <section className="analysis-section">
                <h4>历史版本</h4>
                <ul className="analysis-versions">
                  {state.versions.map((version, index) => {
                    const previous = index > 0 ? state.versions[index - 1] : undefined
                    const diff = diffPlanTasks(previous?.plan, version.plan)
                    return (
                      <li key={version.version}>
                        <div className="analysis-version-row">
                          <span>
                            v{version.version} · {version.plan.tasks.length} 项任务 ·{' '}
                            {new Date(version.createdAt).toLocaleString()}
                            {state.plan?.version === version.version ? '（当前）' : ''}
                          </span>
                          {previous ? (
                            <span className="muted analysis-version-diff">
                              较 v{previous.version}：新增 {diff.added.length} · 删除{' '}
                              {diff.removed.length}
                              {diff.modified.length > 0
                                ? ` · 内容变化 ${diff.modified.length}`
                                : ''}
                            </span>
                          ) : null}
                          <button
                            type="button"
                            className="ghost"
                            onClick={() => setVersionView(version.version)}
                          >
                            查看
                          </button>
                        </div>
                        {version.note ? (
                          <span className="analysis-version-note">退回意见：{version.note}</span>
                        ) : null}
                      </li>
                    )
                  })}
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
            <button type="button" className="ghost" onClick={() => void requestChanges()} disabled={working || !note.trim()}>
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
          <div className="analysis-ask analysis-ask-stack">
            <div className="analysis-ask-target">
              <Select
                multiple
                searchable
                size="sm"
                options={(state?.expertIds ?? []).map((id) => ({
                  value: id,
                  label: proposalsById.get(id)?.expertName ?? experts[id]?.name ?? id,
                }))}
                value={askedIds}
                onChange={(next) => setAskedIds(next)}
                placeholder="问全部参与专家"
                disabled={working || rounds >= MAX_ANALYSIS_ROUNDS}
                aria-label="指定回答的专家"
              />
              <span className="muted">
                留空 = 问全部；只问部分时，其余专家标「沿用」。
              </span>
            </div>
            <div className="analysis-ask-row">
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
                onClick={() => {
                  setRosterError(null)
                  setRosterDraft([...(state?.expertIds ?? [])])
                }}
                disabled={working}
                title="调整参与评估的专家阵容"
              >
                专家（{state?.expertIds.length ?? 0}）
              </button>
              <button
                type="button"
                className="ghost analysis-send"
                onClick={() => void ask()}
                disabled={working || !question.trim() || rounds >= MAX_ANALYSIS_ROUNDS}
              >
                追问
              </button>
            </div>
          </div>
        ) : null}

        {/* 阶段提示单独一行，不混在按钮里：按钮行只放动作，扫一眼就知道能点什么。 */}
        {stage === 'executing' || stage === 'paused' || stage === 'verifying' ? (
          <p className="muted analysis-actions-hint">
            {stage === 'executing'
              ? '正在按计划派发执行任务…'
              : stage === 'paused'
                ? inFlightTasks > 0
                  ? '当前波次还在执行，结束后才能继续。'
                  : '已暂停，可以继续或取消。'
                : '任务已全部跑完，核对执行报告后确认验收。'}
          </p>
        ) : null}

        <div className="analysis-action-row">
          {/* 危险操作单独靠左，远离主按钮，避免误点。 */}
          <div className="analysis-action-group">
            {stage !== 'cancelled' && stage !== 'approved' && stage !== 'completed' ? (
              <button type="button" className="ghost danger" onClick={() => void cancel()}>
                {stage === 'executing' || stage === 'verifying' ? '终止执行' : '取消分析'}
              </button>
            ) : null}
          </div>
          <div className="analysis-action-group analysis-action-group-end">
          {stage === 'analyzing' || stage === 'failed' ? (
            <>
              <button
                type="button"
                className="ghost"
                onClick={() => void act(() => window.nioma.analysis.questions(session.id))}
                disabled={working || evidence === 0}
                title={
                  evidence === 0
                    ? '还没有可用提案'
                    : '让协调者列出会影响范围或验收的待确认问题'
                }
              >
                列出待确认问题
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => void act(() => window.nioma.analysis.draftPlan(session.id))}
                disabled={working || evidence === 0}
                title={evidence === 0 ? '还没有可用提案' : undefined}
              >
                {stage === 'failed' ? '重新生成计划' : '生成实施计划'}
              </button>
            </>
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
              <button type="button" className="ghost" onClick={() => void revokeApproval()} disabled={busy}>
                撤销确认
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

          {stage === 'executing' ? (
            <>
              <button
                type="button"
                className="ghost"
                onClick={() => void pauseExecution()}
                disabled={busy}
                title="当前波次跑完后暂停，不中断正在跑的子会话"
              >
                暂停
              </button>
            </>
          ) : null}

          {stage === 'paused' ? (
            <>
              <button
                type="button"
                className="ghost"
                onClick={() => void exportPlan()}
              >
                导出计划
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => void resumeExecution()}
                disabled={busy || inFlightTasks > 0}
                title={
                  inFlightTasks > 0 ? '等当前波次结束后再继续' : '接着派发剩余待执行任务'
                }
              >
                继续执行
              </button>
            </>
          ) : null}

          {stage === 'verifying' ? (
            <>
              <button type="button" className="ghost" onClick={() => void exportPlan()}>
                导出计划
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => void acceptVerification()}
                disabled={busy}
                title="确认执行结果，把这次分析标记为已完成"
              >
                确认验收
              </button>
            </>
          ) : null}

          {stage === 'failed' || stage === 'completed' || stage === 'cancelled' ? (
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

          {retryable > 0 && (stage === 'failed' || stage === 'completed' || stage === 'cancelled') ? (
            <button
              type="button"
              className="ghost"
              onClick={() => void retryTasks()}
              disabled={busy}
              title={
                stage === 'cancelled'
                  ? '恢复因取消而停下的任务并继续执行；审批时跳过的任务不会恢复'
                  : '重试失败或阻塞的任务；不会自动重试'
              }
            >
            {stage === 'cancelled' ? `继续执行（${retryable}）` : `重试失败任务（${retryable}）`}
            </button>
          ) : null}
          </div>
        </div>
      </footer>

      <Modal
        open={taskEdit !== null}
        onClose={() => setTaskEdit(null)}
        title={taskEdit ? `编辑任务 ${taskEdit.taskId}` : '编辑任务'}
        description={
          batchMode
            ? '批量编辑中：保存只攒下草稿，点「提交修改」时整组生成一个新版本，审批只失效一次。'
            : '只改这一项。保存后生成新的计划版本，原确认记录失效，需要重新确认。'
        }
        size="lg"
        footer={
          <>
            <button
              type="button"
              className="ui-button ui-button-ghost"
              onClick={() => setTaskEdit(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="ui-button ui-button-primary"
              disabled={busy || !taskEdit?.draft.title.trim() || !taskEdit?.draft.objective.trim()}
              onClick={() => void saveTaskEdit()}
            >
              {batchMode ? '存入草稿' : '保存'}
            </button>
          </>
        }
      >
        {taskEdit ? (
          <div className="analysis-task-form">
            <label className="analysis-field">
              <span className="analysis-field-label">标题</span>
              <Input
                value={taskEdit.draft.title}
                onChange={(value) =>
                  setTaskEdit({ ...taskEdit, draft: { ...taskEdit.draft, title: value } })
                }
                disabled={busy}
              />
            </label>
            <label className="analysis-field">
              <span className="analysis-field-label">目标</span>
              <Textarea
                value={taskEdit.draft.objective}
                onChange={(value) =>
                  setTaskEdit({ ...taskEdit, draft: { ...taskEdit.draft, objective: value } })
                }
                rows={3}
                disabled={busy}
              />
            </label>
            <label className="analysis-field">
              <span className="analysis-field-label">负责人</span>
              {/* 选 id 而不是名字：名字是展示用的，改一个字就绑定不上；
                  id 是封闭枚举，宿主按它找角色指令，选错当场就能被拦下。 */}
              <Select
                options={Object.values(experts).map((expert) => ({
                  value: expert.id,
                  label: expert.name,
                }))}
                value={taskEdit.draft.ownerExpertId}
                onChange={(value) =>
                  setTaskEdit({
                    ...taskEdit,
                    draft: {
                      ...taskEdit.draft,
                      ownerExpertId: value,
                      ownerAgentId: experts[value]?.name ?? '',
                    },
                  })
                }
                placeholder="未指定"
                clearable
                disabled={busy}
                aria-label="负责人"
              />
            </label>
            <label className="analysis-field">
              <span className="analysis-field-label">授权</span>
              <Select
                options={[
                  { value: 'readonly', label: '只读：不改项目文件' },
                  { value: 'project', label: '可写项目：允许改文件' },
                ]}
                value={taskEdit.draft.writeScope}
                onChange={(value) =>
                  setTaskEdit({
                    ...taskEdit,
                    draft: {
                      ...taskEdit.draft,
                      writeScope: value === 'project' ? 'project' : 'readonly',
                    },
                  })
                }
                aria-label="授权"
                disabled={busy}
              />
            </label>
            <div className="analysis-field">
              <span className="analysis-field-label">可用工具</span>
              <CheckboxGroup
                options={EXECUTION_TOOLS.map((tool) => ({ value: tool, label: tool }))}
                value={taskEdit.draft.allowedTools}
                onChange={(allowedTools) =>
                  setTaskEdit({ ...taskEdit, draft: { ...taskEdit.draft, allowedTools } })
                }
                direction="horizontal"
                disabled={busy}
                aria-label="可用工具"
              />
              <span className="analysis-field-hint muted">
                写任务需要 write / edit / bash 才有能力改文件；留空表示按运行时默认集合。
              </span>
            </div>
            <div className="analysis-field">
              <span className="analysis-field-label">验收条件</span>
              <StringList
                value={taskEdit.draft.acceptanceCriteria}
                onChange={(acceptanceCriteria) =>
                  setTaskEdit({ ...taskEdit, draft: { ...taskEdit.draft, acceptanceCriteria } })
                }
                placeholder="怎么算通过"
                addLabel="添加一条"
                disabled={busy}
              />
            </div>
            <div className="analysis-field">
              <span className="analysis-field-label">预期产物</span>
              <StringList
                value={taskEdit.draft.expectedOutputs}
                onChange={(expectedOutputs) =>
                  setTaskEdit({ ...taskEdit, draft: { ...taskEdit.draft, expectedOutputs } })
                }
                placeholder="这项任务要交付什么"
                addLabel="添加一条"
                disabled={busy}
              />
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={approveDraft !== null}
        onClose={() => setApproveDraft(null)}
        title={state?.plan ? `确认实施计划 v${state.plan.version}` : '确认实施计划'}
        description="勾选要执行的任务；取消勾选的任务会被标记为跳过，不参与派发。确认本身不改动项目文件，下一步点「开始实施」才会派发执行。"
        size="lg"
        footer={
          <>
            <button
              type="button"
              className="ui-button ui-button-ghost"
              onClick={() => setApproveDraft(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="ui-button ui-button-primary"
              disabled={busy || approveDraft === null || approveDraft.length === 0}
              onClick={() => void confirmApprove()}
            >
              确认计划
            </button>
          </>
        }
      >
        {state?.plan ? (
          <div className="analysis-approve">
            {state.plan.plan.tasks
              .filter((task) => task.status === 'pending')
              .map((task) => (
                <Checkbox
                  key={task.id}
                  checked={approveDraft?.includes(task.id) ?? false}
                  onChange={(next) =>
                    setApproveDraft((prev) => {
                      const base = (prev ?? []).filter((id) => id !== task.id)
                      return next ? [...base, task.id] : base
                    })
                  }
                  description={`${task.writeScope === 'project' ? '可写项目' : '只读'} · ${task.objective}`}
                >
                  {task.id} {task.title}
                </Checkbox>
              ))}
            <p className="muted">
              {state.plan.plan.tasks.filter((task) => task.status === 'pending').length -
                (approveDraft?.length ?? 0) >
              0
                ? `将跳过 ${
                    state.plan.plan.tasks.filter((task) => task.status === 'pending').length -
                    (approveDraft?.length ?? 0)
                  } 项任务。跳过被依赖的任务会连带阻塞后续任务。`
                : '将执行全部待执行任务。'}
            </p>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={versionView !== null}
        onClose={() => setVersionView(null)}
        title={viewedVersion ? `实施计划 v${viewedVersion.version}` : '实施计划'}
        description={
          viewedVersion
            ? state?.plan?.version === viewedVersion.version
              ? '当前草案；历史版本只读，用于对比改了什么。'
              : '历史版本，只读。任务按标题对比，改名会显示为一条新增与一条删除。'
            : undefined
        }
        size="lg"
        footer={
          <button
            type="button"
            className="ui-button ui-button-ghost"
            onClick={() => setVersionView(null)}
          >
            关闭
          </button>
        }
      >
        {viewedVersion ? (
          <div className="analysis-version-view">
            {viewedDiff ? (
              <section className="analysis-section">
                <h4>与上一版的差异</h4>
                <ul className="analysis-list">
                  <li>保留 {viewedDiff.kept} 项</li>
                  {viewedDiff.added.map((title) => (
                    <li key={`add-${title}`}>新增：{title}</li>
                  ))}
                  {viewedDiff.removed.map((title) => (
                    <li key={`remove-${title}`}>删除：{title}</li>
                  ))}
                  {viewedDiff.modified.map((item) => (
                    <li key={`mod-${item.title}`}>
                      变更：{item.title}（{item.fields.join('、')}）
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <PlanBody version={viewedVersion} experts={experts} />
          </div>
        ) : null}
      </Modal>

      <Modal
        open={rosterDraft !== null}
        onClose={() => setRosterDraft(null)}
        title="调整参与专家"
        description="改动只影响之后的讨论与计划生成；已有提案会保留，分析阶段始终只读。保存时按当前设置刷新这些专家的快照。"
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
            {rosterError ? <p className="analysis-error">{rosterError}</p> : null}
            {(() => {
              const known = Object.keys(experts)
              if (known.length === 0) return null
              const missing = rosterDraft.filter((id) => !known.includes(id))
              return missing.length > 0 ? (
                <p className="muted">
                  阵容里有 {missing.length} 位专家已不在列表里（被删除或停用），保存时会自动移除。
                </p>
              ) : null
            })()}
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
