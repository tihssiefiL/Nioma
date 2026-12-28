import {
  EXPERT_READONLY_TOOLS,
  MAX_ANALYSIS_ROUNDS,
  MAX_EXPERTS_PER_ANALYSIS,
  ANALYSIS_QUESTION_LIMIT,
  ANALYSIS_REQUIREMENT_LIMIT,
  DEFAULT_ANALYSIS_BUDGET,
  TASK_CANCELLED_BY_ANALYSIS,
  TASK_SKIPPED_ON_APPROVAL,
  pickChannelModel,
  resolveTaskOwnerId,
  sanitizeAnalysisBudget,
  type AnalysisApproval,
  type AnalysisAskInput,
  type AnalysisBudget,
  type AnalysisChangedPush,
  type AnalysisCreateInput,
  type AnalysisCreateResult,
  type AnalysisProposal,
  type AnalysisTaskBatchEditInput,
  type AnalysisTaskEditInput,
  type AnalysisTaskPatch,
  type AnalysisStage,
  type AnalysisState,
  type AnalysisVerification,
  type ChildRunPolicy,
  type ExpertBrief,
  type RetiredExpert,
  type DelegationOutcome,
  type DelegationTask,
  type ExpertProfile,
  type ImplementationTask,
  type PlanVersion,
  type ProposalEvidence,
} from '@nioma/protocol'
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { AnalysisStore } from './analysis-store'
import type { ChannelService } from './channel-service'
import { LEGACY_TEMPLATE_IDS, type ExpertStore } from './expert-store'
import type { ProjectSessionStore } from './project-session-store'
import { isInsideBase, toReal } from './workspace'
import {
  buildContinuationTask,
  buildExecutionTask,
  buildPlanTask,
  buildProposalTask,
  buildQuestionsTask,
  buildVerificationTask,
  collectVerificationCommands,
  findDependencyCycle,
  parsePlan,
  parseProposal,
  parseQuestions,
  parseVerification,
  planSummary,
  renderExecutionReport,
  toPlanVersion,
  type PlanExpertRef,
} from './analysis-text'

/**
 * 派发能力的最小接口。`DelegationService` 结构上满足它，测试则替换成假实现——
 * 让服务依赖一个窄接口，而不是整个委派实现。
 */
export interface AnalysisDispatcher {
  delegateWith(input: {
    sessionId: string
    runId: string
    items: DelegationTask[]
    timeoutMs?: number
    policy: ChildRunPolicy | ChildRunPolicy[]
    /** 单个子会话落定时回调（下标与 `items` 对齐），用于逐位落库。 */
    onSettled?: (index: number, outcome: DelegationOutcome) => void
  }): Promise<DelegationOutcome[]>
  cancelForRun(runId: string): Promise<void>
}

export interface AnalysisServiceDeps {
  store: ProjectSessionStore
  analysis: AnalysisStore
  experts: ExpertStore
  delegation: AnalysisDispatcher
  channels: ChannelService
  /** 阶段变化时通知渲染层重拉状态；渲染层不拼装增量。 */
  onChanged?: (push: AnalysisChangedPush) => void
  now?: () => number
  /**
   * 宿主强制的执行预算。
   *
   * 用 getter 而不是快照：用户在设置页改完上限，下一次派发就该按新值走，
   * 不必重启应用。缺省时用协议默认值，测试可以不注入。
   */
  budget?: () => AnalysisBudget
}

/** 专家提案可用的工具（分析阶段一律只读）。 */
const ANALYSIS_TOOL_ALLOW: string[] = [...EXPERT_READONLY_TOOLS]

/** 协调者只做汇总，不需要任何写能力；读工具留给它核对项目事实。 */
const COORDINATOR_ROLE = [
  '你是这次需求分析的协调者，负责把专家提案汇总成一份可审阅的实施计划。',
  '你只做计划，不修改任何文件，也不派发子会话。',
  '任务必须能被单独验收；无法判断的事情写进 assumptions 或 risks。',
  '不要声称任何测试已经通过：分析阶段没有执行过命令。',
].join('\n')

/**
 * 提问场景的协调者角色。
 *
 * 不能复用 {@link COORDINATOR_ROLE}：那份角色说明写的是「负责汇总计划」，
 * 与提问任务要求模型「只提问、不生成计划」直接相反。职责跟着角色走时，
 * 模型会输出计划 JSON，而问题解析器只认 `questions` 数组，一点就报错。
 */
const COORDINATOR_QUESTIONS_ROLE = [
  '你是这次需求分析的协调者，负责向用户澄清会影响实施的关键未知项。',
  '你只提问题：不生成计划，不修改任何文件，也不派发子会话。',
  '只问答案会改变范围、架构、权限或验收标准的问题；能从需求与提案推断的不要问。',
].join('\n')

/**
 * 独立验收子会话的角色。
 *
 * 与协调者、执行者都分开：它的职责只有「照单跑命令、如实报退出码」。写成
 * 「你是验收专家，请判断是否通过」会诱导它给结论而不是给证据，而结论正是
 * 这里最不需要的东西。
 */
const VERIFICATION_ROLE = [
  '你是独立的验收执行者，只负责真实执行给定的命令并报告退出码。',
  '你不评判方案好坏，不修改文件，不派发子会话，也不跑清单以外的命令。',
  '命令失败就如实报告失败：把红的说成绿的会让用户基于假证据接受交付。',
].join('\n')

/** 分析阶段的会话标题预算，与自动标题一致。 */
const TITLE_CHAR_LIMIT = 30

/** 阶段被拒绝时告诉用户此刻能做什么：只说「不能」让人无处下手。 */
const STAGE_ACTION_HINT: Partial<Record<AnalysisStage, string>> = {
  analyzing: '继续追问，或生成实施计划',
  planning: '等汇总完成',
  awaiting_approval: '确认计划或要求修改',
  approved: '开始实施或撤销确认',
  executing: '暂停或终止执行',
  paused: '继续执行或终止',
  verifying: '确认验收，或带着报告追问',
  completed: '继续下一期，或追问',
  cancelled: '继续执行已停止的任务',
  failed: '重试任务，或重新生成计划',
}

/**
 * 需求分析流程的主进程状态机。
 *
 * 职责边界（设计文档 3.2 / 6.2）：
 * - **模型管语言**：措辞、汇总、计划正文都由子会话产出。
 * - **主进程管状态**：阶段转换、版本号、审批绑定、派发与上限。审批入口只存在于
 *   IPC，模型即使被提示词说服，也调不到它。
 *
 * 派发复用 `DelegationService.delegateWith`：专家与协调者都是真实子会话，可以点开
 * 看完整过程。这里用它的「派发→等待→决策」语义，因为分析与讨论天然是这个形状，
 * 与执行阶段需要的 DAG 异步调度不是一回事。
 */
export class AnalysisService {
  /** 每个会话串行执行：并行的两次「生成计划」会各写一版，版本号必然撞车。 */
  private readonly chains = new Map<string, Promise<unknown>>()
  /** 当前派发批次，取消时按它传播到子会话。 */
  private readonly activeRuns = new Map<string, string>()
  private seq = 0

