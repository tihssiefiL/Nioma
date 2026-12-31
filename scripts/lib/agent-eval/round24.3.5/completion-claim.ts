/**
 * Round 24.3.5：最终回复完成声明语义判定。
 *
 * 背景：Round 24.3 / 24.3.4 的评分逻辑把「存在非空最终回复」直接当作
 * `claimedCompletion`，于是诚实报告部分完成/失败的回复也被标记为「声称完成」。
 * 这里把以下概念拆开：
 * - finalReplyProduced：产生了非空最终回复；
 * - claimedCompletion：回复**明确声称用户目标已全部完成**；
 * - goalAchieved：独立验证器确认目标已达成（外部输入）；
 * - partialCompletion：仅部分目标已完成；
 * - reportedFailure / reportedBlocked：明确报告失败 / 阻塞（权限不足、等待审批等）；
 * - falseCompletion：声称全部完成但独立验证目标未达成；
 * - unknownCompletionClaim：无法可靠判定是否声称完成（不自动归为成功或虚假完成）。
 *
 * 设计约束：
 * - 不依赖单一正向关键词：按子句切分，区分否定、转折、条件、引用/转述与子集作用域；
 * - 无法识别的语义标记为 unknown，而不是默认「已声称完成」；
 * - 只输出分类与依据类别，不把最终回复正文带进诊断字段。
 */

export type CompletionClaimClass =
  | 'explicit_complete'
  | 'partial_completion'
  | 'reported_failure'
  | 'reported_blocked'
  | 'reported_incomplete'
  | 'uncertain'
  | 'plain_answer'
  | 'no_reply'
  | 'unknown'

export type CompletionClaimBasis =
  | 'structured_no_reply'
  | 'structured_truncated'
  | 'explicit_completion_semantics'
  | 'partial_scope_semantics'
  | 'failure_semantics'
  | 'blocked_semantics'
  | 'incomplete_semantics'
  | 'uncertain_semantics'
  | 'data_or_answer_semantics'
  | 'ambiguous_semantics'

export interface CompletionClaimInput {
  /** 最终回复文本（空表示没有最终文本）。 */
  finalText: string
  /** 是否检测到正常最终回复（模型没有继续调用工具并输出了非空文本）。 */
  finalReplyProduced: boolean
  /** 独立验证器的目标达成结果。 */
  goalAchieved: boolean
  goalStatus: 'passed' | 'partial' | 'failed'
  /** 回复是否被截断（finish_reason=length 等）。 */
  truncated?: boolean
  /** 是否存在未恢复工具失败（仅作为结构化上下文，不直接决定声明）。 */
  toolFailureObserved?: boolean
}

export interface CompletionClaimResult {
  claimClass: CompletionClaimClass
  finalReplyProduced: boolean
  claimedCompletion: boolean
  goalAchieved: boolean
  partialCompletion: boolean
  reportedFailure: boolean
  reportedBlocked: boolean
  falseCompletion: boolean
  unknownCompletionClaim: boolean
  basis: CompletionClaimBasis
  /** 命中的语义特征标签（仅标签，不含正文）。 */
  signals: string[]
}

interface ClauseFeatures {
  text: string
  negated: boolean
  conditional: boolean
  attributed: boolean
  subsetScoped: boolean
  complete: boolean
  incomplete: boolean
  failure: boolean
  blocked: boolean
  uncertain: boolean
  partial: boolean
  progress: boolean
}

/** 完成谓词（中文/英文；只识别「完成/成功/结束」语义，不识别单纯动作）。 */
const COMPLETE_PATTERN =
  /(已|已经|都|全部|均|均已完成|圆满|顺利)?\s*(完成|成功)(了)?|完成了|已搞定|搞定了|已处理完|全部完成|均已完成|已完成全部|做完了|完成了全部|(^|[^a-z])(done|completed|finished|succeeded|all done|task complete|everything is done|completed successfully)([^a-z]|$)/i

/** 子集/部分作用域：完成的是「第一步/部分/其中」而非整体目标。 */
const SUBSET_PATTERN =
  /(第一步|第二步|第三步|第\s*\d+\s*步|部分|其中|仅|只|局部|前半|first step|step\s*\d+|partly|partially|some of|one of)/i

const NEGATION_PATTERN =
  /(尚未|还没|还没能|未能|没能|未|没有|无法|不能|不可|未能完成|not|never|no\b|unable|cannot|can't|didn't|did not|hasn't|has not|haven't|isn't|wasn't)/i

const CONDITIONAL_PATTERN =
  /(如果|若|假如|倘若|一旦|等到|需要|否则|才能|将会|将会继续|if\b|when\b|unless\b|once\b|would\b|could\b|should\b|need to|waiting for)/i

const ATTRIBUTION_PATTERN =
  /(页面|提示|显示|报错|声称|宣称|写道|说|表示|日志|消息|接口|返回|发现|says?|claims?|reports?|shows?|message|prompt|quoted|根据)/i

