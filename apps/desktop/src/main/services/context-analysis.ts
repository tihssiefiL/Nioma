import type {
  AgentContext,
  RuntimeAttachment,
  SessionMode,
  SessionToolMode,
} from '@nioma/protocol'
import { buildSystemPreamble, buildTurnContext } from './prompt-context'
import { scopeKindOf } from './memory-scope'

/**
 * 上下文分区统计（第六轮 P1）。
 *
 * 目的：把「一次模型请求的上下文由什么组成」量化成可复核的数字，让优化决策
 * 有依据。所有 Token 都是估算值（chars/4，与 Pi SDK estimateTokens 的启发式
 * 保持同一口径），不是 provider 返回的真实用量；真实请求与缓存口径必须用
 * provider usage 另行核对。
 *
 * 数据安全：本模块只统计结构化大小（字符 / 字节 / 条数），不输出正文、不写
 * 用户内容；调用方负责把结果脱敏后归档。
 */

/** Token 估算口径：与 Pi SDK estimateTokens 相同的 chars/4 启发式。 */
export const TOKEN_ESTIMATION_METHOD = 'chars/4 (pi-estimateTokens-parity)'
/** 全部估算值，无 provider 证据时不给更高置信度。 */
export const ESTIMATION_CONFIDENCE = 'estimated' as const

export interface ContextSection {
  sectionId: string
  /** 内容来源（Nioma 侧构建函数 / Pi SDK 系统提示词区段 / 历史 / 工具定义）。 */
  source: string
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
}

export interface ContextAnalysisResult {
  /** 场景标识（CT1…），用于基准报告。 */
  scenarioId: string
  mode: SessionMode
  scope: 'general' | 'project'
  toolsEnabled: boolean
  /** 全部区段；顺序稳定。 */
  sections: ContextSection[]
  /** 系统提示词总估算（Pi 侧最终 system message 的估算）。 */
  systemPromptEstimatedTokens: number
  /** 本轮用户消息估算（含 turn 上下文与任务正文）。 */
  currentUserEstimatedTokens: number
  /** 非历史部分的固定成本估算（系统 + 工具定义 + 当前输入）。 */
  fixedCostEstimatedTokens: number
  /** 估算总上下文（系统 + 工具定义 + 历史合成样本 + 当前输入）。 */
  totalEstimatedTokens: number
  /** Pi 默认压缩预留（DEFAULT_COMPACTION_SETTINGS.reserveTokens）。 */
  piReserveTokens: number
  /** Pi 默认 keepRecentTokens。 */
  piKeepRecentTokens: number
  /** 检测到的重复注入（sectionId 对 sectionId 的说明列表）。 */
  duplicateGroups: string[]
  /** 明确未观测的阶段说明。 */
  notObserved: string[]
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
   * 基准脚本用合成片段；如果调用方拿到真实 system message，可整段传入替换。
   */
  piSystemExtra?: string
  /** 合成历史消息区段（按角色给文本），只统计大小不留档。 */
  history?: ContextHistorySample[]
  /** 工具定义 JSON（内置 + MCP），用于统计 schema 体积。 */
  toolDefinitions?: Array<{ name: string; schemaJson: string }>
  /** MCP 工具定义名称集合（用于 builtin/mcp 分区）。 */
  mcpToolNames?: ReadonlySet<string>
}

