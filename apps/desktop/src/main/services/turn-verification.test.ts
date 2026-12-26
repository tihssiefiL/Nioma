import { describe, expect, it } from 'vitest'
import { runAutomaticVerification, summarizeVerification } from './turn-verification'

function runner(
  commands: string[],
  behavior: Record<string, 'ok' | 'fail' | 'timeout' | 'hang' | 'unavailable'>,
  options: { cancelBefore?: string; cancelAfter?: string } = {},
) {
  let cancelled = false
  const executed: string[] = []
  const checks: string[] = []
  return runAutomaticVerification({
    commands,
    isCancelled: () => cancelled,
    createSignal: () => new AbortController().signal,
    onStepStart: (command) => {
      checks.push(command)
      if (options.cancelBefore === command) cancelled = true
    },
    onStepFinish: ({ command }) => {
      if (options.cancelAfter === command) cancelled = true
    },
    execute: async (command) => {
      executed.push(command)
      const mode = behavior[command] ?? 'ok'
      if (mode === 'ok') return { ok: true, output: 'ok' }
      if (mode === 'fail') return { ok: false, output: 'tests failed' }
      if (mode === 'unavailable') throw new Error('当前会话未授权命令工具')
      if (mode === 'timeout') throw new Error('Command timed out')
      // hang：等待取消信号后抛错，模拟长命令被中止
      await new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('still running')), 50)
        if (cancelled) {
          clearTimeout(timer)
          reject(new Error('Command aborted'))
        }
      })
      return { ok: true }
    },
  }).then((result) => ({ ...result, executed, started: checks }))
}

describe('自动验收结果判定（turn-verification）', () => {
  it('单条通过 → passed', async () => {
    const r = await runner(['bun run typecheck'], {})
    expect(r.verification).toBe('passed')
    expect(r.runStatus).toBeNull()
    expect(r.checks).toEqual(['通过'])
  })

  it('单条失败 → failed', async () => {
    const r = await runner(['bun run test'], { 'bun run test': 'fail' })
    expect(r.verification).toBe('failed')
    expect(r.runStatus).toBe('failed')
  })

  it('多条全部通过 → passed', async () => {
    const r = await runner(['bun run typecheck', 'bun run test'], {})
    expect(r.verification).toBe('passed')
    expect(r.executed).toEqual(['bun run typecheck', 'bun run test'])
  })

  it('第一条通过、第二条失败 → 不通过，后续不再执行', async () => {
    const r = await runner(['bun run typecheck', 'bun run test', 'bun run build'], {
      'bun run test': 'fail',
    })
    expect(r.verification).toBe('failed')
    expect(r.runStatus).toBe('failed')
    expect(r.checks).toEqual(['通过', '失败'])
    expect(r.executed).toEqual(['bun run typecheck', 'bun run test'])
  })

  it('第一条失败、后续未执行 → failed，不判定通过', async () => {
    const r = await runner(['bun run test', 'bun run typecheck'], { 'bun run test': 'fail' })
    expect(r.verification).toBe('failed')
    expect(r.executed).toEqual(['bun run test'])
  })

  it('中途取消 → cancelled + stopped，不判定通过', async () => {
    const r = await runner(['bun run typecheck', 'bun run test'], {}, { cancelAfter: 'bun run typecheck' })
    expect(r.verification).toBe('cancelled')
    expect(r.runStatus).toBe('stopped')
    expect(r.executed).toEqual(['bun run typecheck'])
  })

  it('用户取消发生在最后一条成功之前 → cancelled', async () => {
    const r = await runner(['bun run typecheck', 'bun run test'], {}, { cancelAfter: 'bun run typecheck' })
    expect(r.verification).toBe('cancelled')
    expect(r.runStatus).toBe('stopped')
  })

  it('第一条通过后命令失败且此时被取消 → cancelled 不误报失败通过', async () => {
    const r = await runner(
      ['bun run typecheck', 'bun run test'],
      { 'bun run test': 'fail' },
      { cancelBefore: 'bun run test' },
    )
    expect(r.verification).toBe('cancelled')
    expect(r.runStatus).toBe('stopped')
  })

  it('命令超时 → failed，不判定通过', async () => {
    const r = await runner(['bun run test'], { 'bun run test': 'timeout' })
    expect(r.verification).toBe('failed')
    expect(r.runStatus).toBe('failed')
    expect(r.checks).toEqual(['超时'])
  })

  it('未配置验收命令 → not-run，不显示已验证', async () => {
    const r = await runner([], {})
    expect(r.verification).toBe('not-run')
    expect(r.runStatus).toBeNull()
    expect(r.checks).toEqual([])
  })

  it('验收工具不可用 → unavailable + failed', async () => {
    const r = await runner(['bun run test'], { 'bun run test': 'unavailable' })
    expect(r.verification).toBe('unavailable')
    expect(r.runStatus).toBe('failed')
    expect(r.checks).toEqual(['不可用'])
  })

  it('部分执行后未继续（结果数少于配置数）→ incomplete，不判定通过', () => {
    const summary = summarizeVerification({
      configured: 3,
      results: ['passed', 'passed'],
      cancelled: false,
    })
    expect(summary.verification).toBe('incomplete')
    expect(summary.runStatus).toBe('failed')
  })

  it('运行状态与验收状态一致：只有全部成功才返回 null 影响', async () => {
    for (const scenario of [
      await runner(['a', 'b'], {}),
      await runner(['a', 'b'], { b: 'fail' }),
      await runner(['a', 'b'], { a: 'fail' }),
      await runner(['a'], { a: 'timeout' }),
      await runner(['a'], { a: 'unavailable' }),
      await runner(['a', 'b'], {}, { cancelBefore: 'b' }),
    ]) {
      if (scenario.verification === 'passed') {
        expect(scenario.checks.every((check) => check === '通过')).toBe(true)
        expect(scenario.executed.length).toBe(scenario.configured)
        expect(scenario.runStatus).toBeNull()
      } else {
        expect(scenario.runStatus === 'failed' || scenario.runStatus === 'stopped').toBe(true)
      }
    }
  })
})
