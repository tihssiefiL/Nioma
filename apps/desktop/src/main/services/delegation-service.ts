import { randomUUID } from 'node:crypto'
import {
  describeError,
  providerRequiresKey,
  type AgentChannel,
  type AgentContext,
  type AgentGrant,
  type AgentToolPolicy,
  type ChildRunPolicy,
  type ChildWriteScope,
  type DelegationAcceptance,
  type DelegationDelivery,
  type DelegationOutcome,
  type DelegationRole,
  type DelegationTask,
  type DelegationUsageSummary,
  type RuntimePayloadMap,
  type TurnOutcomeSummary,
  type Usage,
  DELEGATION_DEFAULT_TIMEOUT_MS,
  DELEGATION_DIAGNOSTIC_CHAR_LIMIT,
  DELEGATION_OUTPUT_CHAR_LIMIT,
} from '@nioma/protocol'
import type { AttachmentService } from './attachment-service'
import type { ChannelService } from './channel-service'
import type { MemoryStore } from './memory-store'
import { contextMemories } from './memory-retrieval'
import type { ProjectSessionStore } from './project-session-store'
import { projectGrants } from './project-session-store'
import { hashFileVersions, type FileVersionIo, type FileVersionSnapshot } from './file-version'
import type { WorkspaceGrant } from './workspace'
import { readProjectInstructions } from './project-instructions'
import {
  assertWorkspaceActive,
  workspaceRootOf,
} from './workspace-authorization'
import type { SessionLog } from './session-log'
import type { SessionTaskStore } from './session-task-store'
import type { SkillStore } from './skill-store'
import type { PluginManager } from './plugins/plugin-manager'
import { buildPluginRunPlan, mergePluginSkills, pluginOnlyMcpPlan } from './plugin-run'
import type { ProjectTodoStore } from './project-todo-store'
import {
  restrictGrantsToRead,
  resolveChildRoleConfig,
  type EffectiveChildRole,
} from './child-session-policy'
import { evaluateChildDelivery } from './delegation-delivery'
import { trimChildMemories, trimChildSkills, trimChildTasks, trimChildTodos } from './child-context'
import { summarizeUsage, type BatchChildMeta, type BatchMeta } from './delegation-batch'
import {
  DelegationConcurrencyGovernor,
  type DelegationLimits,
} from './delegation-governor'
import {
  batchHasDeclaredConflict,
  decideDelegation,
  delegationFingerprint,
  normalizeDelegationPlan,
  taskRequestsFreshRun,
  type DelegationDecision,
  type NormalizedDelegationTask,
} from './delegation-policy'

/**
 * Delegation 只用到的交互 broker 切面。按结构类型声明，避免为传一个
 * “父会话全自动状态往下带”而引入对 InteractionBroker 实现的编译依赖。
 */
export interface DelegationInteractions {
  inheritAutoMode(childId: string, parentId: string): void
}

/** The slice of the runtime a delegation needs; tests substitute a fake. */
export interface DelegationRuntime {
  startRun(input: RuntimePayloadMap['startRun']): Promise<{ runId: string }>
  cancelRun(runId: string): Promise<void>
}

export interface DelegationDeps {
  store: ProjectSessionStore
  sessionLog: SessionLog
  runtime: DelegationRuntime
  /** 完全自动模式继承用。生产里由 index.ts 在 broker 建好后注入；测试可省略。 */
  interactions?: DelegationInteractions
  channels: ChannelService
  memory: MemoryStore
  skills: SkillStore
  /** 插件系统：子会话继承项目生效插件的能力。 */
  plugins?: PluginManager
  todos?: ProjectTodoStore
  tasks?: SessionTaskStore
  attachments?: AttachmentService
  /**
   * 子会话 run 启动后可选的登记钩子（第四轮）：让主进程把父 run 的记忆写入上限
   * 继承给子 run——子 Agent 不能越过父轮的用户限定扩大记忆作用域。
   */
  onChildRunStarted?: (info: {
    parentSessionId: string
    parentRunId: string
    childSessionId: string
    childRunId: string
  }) => void
  /** Injectable for tests; production uses UUIDs and the wall clock. */
  newId?: () => string
  now?: () => number
  /** 并发/排队上限覆盖（测试用）；缺省用保守默认值。 */
  limits?: Partial<DelegationLimits>
  /** 文件版本探针 IO 覆盖（测试用于证明未授权路径从未被读取）。 */
  fileVersionIo?: Partial<FileVersionIo>
}

/** How many children one parent may run at once. */
export const MAX_CHILDREN_PER_PARENT = 4
/** Whole-batch deadline. A child beyond this is stopped and reported as timeout. */
export const DELEGATION_TIMEOUT_MS = DELEGATION_DEFAULT_TIMEOUT_MS
const CHILD_IDLE_MS = 10 * 60_000
/** Sidebar title budget, matching the auto-title rule for fresh sessions. */
const TITLE_CHAR_LIMIT = 30

type ChildStatus = 'queued' | 'starting' | 'running' | 'done' | 'failed' | 'stopped' | 'timeout' | 'blocked'

interface ChildRun {
  watchIdle?: boolean
  idleTimer?: ReturnType<typeof setTimeout>
  childSessionId: string
  parentSessionId: string
  /** Run that asked for this child; stopping it stops the child. */
  parentRunId: string
  /** 单次 delegateWith 批次的唯一键：超时/单批次取消只作用于本批次。 */
  batchKey: string
  title: string
  startedAt: number
  status: ChildStatus
  runId?: string
  /** 任务指定的输出上限；未指定时用全局 4000 字。 */
  outputLimit?: number
  output?: string
  diagnostic?: string
  finishedAt?: number
  outcome?: TurnOutcomeSummary
  role: DelegationRole
  acceptance?: DelegationAcceptance
  changedFiles: string[]
  outputTruncated: boolean
  runStatus?: 'done' | 'failed' | 'stopped'
  usage?: DelegationUsageSummary
  delivery?: DelegationDelivery
  projectRoot: string
  resolve: (outcome: DelegationOutcome) => void
  taskId: string
  dependsOn: string[]
  readPaths: string[]
  writePaths: string[]
  queueWaitMs?: number
  queueReason?: string
  blockedReason?: string
  recentKey?: string
  launchArgs?: ChildLaunchArgs
}

interface ChildLaunchArgs {
  prompt: string
  channel: AgentChannel
  projectRoot: string
  projectId: string
  parentSessionId: string
  policy: ChildRunPolicy
  roleConfig: EffectiveChildRole
}

interface RecentTaskRecord {
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'blocked'
  childSessionId: string
  projectRoot: string
  readPaths: string[]
  writePaths: string[]
  /** 有效写档位是否为只读；仅只读且无写路径的任务允许完成后跨批次复用。 */
  readOnly: boolean
  /** 只读任务的入口版本快照（异步、授权受限）；await 前禁止复用判断。 */
  versionPending?: Promise<FileVersionSnapshot>
  at: number
}

/**
 * Replace absolute paths in a host-side failure reason with their last segment.
 *
 * Diagnostics are raw error strings, so they leak `~/.nioma` layout, project
 * roots and temp directories into the parent's context. The parent cannot act on
 * an absolute path — the child's own session already holds it — so keeping only
 * the file name preserves the meaning and drops the leak.
 */
function stripAbsolutePaths(text: string): string {
  return text
    .replace(/\/(?:[^\s/]+\/)+([^\s/]+)/g, '$1')
    .replace(/[A-Za-z]:\\[^\s]*(\\|$)/g, (match) => match.split(/[\\/]/).filter(Boolean).pop() ?? match)
}

