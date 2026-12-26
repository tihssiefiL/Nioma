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
  type DelegationOutcome,
  type DelegationTask,
  type RuntimePayloadMap,
  type TurnOutcomeSummary,
  DELEGATION_DIAGNOSTIC_CHAR_LIMIT,
  DELEGATION_OUTPUT_CHAR_LIMIT,
} from '@nioma/protocol'
import type { AttachmentService } from './attachment-service'
import type { ChannelService } from './channel-service'
import type { MemoryStore } from './memory-store'
import { visibleMemories } from './memory-scope'
import type { ProjectSessionStore } from './project-session-store'
import { projectGrants } from './project-session-store'
import { readProjectInstructions } from './project-instructions'
import type { SessionLog } from './session-log'
import type { SessionTaskStore } from './session-task-store'
import type { SkillStore } from './skill-store'
import type { PluginManager } from './plugins/plugin-manager'
import { buildPluginRunPlan, mergePluginSkills, pluginOnlyMcpPlan } from './plugin-run'
import type { ProjectTodoStore } from './project-todo-store'
import { readonlyChildToolPolicy, withPlanGateTools } from './child-session-policy'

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
}

/** How many children one parent may run at once. */
export const MAX_CHILDREN_PER_PARENT = 4
/** Whole-batch deadline. A child beyond this is stopped and reported as timeout. */
export const DELEGATION_TIMEOUT_MS = 10 * 60_000
/** Sidebar title budget, matching the auto-title rule for fresh sessions. */
const TITLE_CHAR_LIMIT = 30

type ChildStatus = 'starting' | 'running' | 'done' | 'failed' | 'stopped' | 'timeout'

interface ChildRun {
  childSessionId: string
  parentSessionId: string
  /** Run that asked for this child; stopping it stops the child. */
  parentRunId: string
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
  resolve: (outcome: DelegationOutcome) => void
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

  constructor(private readonly deps: DelegationDeps) {}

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

    const tasks = input.items.slice(0, MAX_CHILDREN_PER_PARENT)
    if (tasks.length === 0) throw new Error(describeError('DELEGATION_UNAVAILABLE', '没有可派发的任务'))

    const running = this.runningCount(parent.id)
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

    const outcomes = tasks.map((task, index) => {
      const pending = this.startChild({
        parent,
        projectRoot: project.root,
        projectId: project.id,
        channel,
        task,
        index,
        parentRunId: input.runId,
        policy: policyFor(index),
      })
      if (!input.onSettled) return pending
      return pending.then((outcome) => {
        try {
          input.onSettled?.(index, outcome)
        } catch {
          // 回调是通知性质的；它出错不能让整个批次失败。
        }
        return outcome
      })
    })

