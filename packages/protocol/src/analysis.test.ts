import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ANALYSIS_BUDGET,
  resolveTaskOwnerId,
  sanitizeAnalysisBudget,
} from './analysis'
import { MAX_EXPERTS_PER_ANALYSIS } from './expert'

const experts = [
  { id: 'e-product', name: '产品与需求澄清专家' },
  { id: 'e-frontend', name: '前端与交互专家' },
  { id: 'e-backend', name: '服务端与接口专家' },
]

describe('resolveTaskOwnerId', () => {
  it('matches the exact expert name', () => {
    expect(resolveTaskOwnerId('前端与交互专家', experts)).toBe('e-frontend')
  })

  it('matches a shortened name the coordinator wrote', () => {
    // 协调者常把「前端与交互专家」写成「前端专家」：去掉角色后缀后能对上。
    expect(resolveTaskOwnerId('前端专家', experts)).toBe('e-frontend')
    expect(resolveTaskOwnerId('服务端专家', experts)).toBe('e-backend')
  })

  it('ignores whitespace and case', () => {
    expect(resolveTaskOwnerId('  前端与交互专家 ', experts)).toBe('e-frontend')
  })

  it('returns undefined for an unknown owner instead of guessing', () => {
    expect(resolveTaskOwnerId('运维专家', experts)).toBeUndefined()
    expect(resolveTaskOwnerId('', experts)).toBeUndefined()
  })

  it('refuses to bind when the fuzzy match is ambiguous', () => {
    const ambiguous = [
      { id: 'e-1', name: '前端与交互专家' },
      { id: 'e-2', name: '前端性能专家' },
    ]
    // 「前端」同时模糊命中两位：宁可不绑定，也不要挂到错误角色上。
    expect(resolveTaskOwnerId('前端专家', ambiguous)).toBeUndefined()
  })
})

/**
 * 预算清洗：这是宿主强制的最后一道关口。设置文件可能被手改坏，越界值不能
 * 变成「无限并发」或「零超时」，读取与写入共用同一个函数才不会出现两套口径。
 */
describe('sanitizeAnalysisBudget', () => {
  it('returns the defaults for missing or non-object input', () => {
    expect(sanitizeAnalysisBudget(undefined)).toEqual(DEFAULT_ANALYSIS_BUDGET)
    expect(sanitizeAnalysisBudget(null)).toEqual(DEFAULT_ANALYSIS_BUDGET)
    expect(sanitizeAnalysisBudget('随便写的')).toEqual(DEFAULT_ANALYSIS_BUDGET)
  })

  it('clamps every numeric ceiling into its legal range', () => {
    const budget = sanitizeAnalysisBudget({
      maxExperts: 999,
      maxRounds: 999,
      maxPerWave: 999,
      waveTimeoutMinutes: 9999,
    })
    expect(budget.maxExperts).toBe(MAX_EXPERTS_PER_ANALYSIS)
    expect(budget.maxRounds).toBe(8)
    expect(budget.maxPerWave).toBe(MAX_EXPERTS_PER_ANALYSIS)
    expect(budget.waveTimeoutMinutes).toBe(60)
  })

  it('raises zero and negative values to the minimum instead of disabling the flow', () => {
    const budget = sanitizeAnalysisBudget({
      maxExperts: 0,
      maxRounds: -5,
      maxPerWave: 0,
      waveTimeoutMinutes: 0,
    })
    expect(budget).toMatchObject({ maxExperts: 1, maxRounds: 1, maxPerWave: 1, waveTimeoutMinutes: 1 })
  })

  it('falls back per field when a value is not a finite number', () => {
    const budget = sanitizeAnalysisBudget({
      maxExperts: 'many',
      maxRounds: Number.NaN,
      waveTimeoutMinutes: Number.POSITIVE_INFINITY,
    })
    expect(budget.maxExperts).toBe(DEFAULT_ANALYSIS_BUDGET.maxExperts)
    expect(budget.maxRounds).toBe(DEFAULT_ANALYSIS_BUDGET.maxRounds)
    expect(budget.waveTimeoutMinutes).toBe(DEFAULT_ANALYSIS_BUDGET.waveTimeoutMinutes)
  })

  it('only accepts a real boolean for the verification switch', () => {
    expect(sanitizeAnalysisBudget({ runVerification: false }).runVerification).toBe(false)
    expect(sanitizeAnalysisBudget({ runVerification: 'false' }).runVerification).toBe(
      DEFAULT_ANALYSIS_BUDGET.runVerification,
    )
  })

  it('keeps legal values untouched', () => {
    const input = { maxExperts: 2, maxRounds: 3, maxPerWave: 2, waveTimeoutMinutes: 15, runVerification: false }
    expect(sanitizeAnalysisBudget(input)).toEqual(input)
  })
})
