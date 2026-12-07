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
      return `${head}\n${body}${diagnostic}`
    })

    const allFailed = outcomes.length > 0 && outcomes.every((item) => item.status !== 'done')
    return { text: blocks.join('\n\n---\n\n'), allFailed }
  }

  function failureText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  async function runDelegation(items: DelegationTask[]): Promise<DelegationToolResult> {
    try {
      const outcomes = await options.delegate(items)
      const { text, allFailed } = renderOutcomes(outcomes)
      return result(text, { delegated: true, results: outcomes }, allFailed)
    } catch (error) {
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