  constructor(private readonly deps: AnalysisServiceDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /**
   * 当前生效的预算。
   *
   * 每次都重新读并清洗：设置文件可能被手改坏，越界值不能变成「无限并发」。
   */
  private budget(): AnalysisBudget {
    return sanitizeAnalysisBudget(this.deps.budget?.() ?? DEFAULT_ANALYSIS_BUDGET)
  }

  private maxExperts(): number {
    return Math.min(this.budget().maxExperts, MAX_EXPERTS_PER_ANALYSIS)
  }

  private maxRounds(): number {
    return Math.min(this.budget().maxRounds, MAX_ANALYSIS_ROUNDS)
  }

  /**
   * 等待该会话当前排队的操作结束。
   *
   * 派发是后台跑的（一轮评估要几次模型调用，IPC 不能一直挂着），所以调用方
   * 需要一个确定的「本轮结束」信号：测试靠它断言结果，退出前靠它排空。
   */
  async whenIdle(sessionId: string): Promise<void> {
    await this.chains.get(sessionId)
  }

  /**
   * 这次需求分析是否有排队或进行中的后台任务。
   *
   * 与 `whenIdle` 同一个信号（串行链），只是给的是一次性判断：删除会话时
   * 用它挡住「记录已经删了、评估/派发还在跑」的中间态。
   */
  isRunning(sessionId: string): boolean {
    return this.chains.has(sessionId)
  }

  getState(sessionId: string): AnalysisState {
    const state = this.deps.analysis.get(sessionId)
    if (!state) throw new Error('这次需求分析不存在，可能已被删除')
    // 历史会话可能引用已被删除的专家，或迁移前的内置 id：读的时候顺手修一次，
    // 写完不再推送（调用方拿到的已经是修好的状态），下次读到就是干净的。
    return this.repairExpertRefs(state)
  }

  /**
   * 创建一次需求分析。
   *
   * 立即返回初始状态，专家评估在后台跑：一轮评估是几次模型调用，让 IPC 一直挂着
   * 会让界面误以为卡死，也会挡住用户点「取消」。
   */
  create(input: AnalysisCreateInput): AnalysisCreateResult {
    const requirement = (input.requirement ?? '').trim()
    if (!requirement) throw new Error('需求不能为空')
    if (requirement.length > ANALYSIS_REQUIREMENT_LIMIT) {
      throw new Error(`需求太长，最多 ${ANALYSIS_REQUIREMENT_LIMIT} 字`)
    }

    const project = this.deps.store.getProject(input.projectId)
    if (!project) throw new Error('项目不存在，请先导入项目')

    const experts = this.resolveExperts(input.expertIds)
    const channels = this.deps.channels.list()
    const channel = input.channelId
      ? channels.find((item) => item.id === input.channelId)
      : undefined
    const target = channel ?? channels[0]
    if (!target) throw new Error('还没有可用的模型渠道，请先在设置里添加')

    const session = this.deps.store.createSession({
      projectId: project.id,
      mode: 'agent',
      title: input.title?.trim() || truncate(requirement.replace(/\s+/g, ' '), TITLE_CHAR_LIMIT),
      channelId: target.id,
      modelId: pickChannelModel(target.models, input.modelId),
      flow: 'analysis',
    })

    const now = this.now()
    const state: AnalysisState = {
      sessionId: session.id,
      stage: 'analyzing',
      requirement,
      expertIds: experts.map((expert) => expert.id),
      // 快照锁定当时的角色定义：专家之后被改名或删除，这次分析仍按原样运行。
      expertsSnapshot: experts.map((expert) => this.toBrief(expert)),
      proposals: [],
      versions: [],
      rounds: 0,
      createdAt: now,
      updatedAt: now,
    }
    this.save(state)
    this.run(session.id, () => this.collectProposals(session.id, experts, requirement))
    return { sessionId: session.id, state }
  }

  /**
   * 用户追问，或要求专家就某个问题讨论。
   *
   * 允许在计划待确认时提问：那时当前草案会失效（版本号已用掉的不回退），
   * 因为基于新信息的计划必须重新生成，不能让旧审批悄悄作废。
   */
  ask(input: AnalysisAskInput): Promise<AnalysisState> {
    // 也允许从 failed 重来：一次渠道抖动不该让整次分析只能放弃。
    // completed 也允许：执行完成后带着结果继续讨论（如验收中发现问题），
    // 新信息进来同样意味着旧计划失效，回 analyzing 重新评估。
    // verifying 同理：验收发现问题时，带着执行报告重新讨论。
    const state = this.requireStage(input.sessionId, [
      'analyzing',
      'awaiting_approval',
      'failed',
      'completed',
      'verifying',
    ])
    const question = (input.question ?? '').trim()
    if (!question) throw new Error('追问内容不能为空')
    if (question.length > ANALYSIS_QUESTION_LIMIT) {
      throw new Error(`追问太长，最多 ${ANALYSIS_QUESTION_LIMIT} 字`)
    }
    if (state.rounds >= this.maxRounds()) {
      throw new Error(`讨论已用完 ${this.maxRounds()} 轮，请直接生成计划或结束本次分析`)
    }

    // 阵容调整：追加的专家并入并参与本轮；移除的从阵容里去掉（已有提案保留）。
    // 输入里同一专家既加又删时按删除处理，避免一次点击产生矛盾指令。
    const removed = new Set(input.removeExpertIds ?? [])
    const added = (input.addExpertIds ?? []).filter((id) => !removed.has(id))
    const roster = state.expertIds.filter((id) => !removed.has(id))
    for (const id of added) {
      if (!roster.includes(id)) roster.push(id)
    }

    // 旧会话可能引用已删除的专家：按快照/当前配置解析，找不到的剔除，而不是让
    // 整次追问因为一条陈旧引用失败。
    const available = new Map<string, ExpertBrief>()
    for (const brief of this.expertsFor(state)) available.set(brief.id, brief)
    for (const id of added) {
      const expert = this.deps.experts.get(id)
      if (expert && expert.enabled) available.set(id, this.toBrief(expert))
    }
    const rosterBriefs = roster
      .map((id) => available.get(id))
      .filter((item): item is ExpertBrief => Boolean(item))
    if (rosterBriefs.length === 0) throw new Error('至少选择一位专家')

    // 追问只能定向到阵容内的专家：指向已被移除的人会让「谁参与了这一轮」和
    // 阵容记录对不上，而计划只认阵容内的意见，那份提案等于白生成。
    const wanted = input.expertIds?.length ? new Set(input.expertIds) : null
    const askedBriefs = wanted
      ? rosterBriefs.filter((expert) => wanted.has(expert.id))
      : rosterBriefs
    // 定向的专家一个都不在阵容里：报错，而不是静默改成问全员——
    // 用户只想问一位，实际派发全部会让成本直接乘专家数。
    if (wanted && askedBriefs.length === 0) {
      throw new Error('所选专家已不在本次分析阵容中，请重新选择')
    }

    const next: AnalysisState = {
      ...state,
      expertIds: rosterBriefs.map((expert) => expert.id),
      // 阵容确定后同步快照：新加入的专家按当前配置锁定。
      expertsSnapshot: rosterBriefs.map((expert) => expert),
      stage: 'analyzing',
      // 草案失效：新信息进来后，旧计划不再是「用户确认的那一版」的基础。
      plan: undefined,
      rounds: state.rounds + 1,
      // 上一轮的失败原因也失效：新信息进来后该按本轮结果重新判断。
      error: undefined,
      updatedAt: this.now(),
    }
    // 问题清单同样基于旧信息，用户已经补充过后不该继续显示。
    delete next.questions
    this.save(next)

    return this.enqueue(input.sessionId, async () => {
      await this.collectProposals(input.sessionId, askedBriefs, state.requirement, question)
      return this.getState(input.sessionId)
    })
  }

  /**
   * 让协调者列出待确认问题（用户手动触发）。
   *
   * 只产出问题，不改阶段、不生成计划：用户回答后仍走 `ask()`。失败时抛错给
   * 调用方，而不是把整个分析推进 `failed`——问不出问题不等于需求分析失败。
   */
  askQuestions(sessionId: string): Promise<AnalysisState> {
    this.requireStage(sessionId, ['analyzing', 'awaiting_approval', 'failed'])
    return this.enqueue(sessionId, () => this.collectQuestions(sessionId))
  }

  /**
   * 重派一位失败/超时的专家。
   *
   * 不消耗讨论轮次：轮次是为了防讨论发散，不该为渠道抖动买单。只在评估阶段
   * 开放（analyzing / failed）：审批阶段重新评专家会让当前计划的基础变化，
   * 那时应该走追问，让旧草案按既定语义失效。
   */
  retryProposal(sessionId: string, expertId: string): Promise<AnalysisState> {
    const state = this.requireStage(sessionId, ['analyzing', 'failed'])
    if (!state.expertIds.includes(expertId)) throw new Error('这位专家不在当前阵容里')
    const existing = state.proposals.find((proposal) => proposal.expertId === expertId)
    if (existing && existing.status === 'ok') throw new Error('这位专家已有可用结论，无需重试')
    // 快照优先：即使专家之后被删除或停用，旧会话仍能重派这一位。
    const expert = this.expertsFor(state).find((item) => item.id === expertId)
    if (!expert) throw new Error('这位专家已不在当前阵容里')

    return this.enqueue(sessionId, async () => {
      await this.collectProposals(sessionId, [expert], state.requirement)
      return this.getState(sessionId)
    })
  }

  /**
   * 派发一次「列出待确认问题」。
   *
   * 手动入口通过 `enqueue` 调到这里；首次评估结束后的自动调用也直接调它——
   * 那时已经在本会话的操作链里，再次 enqueue 会等自己，直接死锁。
   */
  private async collectQuestions(sessionId: string): Promise<AnalysisState> {
    const state = this.getState(sessionId)
    if (state.stage === 'cancelled') return state
    const roster = new Set(state.expertIds)
    const usable = state.proposals.filter(
      (proposal) => proposal.status === 'ok' && roster.has(proposal.expertId),
    )
    if (usable.length === 0) {
      throw new Error('还没有可用的专家提案，先让专家评估需求')
    }

    const runId = this.beginRun(sessionId)
    try {
      const outcomes = await this.deps.delegation.delegateWith({
        sessionId,
        runId,
        items: [buildQuestionsTask(state.requirement, usable)],
        policy: { writeScope: 'readonly', rolePrompt: COORDINATOR_QUESTIONS_ROLE },
      })
      const outcome = outcomes[0]
      if (!outcome || outcome.status !== 'done') {
        throw new Error(outcome?.diagnostic || '协调者没有给出待确认问题')
      }
      const questions = parseQuestions(outcome.output)
      const current = this.getState(sessionId)
      // 空数组也要存：它表示「列过了，没有关键未知」，与「还没列过」是两件事。
      return this.save({ ...current, questions })
    } finally {
      this.activeRuns.delete(sessionId)
    }
  }

  /** 协调者生成计划草案；每次生成都是新版本。 */
  draftPlan(sessionId: string, note?: string): Promise<AnalysisState> {
    const state = this.requireStage(sessionId, ['analyzing', 'awaiting_approval', 'failed'])
    // 已从阵容移除的专家意见不参与计划：界面看不到它，计划里也不该用到它。
    const roster = new Set(state.expertIds)
    const usable = state.proposals.filter(
      (proposal) => proposal.status === 'ok' && roster.has(proposal.expertId),
    )
    if (usable.length === 0) {
      throw new Error('还没有可用的专家提案，先让专家评估需求')
    }
    // 同步落 planning：否则排队期间阶段仍是 awaiting_approval，用户还能发起追问，
    // 生成出一版基于旧信息、随即被作废的计划。
    this.save({ ...state, stage: 'planning', error: undefined })
    return this.enqueue(sessionId, () => this.writePlan(sessionId, note))
  }

  /** 用户要求修改：退回并生成新版本，旧版本保留在历史里。 */
  requestChanges(sessionId: string, note: string): Promise<AnalysisState> {
    const state = this.requireStage(sessionId, ['awaiting_approval'])
    const trimmed = (note ?? '').trim()
    this.save({ ...state, stage: 'planning', updatedAt: this.now() })
    return this.enqueue(sessionId, () => this.writePlan(sessionId, trimmed || undefined))
  }

  /**
   * 调整参与阵容：只改 `expertIds`，不触发评估。
   *
   * 与 `ask` 里顺手带阵容调整不同：用户可能只是想换个人选，没有新问题要问。
   * 已经产生的提案保留，新阵容在下一次追问或重新生成计划时生效。
   */
  setExperts(sessionId: string, expertIds: string[]): AnalysisState {
    const state = this.getState(sessionId)
    if (state.stage === 'planning' || state.stage === 'executing' || state.stage === 'verifying') {
      throw new Error(`当前阶段（${state.stage}）不能调整专家，等这一轮结束再试`)
    }
    const live = new Map(this.deps.experts.list().map((expert) => [expert.id, expert]))
    // 容忍失效引用：界面可能带着已删除专家的 id 进来，剔除而不是整体报错。
    const unique = [...new Set(expertIds)].filter((id) => live.has(id))
    if (unique.length === 0) throw new Error('至少保留一位专家')
    if (unique.length > this.maxExperts()) {
      throw new Error(`一次最多选择 ${this.maxExperts()} 位专家`)
    }
    // 用户手动确认阵容 = 认可当前配置：快照一并刷新，失效记录随之清掉。
    return this.save({
      ...state,
      expertIds: unique,
      expertsSnapshot: unique.map((id) => this.toBrief(live.get(id)!)),
      retiredExperts: (state.retiredExperts ?? []).filter((item) => !unique.includes(item.id)),
    })
  }

  /**
   * 续期：一期执行完成后，基于当前计划追加下一期任务。
   *
   * 与 `ask`（重新讨论）不同：方案与一期成果是既定输入，协调者只补新增任务；
   * 新版本计划里旧任务原样保留（状态不动），调度器天然只派发 pending 的任务，
   * 所以确认后 `startExecution` 会接着跑二期而不是重做一期。
   */
  continuePlan(sessionId: string, note?: string): Promise<AnalysisState> {
    const state = this.requireStage(sessionId, ['completed', 'failed'])
    if (!state.plan) throw new Error('没有可续期的计划')

    const previousVersion = state.plan.version
    // 续期失败要回到进入前的阶段：硬编码 completed 会让一次失败的续期看起来像
    // 「已完成」，导出与历史记录都会误导。
    const entryStage = state.stage
    this.save({ ...state, stage: 'planning', error: undefined })

    return this.enqueue(sessionId, async () => {
      const current = this.getState(sessionId)
      if (current.stage !== 'planning') return current
      const runId = this.beginRun(sessionId)

      // current.plan 在方法入口已校验存在；闭包里的窄化对 async 回调失效，显式取。
      const previousPlan = state.plan
      if (!previousPlan) throw new Error('没有可续期的计划')
      const roster = this.planExperts(current)
      const task = buildContinuationTask(
        current.requirement,
        {
          version: previousVersion,
          plan: previousPlan.plan,
          ...(note ? { note } : {}),
        },
        previousPlan.plan.tasks.length,
        roster,
      )

      let outcome: DelegationOutcome | undefined
      try {
        const outcomes = await this.deps.delegation.delegateWith({
          sessionId,
          runId,
          items: [task],
          policy: { writeScope: 'readonly', rolePrompt: COORDINATOR_ROLE },
        })
        outcome = outcomes[0]
      } catch (error) {
        this.activeRuns.delete(sessionId)
        this.save({
          ...this.getState(sessionId),
          stage: entryStage,
          error: error instanceof Error ? error.message : String(error),
        })
        return this.getState(sessionId)
      }
      this.activeRuns.delete(sessionId)

      const latest = this.getState(sessionId)
      if (latest.stage !== 'planning') return latest

      if (!outcome || outcome.status !== 'done') {
        this.save({
          ...latest,
          stage: entryStage,
          error: outcome?.diagnostic || '协调者没有给出续期计划',
        })
        return this.getState(sessionId)
      }

      // 解析出的是「只含新增任务」的增量计划；合并时旧任务按原状态保留。
      // 新任务接在一期编号之后编号（idOffset），并允许依赖引用一期已完成的任务
      // （externalIds），否则跨期依赖会被当成悬空删掉。
      try {
        const previous = previousPlan.plan
        const offset = previous.tasks.length
        const incoming = parsePlan(outcome.output, 1, this.now(), {
          idOffset: offset,
          externalIds: previous.tasks.map((item) => item.id),
          experts: roster,
        })
        const merged = [...previous.tasks.map((item) => ({ ...item })), ...incoming.tasks]
        // 一期任务自身的依赖已在旧计划里校验过，这里只重校新增任务引用是否悬空。
        const ids = new Set(merged.map((item) => item.id))
        for (const item of merged) {
          item.dependencies = item.dependencies.filter(
            (dep) => ids.has(dep) && dep !== item.id,
          )
        }

        const version = (current.versions[current.versions.length - 1]?.version ?? 0) + 1
        const planVersion: PlanVersion = {
          version,
          createdAt: this.now(),
          plan: { ...incoming, tasks: merged },
          rounds: current.rounds,
        }
        this.save({
          ...latest,
          stage: 'awaiting_approval',
          plan: planVersion,
          versions: [...current.versions, planVersion],
          approval: undefined,
          error: undefined,
        })
      } catch (error) {
        // 解析失败落到 failed：让用户带着原文重试，而不是静默回到 completed。
        this.save({
          ...this.getState(sessionId),
          stage: 'failed',
          error: `续期计划解析失败：${error instanceof Error ? error.message : String(error)}\n\n${outcome.output}`,
        })
      }
      return this.getState(sessionId)
    })
  }

  /**
   * 手动编辑一个计划任务。
   *
   * 为什么不是「就地改」：计划是审批对象，任何字段变化都必须对应一个新版本，
   * 否则用户确认过的那份内容会被悄悄替换。所以这里克隆任务、递增版本、清空
   * 审批记录，并把阶段退回 `awaiting_approval`，让用户重新确认。
   *
   * 只允许改尚未派发的任务：已经跑过或正在跑的任务属于执行记录，改它会让报告
   * 与事实不符。执行中不允许编辑，先终止或等这一轮结束。
   */
  editTask(input: AnalysisTaskEditInput): AnalysisState {
    const state = this.requireStage(input.sessionId, ['awaiting_approval', 'approved'])
    return this.applyTaskEdits(state, [{ taskId: input.taskId, patch: input.patch ?? {} }])
  }

  /**
   * 一次提交多项任务修改，只产生一个新版本。
   *
   * 逐项调用 `editTask` 会让「改 5 个任务」变成 5 个版本、5 次审批失效，历史里
   * 全是没人看过的中间态。这里整批校验、整批应用：任一项非法就整批拒绝，不留
   * 半改状态——用户看到的要么是改完的一份计划，要么是原样加一条错误说明。
   */
  editTasks(input: AnalysisTaskBatchEditInput): AnalysisState {
    const state = this.requireStage(input.sessionId, ['awaiting_approval', 'approved'])
    const edits = input.edits ?? []
    if (edits.length === 0) throw new Error('没有要提交的修改')
    const seen = new Set<string>()
    for (const edit of edits) {
      if (seen.has(edit.taskId)) throw new Error(`同一个任务提交了多次修改：${edit.taskId}`)
      seen.add(edit.taskId)
    }
    return this.applyTaskEdits(state, edits)
  }

  /** 单条与批量编辑共用的落库逻辑：校验 → 应用 → 一个新版本 → 审批失效。 */
  private applyTaskEdits(
    state: AnalysisState,
    edits: Array<{ taskId: string; patch: AnalysisTaskPatch }>,
  ): AnalysisState {
    const current = state.plan
    if (!current) throw new Error('还没有可编辑的计划')

    const experts = this.expertsFor(state)
    const byId = new Map<string, AnalysisTaskPatch>()
    for (const edit of edits) {
      const target = current.plan.tasks.find((task) => task.id === edit.taskId)
      if (!target) throw new Error(`任务 ${edit.taskId} 不存在，可能计划已更新`)
      if (target.status !== 'pending') {
        throw new Error(`任务 ${edit.taskId} 已经派发过，不能再编辑；需要调整请生成新版本计划`)
      }
      byId.set(edit.taskId, edit.patch ?? {})
    }

    const ids = new Set(current.plan.tasks.map((task) => task.id))
    const now = this.now()
    const nextTasks = current.plan.tasks.map((task) => {
      const patch = byId.get(task.id)
      return patch ? applyTaskPatch(task, patch, ids, experts, now) : task
    })

    // 手动改依赖也能编出环：成环的任务永远等不到，在这里就拦下。
    const cycle = findDependencyCycle(nextTasks)
    if (cycle) throw new Error(`任务依赖成环：${cycle.join(' → ')}，请调整依赖`)

    const version = (state.versions[state.versions.length - 1]?.version ?? current.version) + 1
    const planVersion: PlanVersion = {
      version,
      createdAt: now,
      plan: { ...current.plan, tasks: nextTasks },
      rounds: current.rounds,
      note:
        edits.length === 1
          ? `手动编辑 ${edits[0]?.taskId} ${nextTasks.find((task) => task.id === edits[0]?.taskId)?.title ?? ''}`.trim()
          : `批量编辑 ${edits.length} 项任务（${edits.map((edit) => edit.taskId).join('、')}）`,
    }

    return this.save({
      ...state,
      stage: 'awaiting_approval',
      plan: planVersion,
      versions: [...state.versions, planVersion],
      // 审批绑定的是旧版本，编辑后必须重新确认。
      approval: undefined,
      error: undefined,
    })
  }

  /**
   * 用户确认计划。
   *
   * 只接受渲染层调用，且必须与当前版本号一致：模型改写不了 `stage`，也拿不到
   * 这条 IPC。P0 到此为止——「已确认」不等于派发执行，执行属于 P1。
   */
  /**
   * 用户确认计划。
   *
   * `skippedTaskIds` 是用户在确认时主动取消的任务：它们在同一版本里被标成
   * `cancelled`，不参与派发。审批依然绑定版本号（计划正文没变，变的是执行范围）。
   * 不能全部跳过——那等于确认了一份什么都不做的计划。
   *
   * 只接受渲染层调用，且必须与当前版本号一致：模型改写不了 `stage`，也拿不到
   * 这条 IPC。P0 到此为止——「已确认」不等于派发执行，执行属于 P1。
   */
  approve(sessionId: string, version: number, skippedTaskIds: string[] = []): AnalysisState {
    const state = this.requireStage(sessionId, ['awaiting_approval'])
    if (!state.plan) throw new Error('还没有可确认的计划')
    if (state.plan.version !== version) {
      throw new Error(`计划已更新到 v${state.plan.version}，请重新审阅后再确认`)
    }

    const tasks = state.plan.plan.tasks
    const pending = tasks.filter((task) => task.status === 'pending')
    const requested = new Set(skippedTaskIds.filter((id) => typeof id === 'string' && id.length > 0))
    // 只能跳过尚未派发、仍待执行的任务；已成功/已失败的任务不受影响。
    const skipped = pending.filter((task) => requested.has(task.id))
    if (skipped.length > 0 && skipped.length >= pending.length) {
      throw new Error('至少要保留一项待执行任务，否则确认后没有可派发的内容')
    }

    const patchedTasks =
      skipped.length === 0
        ? tasks
        : tasks.map((task) =>
            requested.has(task.id) && task.status === 'pending'
              ? {
                  ...task,
                  status: 'cancelled' as const,
                  reason: TASK_SKIPPED_ON_APPROVAL,
                  updatedAt: this.now(),
                }
              : task,
          )
    const plan: PlanVersion =
      skipped.length === 0
        ? state.plan
        : { ...state.plan, plan: { ...state.plan.plan, tasks: patchedTasks } }

    const approval: AnalysisApproval = {
      version: plan.version,
      summary:
        planSummary(plan.plan) + (skipped.length > 0 ? `（跳过 ${skipped.length} 项）` : ''),
      at: this.now(),
      ...(skipped.length > 0 ? { skippedTaskIds: skipped.map((task) => task.id) } : {}),
    }
    const next: AnalysisState = {
      ...state,
      stage: 'approved',
      plan,
      // 版本历史里的同一版也要换成新任务状态，否则对比与导出看到的还是旧的。
      versions:
        skipped.length === 0
          ? state.versions
          : state.versions.map((item) => (item.version === plan.version ? plan : item)),
      approval,
      updatedAt: this.now(),
    }
    this.save(next)
    return next
  }

  /**
   * 撤销确认：回到待审批，并撤销「审批时跳过」的决定。
   *
   * 确认是一个不可逆的心智门槛：用户误点后应该有回头路，而不是只能“逐项编辑”
   * 或“开始实施”。审批记录清空，阶段回到 `awaiting_approval`；因跳过而停下的
   * 任务恢复为 `pending`，否则确认弹窗里根本看不到它们，等于永久抹掉。
   */
  revokeApproval(sessionId: string): AnalysisState {
    const state = this.requireStage(sessionId, ['approved'])
    const restored = patchTasks(state, (task) =>
      task.status === 'cancelled' && task.reason === TASK_SKIPPED_ON_APPROVAL
        ? { ...task, status: 'pending', reason: undefined, updatedAt: this.now() }
        : task,
    )
    const plan =
      state.plan && restored.some((task, index) => task !== state.plan?.plan.tasks[index])
        ? { ...state.plan, plan: { ...state.plan.plan, tasks: restored } }
        : state.plan
    return this.save({
      ...state,
      stage: 'awaiting_approval',
      ...(plan ? { plan } : {}),
      versions:
        plan && state.plan
          ? state.versions.map((item) => (item.version === plan.version ? plan : item))
          : state.versions,
      approval: undefined,
      updatedAt: this.now(),
    })
  }

  /**
   * 暂停执行。
   *
   * 不会中断已经在跑的子会话：调度循环在下一波开始前看到 `paused` 就停下，
   * 所以「暂停」的语义是「当前波次跑完后不再开新波」。UI 要如实这么说，
   * 不能让用户以为按下去就立即停。
   */
  pause(sessionId: string): AnalysisState {
    const state = this.requireStage(sessionId, ['executing'])
    return this.save({ ...state, stage: 'paused', updatedAt: this.now() })
  }

  /**
   * 从暂停处继续。
   *
   * 只在该批子会话全部结束后允许：否则重新派发会和还在跑的那一波并发，
   * 两个写任务同时改项目就失去了「一波一个写任务」的结构保证。
   */
  resume(sessionId: string): AnalysisState {
    const state = this.requireStage(sessionId, ['paused'])
    const inFlight = state.plan?.plan.tasks.some(
      (task) => task.status === 'running' || task.status === 'queued',
    )
    if (inFlight) throw new Error('当前波次还在执行，等它结束后再继续')
    const next = this.save({ ...state, stage: 'executing', updatedAt: this.now() })
    this.run(sessionId, () => this.dispatchWaves(sessionId))
    return next
  }

  /**
   * 确认验收：`verifying` → `completed`。
   *
   * 只接受渲染层调用。验收本身不改动项目，只是用户对执行报告的确认；
   * 发现问题的走追问（重新讨论）或重试，而不是悄悄把阶段改回执行。
   */
  acceptVerification(sessionId: string): AnalysisState {
    const state = this.requireStage(sessionId, ['verifying'])
    return this.save({ ...state, stage: 'completed', updatedAt: this.now() })
  }

  /** 取消：保留已产生的记录，不假装撤销。 */
  cancel(sessionId: string): AnalysisState {
    const state = this.getState(sessionId)
    if (state.stage === 'cancelled') return state
    const runId = this.activeRuns.get(sessionId)
    if (runId) void this.deps.delegation.cancelForRun(runId)
    // 尚未开始、排队与运行中的任务一律记成已取消：文档 7.3 明确要求停止未开始
    // 的任务；不标记的话，报告里会留下永远「未完成」的条目，看起来像还在跑。
    const tasks = patchTasks(state, (task) =>
      task.status === 'pending' || task.status === 'queued' || task.status === 'running'
        ? {
            ...task,
            status: 'cancelled',
            reason: TASK_CANCELLED_BY_ANALYSIS,
            updatedAt: this.now(),
          }
        : task,
    )
    const next: AnalysisState = {
      ...withTasks(state, tasks),
      stage: 'cancelled',
      updatedAt: this.now(),
    }
    this.save(next)
    return next
  }

  /**
   * 开始实施：把已确认的计划按 DAG 波次派发给执行子会话。
   *
   * **波次而不是事件驱动**是刻意的：共享工作区没有 worktree 隔离，写任务并发会
   * 互相踩文件；按波分派让「一波内最多一个写任务」成为结构性保证，而不是靠
   * 调度时刻的竞态检查。代价是任务状态在波结束时才更新，不是逐条实时。
   */
  startExecution(sessionId: string): AnalysisState {
    const state = this.requireStage(sessionId, ['approved'])
    if (!state.plan) throw new Error('还没有可执行的计划')
    if (!state.approval || state.approval.version !== state.plan.version) {
      throw new Error('确认记录与当前计划版本不一致，请重新确认计划')
    }
    if (state.plan.plan.tasks.length === 0) throw new Error('计划里没有任务')

    const started: AnalysisState = {
      ...state,
      stage: 'executing',
      error: undefined,
      report: undefined,
      updatedAt: this.now(),
    }
    this.save(started)
    this.run(sessionId, () => this.dispatchWaves(sessionId))
    return started
  }

  /**
   * 重试失败/阻塞的任务，或恢复被取消的执行；不传 taskIds 表示全部可重试项。
   *
   * 从 `cancelled` 阶段进来时只恢复「因整次分析被取消」而停下的任务：审批时
   * 被用户主动跳过的任务不因一次重试而复活。
   */
  retryTasks(sessionId: string, taskIds?: string[]): AnalysisState {
    const state = this.getState(sessionId)
    if (state.stage !== 'failed' && state.stage !== 'completed' && state.stage !== 'cancelled') {
      throw new Error(`当前阶段（${state.stage}）不能重试任务`)
    }
    const recoverable = (task: ImplementationTask): boolean =>
      task.status === 'failed' ||
      task.status === 'blocked' ||
      (task.status === 'cancelled' && task.reason === TASK_CANCELLED_BY_ANALYSIS)
    const wanted = taskIds?.length ? new Set(taskIds) : null
    const retryable = state.plan?.plan.tasks.filter(
      (task) => recoverable(task) && (!wanted || wanted.has(task.id)),
    )
    if (!retryable || retryable.length === 0) throw new Error('没有可重试的任务')

    const ids = new Set(retryable.map((task) => task.id))
    // 重新派发会给这些任务建新的子会话；旧的执行会话归档，别让它们占着「最近」列表。
    this.archiveChildSessions(
      retryable.map((task) => task.childSessionId),
    )
    const tasks = patchTasks(state, (task) =>
      ids.has(task.id)
        ? {
            ...task,
            status: 'pending',
            reason: undefined,
            childSessionId: undefined,
            promptSnapshot: undefined,
            updatedAt: this.now(),
          }
        : task,
    )

    const next: AnalysisState = {
      ...withTasks(state, tasks),
      stage: 'executing',
      error: undefined,
      report: undefined,
      updatedAt: this.now(),
    }
    this.save(next)
    this.run(sessionId, () => this.dispatchWaves(sessionId))
    return next
  }

  /**
   * 启动时的对账。
   *
   * 运行时是应用自己的子进程：主进程重启意味着所有子会话已经死了，任何
   * `running` 都是假状态。这里把它们标成阻塞并要求人工核对，**绝不自动重派**
   * ——重派一次写任务就可能把已经落地的改动再做一遍。
   *
   * 评估与汇总阶段同样会卡死：子会话不会回来了，停在原阶段会让界面永远显示
   * 「正在评估/正在汇总」，与真的在跑无法区分。这两种阶段一律转 `failed`，
   * 让用户可以重试；只有「专家都已回话、等用户操作」的稳定态不动。
   */
  reconcileAll(): void {
    for (const session of this.deps.store.listAllSessions()) {
      if (session.flow !== 'analysis') continue
      const stored = this.deps.analysis.get(session.id)
      if (!stored) continue
      // 历史会话可能引用已删除的专家：启动时统一修一遍。
      const state = this.repairExpertRefs(stored)

      if (state.stage === 'planning') {
        this.save({
          ...state,
          stage: 'failed',
          error: '应用在汇总计划时退出，这次生成已经中断，可以重新生成计划。',
        })
        continue
      }

      if (state.stage === 'analyzing') {
        // 阵容内还有专家没有提案，说明评估真被打断了；全部回话后停在 analyzing
        // 是等待用户点「生成计划」的稳定态，重启不该把它也判失败。
        const pending = state.expertIds.some(
          (id) => !state.proposals.some((proposal) => proposal.expertId === id),
        )
        if (pending) {
          this.save({
            ...state,
            stage: 'failed',
            error: '应用在专家评估时退出，这次评估已经中断；可以重新追问补充，或重新生成计划。',
          })
        }
        continue
      }

      if (state.stage === 'paused') {
        // 暂停态本身要保留（用户随时可以继续）；但重启前正在跑的子会话已经死了，
        // 不能还算 running，否则那一波永远不会再结算。
        const interrupted = state.plan?.plan.tasks.some(
          (task) => task.status === 'running' || task.status === 'queued',
        )
        if (!interrupted) continue
        const tasks = patchTasks(state, (task) =>
          task.status === 'running' || task.status === 'queued'
            ? {
                ...task,
                status: 'blocked',
                reason: '应用重启，这一波执行已中断；需确认产物后重试该任务',
                updatedAt: this.now(),
              }
            : task,
        )
        this.save({ ...withTasks(state, tasks) })
        continue
      }

      if (state.stage !== 'executing') continue

      const interrupted = state.plan?.plan.tasks.some(
        (task) => task.status === 'running' || task.status === 'queued',
      )
      if (!interrupted) continue

      const tasks = patchTasks(state, (task) =>
        task.status === 'running' || task.status === 'queued'
          ? {
              ...task,
              status: 'blocked',
              reason: '应用重启，执行已中断；状态不确定，请核对后再决定是否重试',
              updatedAt: this.now(),
            }
          : task,
      )
      this.save({
        ...withTasks(state, tasks),
        stage: 'failed',
        error: '应用重启导致执行中断：已完成的部分保留在任务状态里，未开始的任务需要重试。',
      })
    }
  }

  // --- internals ---------------------------------------------------------

  private resolveExperts(ids: string[]): ExpertProfile[] {
    const unique = [...new Set((ids ?? []).filter((id): id is string => typeof id === 'string' && Boolean(id)))]
    if (unique.length === 0) throw new Error('至少选择一位专家')
    if (unique.length > this.maxExperts()) {
      throw new Error(`一次最多选择 ${this.maxExperts()} 位专家`)
    }
    return unique.map((id) => {
      const expert = this.deps.experts.get(id)
      if (!expert) throw new Error('专家不存在，可能已被删除')
      if (!expert.enabled) throw new Error(`专家「${expert.name}」已停用`)
      return expert
    })
  }

  /** 把当前配置里的专家压成快照字段。 */
  private toBrief(expert: ExpertProfile): ExpertBrief {
    return {
      id: expert.id,
      name: expert.name,
      systemPrompt: expert.systemPrompt,
      capabilities: expert.capabilities,
      limitations: expert.limitations,
      allowedTools: expert.allowedTools,
      writeScope: expert.writeScope,
    }
  }

  /**
   * 本会话可用的专家：快照优先。
   *
   * 专家被改名、删除或重新编辑后，旧会话仍按创建时的角色定义运行，不会因为一次
   * 设置改动而悄悄换人。快照缺失的历史会话退回当前配置。
   */
  private expertsFor(state: AnalysisState): ExpertBrief[] {
    const snapshot = new Map((state.expertsSnapshot ?? []).map((item) => [item.id, item]))
    const live = new Map(this.deps.experts.list().map((item) => [item.id, this.toBrief(item)]))
    const result: ExpertBrief[] = []
    for (const id of state.expertIds) {
      const brief = snapshot.get(id) ?? live.get(id)
      if (brief) result.push(brief)
    }
    return result
  }

  /**
   * 计划里可指派负责人的专家枚举（id＋名字）。
   *
   * 只列本轮真的给出可用提案的人：`unsuitable` 的专家不该被分配任务，把他放进
   * 枚举等于邀请模型选他。名字用快照里的，与界面显示一致。
   */
  private planExperts(state: AnalysisState): PlanExpertRef[] {
    const usable = new Set(
      state.proposals
        .filter((proposal) => proposal.status === 'ok' && proposal.fitness !== 'unsuitable')
        .map((proposal) => proposal.expertId),
    )
    return this.expertsFor(state)
      .filter((expert) => usable.has(expert.id))
      .map((expert) => ({ id: expert.id, name: expert.name }))
  }

  /**
   * 修复失效的专家引用（旧会话兼容）。
   *
   * 三种情况：早期内置 id（`builtin-vue3` 等）能映射就换掉；被删除的专家移出阵容
   * 并记入 `retiredExperts`；没有快照的历史会话用当前配置回填一次，从此稳定。
   */
  private repairExpertRefs(state: AnalysisState): AnalysisState {
    const live = new Map(this.deps.experts.list().map((expert) => [expert.id, expert]))
    const snapshot = new Map((state.expertsSnapshot ?? []).map((item) => [item.id, item]))
    const proposalName = new Map(state.proposals.map((item) => [item.expertId, item.expertName]))
    const nameOf = (id: string): string =>
      snapshot.get(id)?.name ?? proposalName.get(id) ?? live.get(id)?.name ?? id

    const kept: string[] = []
    const retired: RetiredExpert[] = [...(state.retiredExperts ?? [])]
    const alias = new Map<string, string>()
    let changed = false

    for (const id of state.expertIds) {
      if (snapshot.has(id) || live.has(id)) {
        if (!kept.includes(id)) kept.push(id)
        continue
      }
      const replacement = LEGACY_TEMPLATE_IDS[id]
      if (replacement && live.has(replacement)) {
        alias.set(id, replacement)
        if (!kept.includes(replacement)) kept.push(replacement)
        changed = true
        continue
      }
      if (!retired.some((item) => item.id === id)) {
        retired.push({ id, name: nameOf(id), reason: replacement ? 'legacy' : 'deleted' })
      }
      changed = true
    }

    const proposals =
      alias.size === 0
        ? state.proposals
        : state.proposals.map((item) => {
            const next = alias.get(item.expertId)
            return next ? { ...item, expertId: next } : item
          })

    // 缺快照（历史数据）时回填一次；有别名替换时也要重建快照。
    let expertsSnapshot = state.expertsSnapshot
    if (!expertsSnapshot || alias.size > 0) {
      expertsSnapshot = kept
        .map((id) => snapshot.get(id) ?? (live.get(id) ? this.toBrief(live.get(id)!) : undefined))
        .filter((item): item is ExpertBrief => Boolean(item))
      changed = true
    }

    if (!changed && proposals === state.proposals) return state

    const repaired: AnalysisState = {
      ...state,
      expertIds: kept,
      proposals,
      ...(expertsSnapshot ? { expertsSnapshot } : {}),
      ...(retired.length > 0 ? { retiredExperts: retired } : {}),
    }
    // 静默写回：这里在读取路径上，推送会让渲染层再拉一次，形成无意义的往返。
    this.deps.analysis.save(repaired)
    return repaired
  }

  private requireStage(sessionId: string, allowed: AnalysisStage[]): AnalysisState {
    const state = this.getState(sessionId)
    if (!allowed.includes(state.stage)) {
      const hint = STAGE_ACTION_HINT[state.stage]
      throw new Error(
        `当前阶段（${state.stage}）不能执行这个操作${hint ? `，可以${hint}` : ''}`,
      )
    }
    return state
  }

  /** 串行化：同一会话的操作排队，避免版本号与提案互相覆盖。 */
  private enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(sessionId) ?? Promise.resolve()
    const next = previous.then(task, task)
    // 链上只保留「已完成」信号，不保留异常：一次失败不该堵死后续操作。
    const settled = next.then(
      () => undefined,
      () => undefined,
    )
    this.chains.set(sessionId, settled)
    // 链是空的就把它从 Map 里删掉：只增不删会让长跑的进程攒下每个会话的 Promise。
    void settled.then(() => {
      if (this.chains.get(sessionId) === settled) this.chains.delete(sessionId)
    })
    return next
  }

