/**
 * 需求分析会话的实施任务结构。
 *
 * 这不是 `SessionTaskItem`：后者是「这次对话做到第几步」的线性清单，随会话
 * 目录生灭，没有负责人、依赖和授权。这里描述的是**要派发给子会话执行的**
 * 任务，有 DAG 依赖、独立授权档位和提示词快照，属于编排层数据。
 *
 * 两者刻意不合并：把执行任务塞进步骤清单会让用户在输入框上方看到一张图，
 * 也会让两套状态机互相污染语义。
 */

/** 只描述档位，不描述「现在有没有拿到」——实际授权仍由 WorkspaceGrant 决定。 */
export type ImplementationWriteScope = 'readonly' | 'project'

/**
 * 任务状态。
 *
 * 与文档 7.3 一致，另补 `verifying`：子会话跑完不等于任务验收通过，中间
 * 必须有一段「按验收标准核对」的状态，否则失败的回归会被写成成功。
 */
export type ImplementationTaskStatus =
  | 'pending'
  | 'queued'
  | 'running'
  | 'verifying'
  | 'blocked'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export const IMPLEMENTATION_TASK_STATUSES: readonly ImplementationTaskStatus[] = [
  'pending',
  'queued',
  'running',
  'verifying',
  'blocked',
  'succeeded',
  'failed',
  'cancelled',
]

export function isImplementationTaskStatus(value: unknown): value is ImplementationTaskStatus {
  return (
    typeof value === 'string' &&
    (IMPLEMENTATION_TASK_STATUSES as readonly string[]).includes(value)
  )
}

/** 一项可以派发给子会话执行的实施任务。字段与文档 6.3 对齐。 */
export interface ImplementationTask {
  id: string
  /** 任务属于哪个计划版本；计划改版后旧任务的审批不再有效。 */
  planVersion: number
  title: string
  /** 这项任务要达成什么，渲染成提示词的「目标」段。 */
  objective: string
  /** 由结构化字段渲染出的完整提示词，直接作为子会话的用户消息。 */
  prompt: string
  ownerAgentId: string
  collaboratorAgentIds?: string[]
  /** 依赖的任务 id；只有它们全部 succeeded 才允许启动本任务。 */
  dependencies: string[]
  expectedOutputs: string[]
  acceptanceCriteria: string[]
  /** 实际执行的验证命令；报告里要与真实输出对照，不能照抄。 */
  verificationCommands?: string[]
  /** 允许的工具名；与运行时默认集合取交集。 */
  allowedTools: string[]
  writeScope: ImplementationWriteScope
  status: ImplementationTaskStatus
  /** 派发出去后创建的子会话；未派发时为空。 */
  childSessionId?: string
  /**
   * 实际发给子会话的提示词快照。
   *
   * 与 `prompt` 分开保存的原因：`prompt` 可以随计划修订而变，快照记录的是
   * 「执行那一刻到底收到了什么」，追溯时只能信快照。
   */
  promptSnapshot?: string
  /** 失败/阻塞原因；成功时为空。 */
  reason?: string
  createdAt: number
  updatedAt: number
}

/** 分析阶段。与设计文档 3.1 对齐，另加 `approved` 作为 P0 终点。 */
export type AnalysisStage =
  | 'analyzing'
  | 'planning'
  | 'awaiting_approval'
  /** P0 终点：计划已确认但本版不派发执行；P1 时从这里直接进入 executing。 */
  | 'approved'
  | 'executing'
  | 'verifying'
  | 'completed'
  | 'paused'
  | 'cancelled'
  | 'failed'

export const ANALYSIS_STAGES: readonly AnalysisStage[] = [
  'analyzing',
  'planning',
  'awaiting_approval',
  'approved',
  'executing',
  'verifying',
  'completed',
  'paused',
  'cancelled',
  'failed',
]

/** 专家对需求的适配度判断。没有分数：一个无依据的数字比一句话结论更难反驳。 */
export type ProposalFitness = 'suitable' | 'collaborative' | 'unsuitable'

export interface AnalysisProposal {
  expertId: string
  expertName: string
  /** 需求理解。 */
  understanding: string
  fitness: ProposalFitness
  /**
   * 可承担范围。
   *
   * 是**短条目列表**而不是一段话：一段 ① ② ③ 的密排文字在界面上既读不出层次，
   * 也无法逐条引用。老数据里的单行字符串在解析时会被当成一条。
   */
  scope: string[]
  expectedOutput: string
  assumptions: string[]
  risks: string[]
  dependencies: string[]
  verification: string[]
  /** 模型原始输出，始终保留：解析失败时它是唯一可读的证据。 */
  raw: string
  /** `failed` 表示这位专家没有给出可解析的提案；`timeout` 是宿主中止。 */
  status: 'ok' | 'failed' | 'timeout'
  /** 宿主中止原因或解析失败原因，供界面标注。 */
  reason?: string
  /**
   * 承载这份提案的专家子会话。
   *
   * 追问会重新派发一批子会话，旧的那批随即过期；记录 id 是为了在替换时把
   * 它归档——过程记录仍在，但不再占着会话列表的「最近」位置。
   */
  childSessionId?: string
}

