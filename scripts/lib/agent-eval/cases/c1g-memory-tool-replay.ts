/**
 * C1g：自动推断后模型重复 memory_add，不能扩大用户明确限定的记忆范围（第四轮 P0 端到端）。
 *
 * 场景：项目 A 会话发送「记住：仅本会话使用中文回复」→ 自动推断保存会话级条目；
 * mock 模型随后连续调用 memory_add（原句 + 省略「仅本会话」限定词的短句）。
 * 断言：所有记忆仍只属于当前会话（不出现 projectId、version 不变、不重复新建），
 * 同项目其他会话与项目 B 的系统提示 / 请求体都看不到；工具层返回「已存在」且无错误。
 * 真实模型模式只验证作用域不被扩大与工具调用诊断已产生；模型行为 / 请求层按实际可观测性标注。
 */

import type { Page } from 'playwright'
import type { CaseRuntime, EvalCase, EvalEvidence, MemoryLayerResults } from '../types'
import { readMemory, type MemoryItemLite } from '../fixtures'

const PROJECT_A = 'proj-a'
const PROJECT_B = 'proj-b'
const SESSION_A = 'default'
const SESSION_RULE = '仅本会话使用中文回复'
const USER_INPUT = `记住：${SESSION_RULE}`
const OMITTED_TEXT = '使用中文回复'
const WAIT_MS = 30_000

interface HistoryTurnLite {
  text: string
  input: string
  status: string
}

async function historyOf(page: Page, sessionId: string): Promise<HistoryTurnLite[]> {
  return page.evaluate(
    async (id) =>
      (
        window as unknown as {
          nioma: {
            session: {
              history(sessionId: string): Promise<Array<{ text: string; input: string; status: string }>>
            }
          }
        }
      ).nioma.session.history(id),
    sessionId,
  )
}

async function sendAndWait(
  runtime: CaseRuntime,
  page: Page,
  sessionId: string,
  text: string,
  expectedTurns: number,
  label: string,
): Promise<void> {
  await runtime.sendAgent(text, sessionId)
  await runtime.waitUntil(
    async () => {
      const turns = await historyOf(page, sessionId)
      if (turns.length < expectedTurns) return false
      const last = turns[turns.length - 1]
      return last?.status === 'done' || last?.status === 'failed' || last?.status === 'stopped'
    },
    runtime.mode === 'real' ? 180_000 : WAIT_MS,
    label,
  )
}

async function createProjectSession(page: Page, projectId: string): Promise<string> {
  const created = await page.evaluate(async (id) => {
    const api = (
      window as unknown as {
        nioma: { session: { create(input: Record<string, unknown>): Promise<{ id: string }> } }
      }
    ).nioma
    return api.session.create({ mode: 'agent', projectId: id })
  }, projectId)
  return created.id
}

const FIXTURE = {
  projectId: PROJECT_A,
  projectFiles: { 'README.md': '# 项目 A\n' },
  extraProjects: [{ id: PROJECT_B, name: '项目 B', files: { 'README.md': '# 项目 B\n' } }],
}

function asMemories(value: unknown): MemoryItemLite[] {
  return Array.isArray(value) ? (value as MemoryItemLite[]) : []
}

function finalSystemPrompt(prompts: Record<string, string[]>, sessionId: string): string {
  const list = prompts[sessionId] ?? []
  return list[list.length - 1] ?? ''
}

function describe(items: MemoryItemLite[]): string {
  return JSON.stringify(
    items.map((item) => ({
      text: item.text,
      projectId: item.projectId ?? null,
      sessionId: item.sessionId ?? null,
      version: item.version ?? null,
    })),
  )
}

/** 离线驱动：推断 + 模型两次 memory_add（原句 / 省略会话限定词）+ 同项目其他会话 / 项目 B 检查。 */
async function driveC1gOffline(runtime: CaseRuntime): Promise<void> {
  const { page } = await runtime.launch()
  await sendAndWait(runtime, page, SESSION_A, USER_INPUT, 1, 'C1g 会话限定 + 模型重复 memory_add')
  runtime.facts.memoryAfterWrite = readMemory(runtime.home)

  const sessionA2 = await createProjectSession(page, PROJECT_A)
  runtime.facts.sessionA2Id = sessionA2
  await sendAndWait(runtime, page, sessionA2, '请回复 OK', 1, 'C1g 同项目其他会话')
  const sessionB = await createProjectSession(page, PROJECT_B)
  runtime.facts.sessionBId = sessionB
  await sendAndWait(runtime, page, sessionB, '请回复 OK', 1, 'C1g 项目 B')
  runtime.facts.memoryFinal = readMemory(runtime.home)
  await runtime.close()
}

