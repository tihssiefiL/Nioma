import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type {
  DelegationAcceptance,
  DelegationOutcome,
  DelegationRole,
  DelegationTask,
} from '@nioma/protocol'
import { DELEGATION_ROLE_LABELS, isDelegationRole } from '@nioma/protocol'
import { deliveryStatusLabel } from './delegation-delivery'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')

export interface DelegationToolOptions {
  /**
   * Hand the tasks to the host, which creates real child sessions, runs them
   * concurrently and resolves with one outcome per task once all have settled.
   */
  delegate: (items: DelegationTask[]) => Promise<DelegationOutcome[]>
}

/** Structured tool result: the model reads `content`, the UI may read `details`. */
interface DelegationToolDetails {
  delegated: boolean
  results?: DelegationOutcome[]
}

interface DelegationToolResult {
  content: Array<{ type: 'text'; text: string }>
  details: DelegationToolDetails
  isError?: true
}

/** 宿主回传的结果不符合协议时抛出：调用方必须报错，不能当成空结果。 */
export class DelegationResultError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DelegationResultError'
  }
}

function isDelegationOutcome(value: unknown): value is DelegationOutcome {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Record<string, unknown>
  return (
    typeof item.childSessionId === 'string' &&
    typeof item.title === 'string' &&
    (item.status === 'done' ||
      item.status === 'failed' ||
      item.status === 'stopped' ||
      item.status === 'timeout' ||
      item.status === 'blocked') &&
    typeof item.output === 'string' &&
    typeof item.durationMs === 'number' &&
    (item.diagnostic === undefined || typeof item.diagnostic === 'string') &&
    (item.outcome === undefined ||
      (typeof item.outcome === 'object' &&
        item.outcome !== null &&
        typeof (item.outcome as Record<string, unknown>).unresolvedFailures === 'number' &&
        typeof (item.outcome as Record<string, unknown>).verification === 'string'))
  )
}

/**
 * 校验宿主回传的派发结果。
 *
 * 协议约定是 `{ results: DelegationOutcome[] }`，数量必须与请求的任务一一对应。
 * 缺字段、非数组、空数组或数量不匹配都说明回传链路坏了：这里明确报错并带上
 * 预期与实际数量，避免调用方静默当成「没有结果」。
 */
export function validateDelegationOutcomes(value: unknown, expected: number): DelegationOutcome[] {
  if (!Array.isArray(value)) {
    throw new DelegationResultError(
      `结果回传异常：响应缺少 results 数组（预期 ${expected} 项，实际 0 项）`,
    )
  }
  if (value.length !== expected) {
    throw new DelegationResultError(`结果回传异常：预期 ${expected} 项，实际 ${value.length} 项`)
  }
  for (const [index, item] of value.entries()) {
    if (!isDelegationOutcome(item)) {
      throw new DelegationResultError(
        `结果回传异常：第 ${index + 1} 项字段不完整（预期 ${expected} 项）`,
      )
    }
  }
  return value
}

/**
 * `delegate_agent` / `delegate_agents` — hand sub-tasks to real child sessions.
 *
 * The point is context hygiene: a child works in its own transcript and hands
 * back a bounded summary, so the parent neither carries nor is polluted by the
 * child's tool output. Both tools block until the children settle, which is what
 * makes "dispatch → wait → decide" a single, predictable step in the parent's
 * turn (the host still runs the children concurrently under the hood).
 */
