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
  if (!isActiveMemory(item)) return false
  return matchesViewer(item, viewer)
}

/**
 * 是否仍然作为有效依据（可注入模型 / 记忆工具）：排除待确认历史条目、
 * 已失效/被替代条目、冲突待确认条目与用户单独停用的条目（第十九轮）。
 * 这些条目仍保留在存储与记忆面板里供用户查看/恢复。
 */
export function isActiveMemory(item: MemoryItem): boolean {
  if (isLegacyInferred(item)) return false
  if (item.invalidatedAt !== undefined || item.supersededBy !== undefined) return false
  if (item.needsConfirmation === true) return false
  if (item.disabled === true) return false
  return true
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
 * 会话限定词（「仅本会话」「只在当前对话中」等）。模型重述同一条会话级规则时
 * 常省略这类限定词（如用户说「仅本会话使用中文回复」，模型写「使用中文回复」）——
 * 在**同一目标作用域**内比较时去掉它，避免同一规则重复新建条目。
 * 只用于比较，不改写任何记忆文本。
 */
const SESSION_SCOPE_PHRASE =
  /(?:仅|只)?(?:在|限|于)?(?:本会话|当前会话|本次会话|这个会话|当前对话|本对话|这次对话|这个聊天|本聊天)(?:中|里|内)?/gu

/** 去掉会话限定词后的比较键（仅用于同作用域去重，不用于展示或持久化）。 */
export function memoryCoreKey(text: string): string {
  return dedupeKey(text.replace(SESSION_SCOPE_PHRASE, ' '))
}

/** 同一目标作用域内判定两条记忆是否表达同一条规则（精确同文或核心文本相同）。 */
export function sameMemoryText(a: string, b: string): boolean {
  if (dedupeKey(a) === dedupeKey(b)) return true
  const coreA = memoryCoreKey(a)
  const coreB = memoryCoreKey(b)
  return coreA.length >= 3 && coreA === coreB
}

/**
 * 模型记忆工具写入时的同作用域去重：精确同文，或仅相差会话限定词的同义文本。
 * 只在目标作用域内查找；更宽作用域（全局 / 项目）不参与，避免会话级写入被
 * 项目级同文条目误挡，反之亦然。
 */
export function findMemoryDuplicate(
  items: readonly MemoryItem[],
  ref: MemoryScopeRef,
  text: string,
): MemoryItem | undefined {
  return items.find(
    (item) =>
      sameScope(item, ref) && !isLegacyInferred(item) && sameMemoryText(item.text, text),
  )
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
 * 第三轮 P0：作用域意图解析结果（保守决策，见 §2.3 决策表）。
 *
 * - `none`：明确不要保存 / 不要记（整句不产生长期记忆）；
 * - `temporary`：仅本次任务、本轮、当前操作 → 临时上下文，不写入长期记忆；
 * - `session`：明确限定当前会话 / 对话 / 聊天；
 * - `project`：明确限定当前项目 / 仓库 / 工程 / 代码库 / repo；
 * - `global`：明确、未否定的跨项目长期意图（所有项目、跨项目、个人身份称呼）；
 * - `ambiguous`：出现全局限定但被否定、限定互相冲突（不自动保存）；
 * - `unspecified`：没有明确作用域限定 → 按当前真实会话范围保守回退（项目绑定 → 项目，否则会话）。
 */
export type MemoryScopeIntent =
  | 'none'
  | 'temporary'
  | 'session'
  | 'project'
  | 'global'
  | 'ambiguous'
  | 'unspecified'

/**
 * 默认最小必要作用域：
 * - 「使用中文回复」「默认」「以后」「一直」「统一」「喜欢」「习惯」等普通偏好语义
 *   **不是**全局升级依据（旧实现把它们当全局样式标记，是长期记忆污染的根本原因）；
 * - 局部限定（会话 / 项目 / 仓库 / 工程 / 代码库 / repo / workspace）优先于全局意图；
 * - 临时要求（本轮 / 本次任务 / 当前操作）不进入长期记忆；
 * - 全局写入只允许明确、可信且未被否定的跨项目长期意图或既有个人身份称呼能力；
 * - 无法可靠判断时退回当前真实会话范围，绝不扩大。
 */

/** 明确「不要记住 / 不要保存」：整句不产生长期记忆。 */
const NO_SAVE_MARKERS: readonly RegExp[] = [
  /(?:不要|别|不用|不需要|无需|不必)(?:再)?(?:记住|记住吧|保存|记录|记下|记入|写入|写进|存到|存入)/u,
  /(?:不需要|无需|不必|不用|不要再?)(?:保存|记录|写入|存)(?:到|进)?(?:长期)?记忆/u,
  /\b(?:don't|do\s+not|no\s+need\s+to)\s+(?:remember|save|store|record)\b/iu,
]

/** 临时上下文：仅本次任务 / 本轮 / 当前操作，不写长期记忆。 */
const TEMPORARY_MARKERS: readonly RegExp[] = [
  /本轮/u,
  /(?:本|这|此)(?:一)?次\s*(?:任务|操作|回答|请求|执行|运行|测试|调用)/u,
  /(?:当前|这个|本次|这次)(?:的)?操作/u,
  /临时/u,
  /暂时/u,
  /这一次(?!\s*(?:对话|会话|聊天))/u,
  /\bfor\s+(?:this|the\s+current)\s+(?:task|turn|request|operation)\s+only\b/iu,
  /\b(?:this|the\s+current)\s+(?:task|turn|request)\s+only\b/iu,
]

/** 会话限定（当前会话 / 本次对话 / 这个聊天等）→ 当前会话。 */
const SESSION_LIMITERS: readonly RegExp[] = [
  /(?:本|当前|这个|该|此|这次|此次)\s*(?:会话|对话|聊天)/u,
  /(?:仅|只)(?:在|限|于)?\s*(?:本|当前|这个)?\s*(?:会话|对话|聊天)/u,
  /\b(?:this|the\s+current)\s+(?:session|conversation|chat)\b/iu,
]

/** 项目限定（当前项目 / 本仓库 / 当前代码库 / 本工程 / 这个 repo / 项目 A / Nioma 项目等）→ 当前绑定项目。 */
const PROJECT_LIMITERS: readonly RegExp[] = [
  /(?:本|当前|这个|该|此|单个|单一|某个|某一个)\s*(?:项目|仓库|代码库|工程|repo(?:sitory)?|workspace|project|repository|codebase)/iu,
  /项目\s*[A-Za-z0-9][A-Za-z0-9_-]*/u,
  /[A-Za-z][A-Za-z0-9_-]*\s*项目/u,
  /\b(?:this|the\s+current|current|the)\s+(?:project|repo|repository|workspace|codebase)\b/iu,
]

/** 明确可信的跨项目长期意图：量词 + 项目类名词、无论哪个项目、跨项目。 */
const GLOBAL_PROJECT_QUANTIFIER =
  /(?:所有|每个|任何|各个|全部|一切|不同|跨)\s*(?:的)?\s*(?:项目|仓库|代码库|工程|repo(?:sitory)?|workspace|project|repository|codebase)/giu
const GLOBAL_ANY_PROJECT =
  /(?:无论|不论|不管)\s*(?:哪个|什么|哪)?\s*(?:的)?\s*(?:项目|仓库|代码库|工程|repo(?:sitory)?|workspace|project|repository|codebase)/giu
const GLOBAL_PROJECT_EN = /\b(?:all|every|any)\s+(?:projects?|repos?|repositories|workspaces?|codebases?)\b/giu
/** 既有个人身份 / 称呼能力（「称呼我…」「叫我…」「我的名字是…」）：保留为自动全局推断。 */
const GLOBAL_IDENTITY_MARKERS: readonly RegExp[] = [
  /(?:称呼我|叫我|我的名字|我叫|我的昵称|我的时区|我的职业|我的邮箱|我的母语)/gu,
]

/** 否定词：出现在全局限定之前的同一分句里时，不升级为全局。 */
const NEGATION_IN_CLAUSE = /(?:不要|不能|不可|不|别|勿|没|非|禁止|避免|无需|无须|未|\bnot\b|\bnever\b|\bdon't\b)/iu
const CLAUSE_BREAK = /[，,。.;；!?！？\n]/u

function findGlobalMarkers(text: string): number[] {
  const indices: number[] = []
  for (const pattern of [...[GLOBAL_PROJECT_QUANTIFIER, GLOBAL_ANY_PROJECT, GLOBAL_PROJECT_EN], ...GLOBAL_IDENTITY_MARKERS]) {
    pattern.lastIndex = 0
    for (const match of text.matchAll(pattern)) {
      if (typeof match.index === 'number') indices.push(match.index)
    }
  }
  return indices
}

/** 全局限定在同一分句之前是否被否定（「不要把这个规则应用到所有项目」「我不是说所有项目…」）。 */
function isMarkerNegated(text: string, index: number): boolean {
  const before = text.slice(0, index)
  const clauseStart = [...before.matchAll(new RegExp(CLAUSE_BREAK, 'gu'))].pop()?.index ?? -1
  const clause = before.slice(clauseStart + 1)
  return NEGATION_IN_CLAUSE.test(clause)
}

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

/**
 * 解析一句候选的作用域意图（纯函数、不含项目 / 会话身份，不依赖任何具体样例关键词表）。
 *
 * 优先级（§2.4）：禁止保存 → 临时 → 会话限定 → 项目限定 → 明确全局 → 保守回退。
 * 会话限定比项目限定更窄，同时出现时取会话；全局限定与局部限定同时出现时局部优先。
 */
export function parseScopeIntent(text: string): MemoryScopeIntent {
  if (matchesAny(text, NO_SAVE_MARKERS)) return 'none'
  if (matchesAny(text, TEMPORARY_MARKERS)) return 'temporary'
  if (matchesAny(text, SESSION_LIMITERS)) return 'session'
  if (matchesAny(text, PROJECT_LIMITERS)) return 'project'
  const globalIndices = findGlobalMarkers(text)
  if (globalIndices.length > 0) {
    if (globalIndices.some((index) => !isMarkerNegated(text, index))) return 'global'
    // 全局限定全部被否定（或处于否定分句）→ 不升级，保守视为歧义、不自动保存。
    return 'ambiguous'
  }
  return 'unspecified'
}

/** 明确跨项目偏好（保留导出：等价于意图为 global；局部限定 / 否定一律不算全局）。 */
export function isExplicitGlobalPreference(text: string): boolean {
  return parseScopeIntent(text) === 'global'
}

/**
 * 自动推断的写入作用域（保守默认）：
 * 1. 禁止保存 / 临时要求 / 歧义（未否定的全局限定不存在）→ null（不自动保存）；
 * 2. 明确会话限定 → 当前会话；
 * 3. 明确项目限定 → 当前绑定项目（无项目绑定时退回当前会话）；
 * 4. 明确跨项目意图 / 个人身份称呼 → 全局；
 * 5. 未指定作用域 → 项目绑定会话写当前项目，普通 Chat 写当前会话，永不自动写全局。
 *
 * 作用域只由主进程可信会话信息（viewer）决定；文本中提到的其他项目名不会获得访问权。
 */
export function resolveInferenceScope(text: string, viewer: MemoryViewer): MemoryScopeRef | null {
  if (containsSensitiveSecret(text)) return null
  const intent = parseScopeIntent(text)
  switch (intent) {
    case 'none':
    case 'temporary':
    case 'ambiguous':
      return null
    case 'session':
      return viewer.sessionId ? { kind: 'session', sessionId: viewer.sessionId } : null
    case 'project':
      if (viewer.projectId) return { kind: 'project', projectId: viewer.projectId }
      return viewer.sessionId ? { kind: 'session', sessionId: viewer.sessionId } : null
    case 'global':
      return { kind: 'global' }
    case 'unspecified':
      if (viewer.projectId) return { kind: 'project', projectId: viewer.projectId }
      if (viewer.sessionId) return { kind: 'session', sessionId: viewer.sessionId }
      return null
  }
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
