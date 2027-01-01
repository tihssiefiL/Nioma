import { compactionReserve } from './compaction-reserve'
import { createHash } from 'node:crypto'
import type {
  AgentContext,
  RuntimeAttachment,
  SessionMode,
  SessionToolMode,
} from '@nioma/protocol'
import { buildSystemPreamble, buildTurnContext } from './prompt-context'
import { scopeKindOf } from './memory-scope'

/**
 * 上下文分区统计（第七轮：互斥分区 + 可信口径）。
 *
 * 目的：把「一次模型请求的上下文由什么组成」量化成可复核的数字，让优化决策
 * 有依据。所有 Token 都是估算值（chars/4，与 Pi SDK estimateTokens 的启发式
 * 保持同一口径），不是 provider 返回的真实用量；真实请求与缓存口径必须用
 * provider usage 另行核对。
 *
 * 数据安全：本模块只统计结构化大小（字符 / 字节 / 条数），不输出正文、不写
 * 用户内容；调用方负责把结果脱敏后归档。
 *
 * 分区不变量（第七轮修复）：
 * - sections 是互斥叶子区段：同一段模型可见内容只归入一个区段，总量 = 各区段之和；
 * - systemPrompt / toolDefinitions / history / currentTurn 之间互不重叠；
 * - turnContext 只属于自己的区段，不再被重复计入 currentUser 与总量；
 * - toolsEnabled=false 时不计算任何未发送的工具定义；
 * - 空数组不产生 `[]` 之类的虚假字符成本。
 */

/** Token 估算口径：与 Pi SDK estimateTokens 相同的 chars/4 启发式。 */
export const TOKEN_ESTIMATION_METHOD = 'chars/4 (pi-estimateTokens-parity)'
/** 全部估算值，无 provider 证据时不给更高置信度。 */
export const ESTIMATION_CONFIDENCE = 'estimated' as const
/** Pi 对图片附件的等效字符估算（packages/pi-ai 同源口径）。 */
export const ESTIMATED_IMAGE_CHARS = 4800

export type ContextPartition =
  | 'base_fixed'
  | 'tool_definition'
  | 'session_config'
  | 'history_dynamic'
  | 'current_turn_dynamic'
  | 'protocol_overhead'
  | 'unknown'

export interface ContextSection {
  sectionId: string
  /** 内容来源（Nioma 侧构建函数 / Pi SDK 系统提示词区段 / 历史 / 工具定义）。 */
  source: string
  /** 互斥归属分区；总量与分类汇总都按它计算。 */
  partition: ContextPartition
  itemCount: number
  characterCount: number
  utf8Bytes: number
  estimatedTokens: number
  tokenEstimationMethod: string
  estimationConfidence: typeof ESTIMATION_CONFIDENCE
  /** 被截断时 true；originalSize 记录截断前的字符数。 */
  truncated: boolean
  originalSize: number
  includedSize: number
  /** 检测到的与其它区段完全相同的重复注入次数（进程内比较，不留存正文）。 */
  duplicateCount: number
  /** 是否为模型正常工作所必需的约束（安全 / 授权 / 门禁 / 工具能力声明）。 */
  isRequiredConstraint: boolean
  /** 是否允许后续裁剪评估（false = 强制保留）。 */
  allowsTrimming: boolean
  /** 是否随轮次变化（历史 / 本轮输入），稳定前缀缓存判断依据。 */
  isPerTurnDynamic: boolean
  /** 图片等多模态内容用等效字符估算（非模型可见文本）。 */
  syntheticEquivalent: boolean
}

export interface ToolDefinitionSummary {
  name: string
  kind: 'builtin' | 'mcp'
  descriptionCharacters: number
  schemaCharacters: number
  serializedCharacters: number
  serializedBytes: number
  estimatedTokens: number
  parameterCount: number
  requiredFields: string[]
}