/** 结构化实施计划。字段与设计文档 6.1 的十段一一对应。 */
export interface ImplementationPlan {
  /** 目标：要解决的问题与预期结果。 */
  goal: string
  /** 范围：明确要做的事。 */
  scope: string[]
  /** 明确不做的事；与 `scope` 分开，避免「没提到」被当成「不做」。 */
  outOfScope: string[]
  /** 现状与依据：确认的事实，与推断分开写。 */
  currentState: string[]
  /** 推荐方案与选择理由。 */
  approach: string
  alternatives: string[]
  /** 假设与待确认项。 */
  assumptions: string[]
  risks: string[]
  /** 专家分工；责任边界写在这里而不是任务里。 */
  roles: Array<{ name: string; responsibility: string }>
  tasks: ImplementationTask[]
  /** 测试与回归计划。 */
  verification: string[]
  /** 执行策略：串行/并行批次、冲突与失败处理。 */
  strategy: string
  /** 成本预算：专家数、轮次、并发与超时。 */
  budget: string
}

/** 一个计划版本。版本号单调递增，审批只认具体版本。 */
export interface PlanVersion {
  version: number
  createdAt: number
  /** 计划正文；`tasks` 已带 id、planVersion 与初始状态。 */
  plan: ImplementationPlan
  /** 生成这一版时使用的讨论轮次，便于判断「这一版基于多少信息」。 */
  rounds: number
}

/** 审批记录：绑定版本号与生成时刻的摘要。 */
export interface AnalysisApproval {
  version: number
  /** 计划摘要（目标 + 任务数），与版本号一起显示，防止「确认后又改了」。 */
  summary: string
  at: number
}

export interface AnalysisState {
  sessionId: string
  stage: AnalysisStage
  /** 用户提交的原始需求。 */
  requirement: string
  expertIds: string[]
  proposals: AnalysisProposal[]
  /** 当前草案；`awaiting_approval` 时它就是等待确认的那一版。 */
  plan?: PlanVersion
  /** 历史版本，含当前版本；被退回的草案留在这里便于对比。 */
  versions: PlanVersion[]
  approval?: AnalysisApproval
  /** 已用掉的讨论轮次（用户追问 / 要求专家互评都算一轮）。 */
  rounds: number
  /** 失败原因；`stage === 'failed'` 时有值。 */
  error?: string
  /**
   * 执行结束后的结果报告（纯文本）。
   *
   * 与计划分开保存：报告说的是**实际发生了什么**，计划说的是打算做什么。
   * 混在一起写会让「未执行的验证」看起来像已完成项。
   */
  report?: string
  createdAt: number
  updatedAt: number
}

/** 创建一次需求分析的输入。 */
export interface AnalysisCreateInput {
  projectId: string
  requirement: string
  expertIds: string[]
  /** 缺省沿用渠道列表第一个；与应用内新建会话的规则一致。 */
  channelId?: string
  modelId?: string
  /** 会话标题；缺省取需求前 30 字。 */
  title?: string
}

export interface AnalysisCreateResult {
  sessionId: string
  state: AnalysisState
}

/** 用户追问或要求专家讨论。 */
export interface AnalysisAskInput {
  sessionId: string
  question: string
  /** 指定回应的专家；缺省向全部已选专家提问。 */
  expertIds?: string[]
  /** 追加进本会话阵容的专家：他们本轮就参与评估，之后的轮次默认参与。 */
  addExpertIds?: string[]
  /** 从阵容移除的专家：已有提案保留展示，但本轮与之后的轮次不参与。 */
  removeExpertIds?: string[]
}

export const ANALYSIS_IPC = {
  CREATE: 'analysis:create',
  STATE: 'analysis:state',
  ASK: 'analysis:ask',
  DRAFT_PLAN: 'analysis:draftPlan',
  /** 续期：一期完成后基于当前计划追加下一期任务。 */
  CONTINUE_PLAN: 'analysis:continuePlan',
  /** 调整参与阵容（不触发新一轮评估；下一轮讨论与重新生成计划时生效）。 */
  SET_EXPERTS: 'analysis:setExperts',
  APPROVE: 'analysis:approve',
  REQUEST_CHANGES: 'analysis:requestChanges',
  /** 开始派发执行：仅 `approved` 阶段，且与已确认的版本一致。 */
  START_EXECUTION: 'analysis:startExecution',
  /** 重试失败/阻塞的任务（不会自动重试，必须显式触发）。 */
  RETRY_TASKS: 'analysis:retryTasks',
  CANCEL: 'analysis:cancel',
  EXPORT: 'analysis:export',
} as const

export const ANALYSIS_PUSH = {
  /** 阶段或内容变化；渲染层据此重拉 state，不拼装增量。 */
  CHANGED: 'analysis:changed',
} as const

export interface AnalysisChangedPush {
  sessionId: string
  stage: AnalysisStage
}

/** 讨论轮次上限：首版最多两轮主动讨论（设计文档 5.2）。 */
export const MAX_ANALYSIS_ROUNDS = 2

/** 需求文本上限：再长就不是需求，而是一份文档。 */
export const ANALYSIS_REQUIREMENT_LIMIT = 4000

/** 单次追问长度上限。 */
export const ANALYSIS_QUESTION_LIMIT = 2000
