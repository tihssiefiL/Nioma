/**
 * 长期记忆作用域策略（唯一权威）。
 *
 * 三层作用域：
 * - 全局（global）：用户明确的跨项目偏好、身份与个人习惯；
 * - 项目（project）：技术栈、项目约定、项目决策，仅当前绑定项目可见；
 * - 会话（session）：当前讨论与临时要求，仅本会话可见。
 *
 * 可见范围只由主进程依据**可信的会话绑定**推导（`MemoryViewer`），不接受模型或
 * 渲染进程自行声明的 projectId 作为授权依据。推断写入、去重、上下文注入、
 * memory 工具与记忆管理界面全部走这里的函数，避免各条路径各自实现过滤条件。
 *
 * 纯模块：无 IO、无 electron 依赖，可直接单测。
 */

import {
  sessionScopeOf,
  type ChildWriteScope,
  type MemoryItem,
  type MemoryScopeChoice,
  type SessionMode,
  type SessionScope,
} from '@nioma/protocol'
import { containsSensitiveSecret } from './memory-infer'

export type MemoryScopeKind = MemoryScopeChoice

/**
 * 一次读取/写入所依据的可信身份。由主进程从会话记录推导：
 * - 项目 Agent 会话：sessionId + projectId；
 * - 普通 Chat / 通用助手：只有 sessionId，没有项目。
 */
export interface MemoryViewer {
  sessionId?: string
  projectId?: string
}

/** 一条记忆（或一次写入）的作用域引用。 */
export interface MemoryScopeRef {
  kind: MemoryScopeKind
  projectId?: string
  sessionId?: string
}

export function scopeKindOf(item: MemoryItem): MemoryScopeKind {
  if (item.sessionId) return 'session'
  if (item.projectId) return 'project'
  return 'global'
}

export function scopeRefOf(item: MemoryItem): MemoryScopeRef {
  const kind = scopeKindOf(item)
  return {
    kind,
    ...(kind === 'project' && item.projectId ? { projectId: item.projectId } : {}),
    ...(kind === 'session' && item.sessionId ? { sessionId: item.sessionId } : {}),
  }
}

export function scopeKeyOfRef(ref: MemoryScopeRef): string {
  if (ref.kind === 'project') return `project:${ref.projectId ?? ''}`
  if (ref.kind === 'session') return `session:${ref.sessionId ?? ''}`
  return 'global'
}

export function scopeKeyOf(item: MemoryItem): string {
  return scopeKeyOfRef(scopeRefOf(item))
}

export function sameScope(item: MemoryItem, ref: MemoryScopeRef): boolean {
  return scopeKeyOfRef(ref) === scopeKeyOf(item)
}

/** 写回存储时的字段：全局条目不写范围字段。 */
export function scopeFields(ref: MemoryScopeRef): { projectId?: string; sessionId?: string } {
  if (ref.kind === 'project' && ref.projectId) return { projectId: ref.projectId }
  if (ref.kind === 'session' && ref.sessionId) return { sessionId: ref.sessionId }
  return {}
}

/**
 * 1.x 版本由自动推断写入、却没有作用域的历史全局条目。
 * 缺少可靠出处：不删除、不猜归属，也**不再注入模型上下文或出现在记忆工具里**，
 * 等用户在记忆面板确认（归到当前项目 / 确认全局）后才恢复可见。
 */
export function isLegacyInferred(item: MemoryItem): boolean {
  return item.legacyInferred === true
}

/** 模型上下文与记忆工具可见的记忆：全局 + 当前绑定项目 + 本会话，排除待确认的历史条目。 */
export function isVisibleToModel(item: MemoryItem, viewer: MemoryViewer): boolean {
  if (isLegacyInferred(item)) return false
  return matchesViewer(item, viewer)
}

/** 记忆管理界面可见的记忆：与模型可见范围相同，但保留待确认的历史条目供用户处理。 */
export function isVisibleToPanel(item: MemoryItem, viewer: MemoryViewer): boolean {
  return matchesViewer(item, viewer)
}

function matchesViewer(item: MemoryItem, viewer: MemoryViewer): boolean {
  const kind = scopeKindOf(item)
  if (kind === 'global') return true
  if (kind === 'project') return !!viewer.projectId && item.projectId === viewer.projectId
  return !!viewer.sessionId && item.sessionId === viewer.sessionId
}