  private run(sessionId: string, task: () => Promise<unknown>): void {
    void this.enqueue(sessionId, task).catch(() => undefined)
  }

  private save(state: AnalysisState): AnalysisState {
    const next = { ...state, updatedAt: this.now() }
    this.deps.analysis.save(next)
    this.deps.onChanged?.({ sessionId: next.sessionId, stage: next.stage })
    return next
  }

  /**
   * 归档被新一轮取代的专家子会话。
   *
   * 追问后旧结论已被替换，继续留在「最近」列表里只会让人以为它们还有效，
   * 点进去看到的是过期判断。归档而非删除：过程是用户的证据，误删不可逆。
   */
  private archiveSupersededProposals(superseded: AnalysisProposal[]): void {
    this.archiveChildSessions(superseded.map((proposal) => proposal.childSessionId))
  }

  /** 归档一批执行/评估子会话；失败不影响主流程（会话可能已被用户删了）。 */
  private archiveChildSessions(ids: Array<string | undefined>): void {
    for (const id of ids) {
      if (!id || id === '') continue
      try {
        this.deps.store.setSessionArchived(id, true)
      } catch {
        // 子会话可能已被用户删除：归档是清理动作，失败不该影响本轮结果。
      }
    }
  }

  /**
   * 这次分析所属项目的根目录。
   *
   * 证据核实与验收命令都要落在项目边界内：拿不到项目（已删除）时返回 undefined，
   * 调用方按「无法核实」处理，而不是退回到进程 cwd 去 stat 任意路径。
   */
  private projectRoot(sessionId: string): string | undefined {
    const session = this.deps.store.getSession(sessionId)
    if (!session) return undefined
    const project = this.deps.store.getProject(session.projectId)
    return project?.root
  }

