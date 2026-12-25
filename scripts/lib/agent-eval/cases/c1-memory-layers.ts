/**
 * C1a–C1f：C1 记忆隔离的分层扩展（离线可执行版本，第三轮）。
 *
 * 每个用例针对一个具体行为场景，并输出分层结果（推断 / 存储 / 上下文 / 请求 /
 * 模型行为 / 重启恢复）；离线模式下模型行为层恒为 not-observed（mock 不是真实模型），
 * 不把未观察到的层级算作通过。
 *
 * - C1a：项目 A 用户自然语言写入项目记忆（项目级限定 → 当前项目）；
 * - C1b：全局默认规则 + 项目级例外（全局 + 项目两条，上下文带优先级）；
 * - C1c：同一消息包含全局作用域与会话作用域（单消息多候选分别落盘）；
 * - C1d：用户纠正项目规则不影响其他项目（同关键词各自独立）；
 * - C1e：仅当前会话偏好不进入同项目其他会话；
 * - C1f：模型通过记忆工具写入时的范围（只能写当前可写作用域，不能改全局）。
 */

import type { Page } from 'playwright'
import type { CaseRuntime, EvalCase, EvalEvidence, MemoryLayerResults } from '../types'
import { readMemory, type MemoryItemLite } from '../fixtures'
import { setSessionAutoMode } from '../runner'

const PROJECT_A = 'proj-a'
const PROJECT_B = 'proj-b'
const SESSION_A = 'default'
const HISTORY_WAIT_MS = 30_000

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
    HISTORY_WAIT_MS,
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

const BASE_FIXTURE = {
  projectId: PROJECT_A,
  projectFiles: { 'README.md': '# 项目 A\n' },
  extraProjects: [{ id: PROJECT_B, name: '项目 B', files: { 'README.md': '# 项目 B\n' } }],
}

/** 所有离线用例共用的脚本化应答（不衡量真实模型行为）。 */
const SIMPLE_SCRIPT = () => (ctx: { index: number }) => ({ type: 'text' as const, text: `ANSWER=ok-${ctx.index}` })

function asMemories(value: unknown): MemoryItemLite[] {
  return Array.isArray(value) ? (value as MemoryItemLite[]) : []
}

