/**
 * 上下文动态预算与优先级（第十九轮 P1）。
 *
 * 纯函数：根据真实上下文分析结果与模型窗口，给出每类内容的处理决策：
 * - must-keep：系统/安全指令、当前用户需求、当前有效约束、任务计划、工具定义、
 *   压缩摘要、必要文件上下文；
 * - summarize：较旧历史消息与大型工具输出（交给 Pi 压缩，不自行删除）；
 * - trim：低价值历史工具输出/附件（已有 spill 截断路径）；
 * - lazy：记忆/技能目录等可延迟按需检索的内容（有界 Top-K / 技能目录）。
 *
 * 不产生实际请求裁剪，不生成摘要，也不改工具调用配对；预算不足时返回明确诊断，
 * 走既有安全降级路径（Pi 自动压缩/溢出恢复，必要时用户切换更大窗口模型）。
 */
import type { ContextAnalysisResult, ContextSection } from './context-analysis'

export const CONTEXT_WINDOWS = [8192, 16384, 32768, 65536, 131072] as const

export type BudgetTier = 'must-keep' | 'summarize' | 'trim' | 'lazy'
export type BudgetAction = 'keep' | 'summarize' | 'trim' | 'lazy' | 'bounded'

export interface BudgetSectionDecision {
  sectionId: string
  estimatedTokens: number
  tier: BudgetTier
  action: BudgetAction
  /** 是否必须完整保留（不可裁剪/摘要/延迟）。 */
  protected: boolean
  reason: string
}

export interface ContextBudgetPlan {
  contextWindow: number
  /** 为模型输出预留空间（动态，小窗口不会超过窗口 25%）。 */
  outputReserveTokens: number
  /** 可供输入上下文使用的预算。 */
  availableInputBudget: number
  /** 必保内容估算 Token。 */
  protectedTokens: number
  /** 历史/摘要/工具输出等可管理内容。 */
  managedTokens: number
  fits: boolean
  overBudget: boolean
  shortfallTokens: number
  /** 安全降级路径说明（仅 overBudget 时给出）。 */
  degradation?: string
  /** 诊断信息：不存在空摘要/孤立工具结果是由现有 Pi 配对与 compaction-guard 保障。 */
  diagnostics: string[]
  decisions: BudgetSectionDecision[]
}

const PROTECTED_SECTIONS = new Set([
  'current_user',
  'session_tasks',
  'project_instructions',
  'compact_summary',
  'tool_definitions',
  'nioma_identity_capability',
  'nioma_safety_rules',
  'nioma_delivery_rules',
  'nioma_browser_rules',
  'nioma_state_tools',
])

const LAZY_SECTIONS = new Set([
  'global_memory',
  'project_memory',
  'session_memory',
  'skill_catalog',
  'plugin_configs',
])

function isProtected(section: ContextSection): boolean {
  if (section.isRequiredConstraint) return true
  if (PROTECTED_SECTIONS.has(section.sectionId)) return true
  if (section.partition === 'base_fixed' || section.partition === 'tool_definition') return true
  if (section.sectionId === 'system_unclassified' || section.sectionId === 'system_protocol_overhead') return true
  if (section.sectionId === 'pi_system_default' || section.sectionId === 'pi_project_context') return true
  if (section.sectionId === 'turn_referenced_files' || section.sectionId === 'turn_protocol_overhead') return true
  return false
}

