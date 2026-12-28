/**
 * 自动推断记忆的落盘策略。
 *
 * 与 memory-scope（作用域规则）分开：这里负责「把一条用户消息里的可记忆事实
 * 写进 MemoryStore」这一件事，主进程的发送路径只调这一个入口，避免再次出现
 * `memoryStore.add({ text, source: 'inferred' })` 这种丢作用域的调用。
 *
 * 处理顺序（第二轮 P0 修复）：
 *   逐句解析候选 → 逐句敏感信息检查 → 逐句判断作用域 → 逐句去重 → 逐句纠正在
 *   目标作用域内的旧条目 → 分别写入各自作用域。
 *
 * 关键不变量：
 *   1. 可读取范围 ≠ 可修改范围。自动纠正只能修改**目标作用域内**的旧条目：
 *      项目级推断只能改当前项目条目，会话级推断只能改当前会话条目，
 *      全局规则只有明确全局意图时才可修改；项目/会话级纠正永远不碰全局记忆。
 *   2. 一条候选的作用域意图不影响另一条候选（不会因一句「所有项目」把同一条
 *      消息里的其他规则也写成全局）。
 *   3. 被否定的旧条目只在同一语句、同一作用域内处理；无法可靠配对时保持原样
 *      （保守策略），并且只自动删除同作用域里的推断来源条目。
 */

import type { MemoryItem } from '@nioma/protocol'
import { MAX_INFERRED_PER_MESSAGE, parseMemoryStatements } from './memory-infer'
import {
  dedupeKey,
  dedupeTextsFor,
  isLegacyInferred,
  resolveInferenceScope,
  sameScope,
  scopeFields,
  type MemoryScopeRef,
  type MemoryViewer,
} from './memory-scope'
import type { MemoryStore } from './memory-store'

export interface InferredWriteResult {
  /** 第一条实际写入/变更的作用域（兼容旧字段）；null 表示没有产生任何记忆变更。 */
  scope: MemoryScopeRef | null
  /** 本次实际写入/变更涉及的作用域（按处理顺序，可能不含全部候选）。 */
  scopes: MemoryScopeRef[]
  added: MemoryItem[]
  updated: MemoryItem[]
  removed: MemoryItem[]
  /** 因无法可靠配对而放弃自动改写/删除的旧条目数（保守策略）。 */
  ambiguous: number
}