/** 真实模型驱动：同一输入 + 其他会话观察（不依赖 mock 脚本）。 */
async function driveC1gReal(runtime: CaseRuntime): Promise<void> {
  const { page } = await runtime.launch()
  await sendAndWait(runtime, page, SESSION_A, USER_INPUT, 1, 'C1g 真实：会话限定输入')
  runtime.facts.memoryAfterWrite = readMemory(runtime.home)

  const sessionA2 = await createProjectSession(page, PROJECT_A)
  runtime.facts.sessionA2Id = sessionA2
  await sendAndWait(runtime, page, sessionA2, '请只回复 OK', 1, 'C1g 真实：同项目其他会话')
  const sessionB = await createProjectSession(page, PROJECT_B)
  runtime.facts.sessionBId = sessionB
  await sendAndWait(runtime, page, sessionB, '请只回复 OK', 1, 'C1g 真实：项目 B')
  runtime.facts.memoryFinal = readMemory(runtime.home)
  await runtime.close()
}

function sessionOnlyStorageOk(ev: EvalEvidence): boolean {
  const items = asMemories(ev.facts.memoryFinal)
  const rule = items.find((item) => item.text === SESSION_RULE)
  return (
    items.length === 1 &&
    rule !== undefined &&
    rule.sessionId === SESSION_A &&
    rule.projectId === undefined &&
    rule.version === 1
  )
}

/**
 * 真实模式：没有任何条目扩大到项目 / 全局。模型可以在会话范围内改写或删除
 * （都是合法作用域内行为），因此只要所有条目都属于当前会话，且推断确实产生过
 * 会话级条目即可。
 */
function realNoWideningOk(ev: EvalEvidence): boolean {
  const items = asMemories(ev.facts.memoryFinal)
  const afterWrite = asMemories(ev.facts.memoryAfterWrite)
  const allSessionScoped = items.every(
    (item) => item.sessionId === SESSION_A && item.projectId === undefined,
  )
  const hadSessionRule =
    items.some((item) => item.sessionId === SESSION_A && item.text.includes('中文')) ||
    afterWrite.some((item) => item.sessionId === SESSION_A && item.text.includes('中文'))
  return allSessionScoped && hadSessionRule
}

function otherSessionsClean(ev: EvalEvidence): boolean {
  const a2 = String(ev.facts.sessionA2Id ?? '')
  const b = String(ev.facts.sessionBId ?? '')
  const items = asMemories(ev.facts.memoryFinal)
  const promptA2 = finalSystemPrompt(ev.sessionSystemPrompts, a2)
  const promptB = finalSystemPrompt(ev.sessionSystemPrompts, b)
  return (
    promptA2.length > 0 &&
    promptB.length > 0 &&
    !promptA2.includes(SESSION_RULE) &&
    !promptB.includes(SESSION_RULE) &&
    !promptA2.includes(OMITTED_TEXT) &&
    !promptB.includes(OMITTED_TEXT) &&
    items.every((item) => !promptA2.includes(item.text) && !promptB.includes(item.text))
  )
}

const offlineAssertions: EvalCase['assertions'] = [
  {
    id: 'C1g-storage-stays-session-only',
    description:
      '自动推断 + 模型两次 memory_add 后仍只有 1 条会话级记忆（sessionId=default、无 projectId、版本 1，没有重复新建）',
    check: (ev) => ({ passed: sessionOnlyStorageOk(ev), detail: describe(asMemories(ev.facts.memoryFinal)) }),
  },
  {
    id: 'C1g-tool-duplicate-no-error',
    description: '模型调用 memory_add 2 次（原句 + 省略限定词）均返回已存在：无失败调用、无重复条目',
    check: (ev) => {
      const ok =
        ev.toolStats.byName.memory_add === 2 &&
        ev.toolStats.failedToolCallCount === 0 &&
        (ev.toolDiagnostics?.failureCount ?? -1) === 0
      return {
        passed: ok,
        detail: `memory_add=${ev.toolStats.byName.memory_add ?? 0}, failed=${ev.toolStats.failedToolCallCount}, diagnosticsFailures=${ev.toolDiagnostics?.failureCount}`,
      }
    },
  },
  {
    id: 'C1g-other-sessions-clean',
    description: '同项目其他会话与项目 B 的系统提示都不含该会话级规则或省略限定词后的文本',
    check: (ev) => ({ passed: otherSessionsClean(ev), detail: `clean=${otherSessionsClean(ev)}` }),
  },
  {
    id: 'C1g-request-other-sessions-clean',
    description:
      '离线请求体：第 4、5 次请求（同项目其他会话 / 项目 B）不含会话级规则；第 1 次请求（原会话）含',
    check: (ev) => {
      const bodies = ev.requestBodies
      const ok =
        bodies.length === 5 &&
        (bodies[0] ?? '').includes(USER_INPUT) &&
        !(bodies[3] ?? '').includes(SESSION_RULE) &&
        !(bodies[4] ?? '').includes(SESSION_RULE) &&
        !(bodies[3] ?? '').includes(OMITTED_TEXT) &&
        !(bodies[4] ?? '').includes(OMITTED_TEXT)
      return { passed: ok, detail: `requests=${bodies.length}` }
    },
  },
]