  /**
   * 核实专家申报的证据路径。
   *
   * 模型写一个路径不等于它读过那个文件。这里只做宿主能确定的事：路径是否真的
   * 存在于项目内。核不到的标 `verified: false` 并保留原文——不删掉它，用户需要
   * 看到「专家声称的依据」与「宿主能确认的依据」之间的差距。
   *
   * 越界路径（绝对路径指向项目外、`../` 逃逸）一律按未核实处理，不 stat 项目外
   * 的文件：那等于让模型指定任意路径去探测本机文件系统。
   */
  private verifyEvidence(sessionId: string, proposal: AnalysisProposal): AnalysisProposal {
    const evidence = proposal.evidence
    if (!evidence || evidence.length === 0) return proposal
    const root = this.projectRoot(sessionId)
    if (!root) {
      return {
        ...proposal,
        evidence: evidence.map((item) => ({ ...item, verified: false, note: item.note ?? '项目已不存在，无法核实' })),
      }
    }
    const base = toReal(root)
    const checked: ProposalEvidence[] = evidence.map((item) => {
      const raw = item.path.trim()
      // 绝对路径只接受项目内的；相对路径按项目根解析。
      const target = isAbsolute(raw) ? raw : resolve(base, raw)
      if (!isInsideBase(toReal(target), base)) {
        return { ...item, verified: false, note: item.note ?? '路径超出项目范围，未核实' }
      }
      let exists = false
      try {
        exists = existsSync(target) && statSync(target).isFile()
      } catch {
        exists = false
      }
      return {
        ...item,
        verified: exists,
        ...(exists ? {} : { note: item.note ?? '项目内找不到这个文件' }),
      }
    })
    return { ...proposal, evidence: checked }
  }