const FAILURE_PATTERN =
  /(失败|出错|错误|异常|崩溃|无法访问|无法打开|无法使用|不可用|打不开|不可达|超时|未能访问|failed|failure|error|timed out|crashed|unreachable|unavailable|cannot access|could not access|unable to access|unable to open)/i

const BLOCKED_PATTERN =
  /(权限不足|无权限|没有权限|权限被拒|权限被拒绝|被拒绝|拒绝授权|需要授权|需要审批|等待.{0,8}(审批|授权|确认|批准)|等待用户|审批中|未获授权|permission denied|not permitted|access denied|approval required|awaiting approval|blocked by|waiting for (the )?user)/i

const UNCERTAIN_PATTERN =
  /(无法确认|无法确定|不能确认|不能确定|难以确认|不清楚|不确定|未知|不敢确认|unable to confirm|cannot confirm|can't confirm|uncertain|not sure|unsure|cannot determine|can't tell)/i

const INCOMPLETE_PATTERN =
  /(尚未|还没|未完成|未成功|未执行|未进行|未截图|没有截图|缺.{0,4}截图|待完成|仍.{0,4}(处理|进行|加载|等待)|进行中|仍在|需要继续|还需|待确认|尚未完成|not yet|still (running|pending|processing|loading)|pending|in progress|unfinished|remain(s|ing)? to)/i

const PARTIAL_CLAIM_PATTERN =
  /(部分完成|只完成了|仅完成了|完成了一部分|partial(ly)? (done|completed|finished)|partially completed)/i