export function createDelegationTools(
  pi: PiModule,
  Type: TypeBoxModule,
  options: DelegationToolOptions,
): ToolDefinition[] {
  function result(text: string, details: DelegationToolDetails, isError = false): DelegationToolResult {
    return {
      content: [{ type: 'text', text }],
      details,
      ...(isError ? { isError: true as const } : {}),
    }
  }

  function renderOutcomes(outcomes: DelegationOutcome[]): { text: string; allFailed: boolean } {
    const blocks = outcomes.map((outcome, index) => {
      const statusLabel = outcome.delivery?.runStatus === 'done' && outcome.delivery.status === 'partial'
        ? '结束'
        : { done: '完成', timeout: '超时', stopped: '已停止', blocked: '已阻塞', failed: '失败' }[outcome.status]
      const seconds = (outcome.durationMs / 1000).toFixed(1)
      const roleLabel = outcome.role ? `，角色 ${DELEGATION_ROLE_LABELS[outcome.role]}` : ''
      const deliveryLabel = outcome.delivery
        ? `，交付 ${deliveryStatusLabel(outcome.delivery.status)}`
        : ''
      const queueNote =
        outcome.queueWaitMs && outcome.queueWaitMs > 0
          ? `，排队 ${(outcome.queueWaitMs / 1000).toFixed(1)} 秒`
          : ''
      const blockedNote = outcome.blockedReason ? `，阻塞原因：${outcome.blockedReason}` : ''
      const dedupNote = outcome.deduplicatedFrom ? `，复用子会话 ${outcome.deduplicatedFrom}` : ''
      const head = `【${index + 1}】${outcome.title}（运行${statusLabel}${deliveryLabel}${roleLabel}${queueNote}${blockedNote}${dedupNote}，耗时 ${seconds} 秒，子会话 ${outcome.childSessionId || '未创建'}）`
      const body = outcome.output.trim() || '（没有产出文字结论）'
      // The diagnostic explains a stop the child could not explain itself. It is
      // kept apart from the output so the parent does not mistake a host-side
      // reason for something the child concluded.
      const diagnostic = outcome.diagnostic?.trim()
        ? `\n[宿主中止原因] ${outcome.diagnostic.trim()}`
        : ''
      const evidenceLines: string[] = []
      if (outcome.outcome) {
        evidenceLines.push(
          `未解决失败 ${outcome.outcome.unresolvedFailures} 项（${outcome.outcome.unresolvedTools.join('、') || '无'}）；自动验收 ${outcome.outcome.verification}`,
        )
      }
      if (outcome.delivery) {
        if (outcome.delivery.changedFiles.length > 0) {
          evidenceLines.push(`实际修改：${outcome.delivery.changedFiles.slice(0, 12).join('、')}`)
        }
        if (outcome.delivery.acceptance.configured) {
          const acceptance = outcome.delivery.acceptance
          evidenceLines.push(
            `结构化验收：${acceptance.passed === true ? '通过' : acceptance.passed === false ? '未通过' : '无法判定'}` +
              (acceptance.missingExpectedFiles.length
                ? `；缺少文件 ${acceptance.missingExpectedFiles.join('、')}`
                : '') +
              (acceptance.unchangedExpectedFiles.length
                ? `；未变更 ${acceptance.unchangedExpectedFiles.join('、')}`
                : '') +
              (acceptance.readOnlyViolations.length
                ? `；违规修改 ${acceptance.readOnlyViolations.join('、')}`
                : ''),
          )
        }
        if (outcome.delivery.failures.length > 0) {
          evidenceLines.push(`关键失败：${outcome.delivery.failures.slice(0, 3).join('；')}`)
        }
        evidenceLines.push(outcome.delivery.note)
        if (outcome.delivery.truncated) {
          evidenceLines.push('注意：子任务输出已按上限截断；失败/验收证据仍保留在上方，不要把截断文本当成完整成功。')
        }
      }
      const evidence = evidenceLines.length > 0 ? `\n[交付证据] ${evidenceLines.join('；')}` : ''
      return `${head}\n${body}${diagnostic}${evidence}`
    })

    // 派发工具可以带回部分分析供父会话复核，子任务仍保留失败状态和证据。
    // 不把实现、验证、写入失败或空输出当成可用报告。
    const hasPartialReport = outcomes.some(({ status, delivery, outcome, output }) =>
      status === 'failed' && delivery?.status === 'partial' && delivery.runStatus === 'done' &&
      (delivery.role === 'general' || delivery.role === 'explore') &&
      !delivery.acceptance.configured && delivery.changedFiles.length === 0 &&
      outcome?.verification === 'not-run' && outcome.unresolvedTools.includes('read') &&
      outcome.unresolvedTools.every((name) => name === 'read' || name === 'bash') &&
      output.trim().length > 0,
    )
    const allFailed = !hasPartialReport && outcomes.length > 0 && outcomes.every((item) => item.status !== 'done')
    const actionable = outcomes.filter(
      (item) =>
        item.status !== 'done' ||
        (item.delivery && item.delivery.status !== 'verified') ||
        (item.role === 'explore' && item.delivery?.status === 'unverified'),
    )
    const timeoutCount = outcomes.filter((item) => item.status === 'timeout').length
    const failedCount = outcomes.filter((item) =>
      item.status !== 'done' && item.status !== 'timeout' &&
      item.delivery?.status !== 'partial' && item.delivery?.status !== 'conflict',
    ).length
    const unverifiedCount = outcomes.filter(
      (item) => item.status === 'done' && item.delivery?.status === 'unverified',
    ).length
    const conflictCount = outcomes.filter(
      (item) => item.delivery?.status === 'conflict' || item.delivery?.status === 'partial',
    ).length
    // 第二十轮：运行状态为 done、但结构化交付验收判定失败/取消/超时/阻塞时，
    // 之前没有单独的计数，父母提醒可能变成「中有 （见下方…）」的空列表；
    // 这里单独统计并写入提醒，保证父侧不会把交付失败当成全部完成。
    const deliveryFailedCount = outcomes.filter(
      (item) =>
        item.status === 'done' &&
        item.delivery !== undefined &&
        (item.delivery.status === 'failed' ||
          item.delivery.status === 'cancelled' ||
          item.delivery.status === 'timeout' ||
          item.delivery.status === 'blocked'),
    ).length
    const noticeParts: string[] = []
    if (timeoutCount > 0) noticeParts.push(`${timeoutCount} 个超时`)
    if (failedCount > 0) noticeParts.push(`${failedCount} 个未成功`)
    if (deliveryFailedCount > 0) noticeParts.push(`${deliveryFailedCount} 个交付失败`)
    if (conflictCount > 0) noticeParts.push(`${conflictCount} 个存在冲突或部分交付`)
    if (unverifiedCount > 0) noticeParts.push(`${unverifiedCount} 个未验证`)
    if (noticeParts.length === 0 && actionable.length > 0) {
      noticeParts.push(`${actionable.length} 个交付未验证`)
    }
    // 部分失败 / 未验证 / 冲突时工具本身不算调用失败，但必须在结果文本里显式提醒，
    // 避免父模型只读到成功那段就汇总成「全部完成」或把未验证写成已验证。
    const heading =
      !allFailed && actionable.length > 0
        ? `注意：${outcomes.length} 个子任务中有 ${noticeParts.join('、')}（见下方交付状态），请如实汇总，不要报告全部完成或已验证。\n\n`
        : ''
    return { text: heading + blocks.join('\n\n---\n\n'), allFailed }
  }

  interface TaskParam {
    task?: unknown
    title?: unknown
    expectedOutput?: unknown
    role?: unknown
    expectedFiles?: unknown
    changedFiles?: unknown
    requireReadOnly?: unknown
    taskId?: unknown
    dependsOn?: unknown
    readPaths?: unknown
    writePaths?: unknown
  }

  function toTask(item: TaskParam): DelegationTask | null {
    const taskText = String(item?.task ?? '').trim()
    if (!taskText) return null
    const role: DelegationRole | undefined = isDelegationRole(item.role) ? item.role : undefined
    const acceptance: DelegationAcceptance = {}
    if (Array.isArray(item.expectedFiles)) {
      const files = item.expectedFiles.map((value) => String(value).trim()).filter(Boolean).slice(0, 20)
      if (files.length > 0) acceptance.expectedFiles = files
    }
    if (Array.isArray(item.changedFiles)) {
      const files = item.changedFiles.map((value) => String(value).trim()).filter(Boolean).slice(0, 20)
      if (files.length > 0) acceptance.changedFiles = files
    }
    if (typeof item.requireReadOnly === 'boolean') acceptance.requireReadOnly = item.requireReadOnly
    const pathList = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.map((entry) => String(entry).trim()).filter(Boolean).slice(0, 32)
        : []
    const dependsOn = Array.isArray(item.dependsOn)
      ? item.dependsOn.map((entry) => String(entry).trim()).filter(Boolean).slice(0, 16)
      : []
    const readPaths = pathList(item.readPaths)
    const writePaths = pathList(item.writePaths)
    return {
      task: taskText,
      ...(typeof item.title === 'string' && item.title.trim() ? { title: item.title.trim() } : {}),
      ...(typeof item.expectedOutput === 'string' && item.expectedOutput.trim()
        ? { expectedOutput: item.expectedOutput.trim() }
        : {}),
      ...(typeof item.taskId === 'string' && item.taskId.trim() ? { taskId: item.taskId.trim() } : {}),
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      ...(readPaths.length > 0 ? { readPaths } : {}),
      ...(writePaths.length > 0 ? { writePaths } : {}),
      ...(role ? { role } : {}),
      ...(Object.keys(acceptance).length > 0 ? { acceptance } : {}),
    }
  }

  function failureText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  async function runDelegation(items: DelegationTask[]): Promise<DelegationToolResult> {
    try {
      const outcomes = validateDelegationOutcomes(await options.delegate(items), items.length)
      const { text, allFailed } = renderOutcomes(outcomes)
      return result(text, { delegated: true, results: outcomes }, allFailed)
    } catch (error) {
      if (error instanceof DelegationResultError) {
        // 子任务可能已经执行过：明确要求不要自动重派，避免写任务被重复执行。
        return result(
          `${failureText(error)}。子任务可能已经执行，不要自动重复派发；请检查子会话记录，或返回主会话确认。`,
          { delegated: false },
          true,
        )
      }
      return result(
        `派发失败（${failureText(error)}）。请改用普通工具自行完成，或先解决上面的原因。`,
        { delegated: false },
        true,
      )
    }
  }

  const roleSchema = Type.Optional(
    Type.Union([
      Type.Literal('general'),
      Type.Literal('explore'),
      Type.Literal('implement'),
      Type.Literal('verify'),
    ]),
  )
  const pathHintFields = {
    readPaths: Type.Optional(Type.Array(Type.String())),
    writePaths: Type.Optional(Type.Array(Type.String())),
  }
  const sharedFields = {
    title: Type.Optional(Type.String()),
    expectedOutput: Type.Optional(Type.String({ description: '期望产出' })),
    role: roleSchema,
  }
  const batchFields = {
    ...sharedFields,
    ...pathHintFields,
    taskId: Type.Optional(Type.String()),
    dependsOn: Type.Optional(Type.Array(Type.String())),
  }

  const delegationGuide = '适合独立调查/实现、审查验证、较大可划分任务；不适合简单问答/单文件小改/一次搜索/重复工作。'

  return [
    pi.defineTool({
      name: 'delegate_agent',
      label: '派发子会话',
      description:
        '把单个独立子任务派发给真实子会话并等结论摘要（自包含任务）。' +
        delegationGuide,
      promptSnippet: 'delegate_agent(task, role?, title?, expectedOutput?, taskId?, readPaths?, writePaths?) — 派发单个子会话',
      parameters: Type.Object({
        task: Type.String({
          description: '子任务说明（自包含：目标/范围/禁止事项）',
        }),
        ...sharedFields,
      }),
      async execute(_toolCallId, params): Promise<DelegationToolResult> {
        const task = toTask(params as TaskParam)
        if (!task) return result('task 不能为空。', { delegated: false }, true)

        return runDelegation([task])
      },
    }),

    pi.defineTool({
      name: 'delegate_agents',
      label: '批量派发子会话',
      description:
        '派发 1-4 个互相独立的子任务给子会话，全部结束后返回摘要；互不依赖任务并行执行，' +
        '声明 dependsOn 时前置成功后才启动；声明 readPaths/writePaths 时冲突任务会排队避免同时写入。' +
        delegationGuide,
      promptSnippet: 'delegate_agents(tasks[]) — 并行派发子任务并取回摘要（支持 taskId/dependsOn/readPaths/writePaths）',
      parameters: Type.Object({
        tasks: Type.Array(
          Type.Object({
            task: Type.String({
              description: '子任务说明（自包含：目标/范围/禁止事项）',
            }),
            ...batchFields,
          }),
          { minItems: 1, maxItems: 4 },
        ),
      }),
      async execute(_toolCallId, params): Promise<DelegationToolResult> {
        const raw = Array.isArray(params.tasks) ? params.tasks : []
        const items: DelegationTask[] = raw
          .map((item) => toTask(item as TaskParam))
          .filter((item): item is DelegationTask => item !== null)
          .slice(0, 4)

        if (items.length === 0) return result('tasks 至少要有一个非空 task。', { delegated: false }, true)

        return runDelegation(items)
      },
    }),
  ]
}
