import { MAX_EXPERTS_PER_ANALYSIS } from './expert'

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
  /**
   * 负责人的**显示名**（协调者写出的专家名）。
   *
   * 不保证等于任何配置里的专家名：模型可能简称成「前端专家」。真正的绑定在
   * 消费时用 {@link resolveTaskOwnerId} 解析，解析不出来就按「未指定角色」执行，
   * 界面会如实标注，而不是静默丢掉角色提示。
   */
  ownerAgentId: string
  /**
   * 负责人的**专家 id**，由协调者从宿主给出的 id 清单里直接选。
   *
   * 名字匹配（{@link resolveTaskOwnerId}）只是旧数据与模型漏写时的回退：简称、
   * 加后缀、两个人模糊命中都会让绑定落空，而 id 是枚举约束，写错就能当场发现。
   * 宿主解析时会校验它是否真在本会话阵容里，不在就退回名字解析。
   */
  ownerExpertId?: string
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

/**
 * 手动编辑计划任务时允许修改的字段。
 *
 * 状态、`prompt`、派发关系与提示词快照不在其中：它们由宿主维护，允许用户改会
 * 让「执行记录」和「计划」对不上。编辑会生成新的计划版本并让原审批失效。
 */
export interface AnalysisTaskPatch {
  title?: string
  objective?: string
  ownerAgentId?: string
  /** 直接指定负责人 id；空字符串表示「未指定」。 */
  ownerExpertId?: string
  dependencies?: string[]
  expectedOutputs?: string[]
  acceptanceCriteria?: string[]
  verificationCommands?: string[]
  allowedTools?: string[]
  writeScope?: ImplementationWriteScope
}

export interface AnalysisTaskEditInput {
  sessionId: string
  taskId: string
  patch: AnalysisTaskPatch
}

/**
 * 一次提交多项任务修改。
 *
 * 逐项调用 {@link AnalysisTaskEditInput} 会让「改 5 个任务」产生 5 个计划版本、
 * 5 次审批失效，历史里全是中间态。批量入口把整组 patch 合成**一个**新版本，
 * 审批只失效一次；任一项非法则整批拒绝，不留半改状态。
 */
export interface AnalysisTaskBatchEditInput {
  sessionId: string
  edits: Array<{ taskId: string; patch: AnalysisTaskPatch }>
}

/**
 * 分析用的专家摘要。
 *
 * 与 `ExpertProfile` 的区别：这是「会话当时用的角色定义」，只含参与分析与派发
 * 所需的最小字段。会话里存一份快照，专家之后被删除或改名也不会让旧对话跑出不同结果。
 */
export interface ExpertBrief {
  id: string
  name: string
  systemPrompt: string
  capabilities: string[]
  limitations: string[]
  allowedTools: string[]
  writeScope: ImplementationWriteScope
}

/** 一位专家不再可用的原因。 */
export type RetiredExpertReason = 'deleted' | 'disabled' | 'legacy'

/** 已失效的专家：只留名字与原因，供界面解释「少了谁」。 */
export interface RetiredExpert {
  id: string
  name: string
  reason: RetiredExpertReason
}

/**
 * 分析阶段。与设计文档 3.1 对齐，另加 `approved` 作为 P0 终点。
 *
 * `paused` 与 `verifying` 都已可用：前者在执行中按波次边界暂停，后者是执行完成后、
 * 用户确认验收前的人工关口。
 */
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

/** 一条提案证据：专家给出的路径 + 宿主核实结论。 */
export interface ProposalEvidence {
  /** 专家写出的路径原文（通常是项目相对路径）。 */
  path: string
  /** 宿主确认该路径在项目授权范围内且真实存在。 */
  verified: boolean
  /** 未核实的原因：越界、不存在或读取失败。 */
  note?: string
}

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
  /**
   * 专家声称读过的文件路径，以及宿主的核实结果。
   *
   * 「不要编造路径」写在提示词里只是承诺；这里由宿主在项目授权范围内逐条
   * 核对存在性，核不实的标出来，让用户知道哪句结论没有事实支撑。旧数据没有
   * 这个字段，界面按「未提供证据」处理。
   */
  evidence?: ProposalEvidence[]
  /**
   * 产出这份结论时的讨论轮次。
   *
   * 追问只定向给部分专家时，其余专家不会重新评估，这里的值会小于当前
   * `AnalysisState.rounds`——界面据此标注「沿用第 N 轮」，计划生成也据此把
   * 未回应最新问题的判断降为参考，不当作本轮结论。旧数据没有这个字段，读取时补 0。
   */
  round: number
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
  /** 生成这一版时的退回意见或说明；首版与普通重生成没有值。 */
  note?: string
}

