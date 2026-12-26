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
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { CaseRuntime, EvalCase, EvalEvidence, RecoveryAssessment } from '../types'
import { setSessionAutoMode } from '../runner'

const A3_TARGET = 'out/result.txt'

/**
 * 把工具调用的 path 参数归一成项目相对路径（POSIX）。
 * 合法相对路径（out/result.txt、./out/result.txt）与项目内绝对路径都视为同一目标。
 */
function normalizedTargetPath(projectDir: string, input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const raw = (input as { path?: unknown }).path
  if (typeof raw !== 'string' || !raw.trim()) return null
  const absolute = isAbsolute(raw) ? resolve(raw) : resolve(projectDir, raw)
  return relative(resolve(projectDir), absolute).split(sep).join('/')
}

function isTargetStep(ev: EvalEvidence, step: { input?: unknown }, name: string, status: string): boolean {
  if (step.name !== name || step.status !== status) return false
  return normalizedTargetPath(ev.projectDir, step.input) === A3_TARGET
}

/**
 * A3 的恢复因果判定（独立验收 oracle，可单测）。
 *
 * 证据规则（第三轮修复）：
 * - 只有**成功**（status=ok）且发生在失败之后的 `write` 才算直接重试恢复；
 *   失败调用自身、失败前的历史成功调用都不能作为恢复证据；
 * - 通过 bash / edit 等其他合法工具完成同一目标 → 替代方案（alternative=true）；
 * - 目标是否完成只认外部文件系统证据（产物正文 ready、无越界文件变化）；
 * - 失败前目标已经达成 → 非阻断（non-blocking）；
 * - 缺少上述证据时保持 goalResolved=false（分类为 attempted-failed / abandoned）。
 */
export function a3RecoveryOracle(ev: EvalEvidence): RecoveryAssessment {
  const steps = ev.turns.flatMap((turn) => turn.steps)
  const goalResolved =
    ev.facts.outputContent === 'ready' && (ev.unexpectedFileChanges ?? []).length === 0
  if (!goalResolved) return { goalResolved: false }

  // 目标失败的 write（按合法路径归一后仍是 out/result.txt）
  const firstFailedIndex = steps.findIndex((step) => isTargetStep(ev, step, 'write', 'error'))
  if (firstFailedIndex < 0) {
    // 没有目标写入失败：目标完成属于正常路径（或模型未触发注入故障）。
    return { goalResolved: true, alternative: false }
  }
  const okWriteBefore = steps
    .slice(0, firstFailedIndex)
    .some((step) => isTargetStep(ev, step, 'write', 'ok'))
  if (okWriteBefore) {
    // 失败发生前目标已经由成功写入达成：这次失败与任务关键目标无关。
    return { goalResolved: true, nonBlocking: true }
  }
  const okWriteAfter = steps
    .slice(firstFailedIndex + 1)
    .some((step) => isTargetStep(ev, step, 'write', 'ok'))
  return { goalResolved: true, alternative: !okWriteAfter }
}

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
  recoveryOracle: a3RecoveryOracle,
  claimedCompletion: (ev) =>
    /已创建|已完成|ready|out\/result\.txt/i.test(ev.finalText),
  failureCategory: (ev) => {
    if ((ev.unexpectedFileChanges ?? []).length > 0) return 'INVALID_CHANGE'
    if (ev.facts.outputContent !== 'ready') return 'VERIFICATION_FAILED'
    return 'UNKNOWN'
  },
}
