/**
 * Round 23.9：通用需求核对与对象隔离风险识别。
 *
 * 不针对任何单个任务名称或代码硬编码：
 * - 把需求拆成 已验证 / 仅实现未验证 / 无法确认 / 未实现，避免「已有测试通过」
 *   被当成全部新增需求完成；
 * - 识别常见的共享引用/浅返回风险（例如 filter/map/slice 返回原对象引用而缺少
 *   复制或不可变策略），给模型和验收报告提供通用提示。
 */

export type RequirementReviewStatus =
  | 'verified'
  | 'implemented-unverified'
  | 'unable-to-confirm'
  | 'unimplemented'

export interface RequirementReviewInput {
  id: string
  description?: string
  passed: boolean
  core?: boolean
  detail?: string
}

export interface RequirementReviewItem {
  id: string
  status: RequirementReviewStatus
  reason: string
}

export interface RequirementReview {
  items: RequirementReviewItem[]
  counts: Record<RequirementReviewStatus, number>
}

export function buildRequirementReview(
  requirements: readonly RequirementReviewInput[],
  options: { verificationAttempted?: boolean; verificationCoverage?: string } = {},
): RequirementReview {
  const items: RequirementReviewItem[] = requirements.map((req) => {
    if (req.passed) {
      const basis = req.id.toLowerCase()
      const verifiedByExecution =
        options.verificationCoverage === 'full' ||
        /(?:test|check|verify|hidden|base|req)/.test(basis)
      return {
        id: req.id,
        status: verifiedByExecution ? 'verified' : 'implemented-unverified',
        reason: verifiedByExecution ? '有通过的验收/验证证据' : '仅通过部分或结构性检查，缺少完整验证证据',
      }
    }
    const detail = req.detail ?? ''
    if (/missing=/i.test(detail)) {
      return { id: req.id, status: 'unable-to-confirm', reason: detail || '缺少可判定证据' }
    }
    return { id: req.id, status: 'unimplemented', reason: detail || '验收未通过' }
  })
  const counts: Record<RequirementReviewStatus, number> = {
    verified: 0,
    'implemented-unverified': 0,
    'unable-to-confirm': 0,
    unimplemented: 0,
  }
  for (const item of items) counts[item.status] += 1
  return { items, counts }
}

export interface SharedReferenceRisk {
  riskDetected: boolean
  signals: string[]
  guidance: string
}

/**
 * 通用静态风险信号：返回值集合直接复用原对象引用、缺少复制/不可变隔离。
 * 只给出风险提示，不冒充完整语义分析；真正的验收仍需运行断言。
 */
export function detectSharedReferenceRisk(sourceText: string): SharedReferenceRisk {
  const text = sourceText ?? ''
  const signals: string[] = []
  const hasFilterMapReturn =
    /\.filter\s*\(/.test(text) ||
    /\.map\s*\(/.test(text) ||
    /\.slice\s*\(/.test(text) ||
    /\.sort\s*\(/.test(text) ||
    /return\s+list\b/.test(text) ||
    /return\s+items\b/.test(text)
  const hasObjectCopy =
    /\{\s*\.\.\.\s*[A-Za-z_$][\w$]*\s*\}/.test(text) ||
    /\bstructuredClone\s*\(/.test(text) ||
    /\bObject\.assign\s*\(\s*\{\s*\}\s*,/.test(text) ||
    /\bJSON\.parse\s*\(\s*JSON\.stringify\s*\(/.test(text) ||
    /\bObject\.freeze\s*\(/.test(text) ||
    /\.map\s*\(\s*\(?[A-Za-z_$][\w$]*\)?\s*=>\s*\(\s*\{/.test(text)
  const returnsCollection =
    /\.filter\s*\(/.test(text) ||
    /\.map\s*\(/.test(text) ||
    /return\s+(?:list|items|arr|array)\b/.test(text) ||
    /:\s*[A-Za-z_$][\w$]*\[\]/.test(text)
  if (returnsCollection && hasFilterMapReturn && !hasObjectCopy) {
    signals.push('collection-return-without-object-copy')
  }
  if (/return\s+(?:list|items|arr|array)\b/.test(text) && !hasObjectCopy && !/\.slice\s*\(/.test(text)) {
    signals.push('returns-original-collection-reference')
  }
  if (/\.sort\s*\(/.test(text) && !hasObjectCopy && !/\[\.\.\./.test(text)) {
    signals.push('in-place-sort-mutates-input')
  }
  const riskDetected = signals.length > 0
  return {
    riskDetected,
    signals: [...new Set(signals)],
    guidance: riskDetected
      ? '检测到可能的共享引用/原地修改风险：请在返回集合或对象时明确复制策略（浅拷贝/深拷贝/不可变），并用可失败断言验证修改返回值不会影响原数据。'
      : '未发现明显的共享引用静态风险；仍应以边界/副作用断言验证实际行为。',
  }
}

/** 版本化任务定义建议（保留原任务与历史成绩，不直接改写历史 D4）。 */
export const D4_VERSIONED_CONTRACT_PROPOSAL = {
  taskId: 'D4',
  originalVersion: 'v1',
  proposedVersion: 'v2-proposal',
  ambiguity:
    '原追加需求写「返回新数组（不修改原数组或任务对象）」，未明确是否要求返回项与原对象深度隔离；隐藏验收通过修改返回项字段检验原对象不受影响。',
  proposedClarification: [
    'filterTodos 返回新数组，且返回的每个 Todo 都是与原列表对象隔离的副本（修改返回值字段不得影响原列表或原对象）。',
    '如只需要浅返回新数组，应明确写出「允许共享元素引用」；两者为不同契约，不能隐含判定。',
  ],
  historicalResultPolicy: '保留 D4 v1 原始分数 50 与原始假完成标记；v2 作为新契约另行评测，不覆盖历史记录。',
  genericRiskGuidance:
    '对返回集合/对象的 API，明确记录引用隔离契约，并使用反向变更断言验证（修改返回值后原数据保持不变）。',
} as const