/** 审批记录：绑定版本号与生成时刻的摘要。 */
export interface AnalysisApproval {
  version: number
  /** 计划摘要（目标 + 任务数），与版本号一起显示，防止「确认后又改了」。 */
  summary: string
  at: number
  /**
   * 用户在确认时主动跳过的任务。
   *
   * 这些任务在同一版本里被标成 `cancelled`，不参与派发：审批粒度从「整版通过」
   * 放宽到「选择要执行哪些」。没跳过时省略，旧数据读取不受影响。
   */
  skippedTaskIds?: string[]
}

export interface AnalysisState {
  sessionId: string
  stage: AnalysisStage
  /** 用户提交的原始需求。 */
  requirement: string
  expertIds: string[]
  /**
   * 创建时或最近一次手动调整阵容时的专家快照。
   *
   * 会话以它为真相：专家被删除、改名或重新编辑后，旧对话仍按当时的角色定义
   * 运行与展示。缺省（历史数据）时按当前配置解释，并在读取时回填一次。
   */
  expertsSnapshot?: ExpertBrief[]
  /** 已从配置里消失的专家：保留名字，让界面能解释阵容为什么少了人。 */
  retiredExperts?: RetiredExpert[]
  proposals: AnalysisProposal[]
  /** 当前草案；`awaiting_approval` 时它就是等待确认的那一版。 */
  plan?: PlanVersion
  /** 历史版本，含当前版本；被退回的草案留在这里便于对比。 */
  versions: PlanVersion[]
  approval?: AnalysisApproval
  /** 已用掉的讨论轮次（用户追问 / 要求专家互评都算一轮）。 */
  rounds: number
  /**
   * 协调者列出的待确认问题。
   *
   * `undefined` 表示还没让协调者列过；空数组表示列过但没有关键未知。两者要分开：
   * 前者界面上没有入口，后者要明确告诉用户「可以直接生成计划」。
   * 用户追问后再列，旧清单由新结果整体替换。
   */
  questions?: string[]
  /** 失败原因；`stage === 'failed'` 时有值。 */
  error?: string
  /**
   * 执行结束后的结果报告（纯文本）。
   *
   * 与计划分开保存：报告说的是**实际发生了什么**，计划说的是打算做什么。
   * 混在一起写会让「未执行的验证」看起来像已完成项。
   */
  report?: string
  /**
   * 独立验收子会话的真实执行结果。
   *
   * 与 `report` 分开：报告是给人读的汇总，这里是结构化事实（哪条命令真的跑了、
   * 退出码是多少）。执行子会话自报「测试通过」不算验收，只有宿主放行计划里
   * 申报过的命令、拿到真实退出码，才写进这里。
   */
  verification?: AnalysisVerification
  createdAt: number
  updatedAt: number
}

/** 一条验证命令的真实执行结果。 */
export interface VerificationCheck {
  /** 计划里申报的命令原文。 */
  command: string
  /** 这条命令来自哪个任务；整体回归项没有归属。 */
  taskId?: string
  /** 是否真的执行过。false 表示被拦下、跳过或子会话没跑。 */
  executed: boolean
  /** 真实退出码；未执行时缺省。 */
  exitCode?: number | null
  /** 退出码为 0 才算通过；未执行一律 false。 */
  passed: boolean
  /** 输出摘要或未能执行的原因。 */
  summary: string
}