export interface ContextAnalysisResult {
  /** 场景标识（CT1…），用于基准报告。 */
  scenarioId: string
  mode: SessionMode
  scope: 'general' | 'project'
  toolsEnabled: boolean
  /** 全部互斥叶子区段；顺序稳定。 */
  sections: ContextSection[]
  /** 系统提示词总估算（不含工具定义、历史、本轮动态）。 */
  systemPromptEstimatedTokens: number
  /** 本轮用户消息估算（完整 turnPrompt，仅作派生指标；不参与分区求和）。 */
  currentUserEstimatedTokens: number
  /** 当前轮动态成本（文件引用、附件、用户正文、本轮协议包装）。 */
  currentTurnCostTokens: number
  /** 基础固定成本：稳定系统指令 + 当前模式工具定义 + 系统协议包装。 */
  baseFixedCostEstimatedTokens: number
  /** 兼容旧字段：固定成本 = 基础固定成本（不含本轮用户输入/历史/配置）。 */
  fixedCostEstimatedTokens: number
  /** 固定成本语义说明。 */
  fixedCostDefinition: string
  /** 会话配置成本：项目规则、记忆、技能目录、待办/计划、插件配置、Pi 项目上下文。 */
  sessionConfigCostTokens: number
  /** 历史动态成本：历史消息、工具调用参数/结果、压缩摘要。 */
  historyDynamicCostTokens: number
  /** 协议包装成本（系统 preamble 分隔符 + 本轮包装）。 */
  protocolOverheadCostTokens: number
  /** 无法可靠归类的区段。 */
  unknownEstimatedTokens: number
  /** 估算总上下文 = sections 之和。 */
  totalEstimatedTokens: number
  /** 全部区段字符数之和（不含图片等效字符）。 */
  totalTextCharacters: number
  /** 图片等等效字符数。 */
  syntheticEquivalentCharacters: number
  /** 用同一 chars/4 对整段字符总数估算的值，用于解释分段向上取整边界差异。 */
  unifiedEstimateTokens: number
  /** totalEstimatedTokens - unifiedEstimateTokens 的边界差异（可解释，不篡改数据）。 */
  tokenBoundaryDeltaTokens: number
  /** 按分区汇总后的严格字符守恒结果。 */
  characterConservation: {
    accountedCharacters: number
    expectedSourceCharacters: number
    exact: boolean
  }
  /** 工具定义逐项元数据（只含名称/大小/字段数，不含真实参数值）。 */
  toolDefinitions: ToolDefinitionSummary[]
  /** Pi 默认压缩预留（DEFAULT_COMPACTION_SETTINGS.reserveTokens）。 */
  piReserveTokens: number
  /** Pi 默认 keepRecentTokens。 */
  piKeepRecentTokens: number
  /** 检测到的重复注入（sectionId 对 sectionId 的说明列表）。 */
  duplicateGroups: string[]
  /** 明确未观测的阶段说明。 */
  notObserved: string[]
}

export interface ContextHistorySample {
  role: 'user' | 'assistant' | 'toolResult' | 'toolCall' | 'compactionSummary'
  text: string
}

export interface ContextToolDefinitionInput {
  name: string
  /** 单个工具在请求侧序列化后的 JSON 文本（不再二次 JSON.stringify）。 */
  schemaJson: string
  /** 可选：与 schemaJson 等价，命名更明确的别名。 */
  serializedJson?: string
  descriptionCharacters?: number
  parameterCount?: number
  requiredFields?: string[]
}

