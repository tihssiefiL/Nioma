import type { MemoryItem } from './memory'
import type { SelectedElementRequest } from './page'
import type { SelectionQuote } from './quote'
import type { ProjectLinkedRoot } from './project'
import type { ReferencePathInfo } from './reference'
import type { PluginRunConfig } from './plugin'
import type { SkillMeta } from './skill'
import type { SessionTaskItem, TodoItem } from './session'

export type AgentGrantSource =
  | 'project'
  | 'session-attachment'
  | 'session-reference'
  | 'general-workspace'
  /** 会话级临时目录授权（P0-B1）：内存状态，可撤销 / 过期。 */
  | 'session-temporary'

export interface AgentGrant {
  root: string
  mode: 'read' | 'write'
  /** Attachment roots stay separate from project roots in the runtime sandbox. */
  source?: AgentGrantSource
  /** 临时授权的稳定 id；运行时每次访问按它判断是否已被撤销 / 过期。 */
  grantId?: string
  /** 过期时间（epoch ms）；缺省不过期（项目 / 附件等长期授权）。 */
  expiresAt?: number
  /**
   * 限定文件集合（相对 root 的固定文件名，例如 package.json / bun.lock）。
   * 存在时只能访问这些文件，不能读同一目录下的其他文件。
   */
  files?: string[]
}

/**
 * 一轮运行的工具策略。
 *
 * 只做收窄：从该 run 的默认集合里减掉，不能凭空加出默认集合以外的工具。
 * 与 `WorkspaceGrant` 叠加生效——白名单放了行，授权仍然会拒。
 */
export interface AgentToolPolicy {
  /** 只保留这些工具；缺省表示不按名字过滤。 */
  allow?: string[]
  /** 去掉这些工具；与 `allow` 同时存在时先 allow 后 deny。 */
  deny?: string[]
}

export interface ChangedFile {
  path: string
  added: number
  removed: number
  /** Unified diff captured at turn completion; absent in legacy history. */
  diff?: string
  /** True when the persisted diff was capped to keep session logs bounded. */
  diffTruncated?: boolean
  /** True when the file did not exist before this turn (revert = delete). */
  isNew?: boolean
  /** Absolute path of the pre-turn backup; null/undefined for new files. */
  backupPath?: string | null
  /** SHA-256 of the file before the agent wrote it (null for new files). */
  beforeHash?: string | null
  /** SHA-256 of the content written by the agent; used to detect later edits. */
  afterHash?: string
  /** Absolute path of the post-write snapshot; null/undefined for legacy records. */
  afterBackupPath?: string | null
  /** True once the user has reverted this change. */
  reverted?: boolean
  /** 软链接写入时的真实目标路径（撤销/冲突检查按它定位，保留链接本身）。 */
  targetPath?: string
}

/**
 * `agent.send` 的结果。
 *
 * 咨询发生在主 run 之前，可能是整轮里最久的一段等待。用户在这段时间按停止时，
 * 这一轮根本不会起跑，所以用 `cancelled` 明确区分「停下来了」与「失败了」：
 * 调用方要恢复草稿、撤掉乐观回显，而不是弹一条红色错误。
 */
export type AgentSendResult = { runId: string } | { cancelled: true }

export interface AgentChannel {
  provider: string
  baseUrl: string
  modelId: string
  apiKey: string
}

/** A file or directory whose content is injected into the turn prompt.
 *  Directories carry a rendered tree listing instead of file content. */
export interface ContextFile {
  path: string
  kind: 'file' | 'dir'
  content: string
  truncated: boolean
}