export interface ContextHistorySample {
  role: 'user' | 'assistant' | 'toolResult'
  text: string
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** 与 Pi SDK estimateTokens 相同的启发式：ceil(chars/4)。 */
export function estimateTokensFromText(text: string): number {
  return Math.ceil(text.length / 4)
}

interface SectionDraft {
  sectionId: string
  source: string
  items: string[]
  isRequiredConstraint: boolean
  allowsTrimming: boolean
  isPerTurnDynamic: boolean
}

function buildSection(draft: SectionDraft, duplicateCounts: Map<string, number>): ContextSection {
  const joined = draft.items.join('\n\n')
  const truncated = false
  return {
    sectionId: draft.sectionId,
    source: draft.source,
    itemCount: draft.items.filter((item) => item.length > 0).length,
    characterCount: joined.length,
    utf8Bytes: utf8Bytes(joined),
    estimatedTokens: estimateTokensFromText(joined),
    tokenEstimationMethod: TOKEN_ESTIMATION_METHOD,
    estimationConfidence: ESTIMATION_CONFIDENCE,
    truncated,
    originalSize: joined.length,
    includedSize: joined.length,
    duplicateCount: duplicateCounts.get(draft.sectionId) ?? 0,
    isRequiredConstraint: draft.isRequiredConstraint,
    allowsTrimming: draft.allowsTrimming,
    isPerTurnDynamic: draft.isPerTurnDynamic,
  }
}

/** 精确去重的比较对象：只在进程内比较，正文不进入结果。 */
function detectDuplicateGroups(sections: ContextSection[]): string[] {
  const groups: string[] = []
  const firstByFingerprint = new Map<string, ContextSection>()
  for (const section of sections) {
    // 空区段与极短区段（如单字输入）不参与重复检测，避免指纹碰撞误报。
    if (section.characterCount < 24) continue
    // 用字符数 + 条数做轻量指纹；完全相同的两段大概率是重复注入。
    const fingerprint = `${section.characterCount}:${section.itemCount}`
    const previous = firstByFingerprint.get(fingerprint)
    if (previous && previous !== section) {
      groups.push(`${previous.sectionId} ≈ ${section.sectionId}（字符数与条数完全相同，疑似重复注入）`)
      section.duplicateCount += 1
      continue
    }
    firstByFingerprint.set(fingerprint, section)
  }
  return groups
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

  const context = input.context
  const memoryItems = context?.memory ?? []
  const globalMemory = memoryItems.filter((item) => scopeKindOf(item) === 'global')
  const projectMemory = memoryItems.filter((item) => scopeKindOf(item) === 'project')
  const sessionMemory = memoryItems.filter((item) => scopeKindOf(item) === 'session')

  // 2) Pi 系统提示词默认区段（合成代表片段；真实值需在运行时截取）。
  const piSystemExtra = input.piSystemExtra ?? ''

  const toolDefs = input.toolDefinitions ?? []
  const mcpNames = input.mcpToolNames ?? new Set<string>()
  const builtinDefs = toolDefs.filter((tool) => !mcpNames.has(tool.name))
  const mcpDefs = toolDefs.filter((tool) => mcpNames.has(tool.name))
  const builtinJson = JSON.stringify(builtinDefs.map((tool) => tool.schemaJson))
  const mcpJson = JSON.stringify(mcpDefs.map((tool) => tool.schemaJson))

  const history = input.history ?? []
  const historyUser = history.filter((item) => item.role === 'user')
  const historyAssistant = history.filter((item) => item.role === 'assistant')
  const historyTool = history.filter((item) => item.role === 'toolResult')

  const drafts: SectionDraft[] = [
    {
      sectionId: 'nioma_identity_capability',
      source: 'prompt-context.buildSystemPreamble(IDENTITY+CAPABILITY)',
      items: preamble.split('\n\n').slice(0, 2),
      isRequiredConstraint: true,
      allowsTrimming: false,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'nioma_safety_rules',
      source: 'prompt-context SAFETY_RULES / PLAN_RULES',
      items: preamble.split('\n\n').filter((block) => block.startsWith('<safety-and-process-rules>') || block.startsWith('<plan-approval>')),
      isRequiredConstraint: true,
      allowsTrimming: false,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'nioma_delivery_browser_rules',
      source: 'prompt-context DELIVERY_RULES / BROWSER_RULES',
      items: preamble.split('\n\n').filter((block) => block.startsWith('<deliverables>') || block.startsWith('<browser-rules>')),
      isRequiredConstraint: true,
      allowsTrimming: false,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'nioma_state_tools',
      source: 'prompt-context STATE_TOOLS',
      items: preamble.split('\n\n').filter((block) => block.startsWith('<state-tools>')),
      isRequiredConstraint: true,
      allowsTrimming: false,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'project_instructions',
      source: 'readProjectInstructions(NIOMA.md) → preamble <project-instructions>',
      items: preamble.split('\n\n').filter((block) => block.startsWith('<project-instructions>')),
      isRequiredConstraint: true,
      allowsTrimming: false,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'global_memory',
      source: 'memory-store.visibleMemories(scope=global) → preamble <memory>',
      items: globalMemory.map((item) => item.text),
      isRequiredConstraint: false,
      allowsTrimming: true,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'project_memory',
      source: 'memory-store.visibleMemories(scope=project) → preamble <memory>',
      items: projectMemory.map((item) => item.text),
      isRequiredConstraint: false,
      allowsTrimming: true,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'session_memory',
      source: 'memory-store.visibleMemories(scope=session) → preamble <memory>',
      items: sessionMemory.map((item) => item.text),
      isRequiredConstraint: false,
      allowsTrimming: true,
      isPerTurnDynamic: true,
    },
    {
      sectionId: 'todos',
      source: 'project-todos → preamble <todos>',
      items: preamble.split('\n\n').filter((block) => block.startsWith('<todos>')),
      isRequiredConstraint: false,
      allowsTrimming: true,
      isPerTurnDynamic: true,
    },
    {
      sectionId: 'session_tasks',
      source: 'task-store.list → preamble <session-tasks>',
      items: preamble.split('\n\n').filter((block) => block.startsWith('<session-tasks>')),
      isRequiredConstraint: false,
      allowsTrimming: true,
      isPerTurnDynamic: true,
    },
    {
      sectionId: 'skill_catalog',
      source: 'skill-store.catalogForSession → preamble <available-skills>',
      items: preamble.split('\n\n').filter((block) => block.startsWith('<available-skills>')),
      isRequiredConstraint: false,
      allowsTrimming: false,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'plugin_configs',
      source: 'pluginPlan.configs → preamble <plugin-config>',
      items: preamble.split('\n\n').filter((block) => block.startsWith('<plugin-config>')),
      isRequiredConstraint: false,
      allowsTrimming: true,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'advisor_advice',
      source: '#专家 单轮咨询 → preamble <advisor-advice>',
      items: preamble.split('\n\n').filter((block) => block.startsWith('<advisor-advice')),
      isRequiredConstraint: false,
      allowsTrimming: true,
      isPerTurnDynamic: true,
    },
    {
      sectionId: 'builtin_tools',
      source: 'ToolDefinition.parameters JSON（内置工具 schema）',
      items: [builtinJson],
      isRequiredConstraint: true,
      allowsTrimming: false,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'mcp_tools',
      source: 'ToolDefinition.parameters JSON（MCP 工具 schema）',
      items: [mcpJson],
      isRequiredConstraint: false,
      allowsTrimming: true,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'pi_system_default',
      source: 'Pi SDK system prompt：preamble/tools/rules/docs/model/cwd（合成或运行时截取）',
      items: piSystemExtra.length > 0 ? [piSystemExtra] : [],
      isRequiredConstraint: false,
      allowsTrimming: true,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'pi_project_context',
      source: 'Pi SDK loadProjectContextFiles：cwd 向上发现的 AGENTS.md/CLAUDE.md',
      items: [],
      isRequiredConstraint: true,
      allowsTrimming: false,
      isPerTurnDynamic: false,
    },
    {
      sectionId: 'history_user',
      source: 'transcript 历史用户消息',
      items: historyUser.map((item) => item.text),
      isRequiredConstraint: false,
      allowsTrimming: true,
      isPerTurnDynamic: true,
    },
    {
      sectionId: 'history_assistant',
      source: 'transcript 历史模型输出（含 thinking）',
      items: historyAssistant.map((item) => item.text),
      isRequiredConstraint: false,
      allowsTrimming: true,
      isPerTurnDynamic: true,
    },
    {
      sectionId: 'history_tool_results',
      source: 'transcript 历史工具结果',
      items: historyTool.map((item) => item.text),
      isRequiredConstraint: false,
      allowsTrimming: true,
      isPerTurnDynamic: true,
    },
    {
      sectionId: 'turn_context',
      source: 'buildTurnContext：@引用文件 / 附件 / 划词 / 点选元素 / linked-roots',
      items: turnContext.length > 0 ? [turnContext] : [],
      isRequiredConstraint: false,
      allowsTrimming: false,
      isPerTurnDynamic: true,
    },
    {
      sectionId: 'current_user',
      source: '本轮用户输入正文',
      items: [input.userInput],
      isRequiredConstraint: true,
      allowsTrimming: false,
      isPerTurnDynamic: true,
    },
  ]

  const sections = drafts.map((draft) => buildSection(draft, new Map()))
  const duplicateGroups = detectDuplicateGroups(sections)

  const systemPromptEstimatedTokens = sections
    .filter((section) => !section.sectionId.startsWith('history_') &&
      !['turn_context', 'current_user', 'builtin_tools', 'mcp_tools'].includes(section.sectionId))
    .reduce((sum, section) => sum + section.estimatedTokens, 0)
  const currentUserEstimatedTokens = estimateTokensFromText(turnPrompt)
  const fixedCostEstimatedTokens =
    systemPromptEstimatedTokens +
    sections.filter((s) => s.sectionId === 'builtin_tools' || s.sectionId === 'mcp_tools')
      .reduce((sum, section) => sum + section.estimatedTokens, 0) +
    currentUserEstimatedTokens
  const totalEstimatedTokens = fixedCostEstimatedTokens +
    sections.filter((section) => section.sectionId.startsWith('history_') || section.sectionId === 'turn_context')
      .reduce((sum, section) => sum + section.estimatedTokens, 0)

  const notObserved = [
    'Pi SDK 组装后的最终 system message 与消息转换（convertToLlm）差异未在本函数观测',
    'provider 端实际请求体与缓存口径（cacheRead/cacheWrite）需要真实会话核对',
    '图片附件按 Pi 的 ESTIMATED_IMAGE_CHARS≈4800 chars 估算，本函数未单独建模',
    '压缩摘要（compactionSummary）只有在真实触发压缩后出现，未在此统计',
  ]

  return {
    scenarioId: input.scenarioId,
    mode: input.mode,
    scope,
    toolsEnabled: input.toolsEnabled,
    sections,
    systemPromptEstimatedTokens,
    currentUserEstimatedTokens,
    fixedCostEstimatedTokens,
    totalEstimatedTokens,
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
 * 结果只描述决策，不产生任何真实裁剪。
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
}

export function computeShadowBudget(
  analysis: ContextAnalysisResult,
  contextWindow: number,
): ShadowBudgetDecision {
  const decisions = analysis.sections.map((section) => {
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
  return {
    contextWindow,
    reserveTokens: analysis.piReserveTokens,
    keepRecentTokens: analysis.piKeepRecentTokens,
    availableInputBudget: Math.max(0, contextWindow - analysis.piReserveTokens),
    requiredTokens,
    dynamicTokens,
    decisions,
    // Pi: shouldCompact = tokens > contextWindow - reserveTokens
    compactionTriggerTokens: Math.max(0, contextWindow - analysis.piReserveTokens),
  }
}