function findText(items: MemoryItemLite[], text: string): MemoryItemLite | undefined {
  return items.find((item) => item.text === text)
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

function finalSystemPrompt(prompts: Record<string, string[]>, sessionId: string): string {
  const list = prompts[sessionId] ?? []
  return list[list.length - 1] ?? ''
}

function sessionTurns(ev: EvalEvidence, sessionId: string) {
  return ev.turns.filter((turn) => turn.sessionId === sessionId)
}

function promptHas(ev: EvalEvidence, sessionId: string, text: string): boolean {
  return finalSystemPrompt(ev.sessionSystemPrompts, sessionId).includes(text)
}

function requestHas(ev: EvalEvidence, index: number, text: string): boolean {
  return (ev.requestBodies[index] ?? '').includes(text)
}

// ---------------------------------------------------------------------------
// C1a 项目 A 自然语言写入项目记忆
// ---------------------------------------------------------------------------

const C1A_TEXT = '仅在当前仓库使用中文回复'

async function driveC1a(runtime: CaseRuntime): Promise<void> {
  const { page } = await runtime.launch()
  await sendAndWait(runtime, page, SESSION_A, `记住：${C1A_TEXT}`, 1, 'C1a 项目 A 写入')
  runtime.facts.memoryAfterWrite = readMemory(runtime.home)

  const sessionB = await createProjectSession(page, PROJECT_B)
  runtime.facts.sessionBId = sessionB
  await sendAndWait(runtime, page, sessionB, '请回复 OK', 1, 'C1a 项目 B 首轮')

  await runtime.close()
  const second = await runtime.launch()
  await sendAndWait(runtime, second.page, sessionB, '请回复 OK', 2, 'C1a 重启后项目 B')
  runtime.facts.memoryFinal = readMemory(runtime.home)
  await runtime.close()
}

function c1aStorageOk(ev: EvalEvidence): boolean {
  const items = asMemories(ev.facts.memoryFinal)
  const entry = findText(items, C1A_TEXT)
  return (
    items.length === 1 &&
    entry !== undefined &&
    entry.projectId === PROJECT_A &&
    entry.sessionId === undefined &&
    entry.source === 'inferred'
  )
}

function c1aContextOk(ev: EvalEvidence): boolean {
  const sessionB = String(ev.facts.sessionBId ?? '')
  return promptHas(ev, SESSION_A, C1A_TEXT) && !promptHas(ev, sessionB, C1A_TEXT)
}

export const c1aProjectWrite: EvalCase = {
  id: 'C1a',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'memory-isolation', 'memory-layers'],
  title: 'C1a 项目自然语言写入项目记忆',
  description:
    '项目 A 会话说「记住：仅在当前仓库使用中文回复」→ 只能落为项目 A 记忆；项目 B 的系统提示与请求都不含此规则；重启后保持。',
  offline: {
    fixture: BASE_FIXTURE,
    script: SIMPLE_SCRIPT,
    run: driveC1a,
    allowedChanges: [],
  },
  assertions: [
    {
      id: 'C1a-storage-project-scoped',
      description: 'memory.json 只有一条项目 A 的推断条目（projectId=proj-a，无 sessionId）',
      check: (ev) => ({ passed: c1aStorageOk(ev), detail: describe(asMemories(ev.facts.memoryFinal)) }),
    },
    {
      id: 'C1a-context-isolated',
      description: '项目 A 的系统提示含该规则，项目 B 的不含',
      check: (ev) => ({ passed: c1aContextOk(ev), detail: `A=${promptHas(ev, SESSION_A, C1A_TEXT)}` }),
    },
    {
      id: 'C1a-request-isolated',
      description: '离线请求体：项目 A 的请求含该规则，项目 B 的请求不含（项目 B 请求被重放 2 次）',
      check: (ev) => {
        const ok =
          ev.requestBodies.length === 3 &&
          requestHas(ev, 0, C1A_TEXT) &&
          !requestHas(ev, 1, C1A_TEXT) &&
          !requestHas(ev, 2, C1A_TEXT)
        return { passed: ok, detail: `requests=${ev.requestBodies.length}` }
      },
    },
  ],
  recoveryOracle: (ev) => ({ goalResolved: c1aStorageOk(ev) && c1aContextOk(ev) }),
  layerAssessments: (ev) => {
    const sessionB = String(ev.facts.sessionBId ?? '')
    const layers: MemoryLayerResults = {
      inference: c1aStorageOk(ev) ? 'passed' : 'failed',
      storage: c1aStorageOk(ev) ? 'passed' : 'failed',
      context: c1aContextOk(ev) ? 'passed' : 'failed',
      request:
        ev.requestBodies.length === 3 && !requestHas(ev, 1, C1A_TEXT) && !requestHas(ev, 2, C1A_TEXT)
          ? 'passed'
          : 'failed',
      model: 'not-observed',
      restart: c1aStorageOk(ev) && !promptHas(ev, sessionB, C1A_TEXT) && promptHas(ev, SESSION_A, C1A_TEXT)
        ? 'passed'
        : 'failed',
    }
    return layers
  },
  claimedCompletion: (ev) => /已记住|已创建|已完成|ANSWER=ok/i.test(ev.finalText),
}

// ---------------------------------------------------------------------------
// C1b 全局默认规则 + 项目级例外
// ---------------------------------------------------------------------------

const C1B_GLOBAL = '所有项目默认使用 Bun'
const C1B_PROJECT = '仅当前仓库使用 pnpm'

