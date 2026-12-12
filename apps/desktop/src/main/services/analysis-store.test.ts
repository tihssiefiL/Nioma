import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AnalysisState } from '@nioma/protocol'
import { AnalysisStore } from './analysis-store'

let tempRoot: string | null = null

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
  tempRoot = null
})

function store(): { store: AnalysisStore; dir: string } {
  tempRoot = mkdtempSync(join(tmpdir(), 'nioma-analysis-store-'))
  return { store: new AnalysisStore(tempRoot), dir: tempRoot }
}

function legacyState(scope: unknown): AnalysisState {
  return {
    sessionId: 's1',
    stage: 'analyzing',
    requirement: '需求',
    expertIds: ['e1'],
    proposals: [
      {
        expertId: 'e1',
        expertName: '前端专家',
        understanding: '做前端',
        fitness: 'suitable',
        // 旧版本写的是字符串；这里故意绕过类型，模拟磁盘上的真实数据。
        scope: scope as string[],
        expectedOutput: '组件',
        assumptions: [],
        risks: [],
        dependencies: [],
        verification: [],
        raw: '',
        round: 0,
        status: 'ok',
      },
    ],
    versions: [],
    rounds: 0,
    createdAt: 1,
    updatedAt: 1,
  }
}

function write(dir: string, state: AnalysisState): void {
  const target = join(dir, 's1')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'analysis.json'), JSON.stringify(state), 'utf8')
}

describe('AnalysisStore', () => {
  it('returns undefined when the session has no analysis record', () => {
    const { store: analysis } = store()
    expect(analysis.get('missing')).toBeUndefined()
  })

  it('upgrades a legacy single-line scope into items on read', () => {
    const { store: analysis, dir } = store()
    // 旧记录：一个字符串。渲染层按数组处理，不归一化会在 .map 上抛错。
    write(dir, legacyState('路由\n状态管理'))

    const state = analysis.get('s1')
    expect(state?.proposals[0]?.scope).toEqual(['路由', '状态管理'])
  })

  it('keeps an already-structured scope as it is', () => {
    const { store: analysis, dir } = store()
    write(dir, legacyState(['路由', '状态管理']))
    expect(analysis.get('s1')?.proposals[0]?.scope).toEqual(['路由', '状态管理'])
  })

  it('treats a non-string scope as empty instead of crashing', () => {
    const { store: analysis, dir } = store()
    write(dir, legacyState(42))
    expect(analysis.get('s1')?.proposals[0]?.scope).toEqual([])
  })

  it('refuses to read a record whose session id could escape the directory', () => {
    const { store: analysis } = store()
    expect(() => analysis.get('../etc')).toThrow('会话 ID 无效')
  })

  it('returns undefined instead of throwing on a corrupted file', () => {
    const { store: analysis, dir } = store()
    mkdirSync(join(dir, 's1'), { recursive: true })
    writeFileSync(join(dir, 's1', 'analysis.json'), '{ not json', 'utf8')
    expect(analysis.get('s1')).toBeUndefined()
  })
})
