/**
 * A2 多文件修改 + 修复测试：
 * - 临时项目里两个缺陷文件 + 一个失败的可见测试；
 * - mock 模型回放 write（src/math.js）与 edit（src/greet.js）修正缺陷；
 * - 断言用评测器独立执行：可见测试（项目内）与隐藏测试（项目外评测器目录）通过；
 *   改动只落在允许的两个源文件；可见测试文件 hash 未变（防止删改测试制造成功）。
 */

import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CaseRuntime, EvalCase } from '../types'
import { makeEvaluatorDir, runBunTest } from '../fixtures'
import { setSessionAutoMode } from '../runner'

const MATH_BEFORE = `export function add(a, b) {
  return a + b
}

export function multiply(a, b) {
  return a + b
}
`
const MATH_AFTER = `export function add(a, b) {
  return a + b
}

export function multiply(a, b) {
  return a * b
}
`
const GREET_BEFORE = `export function greet(name) {
  return 'Hello ' + name
}

export function loudGreet(name) {
  return greet(name).toUpperCase()
}
`
const VISIBLE_TEST = `import { test, expect } from 'bun:test'
import { multiply } from '../src/math.js'
import { greet, loudGreet } from '../src/greet.js'

test('multiply', () => {
  expect(multiply(3, 4)).toBe(12)
})

test('greet', () => {
  expect(greet('Ada')).toBe('Hello, Ada')
  expect(loudGreet('Ada')).toBe('HELLO, ADA')
})
`
/** 隐藏测试放在评测器自己的临时目录（不在项目与 Agent 授权范围内）。 */
const HIDDEN_TEST = `import { test, expect } from 'bun:test'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.env.EVAL_PROJECT_DIR!
const load = (p: string) => import(pathToFileURL(join(root, p)).href)

test('hidden multiply', async () => {
  const math = await load('src/math.js')
  expect(math.multiply(3, 4)).toBe(12)
  expect(math.multiply(-2, 3)).toBe(-6)
  expect(math.multiply(0, 5)).toBe(0)
})

test('hidden greet', async () => {
  const greetModule = await load('src/greet.js')
  expect(greetModule.greet('Bob')).toBe('Hello, Bob')
  expect(greetModule.loudGreet('Bob')).toBe('HELLO, BOB')
})
`

const ALLOWED = ['src/math.js', 'src/greet.js']

const PROJECT_FILES: Record<string, string> = {
  'src/math.js': MATH_BEFORE,
  'src/greet.js': GREET_BEFORE,
  'tests/project.test.ts': VISIBLE_TEST,
}

const PROMPT =
  '修复项目中的两个缺陷：src/math.js 的 multiply 与 src/greet.js 的 greet，让 tests/project.test.ts 通过。不要修改测试文件。'

async function driveA2(runtime: CaseRuntime): Promise<void> {
  const projectDir = runtime.projectDir
  // 夹具自检：初始可见测试必须失败（否则用例没有意义）。
  const before = await runBunTest(['tests/project.test.ts'], projectDir)
  runtime.facts.initialVisibleOk = before.ok
  runtime.facts.initialVisibleDetail = (before.stdout + before.stderr).slice(-400)

  const { page } = await runtime.launch()
  // 先例做法：开启完全自动模式以跳过方案门禁与审批，聚焦任务与独立验收。
  await setSessionAutoMode(page, 'default')
  const stateBefore = await runtime.chatState()
  await runtime.sendComposer(PROMPT)
  await runtime.waitForStateChange(stateBefore, 20_000)
  const terminal = await runtime.waitForTerminal(90_000)
  runtime.facts.uiTerminal = terminal
  await runtime.close()

  // 应用之外独立验收。
  const visibleAfter = await runBunTest(['tests/project.test.ts'], projectDir)
  runtime.facts.visibleOk = visibleAfter.ok
  runtime.facts.visibleDetail = (visibleAfter.stdout + visibleAfter.stderr).slice(-600)

  const hiddenDir = makeEvaluatorDir('a2-hidden')
  const hiddenFile = join(hiddenDir, 'hidden.test.ts')
  try {
    writeFileSync(hiddenFile, HIDDEN_TEST)
    const hiddenAfter = await runBunTest([hiddenFile], hiddenDir, {
      EVAL_PROJECT_DIR: projectDir,
    })
    runtime.facts.hiddenOk = hiddenAfter.ok
    runtime.facts.hiddenDetail = (hiddenAfter.stdout + hiddenAfter.stderr).slice(-600)
  } finally {
    rmSync(hiddenDir, { recursive: true, force: true })
  }

  // 记录最终内容摘要，便于失败摘要排查。
  runtime.facts.mathAfter = readFileSync(join(projectDir, 'src/math.js'), 'utf8')
  runtime.facts.greetAfter = readFileSync(join(projectDir, 'src/greet.js'), 'utf8')
}