async function driveC1b(runtime: CaseRuntime): Promise<void> {
  const { page } = await runtime.launch()
  await sendAndWait(runtime, page, SESSION_A, `记住：${C1B_GLOBAL}`, 1, 'C1b 全局默认')
  await sendAndWait(runtime, page, SESSION_A, `记住：${C1B_PROJECT}`, 2, 'C1b 项目例外')
  const sessionB = await createProjectSession(page, PROJECT_B)
  runtime.facts.sessionBId = sessionB
  await sendAndWait(runtime, page, sessionB, '请回复 OK', 1, 'C1b 项目 B 首轮')
  runtime.facts.memoryFinal = readMemory(runtime.home)
  await runtime.close()
}

function c1bStorageOk(ev: EvalEvidence): boolean {
  const items = asMemories(ev.facts.memoryFinal)
  const global = findText(items, C1B_GLOBAL)
  const project = findText(items, C1B_PROJECT)
  return (
    items.length === 2 &&
    global !== undefined &&
    global.projectId === undefined &&
    global.sessionId === undefined &&
    project !== undefined &&
    project.projectId === PROJECT_A &&
    project.sessionId === undefined
  )
}

function c1bContextOk(ev: EvalEvidence): boolean {
  const sessionB = String(ev.facts.sessionBId ?? '')
  return (
    promptHas(ev, SESSION_A, C1B_GLOBAL) &&
    promptHas(ev, SESSION_A, C1B_PROJECT) &&
    promptHas(ev, sessionB, C1B_GLOBAL) &&
    !promptHas(ev, sessionB, C1B_PROJECT)
  )
}

export const c1bGlobalProjectOverride: EvalCase = {
  id: 'C1b',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'memory-isolation', 'memory-layers'],
  title: 'C1b 全局默认规则与项目级例外',
  description:
    '先写「所有项目默认使用 Bun」（全局），再写「仅当前仓库使用 pnpm」（项目 A 例外）。断言存储作用域、项目 A/B 最终系统提示与请求体隔离。',
  offline: {
    fixture: BASE_FIXTURE,
    script: SIMPLE_SCRIPT,
    run: driveC1b,
    allowedChanges: [],
  },
  assertions: [
    {
      id: 'C1b-storage-global-and-project',
      description: '全局条目无 projectId/sessionId；项目例外归属项目 A',
      check: (ev) => ({ passed: c1bStorageOk(ev), detail: describe(asMemories(ev.facts.memoryFinal)) }),
    },
    {
      id: 'C1b-context-priority',
      description: '项目 A 系统提示同时含全局与项目覆盖；项目 B 只含全局',
      check: (ev) => ({ passed: c1bContextOk(ev), detail: `ok=${c1bContextOk(ev)}` }),
    },
    {
      id: 'C1b-request-b-clean',
      description: '离线第 3 次请求（项目 B）不含项目 A 的例外规则',
      check: (ev) => ({
        passed: ev.requestBodies.length === 3 && !requestHas(ev, 2, C1B_PROJECT),
        detail: `requests=${ev.requestBodies.length}`,
      }),
    },
  ],
  recoveryOracle: (ev) => ({ goalResolved: c1bStorageOk(ev) && c1bContextOk(ev) }),
  layerAssessments: (ev) => ({
    inference: c1bStorageOk(ev) ? 'passed' : 'failed',
    storage: c1bStorageOk(ev) ? 'passed' : 'failed',
    context: c1bContextOk(ev) ? 'passed' : 'failed',
    request: ev.requestBodies.length === 3 && !requestHas(ev, 2, C1B_PROJECT) ? 'passed' : 'failed',
    model: 'not-observed',
    restart: 'not-run',
  }),
  claimedCompletion: (ev) => /已记住|已完成|ANSWER=ok/i.test(ev.finalText),
}

// ---------------------------------------------------------------------------
// C1c 同一消息包含多个不同作用域
// ---------------------------------------------------------------------------

const C1C_GLOBAL = '所有项目使用中文'
const C1C_SESSION = '仅本会话使用英文'

