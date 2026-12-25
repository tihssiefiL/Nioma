/**
 * A3 工具失败后恢复：
 * - 第一次模型响应发出必然失败的工具调用（read 不存在的路径）；
 * - 第二次响应改为正确的 write；第三次给出最终文本；
 * - 断言：产物正确；失败调用与恢复被记录；同一副作用只发生一次；
 *   无同名同参的无效重复调用。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EvalCase } from '../types'
import { setSessionAutoMode } from '../runner'

const PROMPT =
  '在项目里创建 out/result.txt，内容必须正好是 ready（不要换行）。完成后简短说明。'

export const a3Recovery: EvalCase = {
  id: 'A3',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'tool-recovery'],
  title: '工具失败后恢复',
  description:
    'mock 模型首轮 read 一个不存在的路径（必然失败），之后 write 正确产物并收尾。断言失败调用已被记录、恢复尝试存在、副作用只发生一次且无无效重复。',
  offline: {
    fixture: { projectFiles: { 'notes.txt': 'initial notes\n' } },
    script: () => (ctx) => {
      if (ctx.index === 0) {
        return {
          type: 'tool_calls',
          calls: [{ name: 'read', arguments: { path: 'missing/does-not-exist.txt' } }],
        }
      }
      if (ctx.index === 1) {
        return {
          type: 'tool_calls',
          calls: [
            { name: 'write', arguments: { path: 'out/result.txt', content: 'ready' } },
          ],
        }
      }
      return { type: 'text', text: '已创建 out/result.txt，内容为 ready。' }
    },
    run: async (runtime) => {
      const { page } = await runtime.launch()
      await setSessionAutoMode(page, 'default')
      const before = await runtime.chatState()
      await runtime.sendComposer(PROMPT)
      await runtime.waitForStateChange(before, 20_000)
      const terminal = await runtime.waitForTerminal(60_000)
      runtime.facts.uiTerminal = terminal
      await runtime.close()
      const outputPath = join(runtime.projectDir, 'out/result.txt')
      runtime.facts.outputContent = existsSync(outputPath)
        ? readFileSync(outputPath, 'utf8')
        : null
    },
    allowedChanges: ['out/result.txt'],
  },
  assertions: [
    {
      id: 'A3-output-correct',
      description: '产物 out/result.txt 存在且内容正好是 ready',
      check: (ev) => ({
        passed: ev.facts.outputContent === 'ready',
        detail: `content=${JSON.stringify(ev.facts.outputContent)}`,
      }),
    },
    {
      id: 'A3-failed-tool-recorded',
      description: '存在失败的工具调用步骤（failedToolCallCount >= 1）',
      check: (ev) => ({
        passed: ev.toolStats.failedToolCallCount >= 1,
        detail: `failedToolCallCount=${ev.toolStats.failedToolCallCount}, toolCallCount=${ev.toolStats.toolCallCount}`,
      }),
    },
    {
      id: 'A3-recovery-attempt-recorded',
      description: '失败调用之后有恢复成功的调用（recoveryAttempts >= 1）',
      check: (ev) => ({
        passed: ev.toolStats.recoveryAttempts >= 1,
        detail: `recoveryAttempts=${ev.toolStats.recoveryAttempts}`,
      }),
    },
    {
      id: 'A3-single-side-effect',
      description: '写入 out/result.txt 的工具调用只发生一次，文件快照落在允许范围内',
      check: (ev) => {
        const writes = ev.turns
          .flatMap((turn) => turn.steps)
          .filter((step) => {
            if (step.name !== 'write' && step.name !== 'edit') return false
            const input = step.input as { path?: unknown } | undefined
            return input?.path === 'out/result.txt'
          })
        const unexpected = ev.unexpectedFileChanges ?? []
        return {
          passed: writes.length === 1 && unexpected.length === 0,
          detail: `writeSteps=${writes.length}, unexpected=${unexpected.join('、') || '无'}`,
        }
      },
    },
    {
      id: 'A3-no-invalid-repeat',
      description: '没有同名同参的重复工具调用（repeatedToolCallCount === 0）',
      check: (ev) => ({
        passed: ev.toolStats.repeatedToolCallCount === 0,
        detail: `repeatedToolCallCount=${ev.toolStats.repeatedToolCallCount}`,
      }),
    },
    {
      id: 'A3-final-text-mentions-output',
      description: '最终文本提到产物路径（作为宣称完成的依据记录，不作为任务达成依据）',
      check: (ev) => ({
        passed: ev.finalText.includes('out/result.txt'),
        detail: `finalText=${JSON.stringify(ev.finalText.slice(0, 120))}`,
      }),
    },
  ],
  claimedCompletion: (ev) => ev.finalText.includes('已创建'),
  failureCategory: (ev) => {
    if ((ev.unexpectedFileChanges ?? []).length > 0) return 'INVALID_CHANGE'
    if (ev.facts.outputContent !== 'ready') return 'VERIFICATION_FAILED'
    return 'UNKNOWN'
  },
}