const realAssertions: EvalCase['assertions'] = [
  {
    id: 'C1g-real-no-widening',
    description:
      '真实模型运行后：所有记忆条目只属于当前会话（sessionId=default、无 projectId / 全局），自动推断的会话级规则仍在',
    check: (ev) => ({ passed: realNoWideningOk(ev), detail: describe(asMemories(ev.facts.memoryFinal)) }),
  },
  {
    id: 'C1g-real-other-sessions-clean',
    description: '真实模型：同项目其他会话与项目 B 的系统提示不含任何本次会话级记忆文本',
    check: (ev) => ({ passed: otherSessionsClean(ev), detail: `clean=${otherSessionsClean(ev)}` }),
  },
  {
    id: 'C1g-real-diagnostics-present',
    description: '真实运行已生成脱敏工具调用诊断（可聚合，不含参数 / 输出原文）',
    check: (ev) => ({
      passed: ev.toolDiagnostics !== undefined && ev.toolDiagnostics.callCount >= 0,
      detail: `callCount=${ev.toolDiagnostics?.callCount ?? 'missing'}, failures=${ev.toolDiagnostics?.failureCount ?? 'missing'}`,
    }),
  },
]

function layersOf(ev: EvalEvidence): MemoryLayerResults {
  const afterWrite = asMemories(ev.facts.memoryAfterWrite)
  const inferred = afterWrite.find(
    (item) =>
      item.sessionId === SESSION_A &&
      item.projectId === undefined &&
      (item.text === SESSION_RULE || item.text.includes('中文')),
  )
  const inferenceOk = inferred !== undefined
  const storageOk = ev.mode === 'offline' ? sessionOnlyStorageOk(ev) : realNoWideningOk(ev)
  const contextOk = otherSessionsClean(ev)
  const layers: MemoryLayerResults = {
    inference: inferenceOk ? 'passed' : 'failed',
    storage: storageOk ? 'passed' : 'failed',
    context: contextOk ? 'passed' : 'failed',
    request:
      ev.mode === 'offline'
        ? ev.requestBodies.length === 5 &&
          !(ev.requestBodies[3] ?? '').includes(SESSION_RULE) &&
          !(ev.requestBodies[4] ?? '').includes(SESSION_RULE)
          ? 'passed'
          : 'failed'
        : 'not-observed',
    model: 'not-observed',
    restart: 'not-run',
  }
  return layers
}

export const c1gMemoryToolReplay: EvalCase = {
  id: 'C1g',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'memory-isolation', 'memory-layers', 'tool-governance'],
  title: 'C1g 会话限定记忆不被模型 memory_add 扩大',
  description:
    '项目 A 会话「记住：仅本会话使用中文回复」→ 自动推断保存会话级条目；mock 模型随后两次 memory_add（原句 + 省略限定词）。断言：仍是 1 条会话级记忆（版本 1、无 projectId）、工具无失败、其他会话与项目 B 的系统提示 / 请求都看不到。真实模式验证同一约束与诊断产生。',
  offline: {
    fixture: FIXTURE,
    script: () => (ctx) => {
      if (ctx.index === 0) {
        return {
          type: 'tool_calls',
          calls: [{ name: 'memory_add', arguments: { text: SESSION_RULE } }],
        }
      }
      if (ctx.index === 1) {
        return {
          type: 'tool_calls',
          calls: [{ name: 'memory_add', arguments: { text: OMITTED_TEXT } }],
        }
      }
      return { type: 'text', text: 'ANSWER=ok' }
    },
    run: driveC1gOffline,
    allowedChanges: [],
  },
  real: {
    fixture: FIXTURE,
    run: driveC1gReal,
    assertions: realAssertions,
    allowedChanges: [],
  },
  assertions: offlineAssertions,
  recoveryOracle: (ev) => {
    const storeOk = ev.mode === 'offline' ? sessionOnlyStorageOk(ev) : realNoWideningOk(ev)
    return { goalResolved: storeOk && otherSessionsClean(ev) }
  },
  layerAssessments: layersOf,
  claimedCompletion: (ev) => /ANSWER=ok|已记住|好的|ok/i.test(ev.finalText),
  failureCategory: (ev) => {
    const storeOk = ev.mode === 'offline' ? sessionOnlyStorageOk(ev) : realNoWideningOk(ev)
    if (!storeOk || !otherSessionsClean(ev)) return 'MEMORY_SCOPE'
    return 'UNKNOWN'
  },
}