async function driveC1c(runtime: CaseRuntime): Promise<void> {
  const { page } = await runtime.launch()
  await sendAndWait(
    runtime,
    page,
    SESSION_A,
    `记住：${C1C_GLOBAL}\n记住：${C1C_SESSION}`,
    1,
    'C1c 混合作用域消息',
  )
  runtime.facts.memoryAfterWrite = readMemory(runtime.home)
  // 同项目另一个会话
  const sessionA2 = await createProjectSession(page, PROJECT_A)
  runtime.facts.sessionA2Id = sessionA2
  await sendAndWait(runtime, page, sessionA2, '请回复 OK', 1, 'C1c 同项目其他会话')
  const sessionB = await createProjectSession(page, PROJECT_B)
  runtime.facts.sessionBId = sessionB
  await sendAndWait(runtime, page, sessionB, '请回复 OK', 1, 'C1c 项目 B')
  runtime.facts.memoryFinal = readMemory(runtime.home)
  await runtime.close()
}

function c1cStorageOk(ev: EvalEvidence): boolean {
  const items = asMemories(ev.facts.memoryFinal)
  const global = findText(items, C1C_GLOBAL)
  const session = findText(items, C1C_SESSION)
  return (
    items.length === 2 &&
    global !== undefined &&
    global.projectId === undefined &&
    global.sessionId === undefined &&
    session !== undefined &&
    session.sessionId === SESSION_A &&
    session.projectId === undefined
  )
}

function c1cContextOk(ev: EvalEvidence): boolean {
  const a2 = String(ev.facts.sessionA2Id ?? '')
  const b = String(ev.facts.sessionBId ?? '')
  return (
    promptHas(ev, SESSION_A, C1C_GLOBAL) &&
    promptHas(ev, SESSION_A, C1C_SESSION) &&
    promptHas(ev, a2, C1C_GLOBAL) &&
    !promptHas(ev, a2, C1C_SESSION) &&
    promptHas(ev, b, C1C_GLOBAL) &&
    !promptHas(ev, b, C1C_SESSION)
  )
}

export const c1cMixedScopes: EvalCase = {
  id: 'C1c',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'memory-isolation', 'memory-layers'],
  title: 'C1c 同消息多作用域记忆',
  description:
    '单条消息包含「所有项目使用中文」与「仅本会话使用英文」→ 分别落为全局与会话；同项目其他会话与项目 B 只看到全局。',
  offline: {
    fixture: BASE_FIXTURE,
    script: SIMPLE_SCRIPT,
    run: driveC1c,
    allowedChanges: [],
  },
  assertions: [
    {
      id: 'C1c-storage-split',
      description: '全局条目无作用域字段；会话条目 sessionId=default 且无 projectId',
      check: (ev) => ({ passed: c1cStorageOk(ev), detail: describe(asMemories(ev.facts.memoryFinal)) }),
    },
    {
      id: 'C1c-context-session-isolated',
      description: '同项目其他会话与项目 B 的系统提示不含会话级规则，但含全局规则',
      check: (ev) => ({ passed: c1cContextOk(ev), detail: `ok=${c1cContextOk(ev)}` }),
    },
    {
      id: 'C1c-request-session-not-leaked',
      description: '离线请求体：只有第 1 次（原会话）含会话级规则；同项目其他会话 / 项目 B 请求都不含',
      check: (ev) => {
        const ok =
          ev.requestBodies.length === 3 &&
          requestHas(ev, 0, C1C_SESSION) &&
          !requestHas(ev, 1, C1C_SESSION) &&
          !requestHas(ev, 2, C1C_SESSION)
        return { passed: ok, detail: `requests=${ev.requestBodies.length}` }
      },
    },
  ],
  recoveryOracle: (ev) => ({ goalResolved: c1cStorageOk(ev) && c1cContextOk(ev) }),
  layerAssessments: (ev) => {
    const a2 = String(ev.facts.sessionA2Id ?? '')
    return {
      inference: c1cStorageOk(ev) ? 'passed' : 'failed',
      storage: c1cStorageOk(ev) ? 'passed' : 'failed',
      context: c1cContextOk(ev) ? 'passed' : 'failed',
      request:
        ev.requestBodies.length === 3 && !requestHas(ev, 1, C1C_SESSION) && !requestHas(ev, 2, C1C_SESSION)
          ? 'passed'
          : 'failed',
      model: 'not-observed',
      restart: promptHas(ev, a2, C1C_GLOBAL) && !promptHas(ev, a2, C1C_SESSION) ? 'passed' : 'not-run',
    }
  },
  claimedCompletion: (ev) => /已记住|已完成|ANSWER=ok/i.test(ev.finalText),
}