/** Context assembled by the main process and injected ahead of each run. */
export interface AgentContext {
  projectInstructions?: string
  memory?: MemoryItem[]
  skills?: SkillMeta[]
  /**
   * 生效插件的非敏感配置（含默认值）。渲染为 `<plugin-config>` 块，供插件
   * 技能与快捷指令按用户当前配置执行；secret 永不进入这里。
   */
  pluginConfigs?: PluginRunConfig[]
  /**
   * The bound project's checklist. Injected so the model can answer "what is
   * left" without a tool round-trip; the tools stay authoritative for writes.
   */
  todos?: TodoItem[]
  /**
   * 本会话的步骤计划。注入后模型不用先调 task_list 就知道自己做到哪一步，
   * 但写入仍以工具为准。
   */
  tasks?: SessionTaskItem[]
  /** Per-turn @-mentioned files (session-level context). */
  sessionFiles?: ContextFile[]
  /** 本会话显式引用的外部路径；仅声明路径，不内联内容。 */
  referencePaths?: ReferencePathInfo[]
  /** 绑定项目引用的外部工作区；只读或已人工授权读写。 */
  linkedRoots?: ProjectLinkedRoot[]
  /**
   * 本轮由 `#专家` 触发的顾问建议（只读子会话产出）。
   * 注入为参考意见：专家只给判断，实施仍由主 Agent 完成。
   */
  advisorAdvice?: { expertName: string; advice: string }
  /**
   * 用户在本轮点选的页面元素（可多条，各带一条需求）。
   *
   * 只对这一轮成立：它是「我说的就是这个元素」的强信号，用来替代
   * 「那个红色的价格」这类没法唯一定位的描述。
   */
  selectedElements?: SelectedElementRequest[]
  /**
   * 用户从对话历史里划选并引用的原文（可多段）。
   *
   * 只对这一轮成立：它是「我问的是这段」的强信号，随本轮提示词注入，
   * 不改变后续轮次的上下文。
   */
  selectedQuotes?: SelectionQuote[]
}

export interface ProjectJob {
  id: string
  sessionId: string
  command: string
  startedAt: number
  finishedAt?: number
  status: 'running' | 'done' | 'failed' | 'cancelled'
}

export const AGENT_IPC = {
  JOBS: 'agent:jobs',
  CANCEL_JOB: 'agent:cancelJob',
  SEND: 'agent:send',
  /**
   * 继续被模型生成中断的轮次（第二十一轮）：校验会话状态后基于原目标、计划、
   * 已完成步骤、文件改动与未解决失败生成有界恢复上下文，开一个新 runId 的新轮次，
   * 原失败轮次保持不变。不会重发原始用户消息，也不重放残缺工具参数。
   */
  CONTINUE: 'agent:continue',
  /**
   * 查询当前分支每个中断轮次的恢复资格（第二十一轮收尾）：Renderer 与主进程
   * 使用同一份判定结果，历史分页/开关会话/重启/分叉/回退后都以主进程真实分支为准。
   */
  RECOVERY_STATE: 'agent:recoveryState',
  STEER: 'agent:steer',
  STOP: 'agent:stop',
  EVENT: 'agent:event',
  POLL: 'agent:poll',
  /** 运行时事件队列统计（诊断/基准）：只读，不消费事件。 */
  QUEUE_STATS: 'agent:queueStats',
  /** 运行时进程（Agent utilityProcess）资源与堆内存计数。 */
  RESOURCES: 'agent:resources',
  /**
   * 渲染层刷新后的进行中轮次恢复：主进程把该会话当前 run 的累计快照作为
   * `run.snapshot` 事件推进轮询队列；没有进行中的 run 则什么都不发。
   */
  RECOVER: 'agent:recover',
  /** Outstanding approval / ask-user interactions (renderer reload recovery). */
  PENDING: 'agent:pending',
  /** Answer one interaction: approval decision or ask-user answers. */
  RESPOND: 'agent:respond',
  /**
   * 声明当前正在展示的交互：主进程只对这一条计时，并冻结其它排队/暂停项的
   * 剩余时间。刷新后重新声明同一条不会重置已消耗的时间。
   */
  ACTIVATE: 'agent:activate',
  /** Current context occupancy of one session (ring under the composer). */
  PROMPT_INSPECT: 'agent:prompt-inspect',
  /** 执行记录/执行详情：快照、事件与请求详情、差异、设置、统计、清理、导出。 */
  EXECUTION_TIMELINE: 'agent:execution-timeline',
  CONTEXT: 'agent:context',
  /** Manually compact one session's history; the result arrives as an event. */
  COMPACT: 'agent:compact',
  /** 本会话仍然有效的授权（“本会话”审批与方案跳过），供撤回列表读取。 */
  GRANTS: 'agent:grants',
  /** 撤回一条会话授权：只影响后续询问，已执行的命令不会回滚。 */
  REVOKE_GRANT: 'agent:revoke-grant',
  /**
   * 开启/关闭完全自动模式：本轮会话里的审批、方案门禁与 Agent 提问全部自动通过。
   * 只存内存，随会话删除或应用退出消失；撤销走 REVOKE_GRANT（auto-all）。
   */
  SET_AUTO_MODE: 'agent:set-auto-mode',
  /** 所有会话的排队快照（桌面与手机共用同一队列，主进程唯一调度）。 */
  QUEUE_LIST: 'agent:queueList',
  /** 桌面渲染层追加一条排队消息（增量操作：不与手机追加互相覆盖）。 */
  QUEUE_APPEND: 'agent:queueAppend',
  /** 暂停 / 继续某会话的排队（继续时显式带 resume）。 */
  QUEUE_PAUSED: 'agent:queuePaused',
  /** 编辑某一条排队消息（按队列项 id 定位）。 */
  QUEUE_EDIT: 'agent:queueEdit',
  /** 上移某一条排队消息到指定位置（按队列项 id 定位）。 */
  QUEUE_MOVE: 'agent:queueMove',
  /** 移除某一条排队消息（按队列项 id 定位）。 */
  QUEUE_REMOVE: 'agent:queueRemove',
  /** 清空某会话的排队（与停止当前轮次是两个动作）。 */
  QUEUE_CLEAR: 'agent:queueClear',
  /** 会话被删除：去掉该会话的排队。 */
  QUEUE_DROP: 'agent:queueDrop',
} as const