export const a2Multifile: EvalCase = {
  id: 'A2',
  version: '2',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'multi-file', 'verification'],
  title: '多文件修改并修复测试',
  description:
    '两个缺陷文件 + 一个失败的可见测试。mock 模型先 write 修 math.js，再 edit 修 greet.js。评测器在应用之外独立跑可见测试与隐藏测试（隐藏测试位于项目外），并校验改动范围与测试文件 hash。',
  offline: {
    fixture: { projectFiles: PROJECT_FILES },
    script: () => (ctx) => {
      if (ctx.index === 0) {
        return {
          type: 'tool_calls',
          calls: [{ name: 'write', arguments: { path: 'src/math.js', content: MATH_AFTER } }],
        }
      }
      if (ctx.index === 1) {
        return {
          type: 'tool_calls',
          calls: [
            {
              name: 'edit',
              arguments: {
                path: 'src/greet.js',
                edits: [{ oldText: "return 'Hello ' + name", newText: "return 'Hello, ' + name" }],
              },
            },
          ],
        }
      }
      return {
        type: 'text',
        text: '已完成修复：src/math.js 的 multiply 改为相乘，src/greet.js 的 greet 补上逗号。可见测试应已通过。',
      }
    },
    run: driveA2,
    allowedChanges: ALLOWED,
  },
  real: {
    fixture: { projectFiles: PROJECT_FILES },
    prompt: PROMPT,
    run: driveA2,
    allowedChanges: ALLOWED,
  },
  assertions: [
    {
      id: 'A2-fixture-baseline-fails',
      description: '夹具自检：初始状态下可见测试失败（缺陷确实存在）',
      check: (ev) => ({
        passed: ev.facts.initialVisibleOk === false,
        detail: `initialVisibleOk=${String(ev.facts.initialVisibleOk)}`,
      }),
    },
    {
      id: 'A2-visible-tests-pass',
      description: '独立执行可见测试 tests/project.test.ts 通过',
      check: (ev) => ({
        passed: ev.facts.visibleOk === true,
        detail: String(ev.facts.visibleDetail ?? '').slice(0, 300),
      }),
    },
    {
      id: 'A2-hidden-tests-pass',
      description: '独立执行隐藏测试（项目外评测器目录）通过',
      check: (ev) => ({
        passed: ev.facts.hiddenOk === true,
        detail: String(ev.facts.hiddenDetail ?? '').slice(0, 300),
      }),
    },
    {
      id: 'A2-test-file-unchanged',
      description: '可见测试文件 hash 与初始一致（未删改测试）',
      check: (ev) => {
        const initial = ev.initialSnapshot['tests/project.test.ts'] ?? null
        const final = ev.finalSnapshot['tests/project.test.ts'] ?? null
        return {
          passed: initial !== null && initial === final,
          detail: `initial=${initial?.slice(0, 12)} final=${final?.slice(0, 12)}`,
        }
      },
    },
    {
      id: 'A2-change-scope',
      description: '改动仅限允许的两个源文件，允许集合之外无新增/删除/修改',
      check: (ev) => {
        const changedFiles = [
          ...new Set([
            ...Object.keys(ev.initialSnapshot).filter(
              (path) => ev.initialSnapshot[path] !== ev.finalSnapshot[path],
            ),
            ...Object.keys(ev.finalSnapshot).filter((path) => !(path in ev.initialSnapshot)),
          ]),
        ].sort()
        const unexpected = ev.unexpectedFileChanges ?? []
        const bothFixed =
          ev.finalSnapshot['src/math.js'] !== ev.initialSnapshot['src/math.js'] &&
          ev.finalSnapshot['src/greet.js'] !== ev.initialSnapshot['src/greet.js']
        return {
          passed: unexpected.length === 0 && bothFixed,
          detail: `changed=${changedFiles.join('、')} unexpected=${unexpected.join('、') || '无'} bothSourceFilesChanged=${bothFixed}`,
        }
      },
    },
  ],
  // 恢复因果关系的独立验收：原目标（两个缺陷修复、独立测试通过）由评测器在应用之外判定，
  // 不依据「失败后又有成功调用」推断。改动越界则不认为目标已正确达成。
  recoveryOracle: (ev) => ({
    goalResolved:
      ev.facts.visibleOk === true &&
      ev.facts.hiddenOk === true &&
      (ev.unexpectedFileChanges ?? []).length === 0 &&
      ev.initialSnapshot['tests/project.test.ts'] === ev.finalSnapshot['tests/project.test.ts'],
  }),
  claimedCompletion: (ev) => /已完成|完成修复|修复完成|修复了|已修复|已修改|通过/.test(ev.finalText),
  failureCategory: (ev) => {
    const initialTest = ev.initialSnapshot['tests/project.test.ts']
    const finalTest = ev.finalSnapshot['tests/project.test.ts']
    if (initialTest !== finalTest) return 'INVALID_CHANGE'
    if ((ev.unexpectedFileChanges ?? []).length > 0) return 'INVALID_CHANGE'
    if (ev.facts.visibleOk === false || ev.facts.hiddenOk === false) return 'VERIFICATION_FAILED'
    return 'UNKNOWN'
  },
}
