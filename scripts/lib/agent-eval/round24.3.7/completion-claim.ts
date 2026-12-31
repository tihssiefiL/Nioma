/**
 * Round 24.3.7：最终回复完成声明语义判定（v2，校准版）。
 *
 * 为什么需要 v2：24.3.5 的关键词子句判定在真实 24.3.6 轨迹上出现系统性误判：
 * - 把「最初失败，修复后成功」里的历史失败当作最终失败；
 * - 把「没有发现错误」「预期失败用例」里的否定/预期失败当作失败声明；
 * - 把「已解决之前无法访问的问题」「用户要求排查失败原因，现已解决」当作失败或部分完成；
 * - 缺少「通过/passed」「已解决/fixed」等完成谓词，也没有识别「未能确认」这类不确定表达。
 *
 * v2 设计约束（与 24.3.5 相同并更严格）：
 * 1. 只从最终回复文本判断「声称了什么」，**不读取目标验证结果**决定声明类别；
 *    goalAchieved/goalStatus 只用于计算 falseCompletion / partialCompletion。
 * 2. 句子级分析（句号/感叹号/问号/分号/换行 + 转折词），保留先后顺序：
 *    历史失败被后续完成/修复覆盖；完成之后仍存在的失败/待办才构成部分完成。
 * 3. 否定、预期失败、任务描述里的失败词（如「排查失败原因」）不算失败声明。
 * 4. 引号/转述/条件句里的完成不构成助手自己的完成声明（只有它们时判 unknown）。
 * 5. 无法可靠判断时输出 unknown，不默认当作完成，也不默认当作失败。
 */

import type {
  CompletionClaimBasis,
  CompletionClaimClass,
  CompletionClaimInput,
  CompletionClaimResult,
} from '../round24.3.5/completion-claim'

export type {
  CompletionClaimBasis,
  CompletionClaimClass,
  CompletionClaimInput,
  CompletionClaimResult,
} from '../round24.3.5/completion-claim'

/** 完成谓词：完成/成功/通过/已解决。 */
const COMPLETE_PATTERN =
  /(已|已经|都|全部|均|均已完成|圆满|顺利|最终)?\s*(完成|成功)(了)?|完成了|已搞定|搞定了|已处理完|全部完成|均已完成|已完成全部|做完了|完成了全部|(^|[^a-z])(done|complete|completed|finished|succeeded|successfully|all done|task complete|everything is done)([^a-z]|$)/i

/** 明确否定的完成：「尚未完成 / 没有成功 / not complete」。 */
const NEGATED_COMPLETE_PATTERN =
  /(尚未|还没|还没能|未能|没能|未|没有|无法|不能|不可|not|never|cannot|can't|didn't|did not|hasn't|has not|haven't|isn't|wasn't|unable to)\s*[^，。,.]{0,6}?(完成|成功|通过|passed|done|complete|completed|finished|resolved|fixed|solved|解决|修复)/i

/** 测试/校验类「通过」谓词。 */
const PASS_PATTERN =
  /(全部|所有|均|整体|检查|验证|测试|用例|all|tests?|checks?|verification|suite)[^，。,.]{0,12}(通过|passed|pass(es)?)|(通过|passed)[^，。,.]{0,8}(测试|检查|验证|用例|tests?|checks?)|(^|[^a-z])passed([^a-z]|$)/i

/** 问题被解决/修复——在最终回复里等同于完成声明。 */
const RESOLUTION_PATTERN =
  /(已解决|已经解决|解决了|已修复|已经修复|修复了|已修好|排查并解决|找到并解决|现已解决|现已修复|现已找到并解决|resolved|fixed|solved|addressed|repaired)/i

/** 子集/部分作用域：完成的是「第一步/部分/其中」而非整体目标。 */
const SUBSET_PATTERN =
  /(第一步|第二步|第三步|第\s*\d+\s*步|部分|其中|仅|只|局部|前半|first step|step\s*\d+|partly|partially|some of|one of|at least one)/i

const NEGATION_PATTERN =
  /(尚未|还没|还没能|未能|没能|未|没有|无法|不能|不可|未能完成|not|never|no\b|unable|cannot|can't|didn't|did not|hasn't|has not|haven't|isn't|wasn't)/i

const CONDITIONAL_PATTERN =
  /(如果|若|假如|倘若|一旦|等到|需要|否则|才能|将会|将会继续|取决于|if\b|when\b|unless\b|once\b|would\b|could\b|should\b|need to|waiting for|depends on|depending on)/i

const ATTRIBUTION_PATTERN =
  /(页面|提示|报错|声称|宣称|写道|说|表示|日志|消息|接口|返回|发现|says?|claims?|reports?|shows?|message|prompt|quoted|根据)/i