/** Bound and redact a host-side reason before it reaches the parent. */
export function sanitizeDiagnostic(
  text: string,
  limit: number = DELEGATION_DIAGNOSTIC_CHAR_LIMIT,
): string {
  const flat = stripAbsolutePaths(text).replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  return `${flat.slice(0, limit)}…`
}

/**
 * Delegated child sessions: the machinery behind `delegate_agent`.
 *
 * A child is a **real session** — its own record, its own Pi transcript, its own
 * `events.jsonl` — so the user can open it later and see exactly what ran. The
 * parent never receives that transcript: it gets a bounded summary, which is the
 * whole point of delegating (keep the parent's context clean).
 *
 * Children run concurrently with the parent (the runtime supports several runs
 * now), so `delegateAgents` is a barrier: spawn N, wait for all, hand back one
 * result per child.
 */
export class DelegationService {
  private readonly children = new Map<string, ChildRun>()
  private readonly byRunId = new Map<string, string>()
  private readonly byParentRun = new Map<string, Set<string>>()
  /** 批次内的子会话集合（按 batchKey 隔离单批次超时/取消）。 */
  private readonly byBatchKey = new Map<string, Set<string>>()
  private batchSeq = 0
  /** 批次元数据：按唯一 batchKey 存放（父 run 结束前保留，有界），供费用/交付汇总消费。 */
  private readonly batches = new Map<string, BatchMeta>()
  /** 父 run → 其下所有批次 key（用于父任务整体取消/汇总）。 */
  private readonly batchKeysByParentRun = new Map<string, Set<string>>()
  /** 子 runId → 父批次归属（有界）：子 run.finished 记账时打上 parentRunId/batchId/role。 */
  private readonly childRunMeta = new Map<
    string,
    { parentRunId: string; batchId: string; role: DelegationRole; childSessionId: string }
  >()
  private readonly governor: DelegationConcurrencyGovernor
  /** 完全一致的跨批次委派记录（有界）：用于重复委派治理与文件版本失效判断。 */
  private readonly recentTasks = new Map<string, RecentTaskRecord>()

  constructor(private readonly deps: DelegationDeps) {
    this.governor = new DelegationConcurrencyGovernor(deps.limits ?? {})
  }

  /** 并发调度统计（诊断与评测用）。 */
  concurrencyStats() {
    return this.governor.stats()
  }

  /** 运行时异常退出/服务销毁时清理排队与占用（调用方应随后重建服务）。 */
  resetRuntimeState(): void {
    for (const child of [...this.children.values()]) {
      if (child.status === 'queued' || child.status === 'starting' || child.status === 'running') {
        this.settle(child, 'failed', { diagnostic: '运行时异常退出，已清理子任务占用' })
      }
    }
    this.governor.reset('runtime-reset')
  }