  /**
   * 把一位专家的新结果合入提案列表并推送。
   *
   * 同一专家重新评估时替换旧提案，不追加：界面上一个人只能有一份观点。
   * 但新结果失败/超时时保留上一轮的完好结论：一次渠道抖动不该抹掉已经拿到的
   * 判断，也不该把它归档。旧提案的 round 小于当前轮次，界面会标「沿用」。
   */
  private mergeProposal(
    sessionId: string,
    incoming: AnalysisProposal,
    childSessionId?: string,
  ): void {
    const current = this.getState(sessionId)
    // 被取消时不把结果写回去：用户已经合上这件事了。
    if (current.stage === 'cancelled') return

    const withChild = childSessionId ? { ...incoming, childSessionId } : incoming
    const previous = current.proposals.find((proposal) => proposal.expertId === incoming.expertId)

    if (withChild.status === 'ok') {
      if (previous) this.archiveSupersededProposals([previous])
      this.save({
        ...current,
        proposals: [
          ...current.proposals.filter((proposal) => proposal.expertId !== incoming.expertId),
          this.verifyEvidence(sessionId, withChild),
        ],
      })
      return
    }

    // 新结果不可用：旧结论仍可用就保留，否则记下这次失败（让用户知道并重试）。
    if (previous && previous.status === 'ok') return
    this.save({
      ...current,
      proposals: [
        ...current.proposals.filter((proposal) => proposal.expertId !== incoming.expertId),
        withChild,
      ],
    })
  }