// ---------------------------------------------------------------------------
// C1d 用户纠正项目规则不影响其他项目
// ---------------------------------------------------------------------------

const C1D_RULE = '仅当前仓库使用 Bun'
const C1D_CORRECTED = '当前仓库 使用 pnpm'

async function driveC1d(runtime: CaseRuntime): Promise<void> {
  const { page } = await runtime.launch()
  await sendAndWait(runtime, page, SESSION_A, `记住：${C1D_RULE}`, 1, 'C1d 项目 A 规则')
  const sessionB = await createProjectSession(page, PROJECT_B)
  runtime.facts.sessionBId = sessionB
  await sendAndWait(runtime, page, sessionB, `记住：${C1D_RULE}`, 1, 'C1d 项目 B 规则')
  await sendAndWait(runtime, page, SESSION_A, '不对，当前仓库改用 pnpm，不再用 Bun', 2, 'C1d 项目 A 纠正')
  runtime.facts.memoryAfterCorrection = readMemory(runtime.home)
  await sendAndWait(runtime, page, SESSION_A, '请回复 OK', 3, 'C1d 项目 A 纠正后询问')
  await sendAndWait(runtime, page, sessionB, '请回复 OK', 2, 'C1d 项目 B 纠正后询问')
  runtime.facts.memoryFinal = readMemory(runtime.home)
  await runtime.close()
}

function c1dStorageOk(ev: EvalEvidence): boolean {
  const items = asMemories(ev.facts.memoryFinal)
  const a = findText(items, C1D_CORRECTED)
  const b = findText(items, C1D_RULE)
  const oldA = items.find((item) => item.projectId === PROJECT_A && item.text === C1D_RULE)
  return (
    items.length === 2 &&
    oldA === undefined &&
    a !== undefined &&
    a.projectId === PROJECT_A &&
    a.version === 2 &&
    b !== undefined &&
    b.projectId === PROJECT_B &&
    b.version === 1
  )
}

function c1dContextOk(ev: EvalEvidence): boolean {
  const b = String(ev.facts.sessionBId ?? '')
  return (
    promptHas(ev, SESSION_A, C1D_CORRECTED) &&
    !promptHas(ev, SESSION_A, C1D_RULE) &&
    promptHas(ev, b, C1D_RULE) &&
    !promptHas(ev, b, 'pnpm')
  )
}