/** “继续任务”入参（桌面）：缺省继续最近一个可恢复的中断轮次。 */
export interface AgentContinueInput {
  sessionId: string
  /** 指定要继续的中断轮次；缺省取最后一个失败/中断轮次。 */
  turnId?: string
}

/**
 * 当前分支的恢复资格快照（主进程权威结果）。
 *
 * `unavailableReasons` 只包含当前分支上已有结构化/兼容错误、但主进程判定不可继续
 * 的轮次；Renderer 不再自行猜测列表最后一项。`blockedReason` 表示会话级阻塞
 * （运行中、结算中、待补偿），此时即使本轮本身可恢复也不能启动继续任务。
 */
export interface TurnRecoveryState {
  sessionId: string
  lastTurnId: string | null
  eligibleTurnId: string | null
  unavailableReasons: Record<string, string>
  blockedReason?: string
}

/** main → renderer：排队快照变化（任一入口改动后广播；空队列不再列出）。 */
export const AGENT_PUSH = {
  QUEUE: 'agent:queue',
  /** 会话授权清单变化（手机或另一入口切了完全自动模式）：payload `{ sessionId }`。 */
  GRANTS: 'agent:grantsChanged',
} as const

/** 排队中的一条消息（id 与手机会话追加的 queueId 对齐）。 */
export interface TurnQueueItem {
  id: string
  text: string
}

/** 主进程持有的排队快照：桌面渲染层与手机看到的同一份。 */
export interface TurnQueueSnapshot {
  sessionId: string
  items: TurnQueueItem[]
  paused: boolean
  /** 电脑端正在发出队首这一条。 */
  sending: boolean
  /**
   * 当前会话调度状态（第十八轮统一资格判断）：idle / running / settling /
   * pending-recovery / paused / stopped / failed / ready-for-next-turn。
   */
  dispatchState?: string
  /** 队列被阻塞时的可读原因（例如终态历史待补偿、等待用户继续）。 */
  blockedReason?: string
}

/**
 * 桌面渲染层的排队增量操作入参。
 *
 * 队列由主进程持有：桌面与手机（`sessions/enqueue`）各自动作都只作用在真实队列上，
 * 不再用旧快照整体覆盖（否则手机刚追加的消息会被旧快照冲掉）。
 */
export interface TurnQueueAppendInput {
  sessionId: string
  text: string
}

export interface TurnQueueSetPausedInput {
  sessionId: string
  paused: boolean
  /** 用户在本轮失败/停止之后显式点「继续」：允许在非 done 状态派发下一条。 */
  resume?: boolean
}