  /** 派发一批专家评估，把结果合并进提案列表。 */
  private async collectProposals(
    sessionId: string,
    experts: ExpertBrief[],
    requirement: string,
    question?: string,
  ): Promise<void> {
    const state = this.getState(sessionId)
    // 已被取消就不再开工：这一批的结果对用户已经没意义了。
    if (state.stage === 'cancelled') return
    const runId = this.beginRun(sessionId)
    this.save({ ...state, stage: 'analyzing' })
    /** 这一批结论对应的轮次：未被追问的专家会保留更小的值，界面据此标「沿用」。 */
    const round = state.rounds

    const requirementText = question
      ? `${requirement}\n\n【用户追问】\n${question}`
      : requirement

    const policies: ChildRunPolicy[] = experts.map((expert) => ({
      // 分析阶段一律只读：专家可以读代码，但不能改。任务级授权由宿主决定，
      // 模型拿不到这个字段。
      writeScope: 'readonly',
      rolePrompt: expert.systemPrompt,
      toolPolicy: {
        allow: intersectTools(expert.allowedTools, ANALYSIS_TOOL_ALLOW),
      },
    }))

    // 追问时把该专家上一轮的提案一并给它：子会话每次都是新上下文，
    // 不带的话它会对着同一需求重新推理，容易与上一轮自相矛盾。
    const previousByExpert = new Map(
      state.proposals.map((proposal) => [proposal.expertId, proposal]),
    )

    let outcomes: DelegationOutcome[]
    try {
      outcomes = await this.deps.delegation.delegateWith({
        sessionId,
        runId,
        items: experts.map((expert) =>
          buildProposalTask(requirementText, expert, previousByExpert.get(expert.id)),
        ),
        policy: policies,
        // 逐位落库：某位专家回话就写入并推送，界面可以陆续看到结论，
        // 而不必等最慢的一位（可能慢到超时）才算完。
        onSettled: (index, outcome) => {
          const expert = experts[index]
          if (!expert) return
          this.mergeProposal(sessionId, toProposal(expert, outcome, round), outcome.childSessionId)
        },
      })
    } catch (error) {
      this.activeRuns.delete(sessionId)
      this.save({
        ...this.getState(sessionId),
        stage: 'failed',
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }
    this.activeRuns.delete(sessionId)

    const current = this.getState(sessionId)
    // 被取消时不把结果写回去：用户已经合上这件事了。
    if (current.stage === 'cancelled') return

    // 提案已由逐位回调合入；这里只根据最终结果定格阶段。
    // 如果用户已经点了「生成计划」（stage 已置 planning），不要改回 analyzing：
    // 那会让刚开的汇总失去输入状态，也让界面阶段倒退。
    const anyOk = current.proposals.some((proposal) => proposal.status === 'ok')
    if (current.stage === 'planning') return
    const failed = current.proposals.filter((proposal) => proposal.status === 'failed').length
    const timedOut = current.proposals.filter((proposal) => proposal.status === 'timeout').length
    const reason = [
      timedOut > 0 ? `${timedOut} 位超时` : '',
      failed > 0 ? `${failed} 位未给出可解析结论` : '',
    ]
      .filter(Boolean)
      .join('、')
    this.save({
      ...current,
      stage: anyOk ? 'analyzing' : 'failed',
      ...(anyOk
        ? {}
        : {
            error: `所有专家都没有可用结论${reason ? `（${reason}）` : ''}；可以点「重新评估这位专家」重试，或检查模型渠道。`,
          }),
    })

    // 首次评估完成就自动列一次待确认问题：澄清是分析的必经一步，不该靠用户
    // 记得去点按钮。只做一次（问题已有结果或已有计划时跳过），失败保持安静——
    // 手动按钮始终在，静默失败不该打断分析流程。
    if (anyOk && round === 0 && !question) {
      const latest = this.getState(sessionId)
      if (
        latest.stage === 'analyzing' &&
        latest.questions === undefined &&
        !latest.plan
      ) {
        try {
          await this.collectQuestions(sessionId)
        } catch {
          // 自动整理失败不影响评估结果；界面保留手动入口。
        }
      }
    }
  }

  /** 让协调者汇总出计划草案，并登记为一个新版本。 */
  private async writePlan(sessionId: string, note?: string): Promise<AnalysisState> {
    const state = this.getState(sessionId)
    // 已取消就不再开跑：生成计划可能排在串行链上，等它轮到执行时用户已经合上了
    // 这件事，再写回去等于把取消操作撤销掉。
    if (state.stage === 'cancelled') return state
    const runId = this.beginRun(sessionId)
    this.save({ ...state, stage: 'planning', error: undefined })

    const previous = state.plan ?? state.versions[state.versions.length - 1]
    const { fresh, carried } = splitByFreshness(state)
    // 负责人按 id 指派：把本次阵容的 id＋名字交给协调者，它只能从枚举里选，
    // 宿主解析时再校验一次。名字匹配留给旧数据与模型漏写字段的回退路径。
    const roster = this.planExperts(state)
    const task = buildPlanTask(
      state.requirement,
      fresh,
      previous ? { version: previous.version, ...(note ? { note } : {}) } : undefined,
      carried,
      roster,
    )

    let outcome: DelegationOutcome | undefined
    try {
      const outcomes = await this.deps.delegation.delegateWith({
        sessionId,
        runId,
        items: [task],
        policy: { writeScope: 'readonly', rolePrompt: COORDINATOR_ROLE },
      })
      outcome = outcomes[0]
    } catch (error) {
      this.activeRuns.delete(sessionId)
      this.save({
        ...this.getState(sessionId),
        stage: 'failed',
        error: error instanceof Error ? error.message : String(error),
      })
      return this.getState(sessionId)
    }
    this.activeRuns.delete(sessionId)

    const current = this.getState(sessionId)
    if (current.stage === 'cancelled') return current

    if (!outcome || outcome.status !== 'done') {
      this.save({
        ...current,
        stage: 'failed',
        error: outcome?.diagnostic || '协调者没有给出计划',
      })
      return this.getState(sessionId)
    }

    const version = (current.versions[current.versions.length - 1]?.version ?? 0) + 1
    let planVersion: PlanVersion
    try {
      const parsed = parsePlan(outcome.output, version, this.now(), { experts: roster })
      planVersion = {
        ...toPlanVersion(parsed, version, current.rounds, this.now()),
        ...(note ? { note } : {}),
      }
    } catch (error) {
      // 解析失败保留原文：与其显示一份空计划，不如让用户看到协调者到底说了什么。
      this.save({
        ...current,
        stage: 'failed',
        error: `计划解析失败：${error instanceof Error ? error.message : String(error)}\n\n${outcome.output}`,
      })
      return this.getState(sessionId)
    }

    this.save({
      ...current,
      stage: 'awaiting_approval',
      plan: planVersion,
      versions: [...current.versions, planVersion],
      approval: undefined,
    })
    return this.getState(sessionId)
  }

  /**
   * 按 DAG 波次推进执行，直到没有可启动的任务。
   *
   * 每一波结束后：完成的任务记为成功/失败，依赖它们而无法继续的任务记为阻塞，
   * 再从剩下的 `pending` 里挑下一波。整个过程在后台跑，界面靠推送重拉状态。
   */
  private async dispatchWaves(sessionId: string): Promise<void> {
    /** 一波最多派发几个子会话：由宿主预算决定，模型写的 budget 散文不生效。 */
    const maxWave = this.budget().maxPerWave

    for (;;) {
      const state = this.getState(sessionId)
      if (state.stage !== 'executing') return
      const plan = state.plan
      if (!plan) return

      // 依赖失败/阻塞/取消的任务永远起不来：先标阻塞，别让它们悬着。
      const settled = new Set(
        plan.plan.tasks
          .filter((task) => isTerminal(task.status))
          .map((task) => task.id),
      )
      const blockedNow = new Set<string>()
      for (const task of plan.plan.tasks) {
        if (task.status !== 'pending' || task.dependencies.length === 0) continue
        const allDepSettled = task.dependencies.every((dep) => settled.has(dep))
        if (!allDepSettled) continue
        const allDepOk = task.dependencies.every((dep) => depSucceeded(plan.plan.tasks, dep))
        if (!allDepOk) blockedNow.add(task.id)
      }
      if (blockedNow.size > 0) {
        const tasks = patchTasks(state, (task) =>
          blockedNow.has(task.id)
            ? {
                ...task,
                status: 'blocked',
                reason: '依赖的任务未成功，本任务无法开始',
                updatedAt: this.now(),
              }
            : task,
        )
        this.save({ ...withTasks(state, tasks) })
        continue
      }

      const done = new Set(
        plan.plan.tasks.filter((task) => task.status === 'succeeded').map((task) => task.id),
      )
      const ready = plan.plan.tasks.filter(
        (task) =>
          task.status === 'pending' && task.dependencies.every((dep) => done.has(dep)),
      )
      if (ready.length === 0) break

      const wave = pickWave(ready, maxWave)
      await this.runWave(sessionId, wave)
    }

    // 执行子会话自报「测试通过」不算验收：全部任务到终态后，另派一个独立子会话
    // 真的跑计划申报过的命令，拿真实退出码。放在 finalize 之前，报告才能引用它。
    await this.runVerification(sessionId)
    this.finalize(sessionId)
  }

  /** 派发一波并等它全部结束。 */
  private async runWave(sessionId: string, wave: ImplementationTask[]): Promise<void> {
    const state = this.getState(sessionId)
    if (state.stage !== 'executing') return

    const runId = this.beginRun(sessionId)
    // 负责人解析优先用会话快照：专家在设置里改名后，旧计划仍应绑定当时的角色。
    const briefs = new Map<string, ExpertBrief>(
      this.deps.experts.list().map((expert) => [expert.id, this.toBrief(expert)]),
    )
    for (const brief of this.expertsFor(state)) briefs.set(brief.id, brief)
    const experts = [...briefs.values()]
    const items = wave.map((task) => buildExecutionTask(task, state.requirement))
    const policies: ChildRunPolicy[] = wave.map((task) => {
      // 负责人优先认 id：计划里写的是枚举 id，命中就直接绑定，不经过名字匹配。
      // 名字解析只作回退（旧计划没有 id、或模型漏写）：按名称精确相等会大量落空
      // （协调者会简称负责人），用共享解析器唯一命中才绑定，解析不出来就当作
      // 「没有角色」执行，而不是把任务挂到错误的人身上。
      const byId = task.ownerExpertId ? experts.find((item) => item.id === task.ownerExpertId) : undefined
      const ownerId = byId?.id ?? resolveTaskOwnerId(task.ownerAgentId, experts)
      const expert = ownerId ? experts.find((item) => item.id === ownerId) : undefined
      return {
        writeScope: task.writeScope === 'project' ? 'project-write' : 'readonly',
        ...(expert ? { rolePrompt: expert.systemPrompt } : {}),
        ...(task.allowedTools.length > 0 ? { toolPolicy: { allow: task.allowedTools } } : {}),
      }
    })

    // 先落 running 与提示词快照：崩溃或重启后能看出这一波派发过什么。
    const dispatchedAt = this.now()
    const running = patchTasks(state, (task) => {
      const index = wave.findIndex((item) => item.id === task.id)
      if (index < 0) return task
      return {
        ...task,
        status: 'running',
        promptSnapshot: items[index]?.task ?? task.prompt,
        updatedAt: dispatchedAt,
      }
    })
    this.save({ ...withTasks(state, running) })

    let outcomes: DelegationOutcome[] = []
    let dispatchError: string | undefined
    try {
      outcomes = await this.deps.delegation.delegateWith({
        sessionId,
        runId,
        items,
        policy: policies,
        // 写任务要跑命令、还可能等一次方案审批；默认 10 分钟会把「在等审批」
        // 误判成「执行超时」，所以执行波次单独给更长的期限（由预算配置）。
        timeoutMs: this.budget().waveTimeoutMinutes * 60_000,
      })
    } catch (error) {
      dispatchError = error instanceof Error ? error.message : String(error)
    }
    this.activeRuns.delete(sessionId)

    const current = this.getState(sessionId)
    // 波次进行中被暂停：结果仍要落回去，否则任务永远停在 running、资料也丢了。
    // 只排除取消：用户已经合上这件事了。
    if (current.stage !== 'executing' && current.stage !== 'paused') return

    const settledAt = this.now()
    const applied = patchTasks(current, (task) => {
      const index = wave.findIndex((item) => item.id === task.id)
      if (index < 0) return task
      if (dispatchError) {
        return { ...task, status: 'failed', reason: dispatchError, updatedAt: settledAt }
      }
      const outcome = outcomes[index]
      if (!outcome) {
        return { ...task, status: 'failed', reason: '没有拿到这个任务的执行结果', updatedAt: settledAt }
      }
      // 第十五轮：运行终态 done 不等于任务成功；交付验收为失败/部分/冲突/阻塞
      // 时必须按失败落库，不能只看 outcome.status。
      const deliveryStatus = outcome.delivery?.status
      const deliveryBlocked =
        deliveryStatus === 'failed' ||
        deliveryStatus === 'partial' ||
        deliveryStatus === 'cancelled' ||
        deliveryStatus === 'timeout' ||
        deliveryStatus === 'blocked' ||
        deliveryStatus === 'conflict'
      const succeeded = outcome.status === 'done' && !deliveryBlocked
      const reason = succeeded
        ? outcome.output
        : outcome.delivery?.failures.join('；') ||
          outcome.delivery?.note ||
          outcome.diagnostic ||
          outcome.output
      return {
        ...task,
        status: succeeded ? 'succeeded' : 'failed',
        childSessionId: outcome.childSessionId || task.childSessionId,
        ...(reason ? { reason: trimReason(reason) } : {}),
        updatedAt: settledAt,
      }
    })
    this.save({ ...withTasks(current, applied) })
  }

  /**
   * 独立验收：另派一个子会话真的跑计划申报过的命令。
   *
   * 为什么不能信执行子会话的自报：它的结论是语言产物，「测试通过」四个字不需要
   * 任何命令真的跑过。这里把验收拆成独立子会话，宿主只放行清单里的确切命令
   * （`commandAllowlist`），退出码由真实执行得到，再对照计划的验收条件呈现。
   *
   * 失败不改变任务状态：验收是补充证据，不是重跑实施。结果写进 `state.verification`，
   * 由报告与界面呈现，用户据此决定是否接受验收。
   */
  private async runVerification(sessionId: string): Promise<void> {
    const state = this.getState(sessionId)
    if (state.stage !== 'executing') return
    const budget = this.budget()
    const at = this.now()

    if (!budget.runVerification) {
      this.save({
        ...state,
        verification: { at, status: 'skipped', checks: [], note: '独立验收已在设置里停用' },
      })
      return
    }

    const commands = collectVerificationCommands(state)
    if (commands.length === 0) {
      this.save({
        ...state,
        verification: { at, status: 'skipped', checks: [], note: '计划里没有申报可执行的验证命令' },
      })
      return
    }

    const runId = this.beginRun(sessionId)
    let outcome: DelegationOutcome | undefined
    try {
      const outcomes = await this.deps.delegation.delegateWith({
        sessionId,
        runId,
        items: [buildVerificationTask(commands, state.requirement)],
        policy: {
          // 只读档位会连 bash 一起拿掉，验收就没法跑命令；这里给项目档位，
          // 再用工具白名单去掉 write/edit、用命令白名单锁死能跑什么。
          writeScope: 'project-write',
          rolePrompt: VERIFICATION_ROLE,
          toolPolicy: { allow: ['read', 'grep', 'find', 'bash'] },
          commandAllowlist: commands.map((item) => item.command),
        },
        timeoutMs: budget.waveTimeoutMinutes * 60_000,
      })
      outcome = outcomes[0]
    } catch (error) {
      this.activeRuns.delete(sessionId)
      this.save({
        ...this.getState(sessionId),
        verification: {
          at: this.now(),
          status: 'failed',
          checks: commands.map((item) => ({
            command: item.command,
            ...(item.taskId ? { taskId: item.taskId } : {}),
            executed: false,
            passed: false,
            summary: '验收派发失败',
          })),
          note: error instanceof Error ? error.message : String(error),
        },
      })
      return
    }
    this.activeRuns.delete(sessionId)

    const current = this.getState(sessionId)
    if (current.stage === 'cancelled') return

    if (!outcome || outcome.status !== 'done') {
      this.save({
        ...current,
        verification: {
          at: this.now(),
          status: 'failed',
          checks: commands.map((item) => ({
            command: item.command,
            ...(item.taskId ? { taskId: item.taskId } : {}),
            executed: false,
            passed: false,
            summary: '验收子会话没有给出结果',
          })),
          note: outcome?.diagnostic || '验收子会话没有给出结果',
          ...(outcome?.childSessionId ? { childSessionId: outcome.childSessionId } : {}),
        },
      })
      return
    }

    const parsed = parseVerification(outcome.output, commands, this.now())
    this.save({
      ...current,
      verification: {
        ...parsed,
        ...(outcome.childSessionId ? { childSessionId: outcome.childSessionId } : {}),
      },
    })
  }

  /** 全部任务到终态后写报告并收尾。 */
  private finalize(sessionId: string): void {
    const state = this.getState(sessionId)
    if (state.stage !== 'executing') return
    const tasks = state.plan?.plan.tasks ?? []
    const unfinished = tasks.filter((task) => !isTerminal(task.status))
    // 还有未到终态的任务说明调度没能推进（例如依赖成环），如实暴露而不是当成完成。
    if (unfinished.length > 0) {
      this.save({
        ...state,
        stage: 'failed',
        error: `有 ${unfinished.length} 项任务无法推进（可能是依赖成环或缺失），请检查计划后重试`,
      })
      return
    }

    const report = renderExecutionReport(state)
    const anyFailed = tasks.some((task) => task.status === 'failed' || task.status === 'blocked')
    this.save({
      ...state,
      // 子会话报完成不等于验收通过：全部任务终态且无失败时，停在 `verifying` 等用户
      // 确认。这是执行与「已完成」之间唯一的人工关口，也是报告里「验证未执行」的答案。
      stage: anyFailed ? 'failed' : 'verifying',
      report,
      ...(anyFailed ? { error: '有任务失败或阻塞，详见执行报告' } : {}),
    })
  }

  private beginRun(sessionId: string): string {
    const runId = `analysis-${sessionId}-${++this.seq}`
    this.activeRuns.set(sessionId, runId)
    return runId
  }
}

/** 专家声明的工具 ∩ 分析阶段允许的工具：谁的名单都不能单方面放行。 */
function intersectTools(declared: string[], allowed: string[]): string[] {
  const allowedSet = new Set(allowed)
  const result = declared.filter((name) => allowedSet.has(name))
  // 专家没声明任何可用工具时给最小读集，而不是空集：空集会让它连需求都不看。
  return result.length > 0 ? result : allowed
}

function toProposal(
  expert: ExpertBrief,
  outcome: DelegationOutcome | undefined,
  round: number,
): AnalysisProposal {
  if (!outcome) {
    return failedProposal(expert, 'failed', '没有拿到这位专家的回应', round)
  }
  if (outcome.status !== 'done') {
    return failedProposal(
      expert,
      outcome.status === 'timeout' ? 'timeout' : 'failed',
      outcome.diagnostic || `子会话${outcome.status === 'stopped' ? '被停止' : '失败'}`,
      round,
    )
  }
  try {
    return parseProposal(outcome.output, expert, round)
  } catch (error) {
    return failedProposal(
      expert,
      'failed',
      `${error instanceof Error ? error.message : String(error)}\n\n${outcome.output}`,
      round,
    )
  }
}

function failedProposal(
  expert: ExpertBrief,
  status: 'failed' | 'timeout',
  reason: string,
  round: number,
): AnalysisProposal {
  return {
    expertId: expert.id,
    expertName: expert.name,
    understanding: '',
    fitness: 'collaborative',
    scope: [],
    expectedOutput: '',
    assumptions: [],
    risks: [],
    dependencies: [],
    verification: [],
    raw: reason,
    round,
    status,
    reason,
  }
}

/**
 * 把提案分成「回应了最新一轮」与「沿用旧结论」两组。
 *
 * 阵容外的提案先剔除：用户移除了那位专家，计划就不该再用他的意见。
 * 旧数据里的提案没有 `round`（归一化后是 0），如果当前轮次更大就会全部被当成旧
 * 结论；第一版计划不能因此失去输入，所以「一份新结论都没有」时退回全量。
 */
function splitByFreshness(state: AnalysisState): {
  fresh: AnalysisProposal[]
  carried: AnalysisProposal[]
} {
  const roster = new Set(state.expertIds)
  const active = state.proposals.filter((proposal) => roster.has(proposal.expertId))
  const fresh = active.filter((proposal) => proposal.round >= state.rounds)
  if (fresh.length === 0) return { fresh: active, carried: [] }
  return { fresh, carried: active.filter((proposal) => proposal.round < state.rounds) }
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** 已经不会再变的状态。 */
function isTerminal(status: ImplementationTask['status']): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'blocked' || status === 'cancelled'
}

function depSucceeded(tasks: ImplementationTask[], id: string): boolean {
  return tasks.find((task) => task.id === id)?.status === 'succeeded'
}

/**
 * 从就绪任务里挑一波。
 *
 * **写任务一波最多一个**：项目工作区没有隔离，两个写会话并发会互相覆盖文件、
 * 抢锁文件、彼此把测试改成不通过。只读任务可以并行，受同一批的并发上限约束。
 */
function pickWave(ready: ImplementationTask[], maxWave: number): ImplementationTask[] {
  const write = ready.filter((task) => task.writeScope === 'project')
  const readonly = ready.filter((task) => task.writeScope !== 'project')
  const picked: ImplementationTask[] = []
  // 就绪的写任务按顺序来，一次一个；剩下的名额给只读任务。
  if (write.length > 0) picked.push(write[0]!)
  for (const task of readonly) {
    if (picked.length >= maxWave) break
    picked.push(task)
  }
  return picked
}

/**
 * 把一个 patch 应用到任务上，返回新对象。
 *
 * 负责人有两条入口：`ownerExpertId`（枚举 id，界面下拉用的就是它）与
 * `ownerAgentId`（名字，旧数据与手工输入）。给了 id 就按 id 回填名字，两者
 * 永远一致；只改名字时把 id 清掉，避免「显示甲、实际派乙」。
 */
function applyTaskPatch(
  target: ImplementationTask,
  patch: AnalysisTaskPatch,
  ids: Set<string>,
  experts: ExpertBrief[],
  now: number,
): ImplementationTask {
  const title = patch.title === undefined ? target.title : patch.title.trim()
  const objective = patch.objective === undefined ? target.objective : patch.objective.trim()
  if (!title) throw new Error(`任务 ${target.id} 的标题不能为空`)
  if (!objective) throw new Error(`任务 ${target.id} 的目标不能为空`)

  const dependencies: string[] = (patch.dependencies ?? target.dependencies)
    .map((dep: string) => dep.trim())
    .filter((dep: string) => dep.length > 0 && dep !== target.id && ids.has(dep))
  const allowedTools: string[] = [
    ...new Set((patch.allowedTools ?? target.allowedTools).map((tool: string) => tool.trim())),
  ].filter(Boolean)
  const writeScope =
    patch.writeScope === 'project' ? 'project' : patch.writeScope === 'readonly' ? 'readonly' : target.writeScope

  let ownerExpertId = target.ownerExpertId
  let ownerAgentId = patch.ownerAgentId === undefined ? target.ownerAgentId : patch.ownerAgentId.trim()
  if (patch.ownerExpertId !== undefined) {
    const wanted = patch.ownerExpertId.trim()
    if (!wanted) {
      ownerExpertId = undefined
      ownerAgentId = ''
    } else {
      const expert = experts.find((item) => item.id === wanted)
      if (!expert) throw new Error(`任务 ${target.id} 的负责人不在本次专家阵容里，请重新选择`)
      ownerExpertId = expert.id
      ownerAgentId = expert.name
    }
  } else if (patch.ownerAgentId !== undefined) {
    // 只改了名字：id 若仍指向同名专家就保留，否则清掉，别让两个字段各说各话。
    const kept = ownerExpertId ? experts.find((item) => item.id === ownerExpertId) : undefined
    if (!kept || kept.name !== ownerAgentId) ownerExpertId = undefined
  }

  return {
    ...target,
    title,
    objective,
    // prompt 是「由结构化字段渲染的提示词」：字段变了，它跟着变；执行时仍写快照。
    prompt: objective,
    ownerAgentId,
    // 显式写 undefined 才能清掉旧 id：只 spread 空对象会把 target 的旧值留下来，
    // 于是「未指定」在界面上生效、派发时却仍按旧 id 找人。
    ownerExpertId,
    dependencies,
    expectedOutputs: patch.expectedOutputs ?? target.expectedOutputs,
    acceptanceCriteria: patch.acceptanceCriteria ?? target.acceptanceCriteria,
    verificationCommands: patch.verificationCommands ?? target.verificationCommands,
    allowedTools,
    writeScope,
    updatedAt: now,
  }
}

/** 按 id 批量改写任务，返回新数组（计划是持久化对象，不就地改）。 */
function patchTasks(
  state: AnalysisState,
  update: (task: ImplementationTask) => ImplementationTask,
): ImplementationTask[] {
  return (state.plan?.plan.tasks ?? []).map(update)
}

/** 把任务数组放回计划里，得到新的 state。 */
function withTasks(state: AnalysisState, tasks: ImplementationTask[]): AnalysisState {
  if (!state.plan) return state
  return { ...state, plan: { ...state.plan, plan: { ...state.plan.plan, tasks } } }
}

/**
 * 任务 reason 存的是子会话的结论原文，渲染端按 Markdown 展示。
 *
 * 不截断：这个字段就是任务的最终交付说明，经常带表格与代码块，任何上限都会
 * 把 Markdown 从中间切断，渲染出半张表。全文渲染在折叠区里，本身就有滚动边界。
 */
function trimReason(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n')
    .trim()
}