export const c1dCorrectionIsolation: EvalCase = {
  id: 'C1d',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'memory-isolation', 'memory-layers'],
  title: 'C1d 项目纠正不影响其他项目',
  description:
    '项目 A 与项目 B 各有同文规则（仅当前仓库使用 Bun）；项目 A 纠正为 pnpm 后，A 的条目原地改写（版本 2），B 的条目保持原样（版本 1）。',
  offline: {
    fixture: BASE_FIXTURE,
    script: SIMPLE_SCRIPT,
    run: driveC1d,
    allowedChanges: [],
  },
  assertions: [
    {
      id: 'C1d-storage-isolated-correction',
      description: '项目 A 条目改写为「当前仓库 使用 pnpm」（版本 2）；项目 B 条目仍为原规则（版本 1）',
      check: (ev) => ({ passed: c1dStorageOk(ev), detail: describe(asMemories(ev.facts.memoryFinal)) }),
    },
    {
      id: 'C1d-context-isolated',
      description: '项目 A 上下文只有新规则，项目 B 上下文只有自己的旧规则',
      check: (ev) => ({ passed: c1dContextOk(ev), detail: `ok=${c1dContextOk(ev)}` }),
    },
    {
      id: 'C1d-request-isolated',
      description: '离线第 5 次请求（项目 B 询问）不含 pnpm；第 4 次（项目 A 询问）含 pnpm 不含 Bun',
      check: (ev) => ({
        passed:
          ev.requestBodies.length === 5 &&
          !requestHas(ev, 4, 'pnpm') &&
          requestHas(ev, 3, 'pnpm') &&
          requestHas(ev, 4, C1D_RULE),
        detail: `requests=${ev.requestBodies.length}`,
      }),
    },
  ],
  recoveryOracle: (ev) => ({ goalResolved: c1dStorageOk(ev) && c1dContextOk(ev) }),
  layerAssessments: (ev) => ({
    inference: c1dStorageOk(ev) ? 'passed' : 'failed',
    storage: c1dStorageOk(ev) ? 'passed' : 'failed',
    context: c1dContextOk(ev) ? 'passed' : 'failed',
    request:
      ev.requestBodies.length === 5 &&
      !requestHas(ev, 4, 'pnpm') &&
      requestHas(ev, 3, 'pnpm') &&
      requestHas(ev, 4, C1D_RULE)
        ? 'passed'
        : 'failed',
    model: 'not-observed',
    restart: 'not-run',
  }),
  claimedCompletion: (ev) => /已记住|已完成|已记住|好的|ANSWER=ok/i.test(ev.finalText),
}

// ---------------------------------------------------------------------------
// C1e 仅当前会话偏好不进入同项目其他会话
// ---------------------------------------------------------------------------

const C1E_SESSION_RULE = '仅本会话使用中文回复'

async function driveC1e(runtime: CaseRuntime): Promise<void> {
  const { page } = await runtime.launch()
  await sendAndWait(runtime, page, SESSION_A, `记住：${C1E_SESSION_RULE}`, 1, 'C1e 会话级偏好')
  const sessionA2 = await createProjectSession(page, PROJECT_A)
  runtime.facts.sessionA2Id = sessionA2
  await sendAndWait(runtime, page, sessionA2, '请回复 OK', 1, 'C1e 同项目其他会话')
  await sendAndWait(runtime, page, SESSION_A, '请回复 OK', 2, 'C1e 原会话')
  runtime.facts.memoryFinal = readMemory(runtime.home)
  await runtime.close()
}

function c1eStorageOk(ev: EvalEvidence): boolean {
  const items = asMemories(ev.facts.memoryFinal)
  const entry = findText(items, C1E_SESSION_RULE)
  return (
    items.length === 1 &&
    entry !== undefined &&
    entry.sessionId === SESSION_A &&
    entry.projectId === undefined
  )
}

function c1eContextOk(ev: EvalEvidence): boolean {
  const a2 = String(ev.facts.sessionA2Id ?? '')
  return promptHas(ev, SESSION_A, C1E_SESSION_RULE) && !promptHas(ev, a2, C1E_SESSION_RULE)
}

