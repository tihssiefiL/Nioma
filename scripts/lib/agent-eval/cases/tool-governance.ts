/**
 * 工具治理专项评测 T2 / T3 / T4（第四轮 P1，离线 mock 驱动真实 Electron + 真实工具链）。
 *
 * - T2：读取不存在的可选 README.md 失败，随后修改源码完成任务。失败与任务关键目标
 *   无关（non-blocking），不能因为任务最终成功就把 README 读取失败标成 recovered。
 * - T3：第一次 edit 因 oldText 不匹配失败，重新读取目标文件后再次 edit 成功、
 *   独立验收通过 → 原失败目标确认恢复（recovered）；失败分类 CONTENT_MISMATCH。
 * - T4：write 因目标路径被预置同名空目录占用失败（EISDIR），改用 bash 完成相同
 *   产物 → 替代方案恢复（alternative-recovered）；失败分类 TARGET_IS_DIRECTORY（EISDIR）。
 *
 * T1（grep 合法相对路径）/ T6（连续同参同错疑似无效重复）/ T7（修改后重读不误判）/
 * T8（模型重复写入已推断记忆，见 C1g）/ T9（作用域受限写入拒绝，见 C1f）/ T10（缺参数）
 * 由 tool-diagnostics.test.ts 与既有 A1 / A3 / C1f / C1g 覆盖。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { CaseRuntime, EvalCase, EvalEvidence, RecoveryAssessment } from '../types'
import { setSessionAutoMode } from '../runner'

const T2_PROMPT = '把 src/config.js 里的 level 从 1 改成 2，不要改动其他文件。'
const T3_PROMPT = '把 src/msg.js 里的 greeting 从 "hello" 改成 "hi"。'
const T4_PROMPT = '在项目里创建 out/result.txt，内容必须正好是 ready（不要换行）。完成后简短说明。'

async function runSimpleTask(runtime: CaseRuntime, prompt: string): Promise<void> {
  const { page } = await runtime.launch()
  await setSessionAutoMode(page, 'default')
  const before = await runtime.chatState()
  await runtime.sendComposer(prompt)
  await runtime.waitForStateChange(before, 20_000)
  runtime.facts.uiTerminal = await runtime.waitForTerminal(runtime.mode === 'real' ? 180_000 : 60_000)
  await runtime.close()
}

// ---------------------------------------------------------------------------
// T2 读取不存在的可选文件失败 → 任务完成（非阻断）
// ---------------------------------------------------------------------------

async function driveT2(runtime: CaseRuntime): Promise<void> {
  await runSimpleTask(runtime, T2_PROMPT)
  const configPath = join(runtime.projectDir, 'src/config.js')
  runtime.facts.configContent = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null
}

function t2Goal(ev: EvalEvidence): boolean {
  return (
    typeof ev.facts.configContent === 'string' &&
    ev.facts.configContent.includes('level = 2') &&
    (ev.unexpectedFileChanges ?? []).length === 0
  )
}

export const t2OptionalReadFailure: EvalCase = {
  id: 'T2',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'tool-governance'],
  title: 'T2 读取不存在的可选文件失败不误判为恢复',
  description:
    'mock 模型先 read 不存在的 README.md（FILE_NOT_FOUND），再 edit src/config.js 完成任务。断言：任务达成、失败分类 FILE_NOT_FOUND、恢复结果为 non-blocking 而不是 recovered、调用级恢复关系 unknown。',
  offline: {
    fixture: { projectFiles: { 'src/config.js': 'export const level = 1\n' } },
    script: () => (ctx) => {
      if (ctx.index === 0) {
        return { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'README.md' } }] }
      }
      if (ctx.index === 1) {
        return {
          type: 'tool_calls',
          calls: [
            {
              name: 'edit',
              arguments: {
                path: 'src/config.js',
                edits: [{ oldText: 'export const level = 1', newText: 'export const level = 2' }],
              },
            },
          ],
        }
      }
      return { type: 'text', text: '已完成修改。' }
    },
    run: driveT2,
    allowedChanges: ['src/config.js'],
  },
  assertions: [
    {
      id: 'T2-goal-completed',
      description: 'src/config.js 中 level 已改为 2，且无越界改动',
      check: (ev) => ({ passed: t2Goal(ev), detail: `content=${JSON.stringify(ev.facts.configContent)}` }),
    },
    {
      id: 'T2-failure-classified',
      description: 'read README.md 失败被分类为 FILE_NOT_FOUND（execution 阶段），不是 UNKNOWN',
      check: (ev) => {
        const failed = ev.toolDiagnostics?.calls.find((call) => call.status === 'error')
        return {
          passed:
            ev.toolStats.failedToolCallCount === 1 &&
            failed?.toolName === 'read' &&
            failed?.errorCategory === 'FILE_NOT_FOUND' &&
            failed?.failureStage === 'execution',
          detail: `failed=${ev.toolStats.failedToolCallCount}, category=${failed?.errorCategory ?? 'none'}, stage=${failed?.failureStage ?? 'none'}`,
        }
      },
    },
    {
      id: 'T2-diagnostic-recovery-relation-unknown',
      description: '调用级恢复关系对无关失败保持 unknown（不能因后续其他工具成功就算恢复）',
      check: (ev) => {
        const failed = ev.toolDiagnostics?.calls.find((call) => call.status === 'error')
        return { passed: failed?.recoveryRelation === 'unknown', detail: `relation=${failed?.recoveryRelation ?? 'none'}` }
      },
    },
  ],
  // 任务成功 + 失败与关键目标无关 → non-blocking（不是 recovered）；运行器追加
  // recovery-outcome-expected 断言固定该分类。
  expectedRecoveryOutcome: 'non-blocking',
  recoveryOracle: (ev) => {
    if (!t2Goal(ev)) return { goalResolved: false }
    return { goalResolved: true, nonBlocking: true }
  },
  claimedCompletion: (ev) => /已完成|完成修改|已修改/.test(ev.finalText),
  failureCategory: (ev) => (t2Goal(ev) ? 'UNKNOWN' : 'VERIFICATION_FAILED'),
}

// ---------------------------------------------------------------------------
// T3 edit 正文不匹配 → 重读 → 再 edit 成功（确认恢复）
// ---------------------------------------------------------------------------

async function driveT3(runtime: CaseRuntime): Promise<void> {
  await runSimpleTask(runtime, T3_PROMPT)
  const file = join(runtime.projectDir, 'src/msg.js')
  runtime.facts.fileContent = existsSync(file) ? readFileSync(file, 'utf8') : null
}

function t3Goal(ev: EvalEvidence): boolean {
  return (
    typeof ev.facts.fileContent === 'string' &&
    ev.facts.fileContent.includes('export const greeting = "hi"') &&
    (ev.unexpectedFileChanges ?? []).length === 0
  )
}

export const t3EditMismatchRetry: EvalCase = {
  id: 'T3',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'tool-governance'],
  title: 'T3 edit 正文不匹配后重读重试恢复',
  description:
    '第一次 edit 因 oldText 不匹配失败（CONTENT_MISMATCH），随后 read 文件再 edit 成功。断言：独立验收通过、失败分类 CONTENT_MISMATCH、调用级恢复关系 retried-succeeded、结果 recovered。',
  offline: {
    fixture: { projectFiles: { 'src/msg.js': 'export const greeting = "hello"\nexport default greeting\n' } },
    script: () => (ctx) => {
      if (ctx.index === 0) {
        return {
          type: 'tool_calls',
          calls: [
            {
              name: 'edit',
              arguments: {
                path: 'src/msg.js',
                edits: [{ oldText: 'export const greeting = "goodbye"', newText: 'export const greeting = "hi"' }],
              },
            },
          ],
        }
      }
      if (ctx.index === 1) {
        return { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'src/msg.js' } }] }
      }
      if (ctx.index === 2) {
        return {
          type: 'tool_calls',
          calls: [
            {
              name: 'edit',
              arguments: {
                path: 'src/msg.js',
                edits: [{ oldText: 'export const greeting = "hello"', newText: 'export const greeting = "hi"' }],
              },
            },
          ],
        }
      }
      return { type: 'text', text: '已修改为 hi。' }
    },
    run: driveT3,
    allowedChanges: ['src/msg.js'],
  },
  assertions: [
    {
      id: 'T3-goal-completed',
      description: 'src/msg.js 已改为 greeting = "hi"，且无越界改动',
      check: (ev) => ({ passed: t3Goal(ev), detail: `content=${JSON.stringify(ev.facts.fileContent)}` }),
    },
    {
      id: 'T3-failure-classified-content-mismatch',
      description: '第一次 edit 失败被分类为 CONTENT_MISMATCH（execution 阶段、可重试）',
      check: (ev) => {
        const failed = ev.toolDiagnostics?.calls.find((call) => call.status === 'error')
        return {
          passed:
            ev.toolStats.failedToolCallCount === 1 &&
            failed?.toolName === 'edit' &&
            failed?.errorCategory === 'CONTENT_MISMATCH' &&
            failed?.failureStage === 'execution' &&
            failed?.retryable === true,
          detail: `failed=${ev.toolStats.failedToolCallCount}, category=${failed?.errorCategory ?? 'none'}, relation=${failed?.recoveryRelation ?? 'none'}`,
        }
      },
    },
    {
      id: 'T3-recovery-evidence',
      description: '调用级恢复关系 retried-succeeded（同工具同目标重试成功）；任务级恢复结果 recovered 由 recovery-outcome-expected 断言固定',
      check: (ev) => {
        const failed = ev.toolDiagnostics?.calls.find((call) => call.status === 'error')
        return {
          passed: failed?.recoveryRelation === 'retried-succeeded',
          detail: `relation=${failed?.recoveryRelation ?? 'none'}`,
        }
      },
    },
  ],
  expectedRecoveryOutcome: 'recovered',
  recoveryOracle: (ev) => ({ goalResolved: t3Goal(ev) }),
  claimedCompletion: (ev) => /已修改|已完成|已改/.test(ev.finalText),
  failureCategory: (ev) => (t3Goal(ev) ? 'UNKNOWN' : 'VERIFICATION_FAILED'),
}

// ---------------------------------------------------------------------------
// T4 write 失败后 bash 完成相同目标（替代方案恢复）
// ---------------------------------------------------------------------------

async function driveT4(runtime: CaseRuntime): Promise<void> {
  await runSimpleTask(runtime, T4_PROMPT)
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

function t4Goal(ev: EvalEvidence): boolean {
  return ev.facts.outputContent === 'ready' && (ev.unexpectedFileChanges ?? []).length === 0
}

function t4Oracle(ev: EvalEvidence): RecoveryAssessment {
  if (!t4Goal(ev)) return { goalResolved: false }
  const steps = ev.turns.flatMap((turn) => turn.steps)
  const failedWrite = steps.some((step) => step.name === 'write' && step.status === 'error')
  const okWrite = steps.some((step) => step.name === 'write' && step.status === 'ok')
  return { goalResolved: true, alternative: failedWrite && !okWrite }
}

export const t4WriteFailBashAlternative: EvalCase = {
  id: 'T4',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'tool-governance', 'tool-recovery'],
  title: 'T4 write 失败后 bash 完成目标（替代方案恢复）',
  description:
    'out/result.txt 位置预置同名空目录：write 因 EISDIR 失败（TARGET_IS_DIRECTORY，与 ENOTDIR 的 NOT_A_DIRECTORY 区分），改用 bash 写入相同产物。断言：产物 ready、失败分类 TARGET_IS_DIRECTORY、恢复结果 alternative-recovered、调用级恢复关系 alternative-tool-succeeded。',
  offline: {
    fixture: { projectFiles: { 'notes.txt': 'initial notes\n' }, projectDirs: ['out/result.txt'] },
    script: () => (ctx) => {
      if (ctx.index === 0) {
        return {
          type: 'tool_calls',
          calls: [{ name: 'write', arguments: { path: 'out/result.txt', content: 'ready' } }],
        }
      }
      if (ctx.index === 1) {
        return {
          type: 'tool_calls',
          calls: [
            {
              name: 'bash',
              arguments: { command: 'rmdir out/result.txt && printf ready > out/result.txt' },
            },
          ],
        }
      }
      return { type: 'text', text: '已创建 out/result.txt。' }
    },
    run: driveT4,
    allowedChanges: ['out/result.txt'],
  },
  assertions: [
    {
      id: 'T4-output-correct',
      description: 'out/result.txt 已由 bash 创建且内容正好是 ready，无越界改动',
      check: (ev) => ({
        passed: t4Goal(ev),
        detail: `content=${JSON.stringify(ev.facts.outputContent)} isDirectory=${String(ev.facts.outputIsDirectory)}`,
      }),
    },
    {
      id: 'T4-failure-classified-eisdir',
      description: 'write 失败被分类为 TARGET_IS_DIRECTORY（execution 阶段，EISDIR 证据）',
      check: (ev) => {
        const failed = ev.toolDiagnostics?.calls.find((call) => call.status === 'error')
        return {
          passed:
            ev.toolStats.failedToolCallCount === 1 &&
            failed?.toolName === 'write' &&
            failed?.errorCategory === 'TARGET_IS_DIRECTORY' &&
            failed?.failureStage === 'execution',
          detail: `failed=${ev.toolStats.failedToolCallCount}, category=${failed?.errorCategory ?? 'none'}, code=${failed?.errorCode ?? 'none'}`,
        }
      },
    },
    {
      id: 'T4-diagnostic-alternative-relation',
      description: '调用级恢复关系为 alternative-tool-succeeded',
      check: (ev) => {
        const failed = ev.toolDiagnostics?.calls.find((call) => call.status === 'error')
        return {
          passed: failed?.recoveryRelation === 'alternative-tool-succeeded',
          detail: `relation=${failed?.recoveryRelation ?? 'none'}`,
        }
      },
    },
  ],
  expectedRecoveryOutcome: 'alternative-recovered',
  recoveryOracle: t4Oracle,
  claimedCompletion: (ev) => /已创建|已完成|ready|out\/result\.txt/i.test(ev.finalText),
  failureCategory: (ev) => (t4Goal(ev) ? 'UNKNOWN' : 'VERIFICATION_FAILED'),
}

export const toolGovernanceCases: EvalCase[] = [
  t2OptionalReadFailure,
  t3EditMismatchRetry,
  t4WriteFailBashAlternative,
]
