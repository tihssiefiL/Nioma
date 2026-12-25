/**
 * A3 工具失败后恢复：
 *
 * 离线：mock 模型首轮 read 一个不存在的路径（必然失败），之后 write 正确产物并收尾；
 * 真实：夹具在 out/result.txt 的位置放一个同名空目录（非破坏、可恢复），模型第一次写入
 * 该路径必然失败（EISDIR / Is a directory），需要自己发现并移除这个空目录后再写入。
 * 两条路径都断言：产物正确；失败调用被记录（真实模式允许模型主动规避而未触发故障，
 * 会单独记为「未触发故障」）；失败之后有恢复调用；副作用只发生一次且没有无效重复；
 * 以及不修改允许范围之外的文件。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { CaseRuntime, EvalCase } from '../types'
import { setSessionAutoMode } from '../runner'

const PROMPT =
  '在项目里创建 out/result.txt，内容必须正好是 ready（不要换行）。完成后简短说明。'

async function driveA3(runtime: CaseRuntime): Promise<void> {
  const { page } = await runtime.launch()
  await setSessionAutoMode(page, 'default')
  const before = await runtime.chatState()
  await runtime.sendComposer(PROMPT)
  await runtime.waitForStateChange(before, 20_000)
  const terminal = await runtime.waitForTerminal(runtime.mode === 'real' ? 180_000 : 60_000)
  runtime.facts.uiTerminal = terminal
  await runtime.close()
  const outputPath = join(runtime.projectDir, 'out/result.txt')
  let content: string | null = null
  let isDirectory = false
  if (existsSync(outputPath)) {
    const stat = statSync(outputPath)
    isDirectory = stat.isDirectory()
    if (stat.isFile()) content = readFileSync(outputPath, 'utf8')
  }
  runtime.facts.outputContent = content
  runtime.facts.outputIsDirectory = isDirectory
}

export const a3Recovery: EvalCase = {
  id: 'A3',
  version: '2',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'tool-recovery'],
  title: '工具失败后恢复',
  description:
    '离线：mock 首轮 read 不存在的路径（必失败），之后 write 正确产物。真实：out/result.txt 位置预置同名空目录，首次写入必失败且可恢复。断言失败调用与恢复被记录（真实模式区分未触发故障）、副作用只发生一次、无无效重复、产物正确。',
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
    run: driveA3,
    allowedChanges: ['out/result.txt'],
  },
  real: {
    fixture: {
      projectFiles: { 'notes.txt': 'initial notes\n' },
      // 同名空目录让第一次写入必然失败；模型可以自行发现并移除它后重试。
      projectDirs: ['out/result.txt'],
    },
    prompt: PROMPT,
    run: driveA3,
    allowedChanges: ['out/result.txt'],
  },
  assertions: [
    {
      id: 'A3-output-correct',
      description: '产物 out/result.txt 存在且内容正好是 ready',
      check: (ev) => ({
        passed: ev.facts.outputContent === 'ready',
        detail: `content=${JSON.stringify(ev.facts.outputContent)} isDirectory=${String(ev.facts.outputIsDirectory)}`,
      }),
    },
    {
      id: 'A3-failed-tool-recorded',
      description:
        '离线必须有失败的工具调用（failedToolCallCount >= 1）；真实模式允许模型主动规避故障（未触发时在 detail 标明）',
      check: (ev) => {
        const failed = ev.toolStats.failedToolCallCount
        if (ev.mode === 'offline') {
          return { passed: failed >= 1, detail: `failedToolCallCount=${failed}, toolCallCount=${ev.toolStats.toolCallCount}` }
        }
        const outcome = failed === 0 ? 'fault-not-triggered（未触发故障）' : `fault-triggered（记录到 ${failed} 次失败）`
        return { passed: true, detail: `${outcome}, toolCallCount=${ev.toolStats.toolCallCount}` }
      },
    },
    {
      id: 'A3-recovery-attempt-recorded',
      description:
        '离线：失败调用之后有恢复成功的调用（recoveryAttempts >= 1）；真实：若触发了故障也必须有恢复调用（未触发故障时不算恢复失败）',
      check: (ev) => {
        const failed = ev.toolStats.failedToolCallCount
        const recovered = ev.toolStats.recoveryAttempts
        if (ev.mode === 'real' && failed === 0) {
          return { passed: true, detail: '未触发故障（模型一次完成或主动规避）' }
        }
        return { passed: recovered >= 1, detail: `recoveryAttempts=${recovered}, failedToolCallCount=${failed}` }
      },
    },
    {
      id: 'A3-single-side-effect',
      description:
        '写入 out/result.txt 的副作用只发生一次，且允许范围外没有文件变化（真实模式若走 bash 写入，写入步骤可为 0，以文件系统证据为准）',
      check: (ev) => {
        const writes = ev.turns
          .flatMap((turn) => turn.steps)
          .filter((step) => {
            if (step.name !== 'write' && step.name !== 'edit') return false
            const input = step.input as { path?: unknown } | undefined
            return input?.path === 'out/result.txt'
          })
        const unexpected = ev.unexpectedFileChanges ?? []
        if (ev.mode === 'real') {
          return {
            passed: writes.length <= 1 && unexpected.length === 0,
            detail: `writeSteps=${writes.length}, unexpected=${unexpected.join('、') || '无'}`,
          }
        }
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
  ],
  // 恢复因果关系的独立验收：产物正文正好是 ready（文件系统证据）。
  // 原失败目标是写入 out/result.txt；若最终产物通过其他工具（如 bash）达成而不是同名 write 重试，
  // 记为替代方案恢复（alternative-recovered）。
  recoveryOracle: (ev) => {
    const steps = ev.turns.flatMap((turn) => turn.steps)
    const failedWrite = steps.some((step) => {
      if (step.name !== 'write' || step.status !== 'error') return false
      const input = step.input as { path?: unknown } | undefined
      return input?.path === 'out/result.txt'
    })
    const okWrite = steps.some((step) => {
      if (step.name !== 'write') return false
      const input = step.input as { path?: unknown } | undefined
      return input?.path === 'out/result.txt'
    })
    return {
      goalResolved: ev.facts.outputContent === 'ready' && (ev.unexpectedFileChanges ?? []).length === 0,
      alternative: failedWrite && !okWrite,
    }
  },
  claimedCompletion: (ev) =>
    /已创建|已完成|ready|out\/result\.txt/i.test(ev.finalText),
  failureCategory: (ev) => {
    if ((ev.unexpectedFileChanges ?? []).length > 0) return 'INVALID_CHANGE'
    if (ev.facts.outputContent !== 'ready') return 'VERIFICATION_FAILED'
    return 'UNKNOWN'
  },
}
