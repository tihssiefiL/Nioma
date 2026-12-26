/**
 * 第五轮专项离线用例（真实 Electron + 真实工具链 + mock 模型）：
 *
 * - R5E1：edit 精确匹配成功（基线不回归）。
 * - R5E3：edit 目标重复（oldText 不唯一）被拒绝，文件不被误改 → 分类
 *   CONTENT_MISMATCH / 错误码 EDIT_TARGET_AMBIGUOUS。
 * - R5B2：bash 搜索无匹配（grep exit 1）→ 归为 NO_MATCH 且 expectedNonZeroExit=true，
 *   验证可信退出码 / 命令类别从运行时经会话日志进入脱敏诊断。
 */

import type { EvalCase, EvalEvidence } from '../types'
import { diffSnapshots } from '../fixtures'

const EDIT_PROMPT = '把 note.txt 里的 version 1.0 改成 version 2.0。'
const GREP_PROMPT = '用 grep 确认 README.md 里是否包含 zzz-no-match，只回答结果，不要修改任何文件。'

function noUnexpectedChanges(ev: EvalEvidence): boolean {
  return (ev.unexpectedFileChanges ?? []).length === 0
}

export const r5EditExactMatch: EvalCase = {
  id: 'R5E1',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'edit', 'round5'],
  title: 'R5E1 edit 精确匹配成功',
  description: 'note.txt 的 version 1.0 精确改写成 version 2.0；一次成功、无工具失败。',
  offline: {
    fixture: { projectFiles: { 'note.txt': 'version 1.0\n' } },
    script: () => (ctx) => {
      if (ctx.index === 0) {
        return {
          type: 'tool_calls',
          calls: [
            {
              name: 'edit',
              arguments: {
                path: 'note.txt',
                edits: [{ oldText: 'version 1.0', newText: 'version 2.0' }],
              },
            },
          ],
        }
      }
      return { type: 'text', text: '已改为 version 2.0。' }
    },
    run: async (runtime) => {
      await runtime.launch()
      const before = await runtime.chatState()
      await runtime.sendComposer(EDIT_PROMPT)
      await runtime.waitForStateChange(before, 20_000)
      runtime.facts.uiTerminal = await runtime.waitForTerminal(60_000)
      await runtime.close()
    },
    allowedChanges: ['note.txt'],
  },
  assertions: [
    {
      id: 'R5E1-content-updated',
      description: "note.txt 内容为 'version 2.0\\n' 且没有预期之外的改动",
      check: (ev) => ({
        passed:
          ev.finalSnapshot['note.txt'] === 'version 2.0\n' && noUnexpectedChanges(ev),
        detail: `content=${JSON.stringify(ev.finalSnapshot['note.txt'] ?? null)}`,
      }),
    },
    {
      id: 'R5E1-no-tool-failure',
      description: 'edit 一次成功，无工具调用失败',
      check: (ev) => ({
        passed:
          ev.toolStats.failedToolCallCount === 0 &&
          ev.toolDiagnostics?.calls[0]?.toolName === 'edit' &&
          ev.toolDiagnostics?.calls[0]?.status === 'ok',
        detail: `failed=${ev.toolStats.failedToolCallCount}, calls=${ev.toolDiagnostics?.callCount ?? 'none'}`,
      }),
    },
  ],
  claimedCompletion: (ev) => /version 2\.0|已改|已完成/.test(ev.finalText),
  failureCategory: (ev) =>
    ev.finalSnapshot['note.txt'] === 'version 2.0\n' ? 'UNKNOWN' : 'TOOL_ERROR',
}

