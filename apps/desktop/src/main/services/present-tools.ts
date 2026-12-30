import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { MAX_DELIVERABLES, type TurnDeliverable } from '@nioma/protocol'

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

export interface PresentToolOptions {
  /** 宿主收下声明（去重、限量），返回实际记下的清单。 */
  onPresent: (items: TurnDeliverable[]) => TurnDeliverable[]
}

/** 一条声明的上限，与协议侧的对账上限一致。 */
const MAX_PATH_CHARS = 300
const MAX_NOTE_CHARS = 200

/**
 * `present` — 让模型显式说出「这次交付了什么」。
 *
 * 它不写文件、不改变工作区，只把声明记进本轮的 turn 记录。价值在于可核对：
 * 宿主会把声明与实际 ChangedFile 对账（`checkDeliverables`），声明了没改到的、
 * 改了没声明的都会被标出来。没有这一步，「验收」只能靠人眼扫 diff。
 */
export function createPresentTool(
  pi: PiModule,
  Type: TypeBoxModule,
  options: PresentToolOptions,
): ToolDefinition {
  return pi.defineTool({
    name: 'present',
    label: '声明交付物',
    // System <deliverables> already states when/how to call present; keep the
    // tool description short to avoid duplicating the same rules in every turn.
    description: '显式声明本次交付的文件与一句话说明；宿主会自动记录真实改动并对账（规则见系统 <deliverables>）。',
    promptSnippet: 'present(items) — 声明交付物',
    parameters: Type.Object({
      items: Type.Array(
        Type.Object({
          path: Type.String({ description: '文件路径，项目相对路径或绝对路径' }),
          note: Type.String({ description: '一句话说明这个文件交付了什么' }),
        }),
        { description: '交付清单；每次提交整份清单，重复调用会按路径去重' },
      ),
    }),
    async execute(_toolCallId, params) {
      const items = normalizeItems(params)
      if (items.length === 0) {
        return result('没有可记录的交付物：items 不能为空，每项要有 path。', { saved: false }, true)
      }

      const stored = options.onPresent(items)
      const lines = stored.map((item) => `- ${item.path}${item.note ? `：${item.note}` : ''}`)
      return result(
        `已记录 ${stored.length} 项交付物：\n${lines.join('\n')}\n\n` +
          '宿主会把这些与实际改动对账；如果某项其实没有改动，它会被标成「仅声明」。',
        { saved: true, count: stored.length },
      )
    },
  })
}

/**
 * Normalize model-supplied items.
 *
 * Drops entries without a path, trims and bounds both fields, dedupes by path
 * (last note wins) and caps the list. The dialog and the log never need to
 * defend against a 500-item payload written by the model.
 */
function normalizeItems(params: unknown): TurnDeliverable[] {
  const record = (params ?? {}) as { items?: unknown }
  if (!Array.isArray(record.items)) return []

  const byPath = new Map<string, TurnDeliverable>()
  for (const raw of record.items) {
    if (typeof raw !== 'object' || raw === null) continue
    const item = raw as { path?: unknown; note?: unknown }
    const path = typeof item.path === 'string' ? item.path.trim().slice(0, MAX_PATH_CHARS) : ''
    if (!path) continue
    const note = typeof item.note === 'string' ? item.note.trim().slice(0, MAX_NOTE_CHARS) : ''
    byPath.set(path, { path, note, source: 'model' })
    if (byPath.size >= MAX_DELIVERABLES) break
  }
  return [...byPath.values()]
}