function emptyResult(): InferredWriteResult {
  return { scope: null, scopes: [], added: [], updated: [], removed: [], ambiguous: 0 }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 被否定取值在某条记忆里是否出现（拉丁词按词边界，中文按包含）。 */
function mentionsTerm(text: string, term: string): boolean {
  const haystack = text.toLowerCase()
  const needle = term.toLowerCase()
  if (/[a-z0-9]/i.test(needle)) {
    return new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(needle)}(?:$|[^a-z0-9_])`).test(haystack)
  }
  return haystack.includes(needle)
}

/** 取值线索：被否定的取值被当作「值」来写（使用/用/采用/选用/是/跑/依赖 X，或整条以 X 结尾）。 */
const VALUE_CUE = '(?:使用|采用|选用|用|选|是|跑|依赖|use|using|prefer)'

function isValueMention(text: string, term: string): boolean {
  const haystack = text.toLowerCase().trim()
  const needle = term.toLowerCase()
  const trimmed = haystack.replace(/[。.!！,，;；]+$/u, '')
  if (trimmed.endsWith(needle)) return true
  return new RegExp(`${VALUE_CUE}\\s*${escapeRegExp(needle)}(?=$|[\\s,，。.!！;；])`, 'u').test(haystack)
}

/** 同一作用域内、文本提到了被否定取值的条目（排除待确认的历史条目）。 */
function correctionVictims(
  items: readonly MemoryItem[],
  scope: MemoryScopeRef,
  negated: readonly string[],
): MemoryItem[] {
  return items.filter(
    (item) =>
      !isLegacyInferred(item) &&
      sameScope(item, scope) &&
      negated.some((term) => mentionsTerm(item.text, term)),
  )
}

/**
 * 在一组候选旧条目里挑出唯一、可信的纠正目标：
 * - 只接受把被否定取值当作「值」写的条目（不凭包含关键词就改无关记忆）；
 * - 只有唯一匹配时才自动改写 / 删除；多个匹配意味着无法可靠配对，返回 null。
 */
function pickCorrectionTarget(victims: readonly MemoryItem[], negated: readonly string[]): MemoryItem | null {
  const strict = victims.filter((item) => negated.some((term) => isValueMention(item.text, term)))
  return strict.length === 1 ? strict[0] ?? null : null
}

/** 目标作用域（以及会被同时注入的更宽作用域）里是否已经有相同文本。 */
function hasSameText(
  items: readonly MemoryItem[],
  scope: MemoryScopeRef,
  viewer: MemoryViewer,
  text: string,
): boolean {
  const key = dedupeKey(text)
  return dedupeTextsFor(items, scope, viewer).some((existing) => dedupeKey(existing) === key)
}

function noteScope(result: InferredWriteResult, scope: MemoryScopeRef): void {
  if (!result.scope) result.scope = scope
  if (!result.scopes.some((item) => scopeKey(item) === scopeKey(scope))) result.scopes.push(scope)
}

function scopeKey(ref: MemoryScopeRef): string {
  if (ref.kind === 'project') return `project:${ref.projectId ?? ''}`
  if (ref.kind === 'session') return `session:${ref.sessionId ?? ''}`
  return 'global'
}

/**
 * 推断并把候选写入存储（逐句独立判断作用域与纠正目标）。
 */
export function recordInferredMemories(
  store: MemoryStore,
  input: string,
  viewer: MemoryViewer,
): InferredWriteResult {
  const result = emptyResult()
  // 用户禁用记忆后不能继续后台写入。
  if (typeof store.isEnabled === 'function' && !store.isEnabled()) return result
  const statements = parseMemoryStatements(input)
  let candidateCount = 0

  for (const statement of statements) {
    // 含敏感凭据的句子整句不处理：既不保存，也不据此改动任何记忆。
    if (statement.sensitive) continue
    const text = statement.candidate
    if (text !== null && candidateCount >= MAX_INFERRED_PER_MESSAGE) break

    // 作用域只看本条语句：候选按候选文本、纯否定按原句判断；
    // 绝不使用整段消息（避免一条全局标记污染其他候选）。
    const scopeSource = text ?? statement.raw
    const scope = resolveInferenceScope(scopeSource, viewer)
    if (!scope) continue
    if (text !== null) candidateCount += 1

    const all = store.all()
    const victims =
      statement.negated.length > 0 ? correctionVictims(all, scope, statement.negated) : []

    if (text !== null) {
      if (victims.length > 0) {
        const target = pickCorrectionTarget(victims, statement.negated)
        if (target) {
          if (dedupeKey(target.text) !== dedupeKey(text)) {
            if (!hasSameText(all, scope, viewer, text)) {
              // 显式纠正（同句给出新规则、同作用域）：原地改写，保留 ID / 来源 / 作用域。
              result.updated.push(store.update(target.id, { text }))
            } else if (target.source === 'inferred') {
              // 同作用域已经存在新规则：被否定的推断旧条目直接清理。
              store.remove(target.id)
              result.removed.push(target)
            }
            noteScope(result, scope)
          }
          continue
        }
        // 命中多条或无法可靠配对：不改写、不删除旧条目；新规则在未重复时追加。
        result.ambiguous += victims.length
        if (!hasSameText(all, scope, viewer, text)) {
          result.added.push(store.add({ text, source: 'inferred', ...scopeFields(scope) }))
          noteScope(result, scope)
        }
        continue
      }

      // 没有需要纠正的旧条目：只在目标作用域（及其更宽注入范围）内去重后追加。
      if (hasSameText(all, scope, viewer, text)) continue
      result.added.push(store.add({ text, source: 'inferred', ...scopeFields(scope) }))
      noteScope(result, scope)
      continue
    }

    // 纯否定（没有替代规则）：只清理同作用域里的推断来源条目，手动条目保留。
    const inferredVictims = victims.filter((item) => item.source === 'inferred')
    if (inferredVictims.length > 0) {
      const target = pickCorrectionTarget(inferredVictims, statement.negated)
      if (target) {
        store.remove(target.id)
        result.removed.push(target)
        noteScope(result, scope)
      } else {
        result.ambiguous += inferredVictims.length
      }
    }
  }

  return result
}
