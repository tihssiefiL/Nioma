import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { DelegationOutcome, DelegationTask } from '@nioma/protocol'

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
      item.status === 'timeout') &&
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
      const statusLabel =
        outcome.status === 'done'
          ? '完成'
          : outcome.status === 'timeout'
            ? '超时'
            : outcome.status === 'stopped'
              ? '已停止'
              : '失败'
      const seconds = (outcome.durationMs / 1000).toFixed(1)
      const head = `【${index + 1}】${outcome.title}（${statusLabel}，耗时 ${seconds} 秒，子会话 ${outcome.childSessionId || '未创建'}）`
      const body = outcome.output.trim() || '（没有产出文字结论）'
      // The diagnostic explains a stop the child could not explain itself. It is
      // kept apart from the output so the parent does not mistake a host-side
      // reason for something the child concluded.
      const diagnostic = outcome.diagnostic?.trim()
        ? `\n[宿主中止原因] ${outcome.diagnostic.trim()}`
        : ''
      const evidence = outcome.outcome
        ? `\n[结构化结果] 未解决失败 ${outcome.outcome.unresolvedFailures} 项；自动验收 ${outcome.outcome.verification}`
        : ''
      return `${head}\n${body}${diagnostic}${evidence}`
    })

    const allFailed = outcomes.length > 0 && outcomes.every((item) => item.status !== 'done')
    const unreported = outcomes.filter((item) => item.status !== 'done').length
    // 部分失败时工具本身不算调用失败，但必须在结果文本里显式提醒，
    // 避免父模型只读到成功那段就汇总成「全部完成」。
    const heading =
      !allFailed && unreported > 0
        ? `注意：${outcomes.length} 个子任务中有 ${unreported} 个未成功（见下方状态），请如实汇总，不要报告全部完成。\n\n`
        : ''
    return { text: heading + blocks.join('\n\n---\n\n'), allFailed }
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

  return [
    pi.defineTool({
      name: 'delegate_agent',
      label: '派发子会话',
      description:
        '把一个独立的子任务派发给真实子会话，等它完成后拿到结论摘要。' +
        '适合：任务可自包含、会产生大量工具输出、或需要多方向并行，而主会话不希望被中间过程污染。' +
        '子会话有独立上下文与自己的记录，完成后只回传摘要。不要用它做单文件阅读或一句话结论这类主会话直接就能完成的事。',
      promptSnippet:
        'delegate_agent(task, title?, expectedOutput?) — 把独立子任务派发给子会话并等结果',
      parameters: Type.Object({
        task: Type.String({
          description: '子任务说明。必须自包含：目标、范围、禁止事项；子会话看不到本对话。',
        }),
        title: Type.Optional(Type.String({ description: '子会话标题，简短；缺省从任务推导' })),
        expectedOutput: Type.Optional(
          Type.String({ description: '希望子会话交付什么（结论格式、需要的文件或数据）' }),
        ),
      }),
      async execute(_toolCallId, params): Promise<DelegationToolResult> {
        const task = String(params.task ?? '').trim()
        if (!task) return result('task 不能为空。', { delegated: false }, true)

        return runDelegation([
          {
            task,
            ...(typeof params.title === 'string' && params.title.trim()
              ? { title: params.title.trim() }
              : {}),
            ...(typeof params.expectedOutput === 'string' && params.expectedOutput.trim()
              ? { expectedOutput: params.expectedOutput.trim() }
              : {}),
          },
        ])
      },
    }),

    pi.defineTool({
      name: 'delegate_agents',
      label: '批量派发子会话',
      description:
        '并行派发 1-4 个独立子任务给各自独立的子会话，全部结束后一起返回结果摘要。' +
        '只在任务确实可以并行、彼此不依赖时使用；相互依赖的步骤请串行执行。',
      promptSnippet:
        'delegate_agents(tasks[]) — 并行派发多个独立子任务，等全部完成后取回各自摘要',
      parameters: Type.Object({
        tasks: Type.Array(
          Type.Object({
            task: Type.String({
              description: '子任务说明。必须自包含：目标、范围、禁止事项；子会话看不到本对话。',
            }),
            title: Type.Optional(Type.String({ description: '子会话标题，简短；缺省从任务推导' })),
            expectedOutput: Type.Optional(
              Type.String({ description: '希望子会话交付什么（结论格式、需要的文件或数据）' }),
            ),
          }),
          { minItems: 1, maxItems: 4 },
        ),
      }),
      async execute(_toolCallId, params): Promise<DelegationToolResult> {
        const raw = Array.isArray(params.tasks) ? params.tasks : []
        const items: DelegationTask[] = raw
          .map((item) => ({
            task: String(item?.task ?? '').trim(),
            ...(typeof item?.title === 'string' && item.title.trim()
              ? { title: item.title.trim() }
              : {}),
            ...(typeof item?.expectedOutput === 'string' && item.expectedOutput.trim()
              ? { expectedOutput: item.expectedOutput.trim() }
              : {}),
          }))
          .filter((item) => item.task.length > 0)
          .slice(0, 4)

        if (items.length === 0) return result('tasks 至少要有一个非空 task。', { delegated: false }, true)

        return runDelegation(items)
      },
    }),
  ]
}