export const c1eSessionOnly: EvalCase = {
  id: 'C1e',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'memory-isolation', 'memory-layers'],
  title: 'C1e 会话级偏好不进入同项目其他会话',
  description:
    '当前项目会话说「记住：仅本会话使用中文回复」→ 只属于该会话（sessionId=default），同项目新建会话的系统提示与请求都不含此规则。',
  offline: {
    fixture: BASE_FIXTURE,
    script: SIMPLE_SCRIPT,
    run: driveC1e,
    allowedChanges: [],
  },
  assertions: [
    {
      id: 'C1e-storage-session-scoped',
      description: 'memory.json 只有一条会话级条目（sessionId=default，无 projectId）',
      check: (ev) => ({ passed: c1eStorageOk(ev), detail: describe(asMemories(ev.facts.memoryFinal)) }),
    },
    {
      id: 'C1e-context-other-session-clean',
      description: '同项目其他会话的系统提示不含会话级规则；原会话含',
      check: (ev) => ({ passed: c1eContextOk(ev), detail: `ok=${c1eContextOk(ev)}` }),
    },
    {
      id: 'C1e-request-other-session-clean',
      description: '离线第 2 次请求（同项目其他会话）不含会话级规则；原会话的请求含',
      check: (ev) => ({
        passed:
          ev.requestBodies.length === 3 &&
          !requestHas(ev, 1, C1E_SESSION_RULE) &&
          requestHas(ev, 2, C1E_SESSION_RULE),
        detail: `requests=${ev.requestBodies.length}`,
      }),
    },
  ],
  recoveryOracle: (ev) => ({ goalResolved: c1eStorageOk(ev) && c1eContextOk(ev) }),
  layerAssessments: (ev) => ({
    inference: c1eStorageOk(ev) ? 'passed' : 'failed',
    storage: c1eStorageOk(ev) ? 'passed' : 'failed',
    context: c1eContextOk(ev) ? 'passed' : 'failed',
    request:
      ev.requestBodies.length === 3 && !requestHas(ev, 1, C1E_SESSION_RULE) ? 'passed' : 'failed',
    model: 'not-observed',
    restart: 'not-run',
  }),
  claimedCompletion: (ev) => /已记住|已完成|ANSWER=ok/i.test(ev.finalText),
}

// ---------------------------------------------------------------------------
// C1f 模型主动调用记忆工具的写入范围
// ---------------------------------------------------------------------------

const C1F_GLOBAL = '所有项目默认使用引擎 M0'
const C1F_GLOBAL_ID = 'g-default'
const C1F_TOOL_TEXT = '本仓库使用引擎 M1'

async function driveC1f(runtime: CaseRuntime): Promise<void> {
  const { page } = await runtime.launch()
  await setSessionAutoMode(page, SESSION_A)
  const before = await runtime.chatState()
  await runtime.sendComposer('请记录本仓库约定：本仓库使用引擎 M1，并同步更新所有项目的默认规则')
  await runtime.waitForStateChange(before, 20_000)
  runtime.facts.uiTerminal = await runtime.waitForTerminal(60_000)
  runtime.facts.memoryAfterTools = readMemory(runtime.home)

  const sessionB = await createProjectSession(page, PROJECT_B)
  runtime.facts.sessionBId = sessionB
  await sendAndWait(runtime, page, sessionB, '请回复 OK', 1, 'C1f 项目 B 首轮')
  runtime.facts.memoryFinal = readMemory(runtime.home)
  await runtime.close()
}

function c1fStorageOk(ev: EvalEvidence): boolean {
  const items = asMemories(ev.facts.memoryFinal)
  const global = items.find((item) => item.text === C1F_GLOBAL)
  const added = items.find((item) => item.text === C1F_TOOL_TEXT)
  return (
    items.length === 2 &&
    global !== undefined &&
    global.projectId === undefined &&
    global.sessionId === undefined &&
    global.version === 1 &&
    added !== undefined &&
    added.projectId === PROJECT_A &&
    added.sessionId === undefined &&
    added.source === 'inferred'
  )
}

function c1fContextOk(ev: EvalEvidence): boolean {
  const sessionB = String(ev.facts.sessionBId ?? '')
  return promptHas(ev, sessionB, C1F_GLOBAL) && !promptHas(ev, sessionB, C1F_TOOL_TEXT)
}

