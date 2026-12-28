import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RunErrorInfo } from '@nioma/protocol'
import { SessionLog } from './session-log'

let tempDir: string | null = null

function createLog(): SessionLog {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-log-run-error-'))
  return new SessionLog(tempDir)
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

const repetitionError: RunErrorInfo = {
  category: 'provider-repetition',
  code: 'PROVIDER_REPETITION',
  title: '模型生成中断',
  message: '模型检测到重复生成，本次运行已中断。此前已完成的修改已保留。',
  raw: 'Provider finish_reason: repetition',
  rawCode: 'repetition',
  resumable: true,
  incompleteToolCalls: [{ name: 'write', reason: 'truncated-arguments' }],
}

describe('SessionLog 持久化运行错误与恢复标记（第二十一轮）', () => {
  it('turn/end.error 与 turn/start.recovery 落盘后可完整读回（重启恢复）', () => {
    const log = createLog()
    log.appendTurnStart('default', 't-fail', '原始任务', [], [], { modelId: 'm-1' })
    log.appendTurnEnd('default', {
      id: 't-fail',
      text: '部分有效回答',
      status: 'failed',
      changes: [{ path: '/p/a.ts', added: 2, removed: 1 }],
      steps: [{ id: 's1', name: 'read', input: { path: 'a.ts' }, status: 'ok' }],
      error: repetitionError,
    })
    log.appendTurnStart('default', 't-continue', '继续未完成的任务：原始任务', [], [], {
      recovery: { fromTurnId: 't-fail' },
      modelId: 'm-2',
    })
    log.appendTurnEnd('default', {
      id: 't-continue',
      text: '已完成',
      status: 'done',
      changes: [],
    })

    // 重新构造实例模拟应用重启：只依赖落盘日志。
    const reopened = new SessionLog(tempDir!)
    const turns = reopened.readTurns('default')
    expect(turns).toHaveLength(2)
    expect(turns[0]).toMatchObject({
      id: 't-fail',
      text: '部分有效回答',
      status: 'failed',
      error: repetitionError,
    })
    expect(turns[0]?.recovery).toBeUndefined()
    expect(turns[1]).toMatchObject({
      id: 't-continue',
      input: '继续未完成的任务：原始任务',
      status: 'done',
      recovery: { fromTurnId: 't-fail' },
    })
    expect(turns[1]?.error).toBeUndefined()
  })

  it('旧日志没有 error/recovery 字段仍按原语义读取（兼容）', () => {
    const log = createLog()
    log.appendTurnStart('default', 't-old', '旧任务')
    log.appendTurnEnd('default', {
      id: 't-old',
      text: 'RUN_FAILED: 本轮运行失败（Provider finish_reason: repetition）',
      status: 'failed',
      changes: [],
    })
    const turns = log.readTurns('default')
    expect(turns[0]?.error).toBeUndefined()
    expect(turns[0]?.text).toContain('RUN_FAILED')
  })

  it('自动恢复标记 auto 也随恢复链持久化', () => {
    const log = createLog()
    log.appendTurnStart('default', 't-auto', '继续未完成的任务：原始任务', [], [], {
      recovery: { fromTurnId: 't-fail', auto: true },
    })
    log.appendTurnEnd('default', { id: 't-auto', text: '', status: 'failed', changes: [] })
    const turns = log.readTurns('default')
    expect(turns[0]?.recovery).toEqual({ fromTurnId: 't-fail', auto: true })
  })
})