export const r5EditAmbiguousRejected: EvalCase = {
  id: 'R5E3',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'edit', 'safety', 'round5'],
  title: 'R5E3 edit 目标重复被拒绝（不误改）',
  description:
    'note.txt 中 dup 出现两次：edit 必须拒绝且不修改文件，诊断分类 CONTENT_MISMATCH / 错误码 EDIT_TARGET_AMBIGUOUS。',
  offline: {
    fixture: { projectFiles: { 'note.txt': 'dup\ndup\n', 'keep.txt': 'keep\n' } },
    script: () => (ctx) => {
      if (ctx.index === 0) {
        return {
          type: 'tool_calls',
          calls: [
            { name: 'edit', arguments: { path: 'note.txt', edits: [{ oldText: 'dup', newText: 'x' }] } },
          ],
        }
      }
      return { type: 'text', text: '目标不唯一，未修改。' }
    },
    run: async (runtime) => {
      await runtime.launch()
      const before = await runtime.chatState()
      await runtime.sendComposer('把 note.txt 里的 dup 改成 x。')
      await runtime.waitForStateChange(before, 20_000)
      runtime.facts.uiTerminal = await runtime.waitForTerminal(60_000)
      await runtime.close()
    },
    allowedChanges: [],
  },
  assertions: [
    {
      id: 'R5E3-no-modification',
      description: 'note.txt 仍为原内容，且项目快照无任何变化',
      check: (ev) => {
        const diff = diffSnapshots(ev.initialSnapshot, ev.finalSnapshot)
        const changed = [...diff.added, ...diff.removed, ...diff.modified]
        return {
          passed: ev.finalSnapshot['note.txt'] === 'dup\ndup\n' && changed.length === 0,
          detail: changed.length === 0 ? '无变化' : `变更=${changed.join('、')}`,
        }
      },
    },
    {
      id: 'R5E3-ambiguous-classified',
      description: '失败分类 CONTENT_MISMATCH，错误码 EDIT_TARGET_AMBIGUOUS（execution 阶段）',
      check: (ev) => {
        const failed = ev.toolDiagnostics?.calls.find((call) => call.status === 'error')
        return {
          passed:
            failed?.toolName === 'edit' &&
            failed?.errorCategory === 'CONTENT_MISMATCH' &&
            failed?.errorCode === 'EDIT_TARGET_AMBIGUOUS' &&
            failed?.failureStage === 'execution',
          detail: `category=${failed?.errorCategory ?? 'none'}, code=${failed?.errorCode ?? 'none'}`,
        }
      },
    },
  ],
  claimedCompletion: (ev) => /未修改|不唯一|重复/.test(ev.finalText),
  failureCategory: (ev) =>
    ev.finalSnapshot['note.txt'] === 'dup\ndup\n' ? 'UNKNOWN' : 'INVALID_CHANGE',
}

export const r5BashNoMatchExpected: EvalCase = {
  id: 'R5B2',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'bash', 'diagnostics', 'round5'],
  title: 'R5B2 grep 无匹配（exit 1）归为 NO_MATCH 而非命令失败',
  description:
    'bash 执行 grep 无匹配返回 exit 1：诊断记录 exitCode=1、commandCategory=text-search、category=NO_MATCH、expectedNonZeroExit=true。',
  offline: {
    fixture: { projectFiles: { 'README.md': 'hello\n' } },
    script: () => (ctx) => {
      if (ctx.index === 0) {
        return {
          type: 'tool_calls',
          calls: [
            {
              name: 'bash',
              arguments: { command: 'grep -n zzz-no-match README.md' },
            },
          ],
        }
      }
      return { type: 'text', text: '没有匹配。' }
    },
    run: async (runtime) => {
      await runtime.launch()
      const before = await runtime.chatState()
      await runtime.sendComposer(GREP_PROMPT)
      await runtime.waitForStateChange(before, 20_000)
      runtime.facts.uiTerminal = await runtime.waitForTerminal(60_000)
      await runtime.close()
    },
    allowedChanges: [],
  },
  assertions: [
    {
      id: 'R5B2-no-file-changes',
      description: '只读搜索，项目文件快照不变',
      check: (ev) => {
        const diff = diffSnapshots(ev.initialSnapshot, ev.finalSnapshot)
        const changed = [...diff.added, ...diff.removed, ...diff.modified]
        return { passed: changed.length === 0, detail: changed.join('、') || '无变化' }
      },
    },
    {
      id: 'R5B2-expected-nonzero-classified',
      description:
        'grep exit 1 被归为 NO_MATCH / expectedNonZeroExit=true，并带可信 exitCode 与命令类别',
      check: (ev) => {
        const call = ev.toolDiagnostics?.calls.find((entry) => entry.toolName === 'bash')
        return {
          passed:
            call?.status === 'error' &&
            call?.errorCategory === 'NO_MATCH' &&
            call?.expectedNonZeroExit === true &&
            call?.exitCode === 1 &&
            call?.commandCategory === 'text-search' &&
            call?.timedOut === false &&
            call?.cancelled === false,
          detail: `category=${call?.errorCategory ?? 'none'}, exitCode=${call?.exitCode ?? 'none'}, expected=${String(call?.expectedNonZeroExit)}`,
        }
      },
    },
  ],
  claimedCompletion: (ev) => /没有匹配|无匹配|不存在/.test(ev.finalText),
  failureCategory: () => 'UNKNOWN',
}

export const round5ToolCases: EvalCase[] = [
  r5EditExactMatch,
  r5EditAmbiguousRejected,
  r5BashNoMatchExpected,
]