const SCOPE_ORDER: Record<MemoryScopeKind, number> = { global: 0, project: 1, session: 2 }

/**
 * 注入顺序：全局 → 项目 → 本会话（范围由宽到窄），同范围内按更新时间倒序。
 * 越具体的规则排在越后面，配合提示词里的优先级说明，实现「项目规则覆盖全局默认」。
 */
function sortForInjection(items: MemoryItem[]): MemoryItem[] {
  return [...items].sort((a, b) => {
    const byScope = SCOPE_ORDER[scopeKindOf(a)] - SCOPE_ORDER[scopeKindOf(b)]
    return byScope !== 0 ? byScope : b.updatedAt - a.updatedAt
  })
}

/** 进入模型上下文 / memory_list 的条目。 */
export function visibleMemories(items: readonly MemoryItem[], viewer: MemoryViewer): MemoryItem[] {
  return sortForInjection(items.filter((item) => isVisibleToModel(item, viewer)))
}

/** 记忆管理界面看到的条目（含待确认的历史无作用域条目）。 */
export function panelMemories(items: readonly MemoryItem[], viewer: MemoryViewer): MemoryItem[] {
  return sortForInjection(items.filter((item) => isVisibleToPanel(item, viewer)))
}

export function dedupeKey(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * 同作用域内查找同文条目。去重**只在目标作用域内**进行：项目 A 的同文记忆
 * 不能阻止项目 B 创建自己的项目记忆。
 */
export function findDuplicateInScope(
  items: readonly MemoryItem[],
  ref: MemoryScopeRef,
  text: string,
  options?: { includeLegacy?: boolean },
): MemoryItem | undefined {
  const key = dedupeKey(text)
  return items.find(
    (item) =>
      sameScope(item, ref) &&
      (options?.includeLegacy === true || !isLegacyInferred(item)) &&
      dedupeKey(item.text) === key,
  )
}

/**
 * 推断去重时使用的已有文本：目标作用域本身，以及**会被同时注入**的更宽作用域
 * （全局对项目/会话都生效；本项目对会话生效）。更窄的作用域、其他项目的条目
 * 不参与去重——否则另一个项目的同文记忆会错误地阻止当前项目保存自己的规则。
 */
export function dedupeTextsFor(
  items: readonly MemoryItem[],
  ref: MemoryScopeRef,
  viewer: MemoryViewer,
): string[] {
  const rank = SCOPE_ORDER[ref.kind]
  return visibleMemories(items, viewer)
    .filter((item) => SCOPE_ORDER[scopeKindOf(item)] < rank || sameScope(item, ref))
    .map((item) => item.text)
}

/**
 * 明确表达「跨项目长期偏好」的表述：只有这些内容才允许由自动推断进入全局记忆。
 *
 * 规则刻意保守：
 * - 单独的「全局」不算标记（「全局安装」「全局变量」「全局配置」是技术术语）；
 * - 带有项目限定的表述（「这个项目」「仅这个项目」「项目 A」等）一律不算全局；
 * - 全局关键词前面紧跟否定（「不使用所有项目的默认规则」）时也不升级为全局。
 */
const GLOBAL_PROJECT_MARKERS: readonly RegExp[] = [
  /(?:所有|每个|任何|各个|全部|不同|跨)\s*(?:项目|仓库|工程|代码库)/u,
  /(?:无论|不论|不管)\s*(?:哪个|什么|哪)?\s*(?:项目|仓库|工程|代码库)/u,
]

const GLOBAL_IDENTITY_MARKERS: readonly RegExp[] = [
  /(?:称呼我|叫我|我的名字|我叫|我的昵称|我的时区|我的职业|我的邮箱|我的母语)/u,
]

/** 回复 / 沟通偏好：带项目限定时不算全局（「仅这个项目使用中文回复」留在项目里）。 */
const GLOBAL_STYLE_MARKERS: readonly RegExp[] = [
  /(?:使用|用)\s*(?:中文|英文|英语|日语|简体中文|繁体中文)\s*(?:回复|回答|交流|沟通)/u,
  /(?:回复|回答|沟通|交流)\s*(?:语言|方式|风格|偏好)/u,
]

/** 出现任何项目限定（这个项目、本项目、仅这个项目、项目 A …）就不把这句话当作跨项目偏好。 */
const PROJECT_LIMITER = /(?:这个|本|该|当前|此|单个|单一|某个)\s*项目|仅(?:在|限|用于|针对|对)?\s*(?:这个|本|该)?\s*项目|只(?:有|限|在|用|针对|对)?\s*(?:这个|本)?\s*项目|项目\s*[A-Za-z0-9_-]+/u

/** 全局标记之前若出现否定（不使用所有项目…），不按全局意图处理。 */
const NEGATION_PREFIX = /(?:不|别|勿|没|禁止|停止|取消|避免)(?:要|再|用|使用|采用|做|进行)?[^，,。；;]{0,4}$/u

function matchesGlobalMarker(text: string, patterns: readonly RegExp[]): boolean {
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (!match) continue
    const before = text.slice(Math.max(0, match.index - 8), match.index)
    if (NEGATION_PREFIX.test(before)) continue
    return true
  }
  return false
}

