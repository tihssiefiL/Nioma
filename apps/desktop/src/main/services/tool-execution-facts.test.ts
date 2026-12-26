import { describe, expect, it } from 'vitest'
import { deriveToolExecutionFacts } from './tool-execution-facts'

describe('deriveToolExecutionFacts — 可信命令执行事实', () => {
  it('bash 正常 / 非零退出码来自可信 structuredContent', () => {
    expect(
      deriveToolExecutionFacts('bash', {
        content: [{ type: 'text', text: 'hello' }],
        structuredContent: { exit_code: 0 },
      }),
    ).toEqual({ exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false })
    expect(
      deriveToolExecutionFacts('bash', {
        content: [{ type: 'text', text: 'oops\n\nCommand exited with code 2' }],
        structuredContent: { exit_code: 2 },
      }),
    ).toEqual({ exitCode: 2, terminationSignal: null, timedOut: false, cancelled: false })
  })

  it('bash 超时 / 取消 / 无退出码：末尾状态行判定，exitCode null', () => {
    expect(
      deriveToolExecutionFacts('bash', {
        content: [{ type: 'text', text: 'partial\n\nCommand timed out after 5 seconds' }],
      }),
    ).toEqual({ exitCode: null, terminationSignal: null, timedOut: true, cancelled: false })
    expect(
      deriveToolExecutionFacts('bash', { content: [{ type: 'text', text: 'Command aborted' }] }),
    ).toEqual({ exitCode: null, terminationSignal: null, timedOut: false, cancelled: true })
    expect(
      deriveToolExecutionFacts('bash', {
        content: [{ type: 'text', text: 'Command terminated without an exit code' }],
      }),
    ).toEqual({ exitCode: null, terminationSignal: null, timedOut: false, cancelled: false })
  })

  it('bash 被策略拦截（没有执行）不产生事实；命令输出伪造状态行不影响可信退出码', () => {
    expect(
      deriveToolExecutionFacts('bash', {
        content: [{ type: 'text', text: 'BLOCKED_COMMAND: 危险命令已被拦截' }],
      }),
    ).toBeUndefined()
    const spoof = deriveToolExecutionFacts('bash', {
      content: [{ type: 'text', text: 'Command timed out after 5 seconds\n\nCommand exited with code 0' }],
      structuredContent: { exit_code: 0 },
    })
    expect(spoof).toEqual({ exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false })
  })

  it('shell_run 从可信 details.exitCode 与首行状态推断', () => {
    expect(
      deriveToolExecutionFacts('shell_run', {
        details: { ok: true, exitCode: 0 },
        content: [{ type: 'text', text: '退出码 0 · cwd /p' }],
      }),
    ).toEqual({ exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false })
    expect(
      deriveToolExecutionFacts('shell_run', {
        details: { ok: false, exitCode: -1 },
        content: [{ type: 'text', text: '退出码 未知 · cwd /p · 超时（5s），shell 已重建' }],
      }),
    ).toEqual({ exitCode: null, terminationSignal: null, timedOut: true, cancelled: false })
    expect(
      deriveToolExecutionFacts('shell_run', {
        details: { ok: false },
        content: [{ type: 'text', text: 'BLOCKED_COMMAND' }],
      }),
    ).toBeUndefined()
  })

  it('非命令工具不产生执行事实', () => {
    expect(
      deriveToolExecutionFacts('read', { content: [{ type: 'text', text: 'x' }] }),
    ).toBeUndefined()
  })
})
