import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_ANALYSIS_BUDGET, MAX_EXPERTS_PER_ANALYSIS } from '@nioma/protocol'
import { AnalysisBudgetStore } from './analysis-budget-store'

let tempRoot: string | null = null

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
  tempRoot = null
})

function storePath(): string {
  tempRoot = mkdtempSync(join(tmpdir(), 'nioma-budget-'))
  return join(tempRoot, 'analysis-budget.json')
}

describe('AnalysisBudgetStore', () => {
  it('falls back to the protocol defaults when the file is missing', () => {
    const store = new AnalysisBudgetStore(storePath())
    expect(store.get()).toEqual(DEFAULT_ANALYSIS_BUDGET)
  })

  it('falls back to defaults instead of throwing on a corrupted file', () => {
    const path = storePath()
    writeFileSync(path, '{ 这不是 JSON')
    // 预算读不出来时应当按保守默认继续跑，而不是让整次分析无法派发。
    expect(new AnalysisBudgetStore(path).get()).toEqual(DEFAULT_ANALYSIS_BUDGET)
  })

  it('clamps out-of-range values on read', () => {
    const path = storePath()
    writeFileSync(
      path,
      JSON.stringify({ maxExperts: 99, maxRounds: -3, maxPerWave: 0, waveTimeoutMinutes: 9999 }),
    )
    const budget = new AnalysisBudgetStore(path).get()
    expect(budget.maxExperts).toBe(MAX_EXPERTS_PER_ANALYSIS)
    expect(budget.maxRounds).toBe(1)
    expect(budget.maxPerWave).toBe(1)
    expect(budget.waveTimeoutMinutes).toBe(60)
  })

  it('keeps untouched fields when setting one value, and persists the result', () => {
    const path = storePath()
    const store = new AnalysisBudgetStore(path)
    store.set({ maxRounds: 2, runVerification: false })

    const next = store.set({ waveTimeoutMinutes: 30 })
    expect(next).toMatchObject({ maxRounds: 2, runVerification: false, waveTimeoutMinutes: 30 })
    // 写进去的和读出来的必须是同一套口径。
    expect(new AnalysisBudgetStore(path).get()).toEqual(next)
  })

  it('clamps on write too, so a hand-edited caller cannot raise the ceiling', () => {
    const store = new AnalysisBudgetStore(storePath())
    const next = store.set({ maxExperts: 1000, waveTimeoutMinutes: 0 })
    expect(next.maxExperts).toBe(MAX_EXPERTS_PER_ANALYSIS)
    expect(next.waveTimeoutMinutes).toBe(1)
  })

  it('ignores non-object payloads rather than adopting them', () => {
    const path = storePath()
    writeFileSync(path, 'null')
    expect(new AnalysisBudgetStore(path).get()).toEqual(DEFAULT_ANALYSIS_BUDGET)
  })
})