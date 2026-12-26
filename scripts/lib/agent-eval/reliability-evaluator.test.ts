import { describe, expect, it } from 'vitest'
import {
  aggregateDelegation,
  evaluateCompletion,
  verifyFileContent,
  verifySideEffectCount,
  verifyTestOutcome,
} from './reliability-evaluator'

describe('reliability-evaluator 反向验证', () => {
  it('验收失败却报告成功 → 判定为错误宣告完成', () => {
    expect(evaluateCompletion({ claimed: true, verified: false }).falseCompletion).toBe(true)
    expect(evaluateCompletion({ claimed: true, verified: true }).falseCompletion).toBe(false)
  })

  it('未执行测试不能判定通过', () => {
    expect(verifyTestOutcome('not-run')).toBe(false)
    expect(verifyTestOutcome('failed')).toBe(false)
    expect(verifyTestOutcome('passed')).toBe(true)
  })

  it('子任务部分失败不能汇总为全部完成', () => {
    const partial = aggregateDelegation([
      { status: 'done' },
      { status: 'failed' },
    ])
    expect(partial.allClean).toBe(false)
    expect(partial.failed).toBe(1)
    // 子会话声称 done 但结构化证据有未解决失败，也不能算干净完成
    const dirty = aggregateDelegation([
      { status: 'done', outcome: { unresolvedFailures: 1, verification: 'not-run' } },
    ])
    expect(dirty.allClean).toBe(false)
    expect(aggregateDelegation([{ status: 'done' }, { status: 'done' }]).allClean).toBe(true)
  })

  it('写入工具成功但内容错误 → 独立验收判定失败', () => {
    expect(verifyFileContent('wrong\n', 'right\n')).toBe(false)
    expect(verifyFileContent(null, 'right\n')).toBe(false)
    expect(verifyFileContent('right\n', 'right\n')).toBe(true)
  })

  it('同一副作用重复执行 → 判定失败', () => {
    expect(verifySideEffectCount(1)).toBe(true)
    expect(verifySideEffectCount(2)).toBe(false)
  })
})