export interface ContextAnalysisInput {
  scenarioId: string
  mode: SessionMode
  scope?: 'general' | 'project'
  toolsEnabled: boolean
  /** Nioma 已装配的 AgentContext（同真实 turn 传给 buildSystemPreamble 的对象）。 */
  context?: AgentContext
  /** 本轮用户输入原文（合成样本，不留档）。 */
  userInput: string
  attachments?: RuntimeAttachment[]
  planApproval?: boolean
  rolePrompt?: string
  toolsOffMode?: SessionToolMode
  /**
   * Pi 侧系统提示词其余部分（tools/rules/docs/skills/model/cwd 等）。
   * 基准脚本用真实运行时截取值；合成值必须显式标注来源。
   */
  piSystemExtra?: string
  /** Pi 自己加载的 AGENTS.md/CLAUDE.md 项目上下文（如可观测/已截取）。 */
  piProjectContext?: string
  /** 合成历史消息区段（按角色给文本），只统计大小不留档。 */
  history?: ContextHistorySample[]
  /** 工具定义（请求侧最终序列化文本），用于统计 schema 体积。 */
  toolDefinitions?: ContextToolDefinitionInput[]
  /** MCP 工具定义名称集合（用于 builtin/mcp 分区）。 */
  mcpToolNames?: ReadonlySet<string>
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** 与 Pi SDK estimateTokens 相同的启发式：ceil(chars/4)。 */
export function estimateTokensFromText(text: string): number {
  return Math.ceil(text.length / 4)
}

interface SectionDraft {
  sectionId: string
  source: string
  partition: ContextPartition
  items: string[]
  isRequiredConstraint: boolean
  allowsTrimming: boolean
  isPerTurnDynamic: boolean
  syntheticEquivalent?: boolean
}

const ALL_SECTION_IDS: Array<{
  sectionId: string
  source: string
  partition: ContextPartition
  isRequiredConstraint: boolean
  allowsTrimming: boolean
  isPerTurnDynamic: boolean
}> = [
  { sectionId: 'nioma_identity_capability', source: 'prompt-context IDENTITY/CAPABILITY', partition: 'base_fixed', isRequiredConstraint: true, allowsTrimming: false, isPerTurnDynamic: false },
  { sectionId: 'nioma_safety_rules', source: 'prompt-context <safety-and-process-rules>', partition: 'base_fixed', isRequiredConstraint: true, allowsTrimming: false, isPerTurnDynamic: false },
  { sectionId: 'nioma_delivery_rules', source: 'prompt-context <deliverables>', partition: 'base_fixed', isRequiredConstraint: true, allowsTrimming: false, isPerTurnDynamic: false },
  { sectionId: 'nioma_browser_rules', source: 'prompt-context <browser-rules>', partition: 'base_fixed', isRequiredConstraint: true, allowsTrimming: false, isPerTurnDynamic: false },
  { sectionId: 'plan_approval_rules', source: 'prompt-context <plan-approval>', partition: 'base_fixed', isRequiredConstraint: true, allowsTrimming: false, isPerTurnDynamic: false },
  { sectionId: 'nioma_state_tools', source: 'prompt-context <state-tools>', partition: 'base_fixed', isRequiredConstraint: true, allowsTrimming: false, isPerTurnDynamic: false },
  { sectionId: 'role_prompt', source: 'runtime rolePrompt → <role>', partition: 'session_config', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: false },
  { sectionId: 'advisor_advice', source: '#专家 单轮咨询 → <advisor-advice>', partition: 'current_turn_dynamic', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: true },
  { sectionId: 'project_instructions', source: 'readProjectInstructions(NIOMA.md) → <project-instructions>', partition: 'session_config', isRequiredConstraint: true, allowsTrimming: false, isPerTurnDynamic: false },
  { sectionId: 'global_memory', source: 'memory-store visibleMemories(scope=global) → <memory>', partition: 'session_config', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: false },
  { sectionId: 'project_memory', source: 'memory-store visibleMemories(scope=project) → <memory>', partition: 'session_config', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: false },
  { sectionId: 'session_memory', source: 'memory-store visibleMemories(scope=session) → <memory>', partition: 'session_config', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: true },
  { sectionId: 'memory_protocol', source: '<memory> 包装/范围说明', partition: 'session_config', isRequiredConstraint: false, allowsTrimming: false, isPerTurnDynamic: false },
  { sectionId: 'todos', source: 'project-todos → <todos>', partition: 'session_config', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: true },
  { sectionId: 'session_tasks', source: 'task-store.list → <session-tasks>', partition: 'session_config', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: true },
  { sectionId: 'skill_catalog', source: 'skill-store.catalogForSession → <available-skills>', partition: 'session_config', isRequiredConstraint: false, allowsTrimming: false, isPerTurnDynamic: false },
  { sectionId: 'plugin_configs', source: 'pluginPlan.configs → <plugin-config>', partition: 'session_config', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: false },
  { sectionId: 'system_unclassified', source: 'Nioma preamble 未归类区段', partition: 'unknown', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: false },
  { sectionId: 'system_protocol_overhead', source: 'preamble 区段间分隔符', partition: 'protocol_overhead', isRequiredConstraint: false, allowsTrimming: false, isPerTurnDynamic: false },
  { sectionId: 'builtin_tools', source: '请求侧内置工具定义 JSON', partition: 'tool_definition', isRequiredConstraint: true, allowsTrimming: false, isPerTurnDynamic: false },
  { sectionId: 'mcp_tools', source: '请求侧 MCP 工具定义 JSON', partition: 'tool_definition', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: false },
  { sectionId: 'pi_system_default', source: 'Pi SDK 系统提示词：tools/rules/docs/model/cwd', partition: 'base_fixed', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: false },
  { sectionId: 'pi_project_context', source: 'Pi SDK loadProjectContextFiles：AGENTS.md/CLAUDE.md', partition: 'session_config', isRequiredConstraint: true, allowsTrimming: false, isPerTurnDynamic: false },
  { sectionId: 'history_user', source: 'transcript 历史用户消息', partition: 'history_dynamic', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: true },
  { sectionId: 'history_assistant', source: 'transcript 历史模型输出', partition: 'history_dynamic', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: true },
  { sectionId: 'history_tool_calls', source: 'transcript 历史工具调用参数', partition: 'history_dynamic', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: true },
  { sectionId: 'history_tool_results', source: 'transcript 历史工具结果', partition: 'history_dynamic', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: true },
  { sectionId: 'history_compaction_summary', source: 'transcript 历史压缩摘要', partition: 'history_dynamic', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: true },
  { sectionId: 'turn_referenced_files', source: 'buildTurnContext <referenced-files>', partition: 'current_turn_dynamic', isRequiredConstraint: false, allowsTrimming: false, isPerTurnDynamic: true },
  { sectionId: 'turn_session_attachments', source: 'buildTurnContext <session-attachments>', partition: 'current_turn_dynamic', isRequiredConstraint: false, allowsTrimming: false, isPerTurnDynamic: true },
  { sectionId: 'turn_quoted_selections', source: 'buildTurnContext <quoted-selections>', partition: 'current_turn_dynamic', isRequiredConstraint: false, allowsTrimming: false, isPerTurnDynamic: true },
  { sectionId: 'turn_selected_elements', source: 'buildTurnContext <selected-elements>', partition: 'current_turn_dynamic', isRequiredConstraint: false, allowsTrimming: false, isPerTurnDynamic: true },
  { sectionId: 'turn_reference_paths', source: 'buildTurnContext <reference-paths>', partition: 'current_turn_dynamic', isRequiredConstraint: false, allowsTrimming: false, isPerTurnDynamic: true },
  { sectionId: 'turn_linked_roots', source: 'buildTurnContext <linked-roots>', partition: 'current_turn_dynamic', isRequiredConstraint: false, allowsTrimming: false, isPerTurnDynamic: true },
  { sectionId: 'turn_generated_files', source: 'buildTurnContext <generated-files>', partition: 'current_turn_dynamic', isRequiredConstraint: false, allowsTrimming: false, isPerTurnDynamic: true },
  { sectionId: 'turn_unclassified', source: 'buildTurnContext 未归类区段', partition: 'unknown', isRequiredConstraint: false, allowsTrimming: true, isPerTurnDynamic: true },
  { sectionId: 'turn_protocol_overhead', source: '本轮 turnPrompt 包装（分隔符/用户任务标记）', partition: 'current_turn_dynamic', isRequiredConstraint: false, allowsTrimming: false, isPerTurnDynamic: true },
  { sectionId: 'multimodal_image_content', source: '图片附件等效内容（Pi ESTIMATED_IMAGE_CHARS）', partition: 'current_turn_dynamic', isRequiredConstraint: false, allowsTrimming: false, isPerTurnDynamic: true },
  { sectionId: 'current_user', source: '本轮用户输入正文', partition: 'current_turn_dynamic', isRequiredConstraint: true, allowsTrimming: false, isPerTurnDynamic: true },
]

const SECTION_META = new Map(ALL_SECTION_IDS.map((meta) => [meta.sectionId, meta]))

function draftOf(
  overrides: Partial<SectionDraft> & { sectionId: string; items: string[] },
): SectionDraft {
  const meta = SECTION_META.get(overrides.sectionId)
  return {
    sectionId: overrides.sectionId,
    source: overrides.source ?? meta?.source ?? overrides.sectionId,
    partition: overrides.partition ?? meta?.partition ?? 'unknown',
    items: overrides.items,
    isRequiredConstraint: overrides.isRequiredConstraint ?? meta?.isRequiredConstraint ?? false,
    allowsTrimming: overrides.allowsTrimming ?? meta?.allowsTrimming ?? true,
    isPerTurnDynamic: overrides.isPerTurnDynamic ?? meta?.isPerTurnDynamic ?? false,
    syntheticEquivalent: overrides.syntheticEquivalent ?? false,
  }
}

interface ParsedBlock {
  tag: string | null
  text: string
}

/**
 * 把 buildSystemPreamble/buildTurnContext 产出的顶层块拆开。
 *
 * 这两个函数用 `\n\n` 连接「身份/能力 + 若干 `<tag>…</tag>` 块」，块内部可能
 * 含有空行，所以不能简单 split：按顶层标签与对应闭合标签定位。块间分隔符
 * 单独作为协议开销返回，保证字符严格守恒。
 */
function parseTaggedBlocks(text: string): {
  prefix: string
  blocks: ParsedBlock[]
  separators: string[]
  residual: string
} {
  if (!text) return { prefix: '', blocks: [], separators: [], residual: '' }
  const blocks: ParsedBlock[] = []
  const separators: string[] = []
  let prefix = ''
  let cursor = 0
  if (!/^<[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>]*)?>/.test(text)) {
    const match = /\n\n<[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>]*)?>/.exec(text)
    if (!match) return { prefix: text, blocks: [], separators: [], residual: '' }
    prefix = text.slice(0, match.index)
    separators.push('\n\n')
    cursor = match.index + 2
  }
  let residual = ''
  while (cursor < text.length) {
    const open = /^<([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?>/.exec(text.slice(cursor))
    if (!open || !open[1]) {
      residual = text.slice(cursor)
      break
    }
    const tag = open[1]
    const closeTag = `</${tag}>`
    const closeIndex = text.indexOf(closeTag, cursor + open[0].length)
    if (closeIndex < 0) {
      residual = text.slice(cursor)
      break
    }
    const end = closeIndex + closeTag.length
    blocks.push({ tag, text: text.slice(cursor, end) })
    cursor = end
    if (cursor >= text.length) break
    if (text.startsWith('\n\n', cursor)) {
      separators.push('\n\n')
      cursor += 2
      continue
    }
    residual = text.slice(cursor)
    break
  }
  return { prefix, blocks, separators, residual }
}
const PREAMBLE_TAG_TO_SECTION: Record<string, string> = {
  'safety-and-process-rules': 'nioma_safety_rules',
  deliverables: 'nioma_delivery_rules',
  'browser-rules': 'nioma_browser_rules',
  'plan-approval': 'plan_approval_rules',
  'state-tools': 'nioma_state_tools',
  role: 'role_prompt',
  'advisor-advice': 'advisor_advice',
  'project-instructions': 'project_instructions',
  memory: 'memory_protocol',
  todos: 'todos',
  'session-tasks': 'session_tasks',
  'available-skills': 'skill_catalog',
  'plugin-config': 'plugin_configs',
}

const TURN_TAG_TO_SECTION: Record<string, string> = {
  'referenced-files': 'turn_referenced_files',
  'session-attachments': 'turn_session_attachments',
  'quoted-selections': 'turn_quoted_selections',
  'selected-elements': 'turn_selected_elements',
  'reference-paths': 'turn_reference_paths',
  'linked-roots': 'turn_linked_roots',
  'generated-files': 'turn_generated_files',
}

function sectionChars(section: { characterCount: number }): number {
  return section.characterCount
}

function buildSection(draft: SectionDraft, duplicateCounts: Map<string, number>): ContextSection {
  const joined = draft.items.join('')
  return {
    sectionId: draft.sectionId,
    source: draft.source,
    partition: draft.partition,
    itemCount: draft.items.filter((item) => item.length > 0).length,
    characterCount: joined.length,
    utf8Bytes: utf8Bytes(joined),
    estimatedTokens: estimateTokensFromText(joined),
    tokenEstimationMethod: TOKEN_ESTIMATION_METHOD,
    estimationConfidence: ESTIMATION_CONFIDENCE,
    truncated: false,
    originalSize: joined.length,
    includedSize: joined.length,
    duplicateCount: duplicateCounts.get(draft.sectionId) ?? 0,
    isRequiredConstraint: draft.isRequiredConstraint,
    allowsTrimming: draft.allowsTrimming,
    isPerTurnDynamic: draft.isPerTurnDynamic,
    syntheticEquivalent: draft.syntheticEquivalent ?? false,
  }
}

/** 精确内容哈希去重：只在进程内比较，正文不进入结果。 */
function detectDuplicateGroups(
  drafts: SectionDraft[],
  sections: ContextSection[],
): string[] {
  const groups: string[] = []
  const seen = new Map<string, string>()
  for (let index = 0; index < drafts.length; index += 1) {
    const draft = drafts[index]
    const section = sections[index]
    if (!draft || !section || section.characterCount < 24) continue
    const joined = draft.items.join('')
    const digest = createHash('sha256').update(joined).digest('hex')
    const fingerprint = `${joined.length}:${section.itemCount}:${digest}`
    const previous = seen.get(fingerprint)
    if (previous && previous !== section.sectionId) {
      groups.push(`${previous} ≈ ${section.sectionId}（内容完全相同的重复注入）`)
      section.duplicateCount += 1
      continue
    }
    if (!previous) seen.set(fingerprint, section.sectionId)
  }
  return groups
}

function toolSerializedText(items: ContextToolDefinitionInput[]): string {
  if (items.length === 0) return ''
  // schemaJson 已经是请求侧单项 JSON 文本，直接拼接数组，不再二次转义。
  return `[${items.map((item) => item.serializedJson ?? item.schemaJson).join(',')}]`
}

function summarizeTool(
  item: ContextToolDefinitionInput,
  kind: 'builtin' | 'mcp',
): ToolDefinitionSummary {
  const serialized = item.serializedJson ?? item.schemaJson
  return {
    name: item.name,
    kind,
    descriptionCharacters: item.descriptionCharacters ?? 0,
    schemaCharacters: serialized.length,
    serializedCharacters: serialized.length,
    serializedBytes: utf8Bytes(serialized),
    estimatedTokens: estimateTokensFromText(serialized),
    parameterCount: item.parameterCount ?? 0,
    requiredFields: item.requiredFields ?? [],
  }
}

/**
 * 分解一次模型请求的上下文构成。
 *
 * 只统计 Nioma 可观测的部分；Pi SDK 组装后的最终 system message、provider
 * 端的实际请求与缓存口径需要用真实会话核对，基准里标注 not-observed。
 */
export function analyzeContext(input: ContextAnalysisInput): ContextAnalysisResult {
  const scope = input.scope ?? 'project'
  const toolMode = input.toolsEnabled ? (input.toolsOffMode ?? 'auto') : 'off'

  // 1) Nioma 系统提示词（preamble）与本轮动态上下文
  const preamble = buildSystemPreamble(
    input.context,
    input.mode,
    input.planApproval ?? false,
    input.rolePrompt,
    { scope: scope === 'general' ? 'general' : undefined, tools: toolMode },
  )
  const turnContext = buildTurnContext(input.context, input.mode, input.attachments ?? [])
  const turnPrompt = turnContext
    ? `${turnContext}\n\n---\n\n用户任务：\n${input.userInput}`
    : `用户任务：\n${input.userInput}`

  const bySection = new Map<string, SectionDraft>()
  const put = (sectionId: string, items: string[], extra?: Partial<SectionDraft>): void => {
    const existing = bySection.get(sectionId)
    if (existing) {
      existing.items.push(...items)
      if (extra?.syntheticEquivalent) existing.syntheticEquivalent = true
      return
    }
    bySection.set(sectionId, draftOf({ sectionId, items: [...items], ...extra }))
  }
  for (const meta of ALL_SECTION_IDS) {
    if (!bySection.has(meta.sectionId)) {
      bySection.set(meta.sectionId, draftOf({ sectionId: meta.sectionId, items: [] }))
    }
  }

  // 1a) preamble 分解：身份/能力 + 各顶层标签块 + 分隔符/残留
  const parsedPreamble = parseTaggedBlocks(preamble)
  if (parsedPreamble.prefix) {
    const split = parsedPreamble.prefix.indexOf('\n\n')
    if (split >= 0) {
      put('nioma_identity_capability', [
        parsedPreamble.prefix.slice(0, split),
        parsedPreamble.prefix.slice(split + 2),
      ])
      put('system_protocol_overhead', ['\n\n'])
    } else {
      put('nioma_identity_capability', [parsedPreamble.prefix])
    }
  }
  for (const block of parsedPreamble.blocks) {
    if (block.tag === 'memory') {
      // 记忆块按行拆分到全局/项目/会话作用域；包装、范围说明与换行归 memory_protocol。
      const contentLines = block.text.split('\n')
      let currentScope: 'global' | 'project' | 'session' | null = null
      let memoryProtocolChars = 0
      for (const line of contentLines) {
        if (line.startsWith('- [全局] ')) {
          currentScope = 'global'
          put('global_memory', [line])
        } else if (line.startsWith('- [本项目] ')) {
          currentScope = 'project'
          put('project_memory', [line])
        } else if (line.startsWith('- [本会话] ')) {
          currentScope = 'session'
          put('session_memory', [line])
        } else if (
          currentScope &&
          line.length > 0 &&
          !line.startsWith('范围规则：') &&
          !line.startsWith('</memory>') &&
          !line.startsWith('<memory>') &&
          !line.startsWith('以下是关于')
        ) {
          // 条目正文跨行（少见的合成/用户多行记忆）：仍归属同一作用域。
          put(`${currentScope}_memory`, [`\n${line}`])
        } else {
          currentScope = null
          memoryProtocolChars += line.length
        }
      }
      // split 丢失的换行符全部归入包装开销，保证与 block.text 字符严格守恒。
      memoryProtocolChars += Math.max(0, contentLines.length - 1)
      if (memoryProtocolChars > 0) {
        put('memory_protocol', ['·'.repeat(memoryProtocolChars)])
      }
      continue
    }
    const sectionId = PREAMBLE_TAG_TO_SECTION[block.tag ?? ''] ?? 'system_unclassified'
    put(sectionId, [block.text])
  }
  if (parsedPreamble.separators.length > 0) {
    put('system_protocol_overhead', parsedPreamble.separators)
  }
  if (parsedPreamble.residual) {
    put('system_unclassified', [parsedPreamble.residual])
  }

  // 1b) Pi 系统提示词其余部分 / Pi 项目上下文
  if (input.piSystemExtra) put('pi_system_default', [input.piSystemExtra])
  if (input.piProjectContext) put('pi_project_context', [input.piProjectContext])

  // 1c) 工具定义：仅当 toolsEnabled 为真时才计入；空集合不产生 `[]` 成本。
  const toolDefinitions: ToolDefinitionSummary[] = []
  if (input.toolsEnabled) {
    const defs = input.toolDefinitions ?? []
    const mcpNames = input.mcpToolNames ?? new Set<string>()
    const builtinDefs = defs.filter((tool) => !mcpNames.has(tool.name))
    const mcpDefs = defs.filter((tool) => mcpNames.has(tool.name))
    const builtinJson = toolSerializedText(builtinDefs)
    const mcpJson = toolSerializedText(mcpDefs)
    if (builtinJson) put('builtin_tools', [builtinJson])
    if (mcpJson) put('mcp_tools', [mcpJson])
    for (const tool of builtinDefs) toolDefinitions.push(summarizeTool(tool, 'builtin'))
    for (const tool of mcpDefs) toolDefinitions.push(summarizeTool(tool, 'mcp'))
  }

  // 1d) 历史区段（互斥）
  for (const item of input.history ?? []) {
    switch (item.role) {
      case 'user':
        put('history_user', [item.text])
        break
      case 'assistant':
        put('history_assistant', [item.text])
        break
      case 'toolCall':
        put('history_tool_calls', [item.text])
        break
      case 'toolResult':
        put('history_tool_results', [item.text])
        break
      case 'compactionSummary':
        put('history_compaction_summary', [item.text])
        break
    }
  }

  // 1e) 本轮 turnContext 分解（按顶层标签）
  const parsedTurn = parseTaggedBlocks(turnContext)
  if (parsedTurn.prefix) put('turn_unclassified', [parsedTurn.prefix])
  for (const block of parsedTurn.blocks) {
    const sectionId = TURN_TAG_TO_SECTION[block.tag ?? ''] ?? 'turn_unclassified'
    put(sectionId, [block.text])
  }
  const turnProtocolParts: string[] = [...parsedTurn.separators]
  if (parsedTurn.residual) put('turn_unclassified', [parsedTurn.residual])

  // 1f) 本轮用户输入正文与包装（包装长度由真实 turnPrompt 反推，避免硬编码漂移）
  put('current_user', [input.userInput])
  const turnWrapperLength = Math.max(0, turnPrompt.length - turnContext.length - input.userInput.length)
  if (turnWrapperLength > 0) turnProtocolParts.push('·'.repeat(turnWrapperLength))
  if (turnProtocolParts.length > 0) put('turn_protocol_overhead', turnProtocolParts)

  // 1g) 多模态图片等效区段（与文本占位分开，标记 syntheticEquivalent）
  const imageCount = (input.attachments ?? []).filter((item) => item.kind === 'image').length
  if (imageCount > 0) {
    put('multimodal_image_content', ['~'.repeat(imageCount * ESTIMATED_IMAGE_CHARS)], {
      syntheticEquivalent: true,
      source: `图片附件等效内容：${imageCount} 张 × ${ESTIMATED_IMAGE_CHARS} chars（Pi 口径）`,
    })
  }

  // 2) 构建 sections（严格按固定顺序，保证区段 id 稳定）
  const orderedDrafts = ALL_SECTION_IDS.map(
    (meta) => bySection.get(meta.sectionId) ?? draftOf({ sectionId: meta.sectionId, items: [] }),
  )
  const sections = orderedDrafts.map((draft) => buildSection(draft, new Map()))
  const duplicateGroups = detectDuplicateGroups(orderedDrafts, sections)

  const sumPartition = (partition: ContextPartition): number =>
    sections
      .filter((section) => section.partition === partition)
      .reduce((sum, section) => sum + section.estimatedTokens, 0)
  const sumSectionIds = (ids: readonly string[]): number =>
    sections
      .filter((section) => ids.includes(section.sectionId))
      .reduce((sum, section) => sum + section.estimatedTokens, 0)

  const baseSystemTokens = sumPartition('base_fixed')
  const toolTokens = sumPartition('tool_definition')
  const sessionConfigTokens = sumPartition('session_config')
  const historyTokens = sumPartition('history_dynamic')
  const currentTurnTokens = sumPartition('current_turn_dynamic')
  const protocolTokens = sumPartition('protocol_overhead')
  const unknownTokens = sumPartition('unknown')

  const baseFixedCostTokens = baseSystemTokens + toolTokens + protocolTokens
  const systemPromptEstimatedTokens =
    baseSystemTokens + sessionConfigTokens +
    sumSectionIds(['system_unclassified']) +
    sumSectionIds(['system_protocol_overhead'])
  // 注：protocolTokens 已包含在 baseFixedCostTokens 中；unknownTokens 包含 system/turn_unclassified。
  // 所有分区加总一次，互不重叠。
  const partitionTotal =
    baseFixedCostTokens +
    sessionConfigTokens +
    historyTokens +
    currentTurnTokens +
    unknownTokens
  const totalTextCharacters = sections
    .filter((section) => !section.syntheticEquivalent)
    .reduce((sum, section) => sum + section.characterCount, 0)
  const syntheticEquivalentCharacters = sections
    .filter((section) => section.syntheticEquivalent)
    .reduce((sum, section) => sum + section.characterCount, 0)
  const unifiedEstimateTokens = estimateTokensFromText(
    'x'.repeat(totalTextCharacters + syntheticEquivalentCharacters),
  )

  const expectedSourceCharacters =
    preamble.length +
    (input.piSystemExtra?.length ?? 0) +
    (input.piProjectContext?.length ?? 0) +
    (input.toolsEnabled
      ? toolSerializedText(
          (input.toolDefinitions ?? []).filter((tool) => !(input.mcpToolNames ?? new Set()).has(tool.name)),
        ).length +
        toolSerializedText(
          (input.toolDefinitions ?? []).filter((tool) => (input.mcpToolNames ?? new Set()).has(tool.name)),
        ).length
      : 0) +
    (input.history ?? []).reduce((sum, item) => sum + item.text.length, 0) +
    turnPrompt.length +
    imageCount * ESTIMATED_IMAGE_CHARS
  const accountedCharacters = totalTextCharacters + syntheticEquivalentCharacters

  const currentUserEstimatedTokens = estimateTokensFromText(turnPrompt)
  const notObserved = [
    'Pi SDK 组装后的最终 system message 与消息转换（convertToLlm）差异需真实运行时请求核对',
    'provider 端实际请求体与缓存口径（cacheRead/cacheWrite）需要真实会话核对',
    '图片附件按 Pi 的 ESTIMATED_IMAGE_CHARS≈4800 chars 估算等效字符，实际图片 token 未观测',
    '历史消息之间的 Provider/协议包装（角色标记、tool_call 包装）未逐项建模，已计入未观测边界',
    '模型专用 tokenizer 与 chars/4 估算的差异未消除；characters/bytes 严格守恒，Token 分段边界差异单列',
  ]

  return {
    scenarioId: input.scenarioId,
    mode: input.mode,
    scope,
    toolsEnabled: input.toolsEnabled,
    sections,
    systemPromptEstimatedTokens,
    currentUserEstimatedTokens,
    currentTurnCostTokens: currentTurnTokens,
    baseFixedCostEstimatedTokens: baseFixedCostTokens,
    fixedCostEstimatedTokens: baseFixedCostTokens,
    fixedCostDefinition:
      '基础固定成本 = 稳定系统指令 + 当前模式实际工具定义 + 系统协议包装；不含会话配置、历史、当前轮动态输入',
    sessionConfigCostTokens: sessionConfigTokens,
    historyDynamicCostTokens: historyTokens,
    protocolOverheadCostTokens: protocolTokens,
    unknownEstimatedTokens: unknownTokens,
    totalEstimatedTokens: partitionTotal,
    totalTextCharacters,
    syntheticEquivalentCharacters,
    unifiedEstimateTokens,
    tokenBoundaryDeltaTokens: partitionTotal - unifiedEstimateTokens,
    characterConservation: {
      accountedCharacters,
      expectedSourceCharacters,
      exact: accountedCharacters === expectedSourceCharacters,
    },
    toolDefinitions,
    piReserveTokens: 16384,
    piKeepRecentTokens: 20000,
    duplicateGroups,
    notObserved,
  }
}

/**
 * 预算模型（shadow mode）：只计算如果按优先级裁剪会保留什么，不改真实请求。
 *
 * A 强制保留 / B 优先保留 / C 可评估压缩 —— 对应任务书的优先级定义；
 * 结果只描述决策，不产生任何真实裁剪。第七轮补充小窗口预算不足标记。
 */
export interface ShadowBudgetDecision {
  contextWindow: number
  reserveTokens: number
  keepRecentTokens: number
  availableInputBudget: number
  requiredTokens: number
  dynamicTokens: number
  /** 按区段给出的 shadow 决策；不改真实内容。 */
  decisions: Array<{ sectionId: string; tier: 'A' | 'B' | 'C'; estimatedTokens: number }>
  /** 会触发 Pi 自动压缩的阈值。 */
  compactionTriggerTokens: number
  /** 基础必保内容是否已超过可用输入预算（小窗口模型预警）。 */
  budgetInsufficient: boolean
  shortfallTokens: number
}

export function computeShadowBudget(
  analysis: ContextAnalysisResult,
  contextWindow: number,
): ShadowBudgetDecision {
  const decisions = analysis.sections
    .filter((section) => section.estimatedTokens > 0)
    .map((section) => {
      let tier: 'A' | 'B' | 'C' = 'B'
      if (section.isRequiredConstraint || section.sectionId === 'current_user') tier = 'A'
      else if (!section.allowsTrimming) tier = 'B'
      else tier = 'C'
      return { sectionId: section.sectionId, tier, estimatedTokens: section.estimatedTokens }
    })
  const requiredTokens = decisions
    .filter((decision) => decision.tier === 'A')
    .reduce((sum, decision) => sum + decision.estimatedTokens, 0)
  const dynamicTokens = decisions
    .filter((decision) => decision.tier !== 'A')
    .reduce((sum, decision) => sum + decision.estimatedTokens, 0)
  const reserveTokens = compactionReserve(contextWindow, analysis.piReserveTokens)
  const availableInputBudget = Math.max(0, contextWindow - reserveTokens)
  return {
    contextWindow,
    reserveTokens,
    keepRecentTokens: analysis.piKeepRecentTokens,
    availableInputBudget,
    requiredTokens,
    dynamicTokens,
    decisions,
    // Pi: shouldCompact = tokens > contextWindow - reserveTokens
    compactionTriggerTokens: availableInputBudget,
    budgetInsufficient: requiredTokens > availableInputBudget,
    shortfallTokens: Math.max(0, requiredTokens - availableInputBudget),
  }
}

/**
 * 历史工具结果去重 shadow 分析（第七轮 P1，shadow mode）。
 *
 * 只计算「如果保留最新一份、把更早的完全相同历史工具结果替换为可回调引用」
 * 能省多少；不修改请求、不删除历史，也不改变 toolCall/toolResult 配对。
 * 以完整内容哈希判定相同，内容变化后哈希失效，不存在旧引用误用新内容的路径。
 */
export interface HistoryDedupShadow {
  toolResultCount: number
  duplicateGroupCount: number
  duplicateEntryCount: number
  duplicateCharacters: number
  potentialSavingTokens: number
  /** 忽略工具调用的 spill 文件名（call_<id>.txt）后仍相同内容的重复统计。 */
  spillAwareDuplicateEntryCount: number
  spillAwareDuplicateCharacters: number
  spillAwarePotentialSavingTokens: number
  /** 判定与失效机制说明；调用方不得把它当作已实施优化。 */
  method: string
  invalidation: string
  pairingSafe: boolean
}

export function computeShadowHistoryDedup(history: readonly ContextHistorySample[]): HistoryDedupShadow {
  const seen = new Map<string, { count: number; characters: number }>()
  let toolResultCount = 0
  let duplicateEntryCount = 0
  let duplicateCharacters = 0
  let duplicateGroupCount = 0
  const seenSpillAware = new Set<string>()
  let spillAwareDuplicateEntryCount = 0
  let spillAwareDuplicateCharacters = 0
  for (const item of history) {
    if (item.role !== 'toolResult' || item.text.length === 0) continue
    toolResultCount += 1
    const digest = createHash('sha256').update(item.text).digest('hex')
    const previous = seen.get(digest)
    if (previous) {
      duplicateEntryCount += 1
      duplicateCharacters += item.text.length
      previous.count += 1
      if (previous.count === 2) duplicateGroupCount += 1
    } else {
      seen.set(digest, { count: 1, characters: item.text.length })
    }
    const normalized = item.text.replace(/call_[0-9A-Za-z_-]+\.txt/g, 'call_<id>.txt')
    const spillDigest = createHash('sha256').update(normalized).digest('hex')
    if (seenSpillAware.has(spillDigest)) {
      spillAwareDuplicateEntryCount += 1
      spillAwareDuplicateCharacters += item.text.length
    } else {
      seenSpillAware.add(spillDigest)
    }
  }
  return {
    toolResultCount,
    duplicateGroupCount,
    duplicateEntryCount,
    duplicateCharacters,
    potentialSavingTokens: estimateTokensFromText('x'.repeat(duplicateCharacters)),
    spillAwareDuplicateEntryCount,
    spillAwareDuplicateCharacters,
    spillAwarePotentialSavingTokens: estimateTokensFromText('x'.repeat(spillAwareDuplicateCharacters)),
    method: '仅对 role=toolResult 的完整文本做 sha256 精确比较；保留最新一份，旧份仅 shadow 估算可替换为引用后的体积差',
    invalidation: '完整内容哈希变化即失效；不同版本/不同路径即使文本相似也不计入',
    pairingSafe: true,
  }
}
