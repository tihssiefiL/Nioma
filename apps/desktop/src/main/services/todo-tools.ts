import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { HostPayloadMap, HostResultMap, TodoItem } from '@nioma/protocol'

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

export interface TodoToolOptions {
  /**
   * Ask the host to read or write the todo list. The runtime injects the
   * session id; the host maps it to the bound project, so the same list is
   * shared by every session of that project.
   */
  call: <M extends 'todoList' | 'todoAdd' | 'todoToggle' | 'todoRemove'>(
    method: M,
    payload: Omit<HostPayloadMap[M], 'sessionId'>,
  ) => Promise<HostResultMap[M]>
}

function renderTodo(item: TodoItem): string {
  return `${item.done ? '[x]' : '[ ]'} ${item.text}（id：${item.id}）`
}

/**
 * The checklist the user sees in the side panel. The Agent drives the same
 * store the panel does, so a todo it creates is immediately editable by hand
 * and survives switching to another session of the same project.
 */
export function createTodoTools(
  pi: PiModule,
  Type: TypeBoxModule,
  options: TodoToolOptions,
): ToolDefinition[] {
  const list = pi.defineTool({
    name: 'todo_list',
    label: '读取待办',
    description:
      '读取当前项目的待办清单（用户在侧栏「待办」里看到的同一份）。' +
      '用户询问“有什么待办”“还剩什么没做”时必须先调用本工具，不要根据对话内容猜测。',
    promptSnippet: 'todo_list() — 读取当前项目待办（含 id，可用于勾选/删除）',
    parameters: Type.Object({}),
    async execute() {
      const { items } = await options.call('todoList', {})
      if (items.length === 0) {
        return result('当前项目没有待办条目。用户要求记录跟进事项时，用 todo_add 添加。', {
          count: 0,
        })
      }

      const open = items.filter((item) => !item.done)
      const done = items.filter((item) => item.done)
      const lines = [
        `当前项目待办共 ${items.length} 条，其中未完成 ${open.length} 条：`,
        ...open.map(renderTodo),
        ...(done.length > 0 ? ['', `已完成 ${done.length} 条：`, ...done.map(renderTodo)] : []),
      ]
      return result(lines.join('\n'), { count: items.length, open: open.length })
    },
  })

  const add = pi.defineTool({
    name: 'todo_add',
    label: '添加待办',
    description:
      '往当前项目待办里加一条。用户说“记个待办”“提醒我后面做 X”“把这几步列一下”时使用；' +
      '一条待办只描述一件事，不要塞多段说明。完成后同步用 todo_toggle 勾选。',
    promptSnippet: 'todo_add(text) — 添加一条项目待办（侧栏「待办」里可见）',
    parameters: Type.Object({
      text: Type.String({ description: '待办内容，一句话' }),
    }),
    async execute(_toolCallId, params) {
      const text = typeof params.text === 'string' ? params.text.trim() : ''
      if (!text) return result('待办内容不能为空。', { saved: false }, true)

      const { item } = await options.call('todoAdd', { text: text.slice(0, 500) })
      return result(`已添加待办：${renderTodo(item)}`, { saved: true, id: item.id })
    },
  })

  const toggle = pi.defineTool({
    name: 'todo_toggle',
    label: '勾选或取消待办',
    description:
      '切换一条待办的完成状态。用户说“这个做完了”“把 X 勾掉”或你刚完成对应工作时使用。' +
      '先用 todo_list 取得 id。',
    promptSnippet: 'todo_toggle(id) — 勾选/取消一条待办',
    parameters: Type.Object({
      id: Type.String({ description: '待办 id（来自 todo_list）' }),
    }),
    async execute(_toolCallId, params) {
      const id = typeof params.id === 'string' ? params.id.trim() : ''
      if (!id) return result('缺少待办 id，请先调用 todo_list。', { updated: false }, true)

      try {
        const { item } = await options.call('todoToggle', { id })
        return result(`${item.done ? '已勾选完成' : '已恢复为未完成'}：${renderTodo(item)}`, {
          updated: true,
          id: item.id,
          done: item.done,
        })
      } catch (error) {
        return result(
          `操作失败：${error instanceof Error ? error.message : String(error)}。可以用 todo_list 确认 id。`,
          { updated: false },
          true,
        )
      }
    },
  })

  const remove = pi.defineTool({
    name: 'todo_delete',
    label: '删除待办',
    description:
      '删除一条待办（不可恢复）。只在用户明确要求删掉、或该条目已经不再有效时使用；' +
      '只是完成了请用 todo_toggle 勾选，不要删除。',
    promptSnippet: 'todo_delete(id) — 删除一条待办',
    parameters: Type.Object({
      id: Type.String({ description: '待办 id（来自 todo_list）' }),
    }),
    async execute(_toolCallId, params) {
      const id = typeof params.id === 'string' ? params.id.trim() : ''
      if (!id) return result('缺少待办 id，请先调用 todo_list。', { removed: false }, true)

      try {
        const { removed } = await options.call('todoRemove', { id })
        return result(removed ? `已删除待办 ${id}。` : `待办 ${id} 不存在，可能已被删除。`, { removed })
      } catch (error) {
        return result(
          `删除失败：${error instanceof Error ? error.message : String(error)}。`,
          { removed: false },
          true,
        )
      }
    },
  })

  return [list, add, toggle, remove]
}