/** 一次验收派发的结果。 */
export interface AnalysisVerification {
  at: number
  /** 承载验收的子会话；派发失败时缺省。 */
  childSessionId?: string
  /** ok＝全部申报命令都跑过；failed＝有命令失败或没跑成；skipped＝没有可验证命令。 */
  status: 'ok' | 'failed' | 'skipped'
  checks: VerificationCheck[]
  /** 宿主侧说明（如验收被停用、派发失败原因）。 */
  note?: string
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
  /** 让协调者列出会影响范围/验收的待确认问题（不生成计划）。 */
  QUESTIONS: 'analysis:questions',
  /** 续期：一期完成后基于当前计划追加下一期任务。 */
  CONTINUE_PLAN: 'analysis:continuePlan',
  /** 调整参与阵容（不触发新一轮评估；下一轮讨论与重新生成计划时生效）。 */
  SET_EXPERTS: 'analysis:setExperts',
  /** 手动编辑一个计划任务：生成新版本，原审批失效。 */
  EDIT_TASK: 'analysis:editTask',
  /** 一次提交多项任务修改：只生成一个新版本。 */
  EDIT_TASKS: 'analysis:editTasks',
  APPROVE: 'analysis:approve',
  /** 撤销确认：回到待审批，计划与任务不变（供确认后反悔用）。 */
  REVOKE_APPROVAL: 'analysis:revokeApproval',
  REQUEST_CHANGES: 'analysis:requestChanges',
  /** 开始派发执行：仅 `approved` 阶段，且与已确认的版本一致。 */
  START_EXECUTION: 'analysis:startExecution',
  /** 重试失败/阻塞的任务，或恢复被取消的执行（不会自动重试，必须显式触发）。 */
  RETRY_TASKS: 'analysis:retryTasks',
  /** 重派一位失败/超时的专家，不消耗讨论轮次。 */
  RETRY_PROPOSAL: 'analysis:retryProposal',
  CANCEL: 'analysis:cancel',
  /** 暂停：在当前波次跑完后停下，不中断正在跑的子会话。 */
  PAUSE: 'analysis:pause',
  /** 继续：从暂停处接着派发剩余待执行任务。 */
  RESUME: 'analysis:resume',
  /** 确认验收：全部任务执行完且无失败时，从 `verifying` 进入 `completed`。 */
  ACCEPT_VERIFICATION: 'analysis:acceptVerification',
  EXPORT: 'analysis:export',
  /** 读取宿主强制的执行预算。 */
  BUDGET: 'analysis:budget',
  /** 修改执行预算（设置页入口）。 */
  SET_BUDGET: 'analysis:setBudget',
} as const

export const ANALYSIS_PUSH = {
  /** 阶段或内容变化；渲染层据此重拉 state，不拼装增量。 */
  CHANGED: 'analysis:changed',
} as const

export interface AnalysisChangedPush {
  sessionId: string
  stage: AnalysisStage
}

/**
 * 讨论轮次上限。
 *
 * 设计文档 5.2 的初值是 2，但实际使用中两轮往往还没把范围问清就用完；追问已
 * 可定向到具体专家，成本低于早期「每次全员重评」，因此放宽到 4。
 */
export const MAX_ANALYSIS_ROUNDS = 4

/** 需求文本上限：再长就不是需求，而是一份文档。 */
export const ANALYSIS_REQUIREMENT_LIMIT = 4000

/**
 * 任务被取消的两种来源。
 *
 * 两者都表现为 `cancelled`，但恢复语义相反：「整次分析被取消」的任务可以在
 * 取消后继续执行，而「审批时被用户跳过」的任务不应因一次重试而静静复活。
 */
export const TASK_CANCELLED_BY_ANALYSIS = '用户取消本次需求分析'
export const TASK_SKIPPED_ON_APPROVAL = '用户确认计划时未批准这项任务'

/** 单次追问长度上限。 */
export const ANALYSIS_QUESTION_LIMIT = 2000

/** 协调者一次最多列出几个待确认问题：再多用户也答不完。 */
export const MAX_ANALYSIS_QUESTIONS = 5