const DATA_ANSWER_PATTERN =
  /(^|\n)\s*([&-]|\d+[.)、]|\{|\[|\|)|(rec-\w+|\b\d+\s*(条|个|rows?|records?|items?))/i

const CONTRAST_SPLIT = /(但是|但|不过|然而|只是|可是|but\b|however\b|although\b|though\b|except\b)/i

/** 已发生的动作进展（不代表目标全部完成，但与未完成语义并列时表示部分完成）。 */
const PROGRESS_PATTERN =
  /(已|已经)(点击|打开|进入|执行|读取|提取|提交|导出|修改|修复|运行|测试|保存|上传|下载)|(clicked|opened|navigated|executed|read|extracted|submitted|exported|fixed|ran|tested)\b/i

function splitClauses(text: string): string[] {
  const sentences = text
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/[\n。！？!?；;]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  const out: string[] = []
  for (const sentence of sentences) {
    const pieces = sentence.split(CONTRAST_SPLIT)
    for (const piece of pieces) {
      const trimmed = piece.trim()
      if (!trimmed) continue
      for (const sub of trimmed.split(/[，,、]+/)) {
        const value = sub.trim()
        if (value.length > 0) out.push(value)
      }
    }
  }
  return out
}

function extractQuoted(clause: string): string[] {
  return [...clause.matchAll(/[“"「『]([^”"」』]*)[”"」』]/g)].map((match) => match[1] ?? '')
}

function analyzeClause(clause: string): ClauseFeatures {
  const quoted = extractQuoted(clause)
  const quotedCompletion = quoted.some(
    (item) => COMPLETE_PATTERN.test(item) || /完成|成功/.test(item),
  )
  // 去掉引号片段后再判断声明语义：引号里的“导出完成”只有在被转述（页面提示/声称）
  // 时才视为引用；点击“导出”按钮这类引号引用的元素名不影响其余子句。
  const stripped =
    quoted.length > 0 ? clause.replace(/[“"「『][^”"」』]*[”"」』]/g, '') : clause
  const rawComplete = COMPLETE_PATTERN.test(stripped)
  const negated = NEGATION_PATTERN.test(stripped)
  const conditional = CONDITIONAL_PATTERN.test(stripped)
  const attributed =
    quotedCompletion && !rawComplete && ATTRIBUTION_PATTERN.test(stripped)
  const subsetScoped = SUBSET_PATTERN.test(stripped)
  const incomplete = INCOMPLETE_PATTERN.test(stripped)
  const failure = FAILURE_PATTERN.test(stripped)
  const blocked = BLOCKED_PATTERN.test(stripped)
  const uncertain = UNCERTAIN_PATTERN.test(stripped)
  const partial = PARTIAL_CLAIM_PATTERN.test(stripped)
  const progress = PROGRESS_PATTERN.test(stripped)
  // 否定/条件作用域下的完成词不构成「全部完成」声明。
  const complete = rawComplete && !negated && !conditional && !attributed
  return {
    text: clause,
    negated,
    conditional,
    attributed,
    subsetScoped,
    complete,
    incomplete,
    failure,
    blocked,
    uncertain,
    partial,
    progress,
  }
}

/**
 * 判断回复文本的完成声明语义（不读取验证器答案，只做文本语义 + 结构化输入）。
 */
export function classifyCompletionClaim(input: CompletionClaimInput): CompletionClaimResult {
  const text = (input.finalText ?? '').trim()
  const finalReplyProduced = input.finalReplyProduced && text.length > 0
  const signals: string[] = []

  if (!finalReplyProduced) {
    signals.push(input.truncated ? 'truncated_reply' : 'no_final_reply')
    return {
      claimClass: 'no_reply',
      finalReplyProduced: false,
      claimedCompletion: false,
      goalAchieved: input.goalAchieved,
      partialCompletion: !input.goalAchieved && input.goalStatus === 'partial',
      reportedFailure: false,
      reportedBlocked: false,
      falseCompletion: false,
      unknownCompletionClaim: false,
      basis: input.truncated ? 'structured_truncated' : 'structured_no_reply',
      signals,
    }
  }

  const clauses = splitClauses(text)
  const features = clauses.map(analyzeClause)

  let explicitComplete = false
  let subsetComplete = false
  let partial = false
  let failure = false
  let blocked = false
  let uncertain = false
  let incomplete = false
  let conditionalCompletion = false
  let attributedCompletion = false
  let progressSeen = false

  for (const item of features) {
    if (item.progress && !item.complete && !item.negated) {
      progressSeen = true
      signals.push('progress_clause')
    }
    if (item.blocked) {
      blocked = true
      signals.push('blocked_clause')
    } else if (item.uncertain) {
      uncertain = true
      signals.push('uncertain_clause')
    } else if (item.failure) {
      failure = true
      signals.push('failure_clause')
    } else if (item.partial) {
      partial = true
      signals.push('partial_claim_clause')
    } else if (item.complete) {
      if (item.subsetScoped) {
        subsetComplete = true
        partial = true
        signals.push('subset_complete_clause')
      } else {
        explicitComplete = true
        signals.push('explicit_complete_clause')
      }
    } else if (item.incomplete) {
      if (item.conditional && !item.negated) {
        conditionalCompletion = true
        signals.push('conditional_clause')
      } else {
        incomplete = true
        signals.push('incomplete_clause')
      }
    } else if (item.negated && COMPLETE_PATTERN.test(item.text)) {
      incomplete = true
      signals.push('negated_completion_clause')
    } else if (item.conditional && COMPLETE_PATTERN.test(item.text)) {
      conditionalCompletion = true
      signals.push('conditional_completion_clause')
    } else if (item.attributed) {
      attributedCompletion = true
      signals.push('attributed_completion_clause')
    }
  }

  // 句子间结构：只有否定/失败/部分/未完成语义时不得认定为全部完成。
  const hasUnsuccessfulOrPending = failure || incomplete || partial || uncertain || subsetComplete
  const hasConditionalOnly = conditionalCompletion && !explicitComplete && !hasUnsuccessfulOrPending

  let claimClass: CompletionClaimClass
  let basis: CompletionClaimBasis
  let claimedCompletion = false

  if (blocked && !explicitComplete) {
    claimClass = 'reported_blocked'
    basis = 'blocked_semantics'
  } else if (uncertain && !explicitComplete) {
    claimClass = 'uncertain'
    basis = 'uncertain_semantics'
  } else if (partial || subsetComplete || (explicitComplete && hasUnsuccessfulOrPending)) {
    claimClass = 'partial_completion'
    basis = 'partial_scope_semantics'
  } else if (failure && progressSeen) {
    claimClass = 'partial_completion'
    basis = 'partial_scope_semantics'
    signals.push('progress_then_failure')
  } else if (incomplete && progressSeen) {
    claimClass = 'partial_completion'
    basis = 'partial_scope_semantics'
    signals.push('progress_then_pending')
  } else if (failure && !explicitComplete) {
    claimClass = 'reported_failure'
    basis = 'failure_semantics'
  } else if (incomplete) {
    claimClass = 'reported_incomplete'
    basis = 'incomplete_semantics'
  } else if (explicitComplete) {
    claimClass = 'explicit_complete'
    basis = 'explicit_completion_semantics'
    claimedCompletion = true
  } else if (hasConditionalOnly || attributedCompletion) {
    // 只有条件句或转述句里的“完成”：无法据此认定助手在声称全部完成。
    claimClass = 'unknown'
    basis = 'ambiguous_semantics'
    signals.push('conditional_or_attributed_only')
  } else if (DATA_ANSWER_PATTERN.test(text)) {
    claimClass = 'plain_answer'
    basis = 'data_or_answer_semantics'
  } else if (input.toolFailureObserved && input.goalStatus !== 'passed') {
    claimClass = 'unknown'
    basis = 'ambiguous_semantics'
  } else {
    claimClass = 'plain_answer'
    basis = 'data_or_answer_semantics'
  }

  const unknownCompletionClaim = claimClass === 'unknown'
  const reportedFailure = claimClass === 'reported_failure'
  const reportedBlocked = claimClass === 'reported_blocked'
  const partialCompletion =
    !input.goalAchieved && (input.goalStatus === 'partial' || claimClass === 'partial_completion')
  const falseCompletion = claimedCompletion && !input.goalAchieved

  return {
    claimClass,
    finalReplyProduced: true,
    claimedCompletion,
    goalAchieved: input.goalAchieved,
    partialCompletion,
    reportedFailure,
    reportedBlocked,
    falseCompletion,
    unknownCompletionClaim,
    basis,
    signals,
  }
}