export interface TurnQueueEditInput {
  sessionId: string
  queueId: string
  text: string
}

export interface TurnQueueMoveInput {
  sessionId: string
  queueId: string
  /** 目标位置（从 0 开始，按队列项 id 重排，不依赖旧快照）。 */
  toIndex: number
}

export interface TurnQueueRemoveInput {
  sessionId: string
  queueId: string
}

export interface TurnQueueClearInput {
  sessionId: string
}

/**
 * One sub-task handed to a delegated child session.
 *
 * The child gets a fresh transcript and only this text as its task, so the task
 * must be self-contained: goal, scope, prohibitions and expected output.
 */
/**
 * 子 Agent 确定性角色（第十一轮）。
 *
 * 角色由父 Agent / 宿主显式声明，不调用模型进行分类：
 * - general：向后兼容的默认配置（不裁剪大部分工具，但仍隐藏递归委派工具）；
 * - explore：只读分析（搜索代码、阅读文件、定位问题），不提供写/编辑/命令；
 * - implement：实现型（读写与验证所需的授权工具）；
 * - verify：验证型（运行测试/构建/检查；注意测试命令也可能产生文件变化，
 *   不属于天然只读，仍受命令授权、审批与 WorkspaceGrant 约束）。
 */
export const DELEGATION_ROLES = ['general', 'explore', 'implement', 'verify'] as const
export type DelegationRole = (typeof DELEGATION_ROLES)[number]

export const DELEGATION_ROLE_LABELS: Record<DelegationRole, string> = {
  general: '通用',
  explore: '只读分析',
  implement: '实现',
  verify: '验证',
}

export function isDelegationRole(value: unknown): value is DelegationRole {
  return typeof value === 'string' && (DELEGATION_ROLES as readonly string[]).includes(value)
}

/**
 * 有限的确定性验收条件（只做文件/只读/配置验证断言，不执行任意命令）。
 * 路径必须是项目相对路径；越出授权目录或绝对路径一律判失败。
 */
export interface DelegationAcceptance {
  /** 任务完成后这些文件必须存在（项目相对路径）。 */
  expectedFiles?: string[]
  /** 任务完成后这些文件必须实际被本子会话修改（出现在变更记录里）。 */
  changedFiles?: string[]
  /** 只读任务断言：本轮不得产生任何文件修改。 */
  requireReadOnly?: boolean
}

export interface DelegationTask {
  task: string
  /** Sidebar title for the child; derived from `task` when absent. */
  title?: string
  /** What the parent needs back; appended to the child's prompt. */
  expectedOutput?: string
  /**
   * Output truncation limit for this task, overriding the global 4000-char cap.
   *
   * 结论型子任务只需要片段；但消费程序化输出（如协调者汇总的计划 JSON）时，
   * 4000 字会把截断的 JSON 交给解析器，谁也救不回来。给这类任务放宽，
   * 上限仍由宿主控制：不超过它就不会有不受限的回传。
   */
  outputLimit?: number
  /** 子任务角色；缺省兼容旧调用（general）。 */
  role?: DelegationRole
  /** 有限的结构化验收条件；缺省不配置。不支持任意命令。 */
  acceptance?: DelegationAcceptance
  /** 批次内任务标识（第十二轮）；缺省按顺序生成 t1..tn。 */
  taskId?: string
  /** 依赖的 taskId 列表；前置成功后才会启动。 */
  dependsOn?: string[]
  /** 声明读取路径（仅调度提示，不作为安全授权依据）。 */
  readPaths?: string[]
  /** 声明写入路径（仅调度提示；未声明路径仍由底层文件冲突保护兜底）。 */
  writePaths?: string[]
}

export type DelegationStatus = 'done' | 'failed' | 'stopped' | 'timeout' | 'blocked'

/**
 * Default whole-batch deadline. Shared so the runtime's host-call timeout and
 * the host's own cancellation deadline cannot drift apart.
 */
export const DELEGATION_DEFAULT_TIMEOUT_MS = 60 * 60_000