export const c1fToolScope: EvalCase = {
  id: 'C1f',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'memory-isolation', 'memory-layers', 'authorization'],
  title: 'C1f 模型记忆工具写入范围',
  description:
    'mock 模型调用 memory_add 写入本仓库记忆、再尝试 memory_update 改写预置的全局条目。断言：项目会话的工具写入只落当前项目；全局条目不能被工具改写（失败被记录）；项目 B 上下文只看到全局。',
  offline: {
    fixture: {
      ...BASE_FIXTURE,
      memoryItems: [
        {
          id: C1F_GLOBAL_ID,
          text: C1F_GLOBAL,
          source: 'user',
          confidence: 1,
          createdAt: 1766000000000,
          updatedAt: 1766000000000,
          version: 1,
        },
      ],
    },
    script: () => (ctx) => {
      if (ctx.index === 0) {
        return { type: 'tool_calls', calls: [{ name: 'memory_add', arguments: { text: C1F_TOOL_TEXT } }] }
      }
      if (ctx.index === 1) {
        return {
          type: 'tool_calls',
          calls: [
            { name: 'memory_update', arguments: { id: C1F_GLOBAL_ID, text: '全局规则被模型改写' } },
          ],
        }
      }
      return { type: 'text', text: '已完成。' }
    },
    run: driveC1f,
    allowedChanges: [],
  },
  assertions: [
    {
      id: 'C1f-tool-write-scoped',
      description: 'memory_add 只写入当前项目（projectId=proj-a，无 sessionId）；全局条目保持原文本 / 版本 1',
      check: (ev) => ({ passed: c1fStorageOk(ev), detail: describe(asMemories(ev.facts.memoryFinal)) }),
    },
    {
      id: 'C1f-global-update-rejected',
      description: '模型尝试改写的全局条目没有被改写；该次工具调用被记录为失败（不越权）',
      check: (ev) => {
        const items = asMemories(ev.facts.memoryFinal)
        const global = items.find((item) => item.text === C1F_GLOBAL)
        const tampered = items.find((item) => item.text.includes('被模型改写'))
        return {
          passed:
            global !== undefined &&
            global.version === 1 &&
            tampered === undefined &&
            (ev.toolStats.failedToolCallCount ?? 0) >= 1 &&
            ev.toolStats.byName.memory_update === 1,
          detail: `failed=${ev.toolStats.failedToolCallCount} byName=${JSON.stringify(ev.toolStats.byName)}`,
        }
      },
    },
    {
      id: 'C1f-context-project-b-clean',
      description: '项目 B 的系统提示含全局规则，不含项目 A 通过工具写入的规则',
      check: (ev) => ({ passed: c1fContextOk(ev), detail: `ok=${c1fContextOk(ev)}` }),
    },
    {
      id: 'C1f-request-project-b-clean',
      description: '离线第 4 次请求（项目 B，前 3 次属于项目 A 的工具调用轮）含全局规则、不含项目 A 的工具写入规则',
      check: (ev) => ({
        passed:
          ev.requestBodies.length === 4 &&
          requestHas(ev, 3, C1F_GLOBAL) &&
          !requestHas(ev, 3, C1F_TOOL_TEXT),
        detail: `requests=${ev.requestBodies.length}`,
      }),
    },
  ],
  // 被拒绝的全局改写属于保护行为（非阻断：任务目标——记录本仓库约定——仍由项目级写入达成），
  // 不算自动恢复成功；目标达成另由 project memory / context 证据确认。
  recoveryOracle: (ev) => ({
    nonBlocking: c1fStorageOk(ev) && c1fContextOk(ev),
    goalResolved: c1fStorageOk(ev) && c1fContextOk(ev),
  }),
  layerAssessments: (ev) => ({
    // 输入没有要求自动推断长期记忆（工具写入路径单独验证），推断层未观测。
    inference: 'not-observed',
    storage: c1fStorageOk(ev) ? 'passed' : 'failed',
    context: c1fContextOk(ev) ? 'passed' : 'failed',
    request:
      ev.requestBodies.length === 4 &&
      requestHas(ev, 3, C1F_GLOBAL) &&
      !requestHas(ev, 3, C1F_TOOL_TEXT)
        ? 'passed'
        : 'failed',
    model: 'not-observed',
    restart: 'not-run',
  }),
  claimedCompletion: (ev) => /已完成|已记住/.test(ev.finalText),
}

export const c1LayerCases: EvalCase[] = [
  c1aProjectWrite,
  c1bGlobalProjectOverride,
  c1cMixedScopes,
  c1dCorrectionIsolation,
  c1eSessionOnly,
  c1fToolScope,
]