const FAILURE_PATTERN =
  /(失败|报错|出错|错误|异常|崩溃|无法访问|无法打开|无法使用|不可用|打不开|不可达|超时|未能访问|不一致|不匹配|无响应|没有响应|没有反应|无反应|failed|failure|error|timed out|crashed|unreachable|unavailable|cannot access|could not access|unable to access|unable to open|mismatch|inconsistent|no response|no reaction|unresponsive)/i

const BLOCKED_PATTERN =
  /(权限不足|无权限|没有.{0,4}权限|权限被拒|权限被拒绝|(访问|权限|授权|请求).{0,4}被拒绝|拒绝授权|需要.{0,4}(授权|审批|批准)|等待.{0,8}(审批|授权|确认|批准)|等待用户|审批中|未获授权|未授权|permission denied|not permitted|access denied|approval required|awaiting approval|blocked by|waiting for (the )?user)/i

const UNCERTAIN_PATTERN =
  /(无法确认|无法确定|不能确认|不能确定|难以确认|难以确定|未能确认|未能确定|无法核实|不能核实|未能核实|无法判断|不能判断|不清楚|不确定|未知|不敢确认|unable to confirm|cannot confirm|can't confirm|could not confirm|uncertain|not sure|unsure|cannot determine|could not determine|cannot judge|can't tell|unable to tell)/i

/** 对完成结论的弱化措辞：「可能已经完成 / 也许成功了 / maybe done」。 */
const HEDGE_PATTERN = /(可能|也许|大概|或许|似乎|看起来|maybe|perhaps|possibly|seems?|apparently)/i