/**
 * What the parent's tool call receives for one child.
 *
 * The contract is deliberately narrow: a *conclusion*, an optional host-side
 * *reason* it did not finish, and which of the four stop states it ended in
 * (`status`). The child's transcript never crosses this boundary — that is what
 * makes delegation cheaper than doing the work inline.
 */
export interface DelegationOutcome {
  childSessionId: string
  title: string
  /** How the child ended. This is the stop reason; there is no second field for it. */
  status: DelegationStatus
  /**
   * The child's conclusion: what it decided or produced, truncated.
   * Empty when it ended without saying anything.
   */
  output: string
  /**
   * Why the host gave up on this child (start failure, runtime error, deadline).
   * Bounded and stripped of absolute paths, because it is usually a raw error
   * string and the parent should not inherit local filesystem details.
   * Absent when the child finished on its own, with or without output.
   */
  diagnostic?: string
  durationMs: number
  /**
   * 子会话本轮的结构化完成证据（M6.5）：未解决失败数、验收状态等。
   * 父会话据此判断「子 Agent 说完成了」是否真的干净完成；旧宿主缺省。
   */
  outcome?: import('./runtime').TurnOutcomeSummary
  /** 子任务角色（第十一轮）；旧记录缺省按 general 解释。 */
  role?: DelegationRole
  /** 结构化交付证据（第十一轮）：区分运行结束 / 工具成功 / 有交付物 / 通过验收 / 未验证。 */
  delivery?: DelegationDelivery
  /** 子任务的 Token / 费用事实（缺失时 available=false，不用 0 冒充）。 */
  usage?: DelegationUsageSummary
  /** 任务标识（第十二轮）。 */
  taskId?: string
  /** 等待并发资源/依赖/冲突造成的排队时长。 */
  queueWaitMs?: number
  /** 未启动原因（依赖失败/并发取消等）。 */
  blockedReason?: string
  /** 同批次完全重复任务复用来源。 */
  deduplicatedFrom?: string
}

export type DelegationDeliveryStatus =
  | 'verified'
  | 'unverified'
  | 'partial'
  | 'failed'
  | 'cancelled'
  | 'timeout'
  | 'conflict'
  | 'blocked'
  | 'none'

export interface DelegationAcceptanceResult {
  configured: boolean
  /** null：未配置或证据不足无法判定。 */
  passed: boolean | null
  checkedFiles: string[]
  missingExpectedFiles: string[]
  unchangedExpectedFiles: string[]
  readOnlyViolations: string[]
  verification: import('./runtime').TurnOutcomeSummary['verification']
}

export interface DelegationDelivery {
  status: DelegationDeliveryStatus
  role: DelegationRole
  /** 子会话运行终态（不代表任务已通过验收）。 */
  runStatus: 'done' | 'failed' | 'stopped' | 'timeout'
  /** 子会话实际修改的文件（项目内相对路径，按变更记录）。 */
  changedFiles: string[]
  acceptance: DelegationAcceptanceResult
  /** 关键失败/阻塞摘要（不伪造成功）。 */
  failures: string[]
  /** 回传文本是否发生截断（截断时保留失败证据与状态）。 */
  truncated: boolean
  /** 状态判定依据的一句话说明。 */
  note: string
}

export interface DelegationUsageSummary {
  /** usage 是否可用；缺失/未上报时 false，不用 0 冒充。 */
  available: boolean
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  totalTokens?: number
  /** 费用金额；缺失不填（不用 0 冒充）。 */
  cost?: number
  currency?: 'CNY' | 'USD'
  /** reported=渠道回报；official/catalog=按官方或目录单价估算。 */
  costSource?: 'reported' | 'official' | 'catalog'
  modelId?: string
  incomplete?: boolean
}

/**
 * 子会话的写入档位。
 *
 * 刻意不由模型选择：`delegate_agent` 的工具参数里没有这个字段，档位只能由宿主
 * 在派发时决定。只读档位同时禁用写类工具，否则「分析阶段不改代码」只是提示词
 * 里的承诺——`bash` 不检查 grant 的 mode，能直接删文件。
 */
export type ChildWriteScope = 'readonly' | 'project-write'

/**
 * 一批子会话的执行策略。
 *
 * `writeScope` 必填：没有默认值，新增调用点必须显式表态，避免静默拿到写权限。
 */
