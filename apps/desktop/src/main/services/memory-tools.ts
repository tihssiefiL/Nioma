import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { HostPayloadMap, HostResultMap, MemoryItem } from '@nioma/protocol'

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

export interface MemoryToolOptions {
  /**
   * Ask the host (main process) to read or write long-term memory. The runtime
   * injects the session id, so tools never name a session or a project scope
   * themselves — the host derives both from the running session.
   */
  call: <M extends 'memoryList' | 'memoryAdd' | 'memoryUpdate' | 'memoryRemove'>(
    method: M,
    payload: Omit<HostPayloadMap[M], 'sessionId'>,
  ) => Promise<HostResultMap[M]>
}

function sourceLabel(item: MemoryItem): string {
  return item.source === 'user' ? '用户指定' : '系统推断'
}

function scopeLabel(item: MemoryItem): string {
  return item.sessionId ? '本会话' : item.projectId ? '本项目' : '全局'
}

/** One line per entry, id last: the model needs it for update/delete. */
function renderMemory(item: MemoryItem): string {
  return (
    `- ${item.text}\n` +
    `  范围：${scopeLabel(item)} · 来源：${sourceLabel(item)} · 置信度：${item.confidence.toFixed(2)} · id：${item.id}`
  )
}

const EMPTY_TEXT = '记忆内容不能为空。'

/**
 * Long-term memory the user can also see and edit in the memory panel.
 * Reads are scoped exactly like the prompt injection: global entries plus the
 * project of the current session. Writes never fabricate a source — entries
 * created here are recorded as `inferred` so the panel marks them honestly.
 */
export function createMemoryTools(
  pi: PiModule,
  Type: TypeBoxModule,
  options: MemoryToolOptions,
): ToolDefinition[] {
  const list = pi.defineTool({
    name: 'memory_list',
    label: '读取长期记忆',
    description:
      '读取当前会话可见的长期记忆（全局、本会话及适用的项目条目）。' +
      '当用户询问“你记得什么”“我的偏好”“之前说过的约定”时，必须先调用本工具再回答，不要凭猜测作答。',
    promptSnippet: 'memory_list() — 读取长期记忆条目（含 id，可用于改/删）',
    parameters: Type.Object({}),
    async execute() {
      const { items } = await options.call('memoryList', {})
      if (items.length === 0) {
        return result('当前没有任何长期记忆条目。用户说出稳定偏好或事实时，可以用 memory_add 记录。', {
          count: 0,
        })
      }

      const text =
        `当前可见记忆共 ${items.length} 条：\n` +
        items.map(renderMemory).join('\n') +
        '\n\n需要修正用 memory_update（传 id 与新文本），需要删除用 memory_delete。'
      return result(text, { count: items.length })
    },
  })

  const add = pi.defineTool({
    name: 'memory_add',
    label: '记录长期记忆',
    description:
      '记录一条长期记忆（用户偏好、身份、或会影响后续协作的项目事实）。' +
      '只记录用户明确表达过或已确认的稳定信息；不要记录一次性任务细节、临时状态或未经验证的推测。' +
      '写入范围由当前会话的可信绑定与本轮用户的明确限定决定：用户说「仅本会话」「仅本轮」时' +
      '不要写成项目或全局记忆；同一内容已存在时会返回「已经存在」，不要重复写入。' +
      '写入后会在记忆面板可见并可被用户修改。',
    promptSnippet: 'memory_add(text) — 记录一条长期记忆（有绑定项目时写入项目，否则仅写入当前会话）',
    parameters: Type.Object({
      text: Type.String({ description: '要记住的内容，一句话，不要超过 120 字' }),
    }),
    async execute(_toolCallId, params) {
      const text = typeof params.text === 'string' ? params.text.trim() : ''
      if (!text) return result(EMPTY_TEXT, { saved: false }, true)

      const { item, duplicated } = await options.call('memoryAdd', { text: text.slice(0, 120) })
      return result(
        duplicated
          ? `这条记忆已经存在，没有重复写入：\n${renderMemory(item)}`
          : `已记录记忆：\n${renderMemory(item)}`,
        { saved: true, id: item.id, duplicated: duplicated === true },
      )
    },
  })

  const update = pi.defineTool({
    name: 'memory_update',
    label: '修改长期记忆',
    description:
      '修改一条已有记忆的文本。先用 memory_list 取得 id；用户纠正了旧结论时应当改写原条目，' +
      '不要新增一条相互冲突的记忆。',
    promptSnippet: 'memory_update(id, text) — 改写一条记忆（用于修正过时结论）',
    parameters: Type.Object({
      id: Type.String({ description: '记忆条目 id（来自 memory_list）' }),
      text: Type.String({ description: '新的记忆内容' }),
    }),
    async execute(_toolCallId, params) {
      const id = typeof params.id === 'string' ? params.id.trim() : ''
      const text = typeof params.text === 'string' ? params.text.trim() : ''
      if (!id) return result('缺少记忆 id，请先调用 memory_list。', { updated: false }, true)
      if (!text) return result(EMPTY_TEXT, { updated: false }, true)

      try {
        const { item } = await options.call('memoryUpdate', { id, text: text.slice(0, 120) })
        return result(`已更新记忆：\n${renderMemory(item)}`, { updated: true, id: item.id })
      } catch (error) {
        return result(
          `更新失败：${error instanceof Error ? error.message : String(error)}。可以用 memory_list 确认 id。`,
          { updated: false },
          true,
        )
      }
    },
  })

  const remove = pi.defineTool({
    name: 'memory_delete',
    label: '删除长期记忆',
    description:
      '删除一条记忆（不可恢复）。只在用户明确要求忘记、或该记忆已被证明错误时使用；' +
      '删除前先用 memory_list 取到 id。',
    promptSnippet: 'memory_delete(id) — 删除一条记忆（用户要求忘记或结论已被推翻）',
    parameters: Type.Object({
      id: Type.String({ description: '记忆条目 id（来自 memory_list）' }),
    }),
    async execute(_toolCallId, params) {
      const id = typeof params.id === 'string' ? params.id.trim() : ''
      if (!id) return result('缺少记忆 id，请先调用 memory_list。', { removed: false }, true)

      try {
        const { removed } = await options.call('memoryRemove', { id })
        return result(removed ? `已删除记忆 ${id}。` : `记忆 ${id} 不存在，可能已被删除。`, { removed })
      } catch (error) {
        return result(
          `删除失败：${error instanceof Error ? error.message : String(error)}。`,
          { removed: false },
          true,
        )
      }
    },
  })

  return [list, add, update, remove]
}
