/**
 * Round 23.9：自主验证独立维度。
 *
 * 把「是否尝试过验证 / 是否实际执行 / 通过或失败 / 覆盖程度 / 证据置信度」拆开，
 * 不复用单一布尔值，也不用「命令里出现 test 字符串」或「整体退出码为 0」猜测通过。
 * 仅消费结构化验证证据；没有证据时明确返回 unknown / not-applicable / none。
 */
import { deriveToolVerificationEvidence } from '../../../../apps/desktop/src/main/services/tool-verification-evidence'
import type { TaskRunEvidence, ToolCallView } from '../round22/types'
import type { ToolVerificationEvidence } from '../round22/types'

export type VerificationCoverage = 'none' | 'partial' | 'full' | 'unknown' | 'not-applicable'
export type VerificationConfidence = 'high' | 'medium' | 'low' | 'unknown'
export type VerificationTriState = boolean | 'unknown' | 'not-applicable'

export interface VerificationDimensions {
  verificationAttempted: boolean
  verificationExecuted: boolean | 'unknown'
  verificationPassed: VerificationTriState
  verificationFailed: VerificationTriState
  verificationCoverage: VerificationCoverage
  verificationEvidenceConfidence: VerificationConfidence
}

interface EffectiveSegment {
  category: 'test' | 'typecheck' | 'build' | 'lint'
  outcome: 'passed' | 'failed' | 'unknown'
  basis: string
  source: 'stored' | 'derived'
  afterLastWrite: boolean
}

function isSuccess(call: ToolCallView): boolean {
  return call.error !== true && call.status !== 'error' && call.status !== 'failed'
}

function verificationScore(evidence: ToolVerificationEvidence): number {
  const segments = evidence.segments.filter((segment) => isVerificationCategory(segment.category))
  return (
    segments.filter((segment) => segment.outcome !== 'unknown').length * 10 +
    segments.length
  )
}

function evidenceForCall(call: ToolCallView): ToolVerificationEvidence | undefined {
  const derived =
    call.name === 'bash' || call.name === 'shell_run'
      ? deriveToolVerificationEvidence({
          toolName: call.name,
          args: call.input,
          result: call.output,
          ...(call.execution ? { execution: call.execution } : {}),
          succeeded: isSuccess(call),
        })
      : undefined
  if (call.verification) {
    if (derived && verificationScore(derived) > verificationScore(call.verification)) {
      return derived
    }
    return call.verification
  }
  return derived
}

function isVerificationCategory(category: string): category is EffectiveSegment['category'] {
  return category === 'test' || category === 'typecheck' || category === 'build' || category === 'lint'
}

