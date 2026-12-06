import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { HostPayloadMap, HostResultMap, SessionTaskItem, SessionTaskStatus } from '@nioma/protocol'
import { SESSION_TASK_STATUSES } from '@nioma/protocol'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')

/** One details shape for every branch, so Pi's tool generics infer a single type. */
type ToolDetails = Record<string, string | number | boolean | undefined>

function result(text: string, details: ToolDetails, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(isError ? { isError: true as const } : {}),
  }
}

const STATUS_LABEL: Record<SessionTaskStatus, string> = {
  pending: '未开始',
  in_progress: '进行中',
  completed: '已完成',
  blocked: '受阻',
}

function renderTask(item: SessionTaskItem): string {
  const marker = item.status === 'completed' ? 'x' : item.status === 'in_progress' ? '>' : ' '
  const reason = item.blockReason ? `（受阻：${item.blockReason}）` : ''
  return `[${marker}] ${item.order + 1}. ${item.text} — ${STATUS_LABEL[item.status]}${reason}（id：${item.id}）`
}

function renderProgress(items: SessionTaskItem[]): string {
  const completed = items.filter((item) => item.status === 'completed').length
  const current = items.find((item) => item.status === 'in_progress')
  const head = `本会话步骤进度 ${completed}/${items.length}`
  return current ? `${head}，正在做：${current.text}` : head
}

export interface TaskToolOptions {
  /**
   * Ask the host to read or write this session's plan. The runtime injects the
   * session id; a plan belongs to one conversation, never to a project.
   */
  call: <M extends 'taskList' | 'taskPlan' | 'taskSetStatus' | 'taskClear'>(
    method: M,
    payload: Omit<HostPayloadMap[M], 'sessionId'>,
  ) => Promise<HostResultMap[M]>
}

/**
 * The step plan the user sees above the composer. Session-scoped: switching to
 * another conversation of the same project must not carry these steps over,
 * which is exactly what the project checklist is for.
 */
export function createTaskTools(
  pi: PiModule,
  Type: TypeBoxModule,
  options: TaskToolOptions,
): ToolDefinition[] {
  const plan = pi.defineTool({
    name: 'task_plan',
    label: '建立步骤计划',
    description:
      '为当前对话里这次需求建立步骤计划（覆盖旧计划）。需求包含 3 个及以上可独立验证的步骤时使用；' +
      '单步需求不要建计划。建好后第一步自动置为进行中，之后用 task_set_status 推进。',
    promptSnippet: 'task_plan(steps[]) — 为本次需求列出步骤，覆盖旧计划',
    parameters: Type.Object({
      steps: Type.Array(Type.String({ description: '一句话一步' }), {
        description: '按执行顺序排列的步骤，最多 50 步',
      }),
    }),
    async execute(_toolCallId, params) {
      const steps = Array.isArray(params.steps) ? params.steps : []
      if (steps.length === 0) return result('计划至少要有一个步骤。', { saved: false }, true)

      try {
        const { items } = await options.call('taskPlan', { steps })
        return result(`已建立 ${items.length} 步计划。\n${renderProgress(items)}\n${items.map(renderTask).join('\n')}`, {
          saved: true,
          total: items.length,
        })
      } catch (error) {
        return result(
          `建立计划失败：${error instanceof Error ? error.message : String(error)}`,
          { saved: false },
          true,
        )
      }
    },
  })

  const setStatus = pi.defineTool({
    name: 'task_set_status',
    label: '更新步骤状态',
    description:
      '迁移一个步骤的状态。开始做某步前置为 in_progress（同一时刻只有一步进行中）；' +
      '该步产物落地且验证通过后立即置为 completed；无法继续时置为 blocked 并写原因。' +
      '一轮结束时仍进行中的步骤保持原状，不要为了收尾把它标成完成。先用 task_list 取得 id。',
    promptSnippet: 'task_set_status(id, status, blockReason?) — 推进当前会话的步骤状态',
    parameters: Type.Object({
      id: Type.String({ description: '步骤 id（来自 task_plan / task_list）' }),
      status: Type.Union(
        SESSION_TASK_STATUSES.map((status) => Type.Literal(status)),
        { description: '目标状态' },
      ),
      blockReason: Type.Optional(Type.String({ description: '仅 blocked 时需要：卡住的原因' })),
    }),
    async execute(_toolCallId, params) {
      const id = typeof params.id === 'string' ? params.id.trim() : ''
      if (!id) return result('缺少步骤 id，请先调用 task_list。', { updated: false }, true)
      const status = params.status
      if (status !== 'pending' && status !== 'in_progress' && status !== 'completed' && status !== 'blocked') {
        return result('任务状态无效。', { updated: false }, true)
      }

      try {
        const { item } = await options.call('taskSetStatus', {
          id,
          status,
          ...(typeof params.blockReason === 'string' && params.blockReason.trim()
            ? { blockReason: params.blockReason.trim() }
            : {}),
        })
        return result(`${STATUS_LABEL[item.status]}：${renderTask(item)}`, {
          updated: true,
          id: item.id,
          status: item.status,
        })
      } catch (error) {
        return result(
          `更新失败：${error instanceof Error ? error.message : String(error)}。可以用 task_list 确认 id。`,
          { updated: false },
          true,
        )
      }
    },
  })

  const list = pi.defineTool({
    name: 'task_list',
    label: '读取步骤计划',
    description: '读取当前对话的步骤计划（用户在输入框上方看到的同一份）。不确定做到第几步时先调用它。',
    promptSnippet: 'task_list() — 读取本次需求的步骤与状态（含 id）',
    parameters: Type.Object({}),
    async execute() {
      const { items } = await options.call('taskList', {})
      if (items.length === 0) {
        return result('当前对话没有步骤计划。多步骤需求可以先用 task_plan 建立。', { count: 0 })
      }
      return result(`${renderProgress(items)}\n${items.map(renderTask).join('\n')}`, {
        count: items.length,
      })
    },
  })

  const clear = pi.defineTool({
    name: 'task_clear',
    label: '清空步骤计划',
    description: '清空当前对话的步骤计划。用户明确说计划作废、或需求整体改变时使用；不要用它来代替完成步骤。',
    promptSnippet: 'task_clear() — 清空当前会话的步骤计划',
    parameters: Type.Object({}),
    async execute() {
      const { removed } = await options.call('taskClear', {})
      return result(removed > 0 ? `已清空 ${removed} 步计划。` : '当前对话没有步骤计划。', { removed })
    },
  })

  return [plan, setStatus, list, clear]
}