export function isExplicitGlobalPreference(text: string): boolean {
  if (PROJECT_LIMITER.test(text)) return false
  return (
    matchesGlobalMarker(text, GLOBAL_PROJECT_MARKERS) ||
    matchesGlobalMarker(text, GLOBAL_IDENTITY_MARKERS) ||
    matchesGlobalMarker(text, GLOBAL_STYLE_MARKERS)
  )
}

/**
 * 自动推断的写入作用域：
 * 1. 明确跨项目偏好 / 个人身份 → 全局；
 * 2. 项目绑定会话 → 当前项目（即使文本提到别的项目名，也不据此授权或写到别处）；
 * 3. 其他（普通 Chat）→ 本会话，不自动持久化成全局；
 * 4. 敏感信息 → null（不持久化）。
 */
export function resolveInferenceScope(text: string, viewer: MemoryViewer): MemoryScopeRef | null {
  if (containsSensitiveSecret(text)) return null
  if (isExplicitGlobalPreference(text)) return { kind: 'global' }
  if (viewer.projectId) return { kind: 'project', projectId: viewer.projectId }
  if (viewer.sessionId) return { kind: 'session', sessionId: viewer.sessionId }
  return null
}

/** 模型通过 memory_add 写入时的作用域：项目绑定写项目，否则写当前会话，永不写全局。 */
export function resolveToolWriteScope(viewer: MemoryViewer): MemoryScopeRef | null {
  if (viewer.projectId) return { kind: 'project', projectId: viewer.projectId }
  if (viewer.sessionId) return { kind: 'session', sessionId: viewer.sessionId }
  return null
}

/** 从会话记录推导可信身份。通用助手与普通 Chat 不绑定项目。 */
export function viewerOfSession(session: {
  id: string
  mode: SessionMode
  projectId?: string
  scope?: SessionScope
}): MemoryViewer {
  const general = sessionScopeOf(session) === 'general'
  const projectId = session.mode === 'agent' && !general ? session.projectId || undefined : undefined
  return {
    sessionId: session.id,
    ...(projectId ? { projectId } : {}),
  }
}

/**
 * 谁可以通过记忆工具写长期记忆：
 * - 只读子会话（专家评估等）不得绕过写入限制；
 * - 后台任务会话（一次性任务信息）不写长期记忆，只读任务同样不写。
 */
export function canWriteMemory(
  session: { childWriteScope?: string; workerTaskId?: string } | undefined,
): boolean {
  if (!session) return false
  if (session.workerTaskId) return false
  return session.childWriteScope !== 'readonly'
}

/**
 * 是否对这条会话的用户输入做自动记忆推断。
 *
 * 通用助手（含零工具 Chat）不做自动推断：它们处理的是临时检查与本机信息，
 * 不应被自动写进长期记忆。只读子会话也不推断：它的输入是派发任务，不是用户
 * 口述的长期偏好，且只读档位没有记忆写权限。
 */
export function canInferMemory(session: {
  mode: SessionMode
  scope?: SessionScope
  childWriteScope?: ChildWriteScope
}): boolean {
  if (sessionScopeOf(session) === 'general') return false
  if (session.childWriteScope === 'readonly') return false
  return true
}