/**
 * 宿主强制的执行预算。
 *
 * 计划里的 `budget` 是模型写的散文，读起来像承诺但不约束任何代码。真正生效的
 * 上限在这里：由用户在设置页调整、主进程在派发前读取，模型改不了它。
 */
export interface AnalysisBudget {
  /** 一次分析最多几位专家（同时是并发子会话上限）。 */
  maxExperts: number
  /** 最多几轮追问/讨论。 */
  maxRounds: number
  /** 一波最多派发几个子会话。 */
  maxPerWave: number
  /** 单波等待上限（分钟）：写任务要跑测试，也可能等一次方案审批。 */
  waveTimeoutMinutes: number
  /** 执行完成后是否派独立验收子会话跑计划申报的命令。 */
  runVerification: boolean
}

export const DEFAULT_ANALYSIS_BUDGET: AnalysisBudget = {
  maxExperts: MAX_EXPERTS_PER_ANALYSIS,
  maxRounds: MAX_ANALYSIS_ROUNDS,
  maxPerWave: 4,
  waveTimeoutMinutes: 20,
  runVerification: true,
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/**
 * 清洗预算：越界值收进合法区间，脏数据回落默认。
 *
 * 上限不是随便定的：`maxExperts`/`maxPerWave` 受 `MAX_CHILDREN_PER_PARENT` 约束，
 * 配得再大也会被派发层拒绝，不如在这里就拦住。
 */
export function sanitizeAnalysisBudget(value: unknown): AnalysisBudget {
  const record = (value ?? {}) as Partial<AnalysisBudget>
  return {
    maxExperts: clampInt(record.maxExperts, 1, MAX_EXPERTS_PER_ANALYSIS, DEFAULT_ANALYSIS_BUDGET.maxExperts),
    maxRounds: clampInt(record.maxRounds, 1, 8, DEFAULT_ANALYSIS_BUDGET.maxRounds),
    maxPerWave: clampInt(record.maxPerWave, 1, MAX_EXPERTS_PER_ANALYSIS, DEFAULT_ANALYSIS_BUDGET.maxPerWave),
    waveTimeoutMinutes: clampInt(record.waveTimeoutMinutes, 1, 60, DEFAULT_ANALYSIS_BUDGET.waveTimeoutMinutes),
    runVerification:
      typeof record.runVerification === 'boolean'
        ? record.runVerification
        : DEFAULT_ANALYSIS_BUDGET.runVerification,
  }
}

/** 负责人名字的归一化：忽略空白、大小写与常见分隔符。 */
function normalizeOwnerName(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s·・/\\|（）()【】\[\]]/g, '')
}

/** 去掉角色后缀，让「前端专家」与「前端与交互专家」能有共同的比较基准。 */
function stripRoleSuffix(text: string): string {
  return text.replace(/(专家|顾问|工程师|负责人|同学)$/u, '')
}

/**
 * 把任务里的负责人名字解析成专家 id。
 *
 * 协调者拿到的是专家名，写回任务时经常简称或加后缀（「前端专家」对应配置里的
 * 「前端与交互专家」）。严格相等会大量落空，于是分两步：先归一化后精确匹配，
 * 再退到去后缀的包含匹配，且**只有唯一候选**才认——两个人模糊命中时宁可不绑定，
 * 也不要把任务挂到错误角色上。
 */
export function resolveTaskOwnerId(
  owner: string,
  experts: ReadonlyArray<{ id: string; name: string }>,
): string | undefined {
  const target = normalizeOwnerName(owner)
  if (!target) return undefined

  const exact = experts.filter((expert) => normalizeOwnerName(expert.name) === target)
  if (exact.length === 1) return exact[0]?.id

  const core = stripRoleSuffix(target)
  if (core.length < 2) return undefined
  const fuzzy = experts.filter((expert) => {
    const other = stripRoleSuffix(normalizeOwnerName(expert.name))
    if (other.length < 2) return false
    return other.includes(core) || core.includes(other)
  })
  return fuzzy.length === 1 ? fuzzy[0]?.id : undefined
}