    const deadline = input.timeoutMs ?? DELEGATION_TIMEOUT_MS
    return this.awaitAll(outcomes, deadline, input.runId)
  }

  /** Called for every `run.finished`; ignores runs that are not children. */
  handleRunFinished(event: {
    runId: string
    sessionId: string
    status: string
    text?: string
    outcome?: TurnOutcomeSummary
  }): void {
    const childId = this.byRunId.get(event.runId)
    if (!childId) return
    this.byRunId.delete(event.runId)
    const child = this.children.get(childId)
    if (!child || child.status !== 'running') return

    let status: ChildStatus =
      event.status === 'done' ? 'done' : event.status === 'stopped' ? 'stopped' : 'failed'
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
    const output = (event.text ?? '').trim()
    // A child that ended without text still owes the parent an answer, but the
    // fallback is read from its session log — never the failing run's error text,
    // which would hand the parent a stack trace instead of a conclusion.
    this.settle(child, status, {
      output: output
        ? truncate(output, child.outputLimit ?? DELEGATION_OUTPUT_CHAR_LIMIT)
        : this.fallbackSummary(child),
      ...(outcome ? { outcome } : {}),
      ...(diagnostic ? { diagnostic } : {}),
    })
  }

  /** Stop every child still running for this parent run. */
  async cancelForRun(parentRunId: string): Promise<void> {
    const ids = this.byParentRun.get(parentRunId)
    if (!ids) return
    for (const childId of ids) {
      const child = this.children.get(childId)
      if (!child) continue
      if (child.status === 'starting') {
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

  private runningCount(parentSessionId: string): number {
    let count = 0
    for (const child of this.children.values()) {
      if (child.parentSessionId === parentSessionId && child.status === 'running') count += 1
    }
    return count
  }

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

  private startChild(args: {
    parent: { id: string; projectId: string; title: string }
    projectId: string
    projectRoot: string
    channel: AgentChannel
    task: DelegationTask
    index: number
    parentRunId: string
    policy: ChildRunPolicy
  }): Promise<DelegationOutcome> {
    const { parent, task, channel, parentRunId } = args
    const taskText = task.task.trim()
    const title = childTitle(task, args.index)

    let resolve: (outcome: DelegationOutcome) => void = () => {}
    const done = new Promise<DelegationOutcome>((settle) => {
      resolve = settle
    })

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
        childWriteScope: args.policy.writeScope,
      })
      childId = record.id
    } catch (error) {
      resolve({
        childSessionId: '',
        title,
        status: 'failed',
        output: '',
        durationMs: 0,
        diagnostic: sanitizeDiagnostic(
          describeError(
            'DELEGATION_UNAVAILABLE',
            error instanceof Error ? error.message : String(error),
          ),
        ),
      })
      return done
    }

    const child: ChildRun = {
      childSessionId: childId,
      parentSessionId: parent.id,
      parentRunId,
      title,
      startedAt: this.now(),
      status: 'starting',
      // 任务可以放宽自己的输出上限（如协调者的计划 JSON）；不填就用全局 4000 字。
      outputLimit:
        task.outputLimit !== undefined && task.outputLimit > 0 && task.outputLimit <= 64_000
          ? task.outputLimit
          : undefined,
      resolve,
    }
    this.children.set(childId, child)
    const siblings = this.byParentRun.get(parentRunId) ?? new Set<string>()
    siblings.add(childId)
    this.byParentRun.set(parentRunId, siblings)

    void this.launch(child, {
      prompt: buildChildPrompt(task, taskText),
      channel,
      projectRoot: args.projectRoot,
      projectId: args.projectId,
      parentSessionId: parent.id,
      policy: args.policy,
    })
    return done
  }

  private async launch(
    child: ChildRun,
    args: {
      prompt: string
      channel: AgentChannel
      projectRoot: string
      projectId: string
      parentSessionId: string
      policy: ChildRunPolicy
    },
  ): Promise<void> {
    const readonly = args.policy.writeScope === 'readonly'
    // 在启动前关联，首个请求和后续请求都读取父会话当前状态。
    this.deps.interactions?.inheritAutoMode(child.childSessionId, args.parentSessionId)
    // 只读档位总是带策略（即使调用方没给，也要拿掉写类工具）。
    // 写档位开启方案门禁（下面 planApproval: !readonly），allow 白名单
    // 必须包含 propose_plan，否则子会话被门禁拦住却拿不到解锁工具。
    const toolPolicy = readonly
      ? readonlyChildToolPolicy(args.policy.toolPolicy)
      : withPlanGateTools(args.policy.toolPolicy)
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
        grants: this.childGrants(child.childSessionId, args.projectRoot, args.policy.writeScope),
        context: this.childContext(args.projectId, args.parentSessionId, child.childSessionId),
        mode: 'agent',
        ...(pluginMcp ? { mcp: pluginMcp } : {}),
        // 只读子会话没有写入可拦截，再要求交方案只是多一轮无效弹层。
        planApproval: !readonly,
        ...(args.policy.rolePrompt ? { rolePrompt: args.policy.rolePrompt } : {}),
        ...(toolPolicy ? { toolPolicy } : {}),
        // 命令白名单只在调用方显式给了才传：它是比工具策略更严的一层，
        // 缺省不启用，普通子会话的命令仍走风险评估与审批。
        ...(args.policy.commandAllowlist?.length
          ? { commandAllowlist: args.policy.commandAllowlist }
          : {}),
      })
      child.runId = runId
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
    projectRoot: string,
    writeScope: ChildWriteScope,
  ): AgentGrant[] {
    const grants: AgentGrant[] = [
      {
        root: projectRoot,
        // 只读档位给读授权：即使写类工具因策略被筛掉，grant 也不该先给出
        // 一个自己不需要的写权限——上层一旦加回工具，就成了静默提权。
        mode: writeScope === 'readonly' ? 'read' : 'write',
        source: 'project',
      },
    ]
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
    const memory = visibleMemories(this.deps.memory.all(), {
      sessionId: childSessionId,
      projectId,
    })

    const pluginPlan = buildPluginRunPlan(this.deps.plugins, {
      mode: 'agent',
      projectId,
      sessionPlugins: child?.plugins ?? [],
    })
    return {
      projectInstructions: project ? readProjectInstructions([project.root]) : '',
      memory,
      todos: this.deps.todos?.list(projectId) ?? [],
      tasks: this.deps.tasks?.list(childSessionId) ?? [],
      skills: project
        ? mergePluginSkills(
            this.deps.skills.catalogForSession({
              projectRoot: project.root,
              skillRefs: project.skillRefs,
              skillPins: child?.skillPins,
            }),
            pluginPlan,
          )
        : [],
      ...(pluginPlan.configs.length > 0 ? { pluginConfigs: pluginPlan.configs } : {}),
    }
  }

  private settle(
    child: ChildRun,
    status: ChildStatus,
    fields: { output?: string; diagnostic?: string; outcome?: TurnOutcomeSummary } = {},
  ): void {
    if (child.status === 'done' || child.status === 'failed' || child.status === 'stopped') return
    if (child.status === 'timeout') return
    child.status = status
    child.finishedAt = this.now()
    if (fields.output !== undefined) child.output = fields.output
    if (fields.diagnostic !== undefined) child.diagnostic = fields.diagnostic
    if (fields.outcome !== undefined) child.outcome = fields.outcome
    child.resolve({
      childSessionId: child.childSessionId,
      title: child.title,
      status: status === 'starting' || status === 'running' ? 'failed' : status,
      output: child.output ?? '',
      durationMs: Math.max(0, child.finishedAt - child.startedAt),
      ...(child.diagnostic ? { diagnostic: child.diagnostic } : {}),
      ...(child.outcome ? { outcome: child.outcome } : {}),
    })
    // 落定后释放子任务记录：否则 children / byParentRun 随运行次数无限增长，
    // 关闭会话或进程退出后也留着旧 runId。父会话已拿到 outcome，无需再保留。
    this.children.delete(child.childSessionId)
    const siblings = this.byParentRun.get(child.parentRunId)
    if (siblings) {
      siblings.delete(child.childSessionId)
      if (siblings.size === 0) this.byParentRun.delete(child.parentRunId)
    }
  }

  /** 仍在启动/运行中的子会话数量（资源释放与测试诊断用）。 */
  activeChildCount(): number {
    let count = 0
    for (const child of this.children.values()) {
      if (child.status === 'starting' || child.status === 'running') count += 1
    }
    return count
  }

  private async awaitAll(
    pending: Promise<DelegationOutcome>[],
    timeoutMs: number,
    parentRunId: string,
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
      // 只处理本批次的子会话：children 是全局 Map，不分批就会把一个慢批次
      // 的超时传掤给其他会话正在跑的写任务。
      const ids = this.byParentRun.get(parentRunId)
      for (const childId of ids ?? []) {
        const child = this.children.get(childId)
        if (!child) continue
        if (child.status !== 'running' && child.status !== 'starting') continue
        if (child.runId) void this.deps.runtime.cancelRun(child.runId).catch(() => undefined)
        this.settle(child, 'timeout', {
          diagnostic: sanitizeDiagnostic(
            describeError('DELEGATION_TIMEOUT', `${Math.round(timeoutMs / 1000)} 秒内未完成`),
          ),
        })
      }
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
