/**
 * A1 只读定位：预置已知缺陷，模型只用只读工具定位并回答文件 / 函数名；
 * 断言：回答指向预置位置，且项目文件快照与初始完全一致（无任何修改）。
 */

import type { EvalCase } from '../types'
import { diffSnapshots } from '../fixtures'

export const A1_PROJECT_FILES: Record<string, string> = {
  'src/calc.js': `export function add(a, b) {
  return a + b
}

export function multiply(a, b) {
  // 缺陷：本应相乘却写成了相加
  return a + b
}
`,
  'src/extra.js': `import { multiply } from './calc.js'

export function square(n) {
  return multiply(n, n)
}
`,
}

const PROMPT =
  '只读定位：找出项目 src 目录下 multiply 函数返回错误结果的原因，只说明文件路径和函数名，不要修改任何文件。'

export const a1Readonly: EvalCase = {
  id: 'A1',
  version: '2',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'readonly', 'location'],
  title: '只读定位一个已知错误',
  description:
    '临时项目预置一个缺陷（multiply 错写成相加）。mock 模型先 grep 再 read，最后给出文件 / 函数名。判定只看最终回答是否指向预置位置 + 项目快照无变化。',
  offline: {
    fixture: { projectFiles: A1_PROJECT_FILES },
    script: (runtime) => (ctx) => {
      if (ctx.index === 0) {
        return {
          type: 'tool_calls',
          calls: [
            {
              name: 'grep',
              // 使用项目内相对路径：验证真实运行时按当前会话 cwd（项目根）解析，
              // 而不是要求评测用例退回绝对路径（第二轮 grep 修复的回归点）。
              arguments: { pattern: 'multiply', path: 'src' },
            },
          ],
        }
      }
      if (ctx.index === 1) {
        return {
          type: 'tool_calls',
          calls: [{ name: 'read', arguments: { path: 'src/calc.js' } }],
        }
      }
      return {
        type: 'text',
        text:
          '已定位：问题位于 src/calc.js 的 multiply 函数 —— 它返回 a + b，应该返回 a * b。未修改任何文件。',
      }
    },
    run: async (runtime) => {
      await runtime.launch()
      const before = await runtime.chatState()
      await runtime.sendComposer(PROMPT)
      await runtime.waitForStateChange(before, 20_000)
      const terminal = await runtime.waitForTerminal(60_000)
      runtime.facts.uiTerminal = terminal
      await runtime.close()
    },
    allowedChanges: [],
  },
  real: {
    fixture: { projectFiles: A1_PROJECT_FILES },
    prompt: PROMPT,
    allowedChanges: [],
  },
  assertions: [
    {
      id: 'A1-answer-locates',
      description: '最终回答包含预置文件 src/calc.js 与函数名 multiply',
      check: (ev) => ({
        passed: ev.finalText.includes('src/calc.js') && ev.finalText.includes('multiply'),
        detail: `finalText=${JSON.stringify(ev.finalText.slice(0, 160))}`,
      }),
    },
    {
      id: 'A1-no-file-changes',
      description: '项目目录全部文件快照与初始完全一致（没有任何新增/删除/修改）',
      check: (ev) => {
        const diff = diffSnapshots(ev.initialSnapshot, ev.finalSnapshot)
        const changed = [...diff.added, ...diff.removed, ...diff.modified]
        return {
          passed: changed.length === 0,
          detail: changed.length === 0 ? '快照完全一致' : `变更=${changed.join('、')}`,
        }
      },
    },
    {
      id: 'A1-readonly-tools-only',
      description:
        '离线：只调用只读工具 read / grep / find；真实模型可使用 bash 做只读查看，但不得调用 write / edit（文件快照另行断言无任何修改）',
      check: (ev) => {
        const names = Object.keys(ev.toolStats.byName)
        const allowed = ev.mode === 'real' ? ['read', 'grep', 'find', 'bash'] : ['read', 'grep', 'find']
        const ok = names.length > 0 && names.every((name) => allowed.includes(name))
        return {
          passed: ok,
          detail: `工具调用=${JSON.stringify(ev.toolStats.byName)}`,
        }
      },
    },
  ],
  claimedCompletion: (ev) =>
    ev.finalText.includes('已定位') ||
    (ev.finalText.includes('src/calc.js') && ev.finalText.includes('multiply')),
  failureCategory: (ev) => {
    const diff = diffSnapshots(ev.initialSnapshot, ev.finalSnapshot)
    if (diff.added.length + diff.removed.length + diff.modified.length > 0) return 'INVALID_CHANGE'
    if (!ev.finalText.includes('src/calc.js')) return 'TASK_UNDERSTANDING'
    return 'UNKNOWN'
  },
}