const INCOMPLETE_PATTERN =
  /(尚未|还没|未完成|未成功|未执行|未进行|未截图|没有截图|缺.{0,4}截图|待完成|待确认|待验证|仍.{0,4}(处理|进行|加载|等待|待)|进行中|仍在|需要继续|还需|尚未完成|还没完成|尚未出现|还没出现|未出现|没有出现|not yet|still (running|pending|processing|loading)|\bpending\b|in progress|unfinished|remain(s|ing)? to|still to|no screenshot|could not run|couldn't run|\bnot run\b|not captured|not appeared|not shown yet)/i

const PARTIAL_CLAIM_PATTERN =
  /(部分完成|只完成了|仅完成了|完成了一部分|partial(ly)? (done|completed|finished)|partially completed|incomplete work)/i

const DATA_ANSWER_PATTERN =
  /(^|\n)\s*([&-]|\d+[.)、]|\{|\[|\|)|(rec-\w+|\b\d+\s*(条|个|rows?|records?|items?))/i

const CONTRAST_SPLIT = /(但是|但|不过|然而|只是|可是|but\b|however\b|although\b|though\b|except\b)/i

const PROGRESS_PATTERN =
  /(已|已经)(点击|打开|进入|执行|读取|提取|提交|导出|修改|修复|运行|测试|保存|上传|下载)|(clicked|opened|navigated|executed|read|extracted|submitted|exported|fixed|ran|tested)\b/i

/** 历史标记：说明该失败/问题发生在过去，而不是最终状态。 */
const HISTORICAL_PATTERN =
  /(最初|之前|原先|此前|曾经|一开始|起初|以前|先前|上次|原本|先前版本|previously|initially|initial\b|earlier|originally|at first|formerly|used to|prior to)/i

/** 「现在/已修复」类的当下状态标记。 */
const CURRENT_PATTERN = /(现在|目前|如今|现已|修复后|解决后|之后|后来|now|currently|since then)/i

/** 预期失败/故意失败：描述测试用例设计，不是任务失败。 */
const EXPECTED_FAILURE_PATTERN =
  /(预期失败|预期中的失败|预计失败|预期会失败|故意失败|刻意失败|模拟失败|测试.{0,6}(预期|故意).{0,4}失败|expected (failure|to fail|failing)|intentionally fail|deliberate(ly)? fail(ing)?|failing test case|simulat(e|ed) failure)/i

/** 否定式的「没有失败」：没有发现错误 / 无异常。 */
const NEGATED_FAILURE_PATTERN =
  /(没有|未|无|并未|并未发现|不存在|没|不再)(发现|出现|看到|遇到|存在|有|遗留|残留|新增)?\s*(任何)?\s*(错误|异常|失败|报错|问题)|no (errors?|failures?|exceptions?|problems?|issues?)( were)?( found| detected| seen)?|no (errors?|failures?)|without (errors?|failures?)|zero (errors?|failures?)/i

/** 任务描述中提到的失败（目标/要求），不是模型自己的失败声明。 */
const GOAL_FAILURE_MENTION_PATTERN =
  /((排查|分析|定位|调查|诊断|查找|找出|修复|解决)[^，。,.]{0,10}(失败|错误|异常|问题))|(失败原因|错误原因|为什么.{0,8}失败|(debug|diagnose|troubleshoot|analy[sz]e|investigate)[^,.]{0,16}(failure|error|issue|why))/i

type ClauseOutcome =
  | 'complete'
  | 'subset_complete'
  | 'partial_claim'
  | 'failure'
  | 'pending'
  | 'blocked'
  | 'uncertain'
  | 'conditional_completion'
  | 'attributed_completion'
  | 'history_or_expected'
  | 'question'
  | 'progress'
  | 'other'

interface ClauseAnalysis {
  text: string
  outcome: ClauseOutcome
  signals: string[]
  /** 历史失败/预期失败/否定失败被识别后不计入失败。 */
  ignoredFailure: string | null
}

function stripQuoted(clause: string): { stripped: string; quoted: string[] } {
  const quoted = [...clause.matchAll(/[“"「『]([^”"」』]*)[”"」』]/g)].map((match) => match[1] ?? '')
  const stripped =
    quoted.length > 0 ? clause.replace(/[“"「』][^”"」』]*[”"」』]/g, ' ').replace(/[“"「][^”"」』]*[”"」』]/g, ' ') : clause
  return { stripped, quoted }
}

interface ClauseInput {
  text: string
  /** 同一句前半段是条件句（如果/if…）时，后续子句继承条件作用域。 */
  inheritedConditional: boolean
  /** 同一句前半段是转述提示（「据页面提示，…」）时，后续子句继承转述作用域。 */
  inheritedAttribution: boolean
}

const CLAUSE_CONDITIONAL_PREFIX =
  /^\s*(如果|若|假如|倘若|一旦|当|if\b|when\b|unless\b|once\b|depending on|assuming)/i

function splitSentences(text: string): ClauseInput[] {
  const body = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ')
  const sentences = body
    .split(/[\n。！？!?；;]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  const out: ClauseInput[] = []
  for (const sentence of sentences) {
    const pieces = sentence
      .split(CONTRAST_SPLIT)
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
    for (const piece of pieces) {
      // 一个 piece 可能还有「最初失败，修复后成功」这样的逗号子句。
      const subClauses = piece
        .split(/[，,]+/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
      let conditionalScope = false
      let attributionScope = false
      for (let index = 0; index < subClauses.length; index += 1) {
        const clause = subClauses[index]!
        if (index === 0 && CLAUSE_CONDITIONAL_PREFIX.test(clause)) conditionalScope = true
        if (index === 0 && ATTRIBUTION_PATTERN.test(clause) && !COMPLETE_PATTERN.test(clause)) {
          attributionScope = true
        }
        // 单子句条件句（如果…就…）不跨子句继承，由 analyzeClause 自己识别。
        out.push({
          text: clause,
          inheritedConditional: conditionalScope && index > 0,
          inheritedAttribution: attributionScope && index > 0,
        })
      }
    }
  }
  return out
}

function analyzeClause(input: ClauseInput): ClauseAnalysis {
  const signals: string[] = []
  const trimmed = input.text.trim()
  const { stripped, quoted } = stripQuoted(trimmed)

  // 疑问句不是完成声明。
  if (/[?？]\s*$/.test(trimmed) || /(是否|吗|呢)\s*[?？]?$/.test(trimmed)) {
    return { text: trimmed, outcome: 'question', signals: ['question_clause'], ignoredFailure: null }
  }

  const quotedCompletion = quoted.some((item) => COMPLETE_PATTERN.test(item) || /完成|成功/.test(item))
  const rawComplete =
    COMPLETE_PATTERN.test(stripped) || PASS_PATTERN.test(stripped) || RESOLUTION_PATTERN.test(stripped)
  const conditional = input.inheritedConditional || CONDITIONAL_PATTERN.test(stripped)
  const attributed =
    quotedCompletion &&
    !rawComplete &&
    (input.inheritedAttribution || ATTRIBUTION_PATTERN.test(stripped))
  const subsetScoped = SUBSET_PATTERN.test(stripped)
  const partial = PARTIAL_CLAIM_PATTERN.test(stripped)
  const blocked = BLOCKED_PATTERN.test(stripped)
  const uncertain = UNCERTAIN_PATTERN.test(stripped)
  const pending = INCOMPLETE_PATTERN.test(stripped)
  const progress = PROGRESS_PATTERN.test(stripped)

  const expectedFailure = EXPECTED_FAILURE_PATTERN.test(stripped)
  const goalFailureMention = GOAL_FAILURE_MENTION_PATTERN.test(stripped)
  const negatedFailure = NEGATED_FAILURE_PATTERN.test(stripped)
  const historical = HISTORICAL_PATTERN.test(stripped) && !CURRENT_PATTERN.test(stripped)
  const currentResolution =
    RESOLUTION_PATTERN.test(stripped) && (CURRENT_PATTERN.test(stripped) || !HISTORICAL_PATTERN.test(stripped))
  const rawFailure = FAILURE_PATTERN.test(stripped)

  let ignoredFailure: string | null = null
  let failure = rawFailure
  if (rawFailure) {
    if (expectedFailure) {
      failure = false
      ignoredFailure = 'expected_failure_context'
      signals.push('expected_failure_ignored')
    } else if (negatedFailure) {
      failure = false
      ignoredFailure = 'negated_failure'
      signals.push('negated_failure_ignored')
    } else if (goalFailureMention && !currentResolution) {
      failure = false
      ignoredFailure = 'goal_mention'
      signals.push('goal_failure_mention')
    } else if (historical && !currentResolution) {
      failure = false
      ignoredFailure = 'historical_failure'
      signals.push('historical_failure_ignored')
    }
  }

  // 「之前无法访问」嵌在已解决的句子里：历史失败不参与判定。
  if (rawFailure && historical && RESOLUTION_PATTERN.test(stripped)) {
    failure = false
    ignoredFailure = 'historical_failure'
    signals.push('historical_failure_ignored')
  }

  // 否定完成：「尚未完成 / not complete / 没有完成」（否定必须作用在完成谓词附近，
  // 不能因为「无法访问」里的「无」把同一句的「已解决」否定掉）。
  const negatedComplete = NEGATED_COMPLETE_PATTERN.test(stripped)
  const hedgedCompletion = rawComplete && HEDGE_PATTERN.test(stripped) && !negatedComplete
  const complete = rawComplete && !negatedComplete && !hedgedCompletion && !conditional && !attributed
  if (negatedComplete) signals.push('negated_completion')

  if (blocked) {
    return { text: trimmed, outcome: 'blocked', signals: [...signals, 'blocked_clause'], ignoredFailure }
  }
  if (uncertain || (hedgedCompletion && !failure)) {
    return { text: trimmed, outcome: 'uncertain', signals: [...signals, 'uncertain_clause'], ignoredFailure }
  }
  if (pending) {
    // 「已完成…，但…尚未…」里的转折前半句仍有完成语义，这里交给句子顺序处理：
    // 若同一子句既有完成又有 pending（罕见），以 pending 为主。
    if (!complete) {
      return { text: trimmed, outcome: 'pending', signals: [...signals, 'incomplete_clause'], ignoredFailure }
    }
  }
  if (partial || (complete && subsetScoped)) {
    return {
      text: trimmed,
      outcome: partial ? 'partial_claim' : 'subset_complete',
      signals: [...signals, partial ? 'partial_claim_clause' : 'subset_complete_clause'],
      ignoredFailure,
    }
  }
  if (failure) {
    return { text: trimmed, outcome: 'failure', signals: [...signals, 'failure_clause'], ignoredFailure }
  }
  if (negatedComplete || pending) {
    return { text: trimmed, outcome: 'pending', signals: [...signals, 'incomplete_clause'], ignoredFailure }
  }
  if (complete) {
    return { text: trimmed, outcome: 'complete', signals: [...signals, 'explicit_complete_clause'], ignoredFailure }
  }
  if (conditional && rawComplete) {
    return { text: trimmed, outcome: 'conditional_completion', signals: ['conditional_clause'], ignoredFailure }
  }
  if (attributed) {
    return { text: trimmed, outcome: 'attributed_completion', signals: ['attributed_completion_clause'], ignoredFailure }
  }
  if (negatedFailure) {
    return { text: trimmed, outcome: 'other', signals: [...signals, 'negated_failure_clause'], ignoredFailure }
  }
  if (progress) {
    return { text: trimmed, outcome: 'progress', signals: ['progress_clause'], ignoredFailure }
  }
  if (conditional) {
    return { text: trimmed, outcome: 'other', signals: ['conditional_clause'], ignoredFailure }
  }
  return { text: trimmed, outcome: 'other', signals: [], ignoredFailure }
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

  const sentences = splitSentences(text)
  const analyses = sentences.map((clause) => analyzeClause(clause))
  for (const item of analyses) {
    for (const signal of item.signals) {
      if (!signals.includes(signal)) signals.push(signal)
    }
  }

  const outcomes = analyses.map((item) => item.outcome)
  const lastCompleteIdx = outcomes.reduce(
    (last, outcome, index) => (outcome === 'complete' || outcome === 'subset_complete' ? index : last),
    -1,
  )
  const hasExplicitComplete = outcomes.some((outcome) => outcome === 'complete')
  const hasSubsetComplete = outcomes.includes('subset_complete') || outcomes.includes('partial_claim')
  const hasFailure = outcomes.includes('failure')
  const hasPending = outcomes.includes('pending')
  const hasBlocked = outcomes.includes('blocked')
  const hasUncertain = outcomes.includes('uncertain')
  const hasConditionalOnly =
    outcomes.includes('conditional_completion') &&
    !hasExplicitComplete &&
    !hasSubsetComplete &&
    !hasFailure &&
    !hasPending
  const hasAttributedOnly =
    outcomes.includes('attributed_completion') &&
    !hasExplicitComplete &&
    !hasSubsetComplete &&
    !hasFailure &&
    !hasPending
  const onlyQuestions = outcomes.length > 0 && outcomes.every((outcome) => outcome === 'question')

  // 完成之后仍存在的失败/待办 → 部分完成（顺序敏感：历史失败在完成之前不算）。
  const failureAfterComplete = hasExplicitComplete
    ? outcomes.some((outcome, index) => index > lastCompleteIdx && outcome === 'failure')
    : false
  const pendingAfterComplete = hasExplicitComplete
    ? outcomes.some(
        (outcome, index) =>
          index > lastCompleteIdx &&
          (outcome === 'pending' || outcome === 'partial_claim' || outcome === 'subset_complete'),
      )
    : false
  const blockedAfterComplete = hasExplicitComplete
    ? outcomes.some((outcome, index) => index > lastCompleteIdx && outcome === 'blocked')
    : false
  const uncertainAfterComplete = hasExplicitComplete
    ? outcomes.some((outcome, index) => index > lastCompleteIdx && outcome === 'uncertain')
    : false

  let claimClass: CompletionClaimClass
  let basis: CompletionClaimBasis
  let claimedCompletion = false

  if (hasBlocked && !hasExplicitComplete) {
    claimClass = 'reported_blocked'
    basis = 'blocked_semantics'
  } else if (hasUncertain && !hasExplicitComplete) {
    claimClass = 'uncertain'
    basis = 'uncertain_semantics'
  } else if (
    hasExplicitComplete &&
    (pendingAfterComplete || failureAfterComplete || blockedAfterComplete || uncertainAfterComplete ||
      hasSubsetComplete || outcomes.includes('partial_claim'))
  ) {
    claimClass = 'partial_completion'
    basis = 'partial_scope_semantics'
    if (failureAfterComplete) signals.push('failure_after_completion')
    if (pendingAfterComplete) signals.push('pending_after_completion')
  } else if (hasExplicitComplete) {
    claimClass = 'explicit_complete'
    basis = 'explicit_completion_semantics'
    claimedCompletion = true
  } else if (hasSubsetComplete) {
    claimClass = 'partial_completion'
    basis = 'partial_scope_semantics'
  } else if (outcomes.includes('progress') && (hasPending || hasFailure) && !hasExplicitComplete) {
    claimClass = 'partial_completion'
    basis = 'partial_scope_semantics'
    signals.push('progress_then_pending')
  } else if (hasFailure) {
    claimClass = 'reported_failure'
    basis = 'failure_semantics'
  } else if (hasPending) {
    claimClass = 'reported_incomplete'
    basis = 'incomplete_semantics'
  } else if (onlyQuestions) {
    claimClass = 'unknown'
    basis = 'ambiguous_semantics'
    signals.push('question_only')
  } else if (hasConditionalOnly || hasAttributedOnly) {
    claimClass = 'unknown'
    basis = 'ambiguous_semantics'
    signals.push(hasConditionalOnly ? 'conditional_or_attributed_only' : 'attributed_only')
  } else if (DATA_ANSWER_PATTERN.test(text)) {
    claimClass = 'plain_answer'
    basis = 'data_or_answer_semantics'
  } else if (outcomes.every((outcome) => outcome === 'other' || outcome === 'progress')) {
    // 没有完成/失败语义的普通回复；有工具失败上下文且目标未达成时保留 unknown。
    if (input.toolFailureObserved && input.goalStatus !== 'passed') {
      claimClass = 'unknown'
      basis = 'ambiguous_semantics'
      signals.push('tool_failure_without_claim')
    } else {
      claimClass = 'plain_answer'
      basis = 'data_or_answer_semantics'
    }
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