function decide(section: ContextSection): BudgetSectionDecision {
  if (isProtected(section)) {
    return {
      sectionId: section.sectionId,
      estimatedTokens: section.estimatedTokens,
      tier: 'must-keep',
      action: 'keep',
      protected: true,
      reason: '系统/安全指令、当前需求、当前约束、任务计划、工具定义或必要上下文，禁止裁剪',
    }
  }
  if (LAZY_SECTIONS.has(section.sectionId)) {
    return {
      sectionId: section.sectionId,
      estimatedTokens: section.estimatedTokens,
      tier: 'lazy',
      action: 'bounded',
      protected: false,
      reason: '记忆/技能目录有界 Top-K 按需检索注入，可随预算收紧',
    }
  }
  if (section.sectionId === 'history_compaction_summary' || section.sectionId === 'compact_summary') {
    return {
      sectionId: section.sectionId,
      estimatedTokens: section.estimatedTokens,
      tier: 'must-keep',
      action: 'keep',
      protected: true,
      reason: '压缩摘要是历史延续依据，必须保留',
    }
  }
  if (
    section.sectionId.startsWith('history_') ||
    section.sectionId === 'history_dynamic' ||
    section.sectionId === 'history_messages' ||
    section.sectionId === 'tool_results'
  ) {
    return {
      sectionId: section.sectionId,
      estimatedTokens: section.estimatedTokens,
      tier: 'summarize',
      action: 'summarize',
      protected: false,
      reason: '较早历史由 Pi 压缩摘要，工具调用/结果配对保持完整',
    }
  }
  if (section.sectionId.includes('attachment') || section.sectionId.includes('tool_result')) {
    return {
      sectionId: section.sectionId,
      estimatedTokens: section.estimatedTokens,
      tier: 'trim',
      action: 'trim',
      protected: false,
      reason: '附件/超长工具输出走既有截断或 spill 引用',
    }
  }
  return {
    sectionId: section.sectionId,
    estimatedTokens: section.estimatedTokens,
    tier: 'summarize',
    action: 'summarize',
    protected: false,
    reason: '非必保上下文，可随预算压缩或裁剪',
  }
}

export function outputReserveFor(contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0
  // 小窗口按 25% 预留，大窗口保留 Pi 默认 16384 输出/压缩预留。
  return Math.min(16384, Math.max(512, Math.floor(contextWindow * 0.25)))
}

export function planContextBudget(
  analysis: ContextAnalysisResult,
  contextWindow: number,
): ContextBudgetPlan {
  const decisions = analysis.sections
    .filter((section) => section.estimatedTokens > 0)
    .map((section) => decide(section))
  const outputReserveTokens = outputReserveFor(contextWindow)
  const availableInputBudget = Math.max(0, contextWindow - outputReserveTokens)
  const protectedTokens = decisions
    .filter((decision) => decision.protected)
    .reduce((sum, decision) => sum + decision.estimatedTokens, 0)
  const managedTokens = decisions
    .filter((decision) => !decision.protected)
    .reduce((sum, decision) => sum + decision.estimatedTokens, 0)
  const fits = protectedTokens <= availableInputBudget
  const overBudget = !fits
  const shortfallTokens = Math.max(0, protectedTokens - availableInputBudget)
  const diagnostics: string[] = []
  if (overBudget) {
    diagnostics.push(
      `必保上下文 ${protectedTokens} tokens 超过窗口 ${contextWindow} 的可用输入预算 ${availableInputBudget} tokens（缺口 ${shortfallTokens}）`,
    )
    diagnostics.push('不生成空摘要/无效摘要；不裁剪系统安全规则、当前用户需求与工具调用配对')
    diagnostics.push('安全降级：由现有 Pi 自动压缩/溢出恢复处理历史；必要时提示用户切换更大上下文窗口模型')
  } else if (managedTokens > 0 && protectedTokens + managedTokens > availableInputBudget) {
    diagnostics.push('总上下文超过预算：保留必保内容，历史由压缩摘要接管，低价值工具输出/附件裁剪，记忆与技能按需有界检索')
  } else {
    diagnostics.push('预算充足：保留全部必保与受管内容')
  }
  return {
    contextWindow,
    outputReserveTokens,
    availableInputBudget,
    protectedTokens,
    managedTokens,
    fits,
    overBudget,
    shortfallTokens,
    ...(overBudget
      ? {
          degradation:
            '保留必保内容与工具调用完整性；历史交给 Pi 压缩/溢出恢复；若必保内容仍超限，提示切换更大窗口模型而不是丢安全规则或当前需求',
        }
      : {}),
    diagnostics,
    decisions,
  }
}
