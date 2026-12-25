/**
 * 自动推断记忆的落盘策略。
 *
 * 与 memory-scope（作用域规则）分开：这里负责「把一条用户消息里的可记忆事实
 * 写进 MemoryStore」这一件事，主进程的发送路径只调这一个入口，避免再次出现
 * `memoryStore.add({ text, source: 'inferred' })` 这种丢作用域的调用。
 */

import type { MemoryItem } from '@nioma/protocol'
import { inferMemories, negatedTerms } from './memory-infer'
import {
  dedupeKey,
  dedupeTextsFor,
  findDuplicateInScope,
  resolveInferenceScope,
  scopeFields,
  visibleMemories,
  type MemoryScopeRef,
  type MemoryViewer,
} from './memory-scope'
import type { MemoryStore } from './memory-store'

export interface InferredWriteResult {
  /** 本次推断选择的作用域；null 表示这条消息不产生长期记忆。 */
  scope: MemoryScopeRef | null
  added: MemoryItem[]
  updated: MemoryItem[]
  removed: MemoryItem[]
}

const EMPTY: InferredWriteResult = { scope: null, added: [], updated: [], removed: [] }

/**
 * 推断并把候选写入存储。
 *
 * - 作用域由可信会话绑定决定（见 resolveInferenceScope），不信任文本里提到的项目名；
 * - 去重只在目标作用域内进行：另一个项目的同文记忆不会阻止当前项目保存；
 * - 用户在同一句话里明确否定旧取值（「不再用 Bun」）时，用新规则改写被否定的旧条目，
 *   让过期规则不再与新规则同时注入；自动推断永远不会无条件覆盖用户手动条目。
 */
export function recordInferredMemories(
  store: MemoryStore,
  input: string,
  viewer: MemoryViewer,
): InferredWriteResult {
  const scope = resolveInferenceScope(input, viewer)
  if (!scope) return { ...EMPTY }

  const all = store.all()
  // 参与去重的已有文本：目标作用域本身，以及会被同时注入的更宽作用域（已排除
  // 待确认的历史条目）。其他项目、其他会话的条目不在其中。
  const candidates = inferMemories(input, dedupeTextsFor(all, scope, viewer))
  const negated = negatedTerms(input)
  const superseded = negated.length
    ? visibleMemories(all, viewer).filter((item) =>
        negated.some((term) => item.text.toLowerCase().includes(term.toLowerCase())),
      )
    : []

  const added: MemoryItem[] = []
  const updated: MemoryItem[] = []
  const removed: MemoryItem[] = []

  for (const text of candidates) {
    const victim = superseded.shift()
    if (victim) {
      // 用户明确纠正：原地改写旧条目，保留其来源与作用域，避免两条冲突规则并存。
      if (dedupeKey(victim.text) === dedupeKey(text)) continue
      updated.push(store.update(victim.id, { text }))
      continue
    }
    if (findDuplicateInScope(all, scope, text)) continue
    added.push(store.add({ text, source: 'inferred', ...scopeFields(scope) }))
  }

  // 被明确否定、但没有新规则顶替的条目：只清理自动推断的低可信条目；
  // 用户手动创建的条目保留，由模型按提示词用 memory_update / memory_delete 处理。
  for (const leftover of superseded) {
    if (leftover.source !== 'inferred') continue
    store.remove(leftover.id)
    removed.push(leftover)
  }

  return { scope, added, updated, removed }
}