  /**
   * 后置注入交互 broker：broker 在本服务之后创建（主进程初始化顺序），
   * 和 attachmentService 的后置注入是同一个模式。注入前派发的子会话
   * 不继承全自动，等价于父会话没开。
   */
  setInteractions(interactions: DelegationInteractions): void {
    this.deps.interactions = interactions
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private newId(): string {
    return (this.deps.newId ?? randomUUID)()
  }

  /**
   * Spawn one child per task and wait until every one of them settles.
   *
   * Throws only for problems the model can act on (no project, depth exceeded,
   * too many running children); per-child failures come back as outcomes.
   *
   * This is the model-driven path (`delegate_agent`): children may write the
   * project, which is the behaviour it has always had. Host-side orchestrators
   * that need read-only children or a role prompt must call {@link delegateWith}.
   */
  async delegate(input: {
    sessionId: string
    runId: string
    items: DelegationTask[]
    timeoutMs?: number
  }): Promise<DelegationOutcome[]> {
    return this.delegateWith({ ...input, policy: { writeScope: 'project-write' } })
  }

  /**
   * Same as {@link delegate}, but with an explicit execution policy.
   *
   * `policy` is required on purpose: a caller that forgets it would silently
   * hand a child write access to the project, and "analyse only" flows cannot
   * afford that. The model never chooses this — it is not a tool argument.
   */
  async delegateWith(input: {
    sessionId: string
    runId: string
    items: DelegationTask[]
    timeoutMs?: number
    /**
     * 执行策略。传一份表示整批一样；传数组则按 `items` 下标对齐，
     * 用于「每位专家有自己的角色提示词与工具集」这类场景。
     * 数组长度必须与 `items` 一致——错位会把一个专家的权限发给另一个专家。
     */
    policy: ChildRunPolicy | ChildRunPolicy[]
    /**
     * 单个子会话落定时回调（下标与 `items` 对齐）。
     *
     * 需求分析靠它逐位落库：专家陆续回话时界面就能看到结论，而不是等最后
     * 一位（可能慢到超时）才算完。回调抛错不能影响批次结果。
     */
    onSettled?: (index: number, outcome: DelegationOutcome) => void
  }): Promise<DelegationOutcome[]> {
    const parent = this.deps.store.getSession(input.sessionId)
    if (!parent) throw new Error(describeError('DELEGATION_UNAVAILABLE', '会话不存在'))
    // One level only: a child delegating again would fan out without bound and
    // make the parent's wait impossible to reason about.
    if (parent.origin === 'child') throw new Error(describeError('DELEGATION_DEPTH'))
    if (parent.mode !== 'agent') {
      throw new Error(describeError('DELEGATION_UNAVAILABLE', '纯对话模式没有工具'))
    }

    const project = this.deps.store.getProject(parent.projectId)
    if (!project) throw new Error(describeError('DELEGATION_UNAVAILABLE', '会话没有绑定项目'))
    // 待重新绑定/授权的工作区不得通过子 Agent 间接获取权限或执行命令。
    assertWorkspaceActive(project, '派发子任务')
    const projectRoot = workspaceRootOf(project)

    // 校验任务计划：taskId 唯一、依赖存在、无自依赖/循环依赖；生成规范化路径提示。
    const rawTasks = Array.isArray(input.items) ? input.items : []
    const tasks = normalizeDelegationPlan(rawTasks.slice(0, MAX_CHILDREN_PER_PARENT), projectRoot)
    if (tasks.length === 0) throw new Error(describeError('DELEGATION_UNAVAILABLE', '没有可派发的任务'))

    const running = this.activeCountForParent(parent.id)
    if (running + tasks.length > MAX_CHILDREN_PER_PARENT) {
      throw new Error(
        describeError(
          'DELEGATION_LIMIT',
          `已有 ${running} 个子会话在运行，最多 ${MAX_CHILDREN_PER_PARENT} 个`,
        ),
      )
    }

    const channel = this.resolveChannel(parent.channelId, parent.modelId)

    const policies = Array.isArray(input.policy) ? input.policy : null
    if (policies && policies.length !== tasks.length) {
      throw new Error(
        describeError(
          'DELEGATION_UNAVAILABLE',
          `执行策略数量(${policies.length})与任务数量(${tasks.length})不一致`,
        ),
      )
    }
    const policyFor = (index: number): ChildRunPolicy => policies?.[index] ?? (input.policy as ChildRunPolicy)
    // 同一父 run 可能并发/连续发起多次 delegate_* 调用：每次调用独立批次键，
    // 单批次超时与单批次取消绝不能波及同父 run 的其他批次。
    const batchKey = `${input.runId}#batch-${++this.batchSeq}`

    // 确定性委派决策（仅记录/诊断；硬限制由运行时与实际排队执行）。
    const governorStats = this.governor.stats()
    const decision: DelegationDecision = decideDelegation({
      taskCount: tasks.length,
      hasDependencies: tasks.some((task) => task.dependsOn.length > 0),
      hasPathConflict: batchHasDeclaredConflict(tasks),
      activeForParent: running,
      activeForProject: governorStats.activeByProject[project.id] ?? 0,
      activeGlobal: governorStats.active,
      maxPerParent: this.governor.limits.maxPerParent,
      maxPerProject: this.governor.limits.maxPerProject,
      maxGlobal: this.governor.limits.maxGlobal,
      taskRoles: tasks.map((task) => task.role),
    })

    // 全结构指纹：task 原始空白/换行/缩进 + expectedOutput/outputLimit +
    // 实际角色/策略/工具授权 + 模型渠道 + 验收条件 + 声明路径 + 依赖。
    const fingerprints = tasks.map((task, index) =>
      this.fingerprintFor(task, policyFor(index), channel),
    )
    const freshRun = tasks.map((task) => taskRequestsFreshRun(task))

    // 批次内完全重复治理：结构与目标完全一致且非「明确要求再次独立执行」的任务
    // 只执行一次，其余复用其结果。
    const firstIndexByFingerprint = new Map<string, number>()
    const firstEntries: Array<{
      index: number
      task: NormalizedDelegationTask
      fingerprint: string
      policy: ChildRunPolicy
      child: ChildRun
      done: Promise<DelegationOutcome>
      launchArgs: ChildLaunchArgs
    }> = []
    const duplicateOf = new Map<number, number>()
    for (const [index, task] of tasks.entries()) {
      if (freshRun[index]) continue
      const fingerprint = fingerprints[index]!
      const first = firstIndexByFingerprint.get(fingerprint)
      if (first !== undefined) {
        duplicateOf.set(index, first)
      } else {
        firstIndexByFingerprint.set(fingerprint, index)
      }
    }

    // 跨批次重复治理：在创建任何子会话之前先检查，避免部分创建后失败泄漏。
    for (const [index, task] of tasks.entries()) {
      if (duplicateOf.has(index)) continue
      const duplicate = await this.findRecentDuplicate(
        parent.id,
        fingerprints[index]!,
        task,
        projectRoot,
        { freshRun: freshRun[index] === true },
      )
      if (duplicate) throw new Error(describeError('DELEGATION_DUPLICATE', duplicate))
    }

    // 创建本批次子会话（尚未启动；由依赖满足 + 并发槽位决定何时 launch）。
    for (const [index, task] of tasks.entries()) {
      if (duplicateOf.has(index)) continue
      const created = this.createChildRun({
        parent,
        projectRoot,
        projectId: project.id,
        channel,
        task,
        index,
        parentRunId: input.runId,
        batchKey,
        policy: policyFor(index),
        fingerprint: fingerprints[index]!,
      })
      // 显式设置预算的调用方（如需求分析）继续按自身批次截止时间执行。
      created.child.watchIdle = input.timeoutMs === undefined
      firstEntries.push({ index, task, fingerprint: fingerprints[index]!, policy: policyFor(index), ...created })
    }

    const batch = this.ensureBatch(input.runId, parent.id, batchKey)
    batch.decision = decision.decision
    batch.decisionReasons = decision.reasons

    const byTaskId = new Map<string, (typeof firstEntries)[number]>()
    for (const entry of firstEntries) byTaskId.set(entry.task.taskId, entry)
    // 重复请求的 taskId 也映射到首个真实执行条目，供依赖引用。
    for (const [dupIndex, firstIndex] of duplicateOf) {
      const firstEntry = firstEntries.find((entry) => entry.index === firstIndex)
      if (firstEntry) byTaskId.set(tasks[dupIndex]!.taskId, firstEntry)
    }

    // 依赖调度：前置任务未成功则标记 blocked；无关任务继续并行/排队。
    for (const entry of firstEntries) {
      const deps = entry.task.dependsOn
      if (deps.length === 0) {
        void this.queueChild(entry.child, entry.launchArgs!)
        continue
      }
      void (async () => {
        let blockedReason: string | undefined
        for (const depId of deps) {
          const depEntry = byTaskId.get(depId)
          if (!depEntry) {
            blockedReason = `依赖任务不存在：${depId}`
            break
          }
          const depOutcome = await depEntry.done
          const depFailed =
            depOutcome.status !== 'done' ||
            (depOutcome.delivery &&
              ['failed', 'cancelled', 'timeout', 'blocked', 'conflict'].includes(depOutcome.delivery.status))
          if (depFailed) {
            blockedReason = `前置任务 ${depId} 未成功（${depOutcome.status}${depOutcome.delivery ? `/${depOutcome.delivery.status}` : ''}）`
            break
          }
        }
        if (blockedReason) {
          this.blockChild(entry.child, blockedReason)
          return
        }
        await this.queueChild(entry.child, entry.launchArgs!)
      })()
    }

    // 结果数组按输入下标对齐；批次内重复项复用首个执行项的结果并显式标注。
    const outcomes: Promise<DelegationOutcome>[] = tasks.map((task, index) => {
      const dupFirst = duplicateOf.get(index)
      if (dupFirst !== undefined) {
        const entry = firstEntries.find((item) => item.index === dupFirst)!
        return entry.done.then((outcome) => ({
          ...outcome,
          taskId: task.taskId,
          title: childTitle(task, index),
          deduplicatedFrom: outcome.childSessionId,
        }))
      }
      return firstEntries.find((item) => item.index === index)!.done
    })

    const withCallbacks = outcomes.map((promise, index) => {
      if (!input.onSettled) return promise
      return promise.then((outcome) => {
        try {
          input.onSettled?.(index, outcome)
        } catch {
          // 回调是通知性质的；它出错不能让整个批次失败。
        }
        return outcome
      })
    })

    const deadline = input.timeoutMs ?? DELEGATION_TIMEOUT_MS
    return this.awaitAll(withCallbacks, deadline, batchKey)
  }

  /** 当前父会话占用的子任务（排队/启动中/运行中）数量。 */
  private activeCountForParent(parentSessionId: string): number {
    let count = 0
    for (const child of this.children.values()) {
      if (
        child.parentSessionId === parentSessionId &&
        (child.status === 'queued' || child.status === 'starting' || child.status === 'running')
      ) {
        count += 1
      }
    }
    return count
  }

  private recentKey(parentSessionId: string, fingerprint: string): string {
    return `${parentSessionId}|${fingerprint}`
  }

  private fingerprintFor(
    task: NormalizedDelegationTask,
    policy: ChildRunPolicy,
    channel: AgentChannel,
  ): string {
    const roleConfig = resolveChildRoleConfig({
      ...(task.role ? { taskRole: task.role } : {}),
      ...(policy.role ? { policyRole: policy.role } : {}),
      policy,
    })
    return delegationFingerprint(task, {
      policy,
      effective: {
        role: roleConfig.role,
        writeScope: roleConfig.writeScope,
        planApproval: roleConfig.planApproval,
        toolPolicy: roleConfig.toolPolicy,
        ...(roleConfig.rolePrompt ? { rolePrompt: roleConfig.rolePrompt } : {}),
      },
      channel: {
        provider: channel.provider,
        baseUrl: channel.baseUrl,
        modelId: channel.modelId,
      },
    })
  }

  /** 版本检查使用的授权：来自当前项目真实授权（只读验证版本，不绕过绑定状态）。 */
  private versionGrants(projectRoot: string, projectId?: string): WorkspaceGrant[] {
    if (projectId) {
      const project = this.deps.store.getProject(projectId)
      if (project) {
        assertWorkspaceActive(project, '校验子任务文件版本')
        const rootGrant = projectGrants(project).find((grant) => grant.source === 'project')
        if (rootGrant) {
          return [{ root: rootGrant.root, mode: 'read', source: 'project', grantedAt: 0 }]
        }
        return []
      }
    }
    return [{ root: projectRoot, mode: 'read', source: 'project', grantedAt: 0 }]
  }

  /**
   * 只读任务在入口处对声明路径建立受限版本基线与异步读取。
   * 不遍历项目、不读取未声明路径；大文件/未授权/不可读会返回不可验证快照。
   */
  private versionBaseline(
    task: NormalizedDelegationTask,
    readOnly: boolean,
    projectRoot: string,
  ): Promise<FileVersionSnapshot> | undefined {
    if (!readOnly || task.writePaths.length > 0) return undefined
    const paths = [...task.readPaths]
    if (paths.length === 0) return undefined
    return hashFileVersions({
      cwd: projectRoot,
      paths,
      grants: this.versionGrants(projectRoot),
      ...(this.deps.fileVersionIo ? { io: this.deps.fileVersionIo } : {}),
    })
  }

  private async findRecentDuplicate(
    parentSessionId: string,
    fingerprint: string,
    task: NormalizedDelegationTask,
    projectRoot: string,
    options: { freshRun?: boolean } = {},
  ): Promise<string | null> {
    if (options.freshRun) return null
    const record = this.recentTasks.get(this.recentKey(parentSessionId, fingerprint))
    if (!record) return null
    if (record.status === 'queued' || record.status === 'running') {
      return `等价子任务正在${record.status === 'queued' ? '排队' : '运行'}（子会话 ${record.childSessionId}）；请等待其结束或复用已有结果，不要重复派发。`
    }
    // 已成功完成：只允许「已证明只读 + 声明了读取路径 + 无写路径 + 版本可可靠确认且未变化」
    // 的任务复用；副作用任务、未声明路径或版本无法确认时一律允许重新执行。
    if (
      record.status === 'done' &&
      record.readOnly &&
      task.writePaths.length === 0 &&
      task.readPaths.length > 0
    ) {
      const baseline = await (record.versionPending ?? Promise.resolve(undefined)).catch(
        () => undefined,
      )
      if (!baseline || !baseline.verifiable || !baseline.digest) return null
      const current = await hashFileVersions({
        cwd: projectRoot,
        paths: task.readPaths,
        grants: this.versionGrants(projectRoot),
        ...(this.deps.fileVersionIo ? { io: this.deps.fileVersionIo } : {}),
      }).catch(() => undefined)
      if (!current || !current.verifiable || !current.digest) return null
      if (current.digest === baseline.digest) {
        return `等价只读子任务已完成且声明文件未发生变化（子会话 ${record.childSessionId}）；请直接复用已有结论，不要重复执行。`
      }
    }
    return null
  }

  private recordRecent(key: string, record: Omit<RecentTaskRecord, 'at'>): void {
    this.recentTasks.delete(key)
    this.recentTasks.set(key, { at: this.now(), ...record })
    while (this.recentTasks.size > 512) {
      const oldest = this.recentTasks.keys().next().value
      if (oldest === undefined) break
      this.recentTasks.delete(oldest)
    }
  }

  private updateRecent(child: ChildRun, status: RecentTaskRecord['status']): void {
    if (!child.recentKey) return
    const existing = this.recentTasks.get(child.recentKey)
    if (!existing) return
    this.recordRecent(child.recentKey, {
      ...existing,
      status,
      childSessionId: child.childSessionId,
      projectRoot: child.projectRoot,
      readPaths: child.readPaths,
      writePaths: child.writePaths,
    })
  }

  /** Called for every `run.finished`; ignores runs that are not children. */
  handleRunFinished(event: {
    runId: string
    sessionId: string
    status: string
    text?: string
    outcome?: TurnOutcomeSummary
    changes?: ReadonlyArray<{ path: string }>
    usage?: Usage
    durationMs?: number
    startedAt?: number
  }): 'done' | 'failed' | 'stopped' | undefined {
    const childId = this.byRunId.get(event.runId)
    if (!childId) return
    const child = this.children.get(childId)
    if (!child || child.status !== 'running') {
      this.byRunId.delete(event.runId)
      return
    }

    const runStatus: 'done' | 'failed' | 'stopped' =
      event.status === 'done' ? 'done' : event.status === 'stopped' ? 'stopped' : 'failed'
    let status: ChildStatus = runStatus
    const outcome = event.outcome
    // 子会话说「完成」不等于任务干净完成：结构化证据里有未解决失败或验收未通过时，
    // 不能按成功交回父会话，否则父 Agent 会把部分失败汇总成全部完成。
    const outcomeProblem =
      outcome &&
      (outcome.unresolvedFailures > 0 ||
        (outcome.verification !== 'passed' && outcome.verification !== 'not-run'))
    let diagnostic: string | undefined
    if (status === 'done' && outcomeProblem) {
      status = outcome.verification === 'cancelled' ? 'stopped' : 'failed'
      diagnostic = '子会话结束时存在未解决失败或验收未通过，已按未完成交回父会话。'
    }
    const rawOutput = (event.text ?? '').trim()
    const outputLimit = child.outputLimit ?? DELEGATION_OUTPUT_CHAR_LIMIT
    // A child that ended without text still owes the parent an answer, but the
    // fallback is read from its session log — never the failing run's error text,
    // which would hand the parent a stack trace instead of a conclusion.
    const output = rawOutput ? truncate(rawOutput, outputLimit) : this.fallbackSummary(child)
    child.outputTruncated = rawOutput.length > outputLimit
    child.runStatus = runStatus
    child.changedFiles = (event.changes ?? []).map((change) => change.path)
    child.usage = summarizeUsage(event.usage)
    const delivery = evaluateChildDelivery({
      role: child.role,
      ...(child.acceptance ? { acceptance: child.acceptance } : {}),
      runStatus,
      settledStatus: status,
      ...(outcome ? { outcome } : {}),
      // 没有实际文本时，宿主生成的说明不能算交付证据。
      output: rawOutput,
      changes: event.changes ?? [],
      projectRoot: child.projectRoot,
      truncated: child.outputTruncated,
      ...(diagnostic ? { diagnostic } : {}),
    })
    child.delivery = delivery
    this.settle(child, status, {
      output,
      ...(outcome ? { outcome } : {}),
      ...(diagnostic ? { diagnostic } : {}),
      delivery,
    })
    // 只有 settle 成功后才解除 runId → child 映射；若中途抛错，补结算重试仍能
    // 定位到该子任务，而不是把它永久丢在半完成状态。
    this.byRunId.delete(event.runId)
    return status
  }

  /** Stop every child still queued/running for this parent run. */
  async cancelForRun(parentRunId: string): Promise<void> {
    const ids = this.byParentRun.get(parentRunId)
    if (!ids) return
    // 先取消所有排队任务：它们从未启动，取消后绝不能之后被重新启动。
    this.governor.cancelParent(parentRunId, 'parent-cancelled')
    for (const childId of ids) {
      const child = this.children.get(childId)
      if (!child) continue
      if (child.status === 'queued' || child.status === 'starting') {
        // 还没拿到 runId 也要先标记：startRun 返回后 launch 会看到已停而收手。
        this.settle(child, 'stopped', { diagnostic: '批次被取消' })
        continue
      }
      if (child.status !== 'running' || !child.runId) continue
      try {
        await this.deps.runtime.cancelRun(child.runId)
      } catch {
        // The child may have finished between the check and the call.
      }
    }
  }

  // --- internals ---------------------------------------------------------

  private resolveChannel(channelId: string, modelId: string): AgentChannel {
    const target = this.deps.channels.getTarget(channelId)
    if (!target) throw new Error(describeError('DELEGATION_UNAVAILABLE', '模型渠道不可用'))
    if (!target.apiKey && providerRequiresKey(target.provider)) {
      throw new Error(describeError('DELEGATION_UNAVAILABLE', '模型渠道缺少 API Key'))
    }
    return {
      provider: target.provider,
      baseUrl: target.baseUrl,
      modelId,
      apiKey: target.apiKey ?? '',
    }
  }

  private createChildRun(args: {
    parent: { id: string; projectId: string; title: string }
    projectId: string
    projectRoot: string
    channel: AgentChannel
    task: NormalizedDelegationTask
    index: number
    parentRunId: string
    batchKey: string
    policy: ChildRunPolicy
    fingerprint: string
  }): { child: ChildRun; done: Promise<DelegationOutcome>; launchArgs: ChildLaunchArgs } {
    const { parent, task, channel, parentRunId } = args
    const taskText = task.task.trim()
    const title = childTitle(task, args.index)

    let resolve: (outcome: DelegationOutcome) => void = () => {}
    const done = new Promise<DelegationOutcome>((settle) => {
      resolve = settle
    })

    const roleConfig = resolveChildRoleConfig({
      ...(task.role ? { taskRole: task.role } : {}),
      ...(args.policy.role ? { policyRole: args.policy.role } : {}),
      policy: args.policy,
    })

    const launchArgs: ChildLaunchArgs = {
      prompt: buildChildPrompt(task, taskText),
      channel,
      projectRoot: args.projectRoot,
      projectId: args.projectId,
      parentSessionId: parent.id,
      policy: args.policy,
      roleConfig,
    }

    let childId = ''
    try {
      const record = this.deps.store.createSession({
        projectId: args.projectId,
        mode: 'agent',
        title,
        channelId: this.deps.store.getSession(parent.id)?.channelId ?? '',
        modelId: channel.modelId,
        parentSessionId: parent.id,
        origin: 'child',
        // 档位写进会话：用户之后在子会话里发言时，授权也要按它算。
        childWriteScope: roleConfig.writeScope,
      })
      childId = record.id
    } catch (error) {
      const failure: ChildRun = {
        childSessionId: '',
        parentSessionId: parent.id,
        parentRunId,
        batchKey: args.batchKey,
        title,
        startedAt: this.now(),
        status: 'failed',
        role: roleConfig.role,
        changedFiles: [],
        outputTruncated: false,
        projectRoot: args.projectRoot,
        resolve,
        taskId: task.taskId,
        dependsOn: task.dependsOn,
        readPaths: task.readPaths,
        writePaths: task.writePaths,
      }
      const diagnostic = sanitizeDiagnostic(
        describeError(
          'DELEGATION_UNAVAILABLE',
          error instanceof Error ? error.message : String(error),
        ),
      )
      failure.diagnostic = diagnostic
      const delivery = evaluateChildDelivery({
        role: roleConfig.role,
        runStatus: 'failed',
        settledStatus: 'failed',
        output: '',
        changes: [],
        projectRoot: args.projectRoot,
        truncated: false,
        diagnostic,
      })
      failure.delivery = delivery
      resolve({
        childSessionId: '',
        title,
        status: 'failed',
        output: '',
        durationMs: 0,
        diagnostic,
        role: roleConfig.role,
        delivery,
        taskId: task.taskId,
      })
      return { child: failure, done, launchArgs }
    }

    const child: ChildRun = {
      childSessionId: childId,
      parentSessionId: parent.id,
      parentRunId,
      batchKey: args.batchKey,
      title,
      startedAt: this.now(),
      status: 'queued',
      // 任务可以放宽自己的输出上限（如协调者的计划 JSON）；不填就用全局 4000 字。
      outputLimit:
        task.outputLimit !== undefined && task.outputLimit > 0 && task.outputLimit <= 64_000
          ? task.outputLimit
          : undefined,
      role: roleConfig.role,
      ...(task.acceptance ? { acceptance: task.acceptance } : {}),
      changedFiles: [],
      outputTruncated: false,
      projectRoot: args.projectRoot,
      resolve,
      taskId: task.taskId,
      dependsOn: task.dependsOn,
      readPaths: task.readPaths,
      writePaths: task.writePaths,
      ...(task.dependsOn.length > 0 ? { queueReason: 'waiting-dependency' } : {}),
      recentKey: this.recentKey(parent.id, args.fingerprint),
    }
    const readOnly = roleConfig.writeScope === 'readonly'
    const versionPending = this.versionBaseline(task, readOnly, args.projectRoot)
    this.recordRecent(child.recentKey!, {
      status: 'queued',
      childSessionId: childId,
      projectRoot: args.projectRoot,
      readPaths: task.readPaths,
      writePaths: task.writePaths,
      readOnly,
      ...(versionPending ? { versionPending } : {}),
    })
    this.children.set(childId, child)
    this.ensureBatch(parentRunId, parent.id, args.batchKey).children.push({
      childSessionId: childId,
      title,
      taskId: task.taskId,
      ...(task.dependsOn.length > 0 ? { dependsOn: task.dependsOn } : {}),
      ...(task.writePaths.length > 0 ? { writePaths: task.writePaths } : {}),
      role: roleConfig.role,
      status: 'queued',
      ...(child.queueReason ? { queueReason: child.queueReason } : {}),
      startedAt: child.startedAt,
    })
    const siblings = this.byParentRun.get(parentRunId) ?? new Set<string>()
    siblings.add(childId)
    this.byParentRun.set(parentRunId, siblings)
    const batchSiblings = this.byBatchKey.get(args.batchKey) ?? new Set<string>()
    batchSiblings.add(childId)
    this.byBatchKey.set(args.batchKey, batchSiblings)
    const keys = this.batchKeysByParentRun.get(parentRunId) ?? new Set<string>()
    keys.add(args.batchKey)
    this.batchKeysByParentRun.set(parentRunId, keys)
    // 版本基线读取必须完成后才算任务落定，避免极快完成的任务让异步基线落到
    // 完成后的文件状态，错误判定为“文件未变化”而复用旧结果。
    const settled = versionPending
      ? Promise.all([done, versionPending.catch(() => undefined)]).then(([outcome]) => outcome)
      : done
    return { child, done: settled, launchArgs }
  }

  private blockChild(child: ChildRun, reason: string): void {
    if (child.status !== 'queued' && child.status !== 'starting' && child.status !== 'running') return
    child.blockedReason = reason
    this.settle(child, 'blocked', { diagnostic: reason, output: '' })
  }

  /** 只刷新对应子任务，不让活跃的兄弟任务掩盖卡死。 */
  markChildProgress(runId: string): void {
    const id = this.byRunId.get(runId)
    if (id) this.children.get(id)?.idleTimer?.refresh()
  }

  private async queueChild(child: ChildRun, args: ChildLaunchArgs): Promise<void> {
    if (child.status !== 'queued') return
    if (!child.childSessionId) return
    try {
      const info = await this.governor.acquire(
        {
          childId: child.childSessionId,
          parentRunId: child.parentRunId,
          parentSessionId: child.parentSessionId,
          projectId: args.projectId,
          modelKey: args.channel.modelId,
          readPaths: child.readPaths,
          writePaths: child.writePaths,
        },
        {
          onQueued: (reason) => {
            if (child.status !== 'queued') return
            child.queueReason = reason
            this.updateBatchChild(child.batchKey, child.childSessionId, { queueReason: reason })
          },
        },
      )
      child.queueWaitMs = info.queuedMs
      if (info.queuedMs > 0) child.queueReason = info.queueReason
      if (child.status !== 'queued') {
        // 排队期间被取消/超时：释放刚拿到的槽位，绝不重新启动。
        this.governor.release(child.childSessionId)
        return
      }
      child.status = 'starting'
      if (child.watchIdle) {
        child.idleTimer = setTimeout(() => {
          if (child.status !== 'running' && child.status !== 'starting') return
          this.settle(child, 'timeout', {
            diagnostic: describeError('DELEGATION_TIMEOUT', '连续 10 分钟无运行进展'),
          })
          if (child.runId) void this.deps.runtime.cancelRun(child.runId).catch(() => undefined)
        }, CHILD_IDLE_MS)
      }
      child.startedAt = this.now()
      this.updateBatchChild(child.batchKey, child.childSessionId, {
        status: 'starting',
        startedAt: child.startedAt,
        ...(child.queueWaitMs !== undefined ? { queueWaitMs: child.queueWaitMs } : {}),
        ...(child.queueReason ? { queueReason: child.queueReason } : {}),
      })
      await this.launch(child, args)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (child.status !== 'queued' && child.status !== 'starting') return
      if (message.includes('DELEGATION_CANCELLED') || (error instanceof Error && error.name === 'AbortError')) {
        this.settle(child, 'stopped', { diagnostic: '等待并发资源或依赖时被取消' })
      } else {
        this.settle(child, 'failed', { diagnostic: sanitizeDiagnostic(message) })
      }
    }
  }

  private async launch(child: ChildRun, args: ChildLaunchArgs): Promise<void> {
    const { roleConfig } = args
    // 在启动前关联，首个请求和后续请求都读取父会话当前状态。
    this.deps.interactions?.inheritAutoMode(child.childSessionId, args.parentSessionId)
    try {
      // 子会话与父会话共享同一套项目插件：只继承插件声明的 MCP 服务器，不继承用户级选择。
      const childPlan = buildPluginRunPlan(this.deps.plugins, {
        mode: 'agent',
        projectId: args.projectId,
        sessionPlugins: this.deps.store.getSession(child.childSessionId)?.plugins ?? [],
      })
      const pluginMcp = pluginOnlyMcpPlan(childPlan)
      const { runId } = await this.deps.runtime.startRun({
        sessionId: child.childSessionId,
        input: args.prompt,
        channel: args.channel,
        grants: this.childGrants(
          child.childSessionId,
          args.projectId,
          roleConfig.writeScope,
        ),
        context: this.childContext(args.projectId, args.parentSessionId, child.childSessionId),
        mode: 'agent',
        promptProfile: 'child',
        ...(pluginMcp ? { mcp: pluginMcp } : {}),
        // 只读/无写工具角色不需要方案门禁；其余按角色配置保留。
        planApproval: roleConfig.planApproval,
        ...(roleConfig.rolePrompt ? { rolePrompt: roleConfig.rolePrompt } : {}),
        toolPolicy: roleConfig.toolPolicy,
        // 命令白名单只在调用方显式给了才传：它是比工具策略更严的一层，
        // 缺省不启用，普通子会话的命令仍走风险评估与审批。
        ...(args.policy.commandAllowlist?.length
          ? { commandAllowlist: args.policy.commandAllowlist }
          : {}),
        // 宿主配置的自动验收命令：不接受子任务输出/模型参数。
        ...(args.policy.verificationCommands?.length
          ? { verification: args.policy.verificationCommands }
          : {}),
      })
      child.runId = runId
      this.registerChildRun(runId, child)
      this.deps.onChildRunStarted?.({
        parentSessionId: args.parentSessionId,
        parentRunId: child.parentRunId,
        childSessionId: child.childSessionId,
        childRunId: runId,
      })
      // 等待期间批次可能已超时或已被取消：不要再把状态改回 running，
      // 否则父流程已拿到 timeout，这个子会话却在后台真实跑完（写任务会在
      // 无人等待的情况下改项目）。
      if (child.status !== 'starting') {
        void this.deps.runtime.cancelRun(runId).catch(() => undefined)
        return
      }
      child.status = 'running'
      child.idleTimer?.refresh()
      this.updateRecent(child, 'running')
      this.updateBatchChild(child.batchKey, child.childSessionId, {
        childRunId: runId,
        status: 'running',
      })
      this.byRunId.set(runId, child.childSessionId)
      // Same bookkeeping as a user-sent turn, so opening the child later shows
      // its input, steps, duration and changes instead of an empty pane.
      this.deps.sessionLog.appendTurnStart(child.childSessionId, runId, args.prompt, [], [], {
        ...(args.channel.modelId ? { modelId: args.channel.modelId } : {}),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.settle(child, 'failed', { diagnostic: sanitizeDiagnostic(message) })
    }
  }

  private childGrants(
    childSessionId: string,
    projectId: string,
    writeScope: ChildWriteScope,
  ): AgentGrant[] {
    const project = this.deps.store.getProject(projectId)
    if (!project) throw new Error(describeError('DELEGATION_UNAVAILABLE', '会话没有绑定项目'))
    assertWorkspaceActive(project, '启动子 Agent')
    // 与 agent:send 一致，在实际启动时重新过滤待授权、已撤销或不可用的引用。
    const scope: AgentGrant[] = projectGrants(project).map(({ root, mode }) => ({
      root, mode, source: 'project',
    }))
    if (!scope.length) {
      throw new Error('WORKSPACE_REAUTH_REQUIRED: 工作区待重新绑定/授权，拒绝启动子 Agent')
    }
    const grants = writeScope === 'readonly' ? restrictGrantsToRead(scope) : scope
    // Its own generated directory: the turn prompt points the model here, and
    // the path is derived from the child's id, so it must be granted explicitly.
    if (this.deps.attachments) {
      grants.push({
        root: this.deps.attachments.generatedRoot(childSessionId),
        mode: 'write',
        source: 'session-attachment',
      })
    }
    return grants
  }

  private childContext(
    projectId: string,
    parentSessionId: string,
    childSessionId: string,
  ): AgentContext {
    const project = this.deps.store.getProject(projectId)
    const child = this.deps.store.getSession(childSessionId)
    // 子会话只看到父会话所属项目允许的记忆（全局 + 本项目），看不到父会话的
    // 会话私有记忆，也看不到其他项目的条目；待确认的历史无作用域条目不注入。
    // 第二十轮 P0：子任务标题不是检索查询，这里按作用域/预算继承，
    // 不做查询相关性过滤（否则全局行为偏好与项目约定会被误删）。
    const memory = contextMemories(
      this.deps.memory,
      { sessionId: childSessionId, projectId },
      child?.title ?? '',
      { scopeOnly: true },
    ).items

    const pluginPlan = buildPluginRunPlan(this.deps.plugins, {
      mode: 'agent',
      projectId,
      sessionPlugins: child?.plugins ?? [],
    })
    const skills = project
      ? mergePluginSkills(
          this.deps.skills.catalogForSession({
            projectRoot: workspaceRootOf(project),
            skillRefs: project.skillRefs,
            skillPins: child?.skillPins,
          }),
          pluginPlan,
        )
      : []
    return {
      // 项目规则 / 安全规则完整保留，不因精简而删除。
      projectInstructions: project ? readProjectInstructions([workspaceRootOf(project)]) : '',
      memory: trimChildMemories(memory),
      todos: trimChildTodos(this.deps.todos?.list(projectId) ?? []),
      tasks: trimChildTasks(this.deps.tasks?.list(childSessionId) ?? []),
      skills: trimChildSkills(skills),
      ...(pluginPlan.configs.length > 0 ? { pluginConfigs: pluginPlan.configs } : {}),
    }
  }

  private settle(
    child: ChildRun,
    status: ChildStatus,
    fields: {
      output?: string
      diagnostic?: string
      outcome?: TurnOutcomeSummary
      delivery?: DelegationDelivery
    } = {},
  ): void {
    if (
      child.status === 'done' ||
      child.status === 'failed' ||
      child.status === 'stopped' ||
      child.status === 'timeout' ||
      child.status === 'blocked'
    ) {
      return
    }
    clearTimeout(child.idleTimer)
    child.status = status
    child.finishedAt = this.now()
    if (fields.output !== undefined) child.output = fields.output
    if (fields.diagnostic !== undefined) child.diagnostic = fields.diagnostic
    if (fields.outcome !== undefined) child.outcome = fields.outcome
    const normalizedStatus: 'done' | 'failed' | 'stopped' | 'timeout' | 'blocked' =
      status === 'starting' || status === 'queued' || status === 'running'
        ? 'failed'
        : status
    const settledStatus = normalizedStatus
    const delivery =
      fields.delivery ??
      evaluateChildDelivery({
        role: child.role,
        ...(child.acceptance ? { acceptance: child.acceptance } : {}),
        runStatus: child.runStatus ?? (settledStatus === 'stopped' ? 'stopped' : 'failed'),
        settledStatus,
        ...(child.outcome ? { outcome: child.outcome } : {}),
        output: child.output ?? '',
        changes: child.changedFiles.map((path) => ({ path })),
        projectRoot: child.projectRoot,
        truncated: child.outputTruncated,
        ...(child.diagnostic ? { diagnostic: child.diagnostic } : {}),
      })
    child.delivery = delivery
    this.updateBatchChild(child.batchKey, child.childSessionId, {
      ...(child.runId ? { childRunId: child.runId } : {}),
      status: child.status,
      delivery,
      ...(child.usage ? { usage: child.usage } : {}),
      ...(child.finishedAt !== undefined ? { finishedAt: child.finishedAt } : {}),
      durationMs: Math.max(0, (child.finishedAt ?? this.now()) - child.startedAt),
      truncated: child.outputTruncated,
      ...(child.queueWaitMs !== undefined ? { queueWaitMs: child.queueWaitMs } : {}),
      ...(child.queueReason ? { queueReason: child.queueReason } : {}),
      ...(child.blockedReason ? { blockedReason: child.blockedReason } : {}),
    })
    // 先让排队中的同一子任务退出等待，再释放运行槽位（幂等）。
    this.governor.cancelQueued(child.childSessionId, 'settled-before-start')
    if (this.governor.isActive(child.childSessionId)) this.governor.release(child.childSessionId)
    this.updateRecent(
      child,
      child.status === 'done'
        ? 'done'
        : child.status === 'blocked'
          ? 'blocked'
          : child.status === 'failed'
            ? 'failed'
            : 'cancelled',
    )
    if (child.childSessionId) {
      child.resolve({
        childSessionId: child.childSessionId,
        title: child.title,
        status: settledStatus,
        output: child.output ?? '',
        durationMs: Math.max(0, child.finishedAt - child.startedAt),
        ...(child.diagnostic ? { diagnostic: child.diagnostic } : {}),
        ...(child.outcome ? { outcome: child.outcome } : {}),
        role: child.role,
        delivery,
        ...(child.usage ? { usage: child.usage } : {}),
        taskId: child.taskId,
        ...(child.queueWaitMs !== undefined ? { queueWaitMs: child.queueWaitMs } : {}),
        ...(child.blockedReason ? { blockedReason: child.blockedReason } : {}),
      })
    }
    // 落定后释放子任务记录：否则 children / byParentRun 随运行次数无限增长，
    // 关闭会话或进程退出后也留着旧 runId。父会话已拿到 outcome，无需再保留。
    this.children.delete(child.childSessionId)
    const siblings = this.byParentRun.get(child.parentRunId)
    if (siblings) {
      siblings.delete(child.childSessionId)
      if (siblings.size === 0) this.byParentRun.delete(child.parentRunId)
    }
    const batchSiblings = this.byBatchKey.get(child.batchKey)
    if (batchSiblings) {
      batchSiblings.delete(child.childSessionId)
      if (batchSiblings.size === 0) this.byBatchKey.delete(child.batchKey)
    }
  }

  /** 仍可查询的批次数量（诊断与泄漏检查用）。 */
  activeBatchCount(): number {
    return this.batches.size
  }

  /** 取走某个子 run 的归属信息（子 run.finished 记账用，取一次即删）。 */
  takeChildRunMeta(runId: string): {
    parentRunId: string
    batchId: string
    role: DelegationRole
    childSessionId: string
  } | null {
    const meta = this.childRunMeta.get(runId)
    if (!meta) return null
    this.childRunMeta.delete(runId)
    return meta
  }

  /** 取走父 run 结束时合并的批次元数据（同一父 run 的多个批次合并为一份）。 */
  consumeBatch(parentRunId: string): BatchMeta | null {
    const keys = this.batchKeysByParentRun.get(parentRunId)
    if (!keys || keys.size === 0) return null
    const list: BatchMeta[] = []
    for (const key of keys) {
      const batch = this.batches.get(key)
      if (batch) list.push(batch)
      this.batches.delete(key)
    }
    this.batchKeysByParentRun.delete(parentRunId)
    // 清理该父 run 尚未取走的子 run 归属，避免无界残留。
    for (const [runId, meta] of this.childRunMeta) {
      if (meta.parentRunId === parentRunId) this.childRunMeta.delete(runId)
    }
    if (list.length === 0) return null
    const [first] = list
    if (list.length === 1) return first ?? null
    // 多批次合并：保留对外 batchId=parentRunId，子任务按开始时间排列，
    // 父任务结束摘要仍能覆盖同一父 run 内的全部委派调用。
    const children = list.flatMap((batch) => batch.children)
    const lastWithDecision = [...list].reverse().find((batch) => batch.decision)
    return {
      batchId: parentRunId,
      parentSessionId: first!.parentSessionId,
      parentRunId,
      startedAt: Math.min(...list.map((batch) => batch.startedAt)),
      children,
      ...(lastWithDecision?.decision ? { decision: lastWithDecision.decision } : {}),
      ...(lastWithDecision?.decisionReasons
        ? { decisionReasons: lastWithDecision.decisionReasons }
        : {}),
    }
  }

  /** 不取走的批次查询（诊断/测试用）：支持按 batchKey 或父 runId（取最新一次批次）。 */
  peekBatch(id: string): BatchMeta | undefined {
    const direct = this.batches.get(id)
    if (direct) return direct
    let latest: BatchMeta | undefined
    for (const batch of this.batches.values()) {
      if (batch.batchId === id) latest = batch
    }
    return latest
  }

  private ensureBatch(parentRunId: string, parentSessionId: string, batchKey: string): BatchMeta {
    const existing = this.batches.get(batchKey)
    if (existing) return existing
    const batch: BatchMeta = {
      batchId: parentRunId,
      parentSessionId,
      parentRunId,
      startedAt: this.now(),
      children: [],
    }
    this.batches.delete(batchKey)
    this.batches.set(batchKey, batch)
    const keys = this.batchKeysByParentRun.get(parentRunId) ?? new Set<string>()
    keys.add(batchKey)
    this.batchKeysByParentRun.set(parentRunId, keys)
    while (this.batches.size > 64) {
      const oldest = this.batches.keys().next().value
      if (oldest === undefined || oldest === batchKey) break
      const evicted = this.batches.get(oldest)
      this.batches.delete(oldest)
      if (evicted) {
        const parentKeys = this.batchKeysByParentRun.get(evicted.parentRunId)
        parentKeys?.delete(oldest)
        if (parentKeys && parentKeys.size === 0) this.batchKeysByParentRun.delete(evicted.parentRunId)
      }
    }
    return batch
  }

  private updateBatchChild(
    batchKey: string,
    childSessionId: string,
    patch: Partial<BatchChildMeta>,
  ): void {
    const batch = this.batches.get(batchKey)
    if (!batch) return
    const child = batch.children.find((item) => item.childSessionId === childSessionId)
    if (!child) return
    Object.assign(child, patch)
  }

  private registerChildRun(runId: string, child: ChildRun): void {
    this.updateBatchChild(child.batchKey, child.childSessionId, {
      childRunId: runId,
      status: 'running',
    })
    this.childRunMeta.delete(runId)
    this.childRunMeta.set(runId, {
      parentRunId: child.parentRunId,
      batchId: child.parentRunId,
      role: child.role,
      childSessionId: child.childSessionId,
    })
    while (this.childRunMeta.size > 2048) {
      const oldest = this.childRunMeta.keys().next().value
      if (oldest === undefined) break
      this.childRunMeta.delete(oldest)
    }
  }

  /** 仍在排队/启动/运行中的子会话数量（资源释放、孤儿任务与测试诊断用）。 */
  activeChildCount(): number {
    let count = 0
    for (const child of this.children.values()) {
      if (child.status === 'queued' || child.status === 'starting' || child.status === 'running') {
        count += 1
      }
    }
    return count
  }

  /** 仍在等待依赖/并发资源的排队子任务数量。 */
  queuedChildCount(): number {
    let count = 0
    for (const child of this.children.values()) {
      if (child.status === 'queued') count += 1
    }
    return count
  }

  /** 取消单个批次（超时/单批次停止）：只作用于本批次的子任务。 */
  async cancelBatch(batchKey: string): Promise<void> {
    const ids = this.byBatchKey.get(batchKey)
    if (!ids) return
    for (const childId of [...ids]) {
      const child = this.children.get(childId)
      if (!child) continue
      if (child.status === 'queued' || child.status === 'starting') {
        this.governor.cancelQueued(child.childSessionId, 'batch-cancelled')
        this.settle(child, 'stopped', { diagnostic: '批次被取消' })
        continue
      }
      if (child.status !== 'running' || !child.runId) continue
      try {
        await this.deps.runtime.cancelRun(child.runId)
      } catch {
        // 子任务可能刚好自然结束。
      }
      if (child.status === 'running') {
        this.settle(child, 'stopped', { diagnostic: '批次被取消' })
      }
    }
  }

  private async awaitAll(
    pending: Promise<DelegationOutcome>[],
    timeoutMs: number,
    batchKey: string,
  ): Promise<DelegationOutcome[]> {
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
    })

    try {
      const raced = await Promise.race([Promise.all(pending), timeout])
      if (raced !== 'timeout') return raced

      // Deadline hit: stop whatever is still running and report honestly
      // instead of pretending the whole batch finished.
      //
      // 只处理本批次（batchKey）的子会话：同一父 run 可能并发多个批次，
      // 一个批次的超时绝不能取消/结算其他批次的子任务。
      const ids = [...(this.byBatchKey.get(batchKey) ?? [])]
      const cancellations: Array<Promise<void>> = []
      for (const childId of ids) {
        const child = this.children.get(childId)
        if (!child) continue
        if (
          child.status !== 'running' &&
          child.status !== 'starting' &&
          child.status !== 'queued'
        ) {
          continue
        }
        const previousStatus = child.status
        if (previousStatus === 'queued') {
          this.governor.cancelQueued(child.childSessionId, 'batch-timeout')
        }
        // 先按「已超时」结算再做运行时取消：结算会同步释放 slot/队列并推进
        // 依赖，竞态下自然完成的事件看到终态后不会重复结算。
        this.settle(child, 'timeout', {
          diagnostic: sanitizeDiagnostic(
            describeError('DELEGATION_TIMEOUT', `${Math.round(timeoutMs / 1000)} 秒内未完成`),
          ),
        })
        if (previousStatus === 'running' && child.runId) {
          cancellations.push(
            Promise.resolve(this.deps.runtime.cancelRun(child.runId)).catch(() => undefined),
          )
        }
      }
      await Promise.allSettled(cancellations)
      return await Promise.all(pending)
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  /** A finished child that produced no text still owes the parent an answer. */
  private fallbackSummary(child: ChildRun): string {
    const turns = this.deps.sessionLog.readTurns(child.childSessionId)
    const last = [...turns].reverse().find((turn) => turn.text.trim())
    if (last) return truncate(last.text.trim(), DELEGATION_OUTPUT_CHAR_LIMIT)
    return `子会话「${child.title}」已结束，但没有产出可用的文字结论。打开它可以查看完整过程。`
  }
}

/** `协作：<任务前 30 字>` unless the model named it. */
function childTitle(task: DelegationTask, index: number): string {
  const explicit = task.title?.trim()
  if (explicit) return truncate(explicit, TITLE_CHAR_LIMIT)
  const text = task.task.trim().replace(/\s+/g, ' ')
  if (!text) return `子任务 ${index + 1}`
  return truncate(text, TITLE_CHAR_LIMIT)
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/**
 * What the child actually sees as its user message.
 *
 * It must be self-contained: the child has no access to the parent's
 * conversation, so anything omitted here is simply unknown to it.
 */
function buildChildPrompt(task: DelegationTask, taskText: string): string {
  const lines = [
    '你被主会话派发了一个子任务，在独立上下文里完成它。',
    '',
    '要求：',
    '- 只处理下面这一件事，不要扩展到无关改动。',
    '- 不要向用户提问：信息不足时按最合理的假设推进，并在结论里写明假设。',
    '- 不要派发新的子会话。',
    '- 结束时给出可直接使用的结论：先结论，再给关键证据（文件路径、命令输出摘要）。',
    '',
    '【任务】',
    taskText,
  ]
  const expected = task.expectedOutput?.trim()
  if (expected) {
    lines.push('', '【期望产出】', expected)
  }
  return lines.join('\n')
}
