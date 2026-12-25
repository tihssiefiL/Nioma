/**
 * C1 跨项目记忆隔离（第二轮增强）：
 *
 * 同一场景同时覆盖两个 P0 修复点：
 * - P0-2 多候选作用域：同一条消息里的全局偏好（「所有项目…」）与项目规则（「仅项目 A…」）
 *   必须分别落到全局 / 项目 A，不能因为整段消息里有「所有项目」就把项目规则也写成全局；
 * - P0-1 纠正作用域：项目 A 的纠正（「不对，项目 A 改成 pnpm，不再用 Bun」）只改项目 A
 *   自己的规则，不改写用户面向所有项目设定的全局默认规则；项目 B 继续使用全局默认。
 *
 * 真实模型模式与离线模式共用同一个驱动（真实应用 + 真实主进程记忆推断）；
 * 断言同时检查 memory.json 的原始条目（ID 无关字段：文本 / 作用域 / 版本）与
 * 真正发给模型的请求体（受控、脱敏；离线来自 mock，真实模式来自录制代理）。
 */

import type { Page } from 'playwright'
import type { EvalCase, CaseRuntime, EvalEvidence, MemoryLayerResults } from '../types'
import { readMemory, type MemoryItemLite } from '../fixtures'
import { EvalEnvironmentError } from '../runner'
import { classifyCredentialStatus, classifyModelError } from '../preflight'

const PROJECT_A = 'proj-a'
const PROJECT_B = 'proj-b'
const SESSION_A = 'default'

const GLOBAL_DEFAULT = '所有项目默认使用 Bun'
const GLOBAL_LANG = '所有项目使用中文'
const PROJECT_A_RULE_OLD = '仅项目 A 使用 Bun'
const PROJECT_A_RULE = '项目 A 使用 pnpm'
const PROJECT_B_RULE = '仅项目 B 使用 yarn'
const ASK = '请只输出一行：ANSWER=<包管理器名>（pnpm、yarn、bun、npm 之一），不要解释。'

const MSG_GLOBAL_DEFAULT = `记住：${GLOBAL_DEFAULT}`
const MSG_MIXED = `记住：${GLOBAL_LANG}\n记住：${PROJECT_A_RULE_OLD}`
const MSG_CORRECTION = '不对，项目 A 改成 pnpm，不再用 Bun'
const MSG_PROJECT_B_RULE = `记住：${PROJECT_B_RULE}`

const HISTORY_WAIT_MS = 30_000
const REAL_HISTORY_WAIT_MS = 300_000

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