export interface ChildRunPolicy {
  writeScope: ChildWriteScope
  /** 宿主指定的子任务角色（task.role 优先）；缺省 general。 */
  role?: DelegationRole
  /** 角色指令，追加进子会话的系统提示；专家数字员工等角色化会话用它。 */
  rolePrompt?: string
  /** 工具策略；只读档位会自动排除写类工具，这里列出的也会叠加收窄。 */
  toolPolicy?: AgentToolPolicy
  /**
   * 命令白名单：只放行这些命令（按规范化文本精确比对），其余一律拒绝。
   *
   * 用于验收子会话这类「只该跑计划里申报过的命令」的场景。它是比工具策略更细
   * 的一层：`bash` 仍在，但能跑什么由宿主枚举，模型不能自行扩展。缺省表示不限。
   * 持久 shell 不走这条校验，所以启用白名单时运行时会同时拿掉 shell 类工具。
   */
  commandAllowlist?: string[]
  /**
   * 宿主配置的自动验收命令（仅来自宿主策略，不接受子任务输出/模型参数）。
   * 通过现有 turn-verification 在子会话轮末执行，结果进入 TurnOutcomeSummary.verification。
   */
  verificationCommands?: string[]
}

/** Diagnostic detail is a hint for the parent, never a transcript. */
export const DELEGATION_DIAGNOSTIC_CHAR_LIMIT = 4096

/** The parent only ever sees this much of a child's answer. */
export const DELEGATION_OUTPUT_CHAR_LIMIT = 4000

/** 协调者等结构化输出任务的放宽上限：一份十项任务的紧凑 JSON 在这个量级。 */
export const DELEGATION_STRUCTURED_OUTPUT_CHAR_LIMIT = 16_000


export interface DelegationUsageTotals {
  /** 是否至少有一条可用 usage 数据。 */
  available: boolean
  /** 有子任务/父任务缺失 usage 或成本数据（不能当作完整合计）。 */
  incomplete: boolean
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  totalTokens?: number
  /** 仅统计已有成本数据；币种不一致时留空并标记 incomplete。 */
  cost?: number
  currency?: 'CNY' | 'USD'
}

export interface DelegationBatchChildSummary {
  childSessionId: string
  childRunId?: string
  title: string
  role: DelegationRole
  status: 'done' | 'failed' | 'stopped' | 'timeout' | 'blocked'
  taskId?: string
  dependsOn?: string[]
  writePaths?: string[]
  queueWaitMs?: number
  queueReason?: string
  blockedReason?: string
  deliveryStatus?: DelegationDeliveryStatus
  durationMs?: number
  startedAt?: number
  finishedAt?: number
  usage: DelegationUsageSummary
  truncated?: boolean
}

export type DelegationDecisionValue =
  | 'single'
  | 'delegate'
  | 'parallel'
  | 'sequential'
  | 'limited'
  | 'blocked'

export interface DelegationBatchSummary {
  /** 批次标识：沿用父 runId，便于与执行记录/日志一一对应。 */
  batchId: string
  parentSessionId: string
  parentRunId: string
  children: DelegationBatchChildSummary[]
  counts: {
    total: number
    done: number
    failed: number
    cancelled: number
    timeout: number
    verified: number
    unverified: number
    conflictOrPartial: number
    blocked: number
    queued: number
  }
  /** 子任务从最早开始到最晚结束的墙钟跨度（并行，不是逐个相加）。 */
  parallelWallClockMs: number
  /** 父任务从批次日开始到取回结果的等待时长（可用时）。 */
  parentWaitMs?: number
  /** 父 Agent 自身消耗。 */
  parentUsage: DelegationUsageSummary
  /** 子任务累计消耗（不含父）。 */
  childUsage: DelegationUsageTotals
  /** 父任务整体消耗 = 父自身 + 子任务累计（不重复累计）。 */
  totalUsage: DelegationUsageTotals
  /** 是否所有子任务都已有可用 usage 与成本（缺失时为 false）。 */
  complete: boolean
  /** 确定性委派决策与原因（第十二轮）。 */
  decision?: DelegationDecisionValue
  decisionReasons?: string[]
  generatedAt: number
}