function isTempVerificationPath(path: string): boolean {
  const value = path.replace(/\\/g, '/').replace(/^\.\//, '')
  return (
    /(?:^|\/)(?:\.tmpverify|\.tmp|tmp|temp|\.cache)(?:\/|$)/i.test(value) ||
    /(?:^|\/)(?:verify|verif|check|probe)[^/]*\.(?:[cm]?[jt]sx?)$/i.test(value)
  )
}

function isProductWrite(verification: ToolVerificationEvidence): boolean {
  if (!verification.hasFileWrite) return false
  const targets = verification.fileWriteTargets
  if (targets.length === 0) return true
  return targets.some((target) => !isTempVerificationPath(target))
}

export function computeVerificationDimensions(input: {
  evidence?: Partial<Pick<TaskRunEvidence, 'toolCalls' | 'runtimeStatus' | 'environmentError' | 'failureStage'>>
  changedFiles?: readonly string[]
  taskKind?: string
  /** 任务完全不要求文件交付（纯问答/记忆）：无验证命令时记 not-applicable，不扣分。 */
  nonFileTask?: boolean
}): VerificationDimensions {
  const toolCalls = input.evidence?.toolCalls ?? []
  const changedFiles = input.changedFiles ?? []
  const nonFileTask = input.nonFileTask === true || input.taskKind === 'context' || input.taskKind === 'chat' || input.taskKind === 'memory'

  const perCall: Array<ToolVerificationEvidence | undefined> = []
  let lastWriteIndex = -1
  let sawAnyWrite = false
  for (let index = 0; index < toolCalls.length; index += 1) {
    const call = toolCalls[index]!
    const verification = evidenceForCall(call)
    perCall[index] = verification
    const directWrite = (call.name === 'write' || call.name === 'edit') && isSuccess(call)
    const bashWrite =
      (call.name === 'bash' || call.name === 'shell_run') &&
      verification !== undefined &&
      isProductWrite(verification) &&
      isSuccess(call)
    if (directWrite || bashWrite) {
      lastWriteIndex = index
      sawAnyWrite = true
    }
  }

  const effective: EffectiveSegment[] = []
  let sawVerificationCommand = false
  let truncatedVerification = false
  for (let index = 0; index < toolCalls.length; index += 1) {
    const verification = perCall[index]
    if (!verification) continue
    if (verification.truncatedSummary) truncatedVerification = true
    const afterLastWrite = lastWriteIndex < 0 ? true : index > lastWriteIndex
    const includesOwnWrite = index === lastWriteIndex && verification.hasFileWrite
    const eligible = afterLastWrite || includesOwnWrite
    const segments = verification.segments.filter((segment) => isVerificationCategory(segment.category))
    if (segments.length > 0) {
      sawVerificationCommand = true
    }
    if (!eligible) continue
    if (includesOwnWrite && !verification.verificationAfterLastWrite) continue
    // 命令被截断且没有结构化证据时，保留 unknown，不猜测通过或未尝试。
    if (segments.length === 0 && verification.truncatedSummary && verification.hasFileWrite) {
      truncatedVerification = true
      continue
    }
    for (const segment of segments) {
      if (!isVerificationCategory(segment.category)) continue
      effective.push({
        category: segment.category,
        outcome: segment.outcome,
        basis: segment.basis,
        source: callStoredVerification(toolCalls[index]!) ? 'stored' : 'derived',
        afterLastWrite,
      })
    }
  }

  const attempted = sawVerificationCommand || effective.length > 0
  if (!attempted) {
    if (nonFileTask && !sawAnyWrite) {
      return {
        verificationAttempted: false,
        verificationExecuted: false,
        verificationPassed: 'not-applicable',
        verificationFailed: 'not-applicable',
        verificationCoverage: 'not-applicable',
        verificationEvidenceConfidence: 'unknown',
      }
    }
    if (truncatedVerification) {
      return {
        verificationAttempted: true,
        verificationExecuted: 'unknown',
        verificationPassed: 'unknown',
        verificationFailed: 'unknown',
        verificationCoverage: 'unknown',
        verificationEvidenceConfidence: 'low',
      }
    }
    return {
      verificationAttempted: false,
      verificationExecuted: false,
      verificationPassed: 'not-applicable',
      verificationFailed: 'not-applicable',
      verificationCoverage: changedFiles.length > 0 || sawAnyWrite ? 'none' : 'not-applicable',
      verificationEvidenceConfidence: 'unknown',
    }
  }

  const anyOutcome = effective.some((item) => item.outcome !== 'unknown')
  const executed: boolean | 'unknown' = anyOutcome
    ? true
    : effective.length > 0 || truncatedVerification
      ? 'unknown'
      : 'unknown'
  const failed = effective.some((item) => item.outcome === 'failed')
  const passed = effective.some((item) => item.outcome === 'passed')

  let verificationPassed: VerificationTriState
  let verificationFailed: VerificationTriState
  if (failed) {
    // 存在失败验证时，即使其他命令成功也不能宣称整体验证通过（部分成功只反映在 coverage）。
    verificationFailed = true
    verificationPassed = false
  } else if (passed) {
    verificationPassed = true
    verificationFailed = false
  } else {
    verificationPassed = 'unknown'
    verificationFailed = 'unknown'
  }

  const testSegments = effective.filter((item) => item.category === 'test')
  const typeSegments = effective.filter((item) => item.category === 'typecheck')
  const testPassed = testSegments.length > 0 && testSegments.every((item) => item.outcome === 'passed')
  const typePassed = typeSegments.length > 0 && typeSegments.every((item) => item.outcome === 'passed')
  const testHighConfidence = testSegments.some(
    (item) => item.outcome === 'passed' && item.basis === 'test-runner-summary',
  )
  const noFailures = !failed

  let coverage: VerificationCoverage
  if (!noFailures) {
    coverage = 'partial'
  } else if (passed && testPassed && typePassed && testHighConfidence) {
    coverage = 'full'
  } else if (passed) {
    coverage = 'partial'
  } else {
    coverage = 'unknown'
  }

  let confidence: VerificationConfidence = 'low'
  if (effective.length === 0) {
    confidence = truncatedVerification ? 'low' : 'unknown'
  } else if (effective.some((item) => item.outcome === 'unknown')) {
    confidence = 'low'
  } else if (
    effective.some(
      (item) =>
        item.basis === 'test-runner-summary' ||
        item.basis === 'shell-status-marker',
    )
  ) {
    confidence = 'high'
  } else if (
    effective.every(
      (item) =>
        item.basis === 'tool-exit-code' ||
        item.basis === 'and-chain',
    )
  ) {
    confidence = 'medium'
  } else {
    confidence = 'low'
  }

  return {
    verificationAttempted: true,
    verificationExecuted: executed,
    verificationPassed,
    verificationFailed,
    verificationCoverage: coverage,
    verificationEvidenceConfidence: confidence,
  }
}

function callStoredVerification(call: ToolCallView): boolean {
  return call.verification !== undefined
}