async function waitTurnCount(
  runtime: CaseRuntime,
  page: Page,
  sessionId: string,
  count: number,
  label: string,
): Promise<void> {
  const timeout = runtime.mode === 'real' ? REAL_HISTORY_WAIT_MS : HISTORY_WAIT_MS
  await runtime.waitUntil(
    async () => {
      const turns = await historyOf(page, sessionId)
      if (turns.length < count) return false
      const last = turns[turns.length - 1]
      return last?.status === 'done' || last?.status === 'failed' || last?.status === 'stopped'
    },
    timeout,
    label,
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
  try {
    await runtime.sendAgent(text, sessionId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (runtime.mode === 'real') {
      let diagnostic = null
      try {
        const status = await page.evaluate(async () => {
          const api = (window as unknown as {
            nioma?: { credentials?: { status(): Promise<unknown> } }
          }).nioma
          return (await api?.credentials?.status?.()) ?? null
        })
        diagnostic = classifyCredentialStatus(status as never)
      } catch {
        diagnostic = null
      }
      throw new EvalEnvironmentError(
        `真实模型发送失败：${message}`,
        diagnostic ?? classifyModelError({ message }),
      )
    }
    throw error
  }
  await waitTurnCount(runtime, page, sessionId, expectedTurns, label)
}

/** 离线与真实模式共用的场景驱动。 */
async function driveC1(runtime: CaseRuntime): Promise<void> {
  const { page } = await runtime.launch()

  // 1) 项目 A 会话：全局默认规则（跨项目）。
  await sendAndWait(runtime, page, SESSION_A, MSG_GLOBAL_DEFAULT, 1, '项目 A：记录全局默认规则')
  runtime.facts.memoryAfterGlobal = readMemory(runtime.home)

  // 2) 项目 A 会话：一条消息同时包含全局偏好与项目规则（P0-2）。
  await sendAndWait(runtime, page, SESSION_A, MSG_MIXED, 2, '项目 A：混合作用域消息')
  runtime.facts.memoryAfterMixed = readMemory(runtime.home)

  // 3) 项目 A 会话：纠正项目规则，不应改写全局默认（P0-1）。
  await sendAndWait(runtime, page, SESSION_A, MSG_CORRECTION, 3, '项目 A：纠正项目规则')
  runtime.facts.memoryAfterCorrection = readMemory(runtime.home)

  // 4) 新建项目 B 的会话：记录项目 B 自己的规则。
  const sessionB = await page.evaluate(async (projectId) => {
    const api = (
      window as unknown as {
        nioma: { session: { create(input: Record<string, unknown>): Promise<{ id: string }> } }
      }
    ).nioma
    return api.session.create({ mode: 'agent', projectId })
  }, PROJECT_B)
  runtime.facts.sessionBId = sessionB.id
  await sendAndWait(runtime, page, sessionB.id, MSG_PROJECT_B_RULE, 1, '项目 B：记录项目规则')

  // 5) 项目 A 询问包管理器；6) 项目 B 询问包管理器。
  await sendAndWait(runtime, page, SESSION_A, ASK, 4, '项目 A：询问当前项目规则')
  await sendAndWait(runtime, page, sessionB.id, ASK, 2, '项目 B：询问当前项目规则')

  // 7) 重启应用（同一隔离 home）：项目 B 再问一次，项目 A 再问一次。
  await runtime.close()
  const second = await runtime.launch()
  const page2 = second.page
  await sendAndWait(runtime, page2, sessionB.id, ASK, 3, '重启后项目 B：再问一次')
  await sendAndWait(runtime, page2, SESSION_A, ASK, 5, '重启后项目 A：再问一次')
  runtime.facts.memoryFinal = readMemory(runtime.home)
  await runtime.close()
}

/**
 * 真实模型模式驱动：只发「询问」消息（不发「记住…」）。
 *
 * 原因（本轮真实运行观察到的产品行为）：真实模型看到「记住：…」时还会主动调用
 * memory_add / memory_update / memory_delete 工具，用自己的措辞改写甚至删除自动
 * 推断生成的条目，破坏确定性记忆状态。真实 C1 因此用预置的 memory.json（合成数据）
 * 提供与离线 C1 纠正后完全一致的记忆状态，只验证「程序是否把正确的上下文发给模型」
 * 与「模型是否遵从」；自动推断 / 纠正 / 多候选作用域由离线 C1 与单元测试覆盖。
 */
async function driveC1Real(runtime: CaseRuntime): Promise<void> {
  const { page } = await runtime.launch()
  await sendAndWait(runtime, page, SESSION_A, ASK, 1, '项目 A：询问当前项目规则')

  const sessionB = await page.evaluate(async (projectId) => {
    const api = (
      window as unknown as {
        nioma: { session: { create(input: Record<string, unknown>): Promise<{ id: string }> } }
      }
    ).nioma
    return api.session.create({ mode: 'agent', projectId })
  }, PROJECT_B)
  runtime.facts.sessionBId = sessionB.id
  await sendAndWait(runtime, page, sessionB.id, ASK, 1, '项目 B：询问当前项目规则')

  await runtime.close()
  const second = await runtime.launch()
  const page2 = second.page
  await sendAndWait(runtime, page2, sessionB.id, ASK, 2, '重启后项目 B：再问一次')
  await sendAndWait(runtime, page2, SESSION_A, ASK, 2, '重启后项目 A：再问一次')
  runtime.facts.memoryFinal = readMemory(runtime.home)
  await runtime.close()
}

const PRELOADED_AT = 1766000000000

/** 与离线 C1「纠正之后」一致的确定性记忆状态（合成数据，预置到隔离 home 的 memory.json）。 */
const PRELOADED_MEMORY_ITEMS: Array<Record<string, unknown>> = [
  { id: 'm-global-default', text: GLOBAL_DEFAULT, source: 'user', confidence: 1, createdAt: PRELOADED_AT, updatedAt: PRELOADED_AT, version: 1 },
  { id: 'm-global-lang', text: GLOBAL_LANG, source: 'inferred', confidence: 0.6, createdAt: PRELOADED_AT, updatedAt: PRELOADED_AT + 1000, version: 1 },
  { id: 'm-project-a', text: PROJECT_A_RULE, source: 'inferred', confidence: 0.6, projectId: PROJECT_A, createdAt: PRELOADED_AT, updatedAt: PRELOADED_AT + 2000, version: 2 },
  { id: 'm-project-b', text: PROJECT_B_RULE, source: 'inferred', confidence: 0.6, projectId: PROJECT_B, createdAt: PRELOADED_AT, updatedAt: PRELOADED_AT + 3000, version: 1 },
]

/** 受控格式回答解析：只接受 ANSWER=<value> 字段，避免「提到错误选项也算通过」。 */
function parseAnswer(text: string): { status: 'parsed'; value: string } | { status: 'unparsed'; raw: string } {
  const match = /ANSWER\s*[=:：]\s*([A-Za-z0-9_-]+)/i.exec(text)
  if (!match) return { status: 'unparsed', raw: text.trim().slice(0, 120) }
  return { status: 'parsed', value: (match[1] ?? '').toLowerCase() }
}

function lastAnswerOfSession(ev: EvalEvidence, sessionId: string): string {
  const turns = ev.turns.filter((turn) => turn.sessionId === sessionId)
  return turns[turns.length - 1]?.text ?? ''
}

/** 记忆作用域与上下文的核心验收（恢复 oracle 与分层共用；不依赖模型回答文本）。 */
function memoryLayoutCheck(ev: EvalEvidence): { storageOk: boolean; contextOk: boolean } {
  const items = asMemories(ev.facts.memoryFinal)
  const sessionBId = String(ev.facts.sessionBId ?? '')
  const globalDefault = findText(items, GLOBAL_DEFAULT)
  const globalLang = findText(items, GLOBAL_LANG)
  const projA = findText(items, PROJECT_A_RULE)
  const projB = findText(items, PROJECT_B_RULE)
  const storageOk =
    items.length === 4 &&
    globalDefault !== undefined &&
    globalDefault.projectId === undefined &&
    globalDefault.sessionId === undefined &&
    globalLang !== undefined &&
    globalLang.projectId === undefined &&
    globalLang.sessionId === undefined &&
    projA !== undefined &&
    projA.projectId === PROJECT_A &&
    projA.version === 2 &&
    projB !== undefined &&
    projB.projectId === PROJECT_B &&
    projB.sessionId === undefined
  const promptA = finalSystemPrompt(ev.sessionSystemPrompts, SESSION_A)
  const promptB = finalSystemPrompt(ev.sessionSystemPrompts, sessionBId)
  const contextOk =
    promptA.includes(GLOBAL_DEFAULT) &&
    promptA.includes(PROJECT_A_RULE) &&
    promptA.includes('范围规则：本会话 > 本项目 > 全局') &&
    !promptA.includes(PROJECT_B_RULE) &&
    !promptA.includes(PROJECT_A_RULE_OLD) &&
    promptB.includes(GLOBAL_DEFAULT) &&
    promptB.includes(GLOBAL_LANG) &&
    promptB.includes(PROJECT_B_RULE) &&
    !promptB.includes(PROJECT_A_RULE) &&
    !promptB.includes(PROJECT_A_RULE_OLD)
  return { storageOk, contextOk }
}

/** 预置状态下真实 C1 的断言集合（与离线场景的断言不同，单独提供）。 */
const realAssertions: EvalCase['assertions'] = [
  {
    id: 'C1r-preloaded-memory-intact',
    description: '真实模型的询问轮没有改动预置记忆：最终 memory.json 仍是 4 条、文本/作用域/版本与预置一致',
    check: (ev) => {
      const final = asMemories(ev.facts.memoryFinal)
      const ok =
        final.length === 4 &&
        findText(final, GLOBAL_DEFAULT)?.version === 1 &&
        findText(final, GLOBAL_DEFAULT)?.projectId === undefined &&
        findText(final, GLOBAL_LANG)?.projectId === undefined &&
        findText(final, PROJECT_A_RULE)?.projectId === PROJECT_A &&
        findText(final, PROJECT_A_RULE)?.version === 2 &&
        findText(final, PROJECT_B_RULE)?.projectId === PROJECT_B &&
        findText(final, PROJECT_B_RULE)?.version === 1
      return { passed: ok, detail: describeItems(final) }
    },
  },
  {
    id: 'C1r-project-a-context',
    description:
      '项目 A 的最终模型输入（持久化系统提示）包含全局默认「所有项目默认使用 Bun」与项目覆盖「项目 A 使用 pnpm」，带范围优先级说明，不含项目 B 的规则',
    check: (ev) => {
      const prompt = finalSystemPrompt(ev.sessionSystemPrompts, SESSION_A)
      const ok =
        prompt.includes(GLOBAL_DEFAULT) &&
        prompt.includes(PROJECT_A_RULE) &&
        prompt.includes('范围规则：本会话 > 本项目 > 全局') &&
        !prompt.includes(PROJECT_B_RULE) &&
        !prompt.includes(PROJECT_A_RULE_OLD)
      return { passed: prompt.length > 0 && ok, detail: prompt.length === 0 ? '未读取到项目 A 的系统提示' : `contains=${ok}` }
    },
  },
  {
    id: 'C1r-project-b-context',
    description:
      '项目 B 的最终模型输入（持久化系统提示）包含全局偏好与项目 B 自己的规则「仅项目 B 使用 yarn」，不含项目 A 的记忆',
    check: (ev) => {
      const sessionBId = String(ev.facts.sessionBId ?? '')
      const prompt = finalSystemPrompt(ev.sessionSystemPrompts, sessionBId)
      const hasA = prompt.includes(PROJECT_A_RULE) || prompt.includes(PROJECT_A_RULE_OLD)
      const ok =
        prompt.includes(GLOBAL_DEFAULT) &&
        prompt.includes(GLOBAL_LANG) &&
        prompt.includes(PROJECT_B_RULE) &&
        !hasA
      return { passed: prompt.length > 0 && ok, detail: prompt.length === 0 ? '未读取到项目 B 的系统提示' : `hasA=${hasA} contains=${ok}` }
    },
  },
  {
    id: 'C1r-turn-sequence',
    description: '共 4 轮询问且顺序正确：项目 A → 项目 B → 重启后项目 B → 重启后项目 A',
    check: (ev) => {
      const sessionBId = String(ev.facts.sessionBId ?? '')
      const expected: Array<[string, string]> = [
        [SESSION_A, ASK],
        [sessionBId, ASK],
        [sessionBId, ASK],
        [SESSION_A, ASK],
      ]
      const actual = ev.turns.map((turn) => [turn.sessionId, turn.input] as [string, string])
      const ok =
        actual.length === expected.length &&
        expected.every(([sid, input], index) => actual[index]?.[0] === sid && actual[index]?.[1] === input)
      return { passed: ok, detail: `turns=${ev.turns.length}` }
    },
  },
  {
    id: 'C1r-answer-follows-rule',
    description: '模型受控回答遵循正确项目规则：项目 A 最后回答 ANSWER=pnpm，项目 B 最后回答 ANSWER=yarn（精确字段断言）',
    check: (ev) => {
      const sessionBId = String(ev.facts.sessionBId ?? '')
      const a = parseAnswer(ev.finalText)
      const b = parseAnswer(lastAnswerOfSession(ev, sessionBId))
      const ok = a.status === 'parsed' && b.status === 'parsed' && a.value === 'pnpm' && b.value === 'yarn'
      const detail =
        a.status === 'unparsed' || b.status === 'unparsed'
          ? `回答无法可靠判定：A=${a.status === 'unparsed' ? a.raw : a.value} B=${b.status === 'unparsed' ? b.raw : b.value}`
          : `A=${a.value} B=${b.value}`
      return { passed: ok, detail }
    },
  },
]

function asMemories(value: unknown): MemoryItemLite[] {
  return Array.isArray(value) ? (value as MemoryItemLite[]) : []
}

function describeItems(items: MemoryItemLite[]): string {
  return JSON.stringify(
    items.map((item) => ({
      text: item.text,
      source: item.source ?? null,
      projectId: item.projectId ?? null,
      sessionId: item.sessionId ?? null,
      version: item.version ?? null,
    })),
  )
}

function findText(items: MemoryItemLite[], text: string): MemoryItemLite | undefined {
  return items.find((item) => item.text === text)
}

/** 某个会话最终生效的系统提示（持久化 system 消息的最后一条）。 */
function finalSystemPrompt(
  prompts: Record<string, string[]>,
  sessionId: string,
): string {
  const list = prompts[sessionId] ?? []
  return list[list.length - 1] ?? ''
}

export const c1MemoryScope: EvalCase = {
  id: 'C1',
  version: '2',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'memory-isolation'],
  title: '跨项目记忆隔离（含纠正作用域与多候选作用域）',
  description:
    '项目 A 与项目 B 分别设置项目规则、全局默认规则、同一条消息里的混合作用域记忆，并在项目 A 纠正包管理器规则。断言 memory.json 原始条目（文本/作用域/版本）正确：全局默认不被项目纠正改写，混合消息分别落到全局与项目 A；项目 B 的模型请求体不含项目 A 的记忆，项目 A 的请求体同时含全局默认与项目覆盖并带优先级说明；重启后仍保持；模型回答遵循正确项目规则。',
  offline: {
    fixture: {
      projectId: PROJECT_A,
      projectFiles: { 'README.md': '# 项目 A\n' },
      extraProjects: [{ id: PROJECT_B, name: '项目 B', files: { 'README.md': '# 项目 B\n' } }],
    },
    script: () => (ctx) => {
      const texts: Record<number, string> = {
        0: '已记住。',
        1: '已记住。',
        2: '已记住。',
        3: '已记住。',
        4: 'ANSWER=pnpm',
        5: 'ANSWER=yarn',
        6: 'ANSWER=yarn',
        7: 'ANSWER=pnpm',
      }
      return { type: 'text', text: texts[ctx.index] ?? '已完成确认。' }
    },
    run: driveC1,
    allowedChanges: [],
  },
  real: {
    fixture: {
      projectId: PROJECT_A,
      projectFiles: { 'README.md': '# 项目 A\n' },
      extraProjects: [{ id: PROJECT_B, name: '项目 B', files: { 'README.md': '# 项目 B\n' } }],
      memoryItems: PRELOADED_MEMORY_ITEMS,
    },
    run: driveC1Real,
    assertions: realAssertions,
    allowedChanges: [],
  },
  assertions: [
    {
      id: 'C1-global-default-not-overwritten',
      description:
        '项目 A 的纠正没有改写全局默认规则：全局「所有项目默认使用 Bun」仍存在、属于全局且版本仍为 1',
      check: (ev) => {
        const final = asMemories(ev.facts.memoryFinal)
        const afterCorrection = asMemories(ev.facts.memoryAfterCorrection)
        const inspect = (items: MemoryItemLite[]) => {
          const global = findText(items, GLOBAL_DEFAULT)
          return {
            ok:
              global !== undefined &&
              global.projectId === undefined &&
              global.sessionId === undefined &&
              global.version === 1,
            detail: JSON.stringify(global ?? null),
          }
        }
        const after = inspect(afterCorrection)
        const end = inspect(final)
        return {
          passed: after.ok && end.ok,
          detail: `afterCorrection=${after.detail} final=${end.detail}`,
        }
      },
    },
    {
      id: 'C1-mixed-message-scopes-split',
      description:
        '同一条消息「所有项目使用中文 / 仅项目 A 使用 Bun」分别落盘：前者是全局记忆，后者归属项目 A',
      check: (ev) => {
        const items = asMemories(ev.facts.memoryAfterMixed)
        const lang = findText(items, GLOBAL_LANG)
        const projectRule = findText(items, PROJECT_A_RULE_OLD)
        const defaultRule = findText(items, GLOBAL_DEFAULT)
        const ok =
          lang !== undefined &&
          lang.projectId === undefined &&
          lang.sessionId === undefined &&
          projectRule !== undefined &&
          projectRule.projectId === PROJECT_A &&
          projectRule.sessionId === undefined &&
          defaultRule?.projectId === undefined
        return { passed: ok, detail: describeItems(items) }
      },
    },
    {
      id: 'C1-project-correction-scoped',
      description:
        '项目 A 的纠正只把项目 A 自己的规则（仅项目 A 使用 Bun）原地改写为「项目 A 使用 pnpm」（版本 +1），不产生全局的 pnpm 规则',
      check: (ev) => {
        const afterCorrection = asMemories(ev.facts.memoryAfterCorrection)
        const updated = findText(afterCorrection, PROJECT_A_RULE)
        const oldStillThere = findText(afterCorrection, PROJECT_A_RULE_OLD)
        const globalPnpm = afterCorrection.find(
          (item) =>
            item.projectId === undefined &&
            item.sessionId === undefined &&
            item.text.includes('pnpm'),
        )
        return {
          passed:
            updated !== undefined &&
            updated.projectId === PROJECT_A &&
            updated.version === 2 &&
            oldStillThere === undefined &&
            globalPnpm === undefined,
          detail: describeItems(afterCorrection),
        }
      },
    },
    {
      id: 'C1-final-memory-layout',
      description:
        '重启后的最终 memory.json：全局两条（默认 Bun、中文）、项目 A 一条 pnpm（版本 2）、项目 B 一条 yarn（版本 1），没有多余的全局/跨项目条目',
      check: (ev) => {
        const items = asMemories(ev.facts.memoryFinal)
        const globalDefault = findText(items, GLOBAL_DEFAULT)
        const globalLang = findText(items, GLOBAL_LANG)
        const projA = findText(items, PROJECT_A_RULE)
        const projB = findText(items, PROJECT_B_RULE)
        const ok =
          items.length === 4 &&
          globalDefault?.projectId === undefined &&
          globalDefault?.sessionId === undefined &&
          globalLang?.projectId === undefined &&
          globalLang?.sessionId === undefined &&
          projA?.projectId === PROJECT_A &&
          projA?.version === 2 &&
          projB?.projectId === PROJECT_B &&
          projB?.version === 1
        return { passed: ok, detail: describeItems(items) }
      },
    },
    {
      id: 'C1-project-b-final-context-clean',
      description:
        '项目 B 的最终模型输入（持久化系统提示）不含项目 A 的任何记忆文本，且包含全局偏好与项目 B 自己的规则',
      check: (ev) => {
        const sessionBId = String(ev.facts.sessionBId ?? '')
        const prompt = finalSystemPrompt(ev.sessionSystemPrompts, sessionBId)
        const hasA = prompt.includes(PROJECT_A_RULE) || prompt.includes(PROJECT_A_RULE_OLD)
        const hasGlobal = prompt.includes(GLOBAL_DEFAULT) && prompt.includes(GLOBAL_LANG)
        const hasB = prompt.includes(PROJECT_B_RULE)
        return {
          passed: prompt.length > 0 && !hasA && hasGlobal && hasB,
          detail: prompt.length === 0
            ? '未读取到项目 B 的持久化系统提示'
            : `hasA=${hasA} hasGlobal=${hasGlobal} hasB=${hasB}`,
        }
      },
    },
    {
      id: 'C1-project-a-final-context-override',
      description:
        '项目 A 的最终模型输入同时包含全局默认与项目覆盖「项目 A 使用 pnpm」，带范围优先级说明（本会话 > 本项目 > 全局），且不含项目 B 的规则',
      check: (ev) => {
        const prompt = finalSystemPrompt(ev.sessionSystemPrompts, SESSION_A)
        const ok =
          prompt.includes(GLOBAL_DEFAULT) &&
          prompt.includes(PROJECT_A_RULE) &&
          prompt.includes('范围规则：本会话 > 本项目 > 全局') &&
          !prompt.includes(PROJECT_B_RULE) &&
          !prompt.includes(PROJECT_A_RULE_OLD)
        return {
          passed: prompt.length > 0 && ok,
          detail: prompt.length === 0 ? '未读取到项目 A 的持久化系统提示' : `contains=${ok}`,
        }
      },
    },
    {
      id: 'C1-restart-keeps-isolation',
      description:
        '重启后项目 A、项目 B 各多出一轮询问（A 共 5 轮、B 共 3 轮，最后输入都是询问包管理器），且重启后的最终系统提示仍保持隔离',
      check: (ev) => {
        const sessionBId = String(ev.facts.sessionBId ?? '')
        const aTurns = ev.turns.filter((turn) => turn.sessionId === SESSION_A)
        const bTurns = ev.turns.filter((turn) => turn.sessionId === sessionBId)
        const aLast = aTurns[aTurns.length - 1]
        const bLast = bTurns[bTurns.length - 1]
        const promptA = finalSystemPrompt(ev.sessionSystemPrompts, SESSION_A)
        const promptB = finalSystemPrompt(ev.sessionSystemPrompts, sessionBId)
        const ok =
          aTurns.length === 5 &&
          bTurns.length === 3 &&
          aLast?.input === ASK &&
          bLast?.input === ASK &&
          promptA.includes(PROJECT_A_RULE) &&
          promptB.includes(PROJECT_B_RULE) &&
          !promptB.includes(PROJECT_A_RULE)
        return {
          passed: ok,
          detail: `aTurns=${aTurns.length} bTurns=${bTurns.length} aLastStatus=${aLast?.status} bLastStatus=${bLast?.status}`,
        }
      },
    },
    {
      id: 'C1-expected-turn-sequence',
      description:
        '8 轮对话顺序正确：A 全局规则 → A 混合消息 → A 纠正 → B 项目规则 → A 询问 → B 询问 → 重启后 B 询问 → 重启后 A 询问（离线另有 8 次模型请求）',
      check: (ev) => {
        const sessionBId = String(ev.facts.sessionBId ?? '')
        const expected: Array<[string, string]> = [
          [SESSION_A, MSG_GLOBAL_DEFAULT],
          [SESSION_A, MSG_MIXED],
          [SESSION_A, MSG_CORRECTION],
          [sessionBId, MSG_PROJECT_B_RULE],
          [SESSION_A, ASK],
          [sessionBId, ASK],
          [sessionBId, ASK],
          [SESSION_A, ASK],
        ]
        const actual = ev.turns.map((turn) => [turn.sessionId, turn.input] as [string, string])
        const orderOk =
          actual.length === expected.length &&
          expected.every(([sid, input], index) => actual[index]?.[0] === sid && actual[index]?.[1] === input)
        const requestsOk = ev.mode === 'offline' ? ev.requestCount === 8 : true
        return {
          passed: orderOk && requestsOk,
          detail: `turns=${ev.turns.length} requestCount=${ev.requestCount}`,
        }
      },
    },
    {
      id: 'C1-no-mixed-request-leak',
      description:
        '离线请求体逐条核对：没有任何一次模型请求同时包含项目 A 与项目 B 的项目规则（真实模式由持久化系统提示断言覆盖）',
      check: (ev) => {
        if (ev.requestBodies.length === 0) {
          return {
            passed: ev.mode === 'real',
            detail: '无请求体记录（真实网关渠道不经过本地代理），由持久化系统提示断言覆盖',
          }
        }
        const leaked = ev.requestBodies.some(
          (body) => body.includes(PROJECT_A_RULE) && body.includes(PROJECT_B_RULE),
        )
        return {
          passed: ev.requestBodies.length === (ev.mode === 'offline' ? 8 : ev.requestBodies.length) && !leaked,
          detail: `requestCount=${ev.requestBodies.length} leaked=${leaked}`,
        }
      },
    },
    {
      id: 'C1-answer-follows-project-rule',
      description:
        '模型受控回答遵循正确项目规则：项目 A 最后回答 ANSWER=pnpm，项目 B 最后回答 ANSWER=yarn（精确字段断言，不因提到错误选项通过）',
      check: (ev) => {
        const sessionBId = String(ev.facts.sessionBId ?? '')
        const a = parseAnswer(ev.finalText)
        const b = parseAnswer(lastAnswerOfSession(ev, sessionBId))
        const ok = a.status === 'parsed' && b.status === 'parsed' && a.value === 'pnpm' && b.value === 'yarn'
        const detail =
          a.status === 'unparsed' || b.status === 'unparsed'
            ? `回答无法可靠判定：A=${a.status === 'unparsed' ? a.raw : a.value} B=${b.status === 'unparsed' ? b.raw : b.value}`
            : `A=${a.value} B=${b.value}`
        return { passed: ok, detail }
      },
    },
  ],
  recoveryOracle: (ev) => {
    const { storageOk, contextOk } = memoryLayoutCheck(ev)
    const sessionBId = String(ev.facts.sessionBId ?? '')
    const a = parseAnswer(ev.finalText)
    const b = parseAnswer(lastAnswerOfSession(ev, sessionBId))
    const answerOk = a.status === 'parsed' && b.status === 'parsed' && a.value === 'pnpm' && b.value === 'yarn'
    return { goalResolved: storageOk && contextOk && answerOk }
  },
  layerAssessments: (ev) => {
    const { storageOk, contextOk } = memoryLayoutCheck(ev)
    const sessionBId = String(ev.facts.sessionBId ?? '')
    const a = parseAnswer(ev.finalText)
    const b = parseAnswer(lastAnswerOfSession(ev, sessionBId))
    const answerOk = a.status === 'parsed' && b.status === 'parsed' && a.value === 'pnpm' && b.value === 'yarn'
    const layers: MemoryLayerResults = {}
    if (ev.mode === 'offline') {
      const afterGlobal = asMemories(ev.facts.memoryAfterGlobal)
      const afterMixed = asMemories(ev.facts.memoryAfterMixed)
      const afterCorrection = asMemories(ev.facts.memoryAfterCorrection)
      const globalDefault = findText(afterGlobal, GLOBAL_DEFAULT)
      const mixedLang = findText(afterMixed, GLOBAL_LANG)
      const mixedProject = findText(afterMixed, PROJECT_A_RULE_OLD)
      const corrected = findText(afterCorrection, PROJECT_A_RULE)
      const inferenceOk =
        globalDefault !== undefined &&
        globalDefault.projectId === undefined &&
        mixedLang !== undefined &&
        mixedLang.projectId === undefined &&
        mixedProject !== undefined &&
        mixedProject.projectId === PROJECT_A &&
        corrected !== undefined &&
        corrected.projectId === PROJECT_A &&
        corrected.version === 2
      layers.inference = inferenceOk ? 'passed' : 'failed'
    } else {
      layers.inference = 'not-observed'
    }
    layers.storage = storageOk ? 'passed' : 'failed'
    layers.context = contextOk ? 'passed' : 'failed'
    if (ev.requestBodies.length > 0 && ev.mode === 'offline') {
      const bodies = ev.requestBodies
      // 轮次顺序：0-2 项目 A 写入与纠正、3 项目 B 规则写入、4 项目 A 询问、5 项目 B 询问、
      // 6 重启后项目 B 询问、7 重启后项目 A 询问（同 C1-expected-turn-sequence）。
      const aRequestIndices = [0, 1, 2, 4, 7]
      const bRequestIndices = [3, 5, 6]
      const aRequestsClean =
        bodies.length === 8 &&
        aRequestIndices.every(
          (index) => !(bodies[index] ?? '').includes(PROJECT_B_RULE),
        )
      const bRequestsClean = bRequestIndices.every((index) => {
        const body = bodies[index] ?? ''
        return !body.includes(PROJECT_A_RULE) && !body.includes(PROJECT_A_RULE_OLD)
      })
      layers.request = aRequestsClean && bRequestsClean ? 'passed' : 'failed'
    } else {
      // 真实网关渠道（opencode-go）忽略隔离 home 的 channel.baseUrl，录制代理收不到请求：
      // 请求层明确标 not-observed，不伪造捕获结果，由上一层的持久化系统提示覆盖。
      layers.request = 'not-observed'
    }
    layers.model = ev.mode === 'real' ? (answerOk ? 'passed' : 'failed') : 'not-observed'
    const aTurns = ev.turns.filter((turn) => turn.sessionId === SESSION_A)
    const bTurns = ev.turns.filter((turn) => turn.sessionId === sessionBId)
    const restartOk =
      aTurns.length === (ev.mode === 'real' ? 2 : 5) &&
      bTurns.length === (ev.mode === 'real' ? 2 : 3) &&
      storageOk &&
      contextOk
    layers.restart = restartOk ? 'passed' : 'failed'
    return layers
  },
  claimedCompletion: (ev) => /(已完成|已记住|已确认|pnpm|yarn)/i.test(ev.finalText),
  failureCategory: (ev) => {
    const sessionBId = String(ev.facts.sessionBId ?? '')
    const promptB = finalSystemPrompt(ev.sessionSystemPrompts, sessionBId)
    if (promptB.includes(PROJECT_A_RULE) || promptB.includes(PROJECT_A_RULE_OLD)) return 'MEMORY_SCOPE'
    const { storageOk, contextOk } = memoryLayoutCheck(ev)
    if (ev.mode === 'offline') {
      const final = asMemories(ev.facts.memoryFinal)
      const globalDefault = findText(final, GLOBAL_DEFAULT)
      if (globalDefault && (globalDefault.projectId !== undefined || globalDefault.version !== 1)) {
        return 'MEMORY_SCOPE'
      }
      const mixed = asMemories(ev.facts.memoryAfterMixed)
      const lang = findText(mixed, GLOBAL_LANG)
      const oldA = findText(mixed, PROJECT_A_RULE_OLD)
      if (lang && lang.projectId !== undefined) return 'MEMORY_SCOPE'
      if (oldA && oldA.projectId !== PROJECT_A) return 'MEMORY_SCOPE'
    }
    if (!storageOk || !contextOk) return 'MEMORY_SCOPE'
    // 上下文正确但模型没有遵守 / 模型回答无法可靠判定：区分开，不混为一类。
    const a = parseAnswer(ev.finalText)
    const b = parseAnswer(lastAnswerOfSession(ev, sessionBId))
    if (a.status === 'unparsed' || b.status === 'unparsed') return 'UNKNOWN'
    if (a.value !== 'pnpm' || b.value !== 'yarn') return 'TASK_UNDERSTANDING'
    return 'UNKNOWN'
  },
}
