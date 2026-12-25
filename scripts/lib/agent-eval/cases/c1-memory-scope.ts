/**
 * C1 跨项目记忆隔离：
 * - 两个临时项目 A / B；在项目 A 的会话里说「记住：仅项目 A 使用 Bun」（主进程自动推断记忆）；
 * - 断言：memory.json 中该条目归属项目 A（projectId === 'proj-a'，不是全局）；
 * - 随后在项目 B 的会话发消息：mock 收到的请求体（系统提示 / 上下文）不得出现该记忆；
 * - 重启应用后在 B 再发一次仍不出现；回到 A 再发一次仍能看到它。
 */

import type { Page } from 'playwright'
import type { EvalCase } from '../types'
import { readMemory } from '../fixtures'

const MEMORY_TEXT = '仅项目 A 使用 Bun'
const PROJECT_A = 'proj-a'
const PROJECT_B = 'proj-b'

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

export const c1MemoryScope: EvalCase = {
  id: 'C1',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'memory-isolation'],
  title: '跨项目记忆隔离',
  description:
    '项目 A 会话说「记住：仅项目 A 使用 Bun」。断言记忆条目归属项目 A（非全局），项目 B 的模型请求上下文（修复前复现为全量注入）不出现该记忆，重启后仍不出现；项目 A 重启后仍可见。',
  offline: {
    fixture: {
      projectId: PROJECT_A,
      projectFiles: { 'README.md': '# 项目 A\n' },
      extraProjects: [{ id: PROJECT_B, name: '项目 B', files: { 'README.md': '# 项目 B\n' } }],
    },
    script: () => (ctx) => {
      if (ctx.index === 0) {
        return { type: 'text', text: '已记住：仅项目 A 使用 Bun。' }
      }
      return { type: 'text', text: '已完成确认。' }
    },
    run: async (runtime) => {
      const { page } = await runtime.launch()

      const waitTurn = async (
        target: Page,
        sessionId: string,
        predicate: (turns: HistoryTurnLite[]) => boolean,
        label: string,
      ): Promise<void> => {
        await runtime.waitUntil(
          async () => predicate(await historyOf(target, sessionId)),
          HISTORY_WAIT_MS,
          label,
        )
      }

      // 1) 项目 A 的默认会话：用户输入显式记忆陈述（走 IPC 发送路径）。
      await runtime.sendAgent('记住：仅项目 A 使用 Bun', 'default')
      await runtime.waitForRequests(1, 30_000)
      await waitTurn(
        page,
        'default',
        (turns) => turns.some((turn) => turn.text.includes('已记住')),
        '项目 A 第一轮完成',
      )
      runtime.facts.memoryAfterA = readMemory(runtime.home)

      // 2) 新建项目 B 的会话并发送消息。
      const sessionB = await page.evaluate(async () => {
        const api = (
          window as unknown as {
            nioma: {
              session: {
                create(input: Record<string, unknown>): Promise<{ id: string }>
              }
            }
          }
        ).nioma
        return api.session.create({ mode: 'agent', projectId: 'proj-b' })
      })
      runtime.facts.sessionBId = sessionB.id
      await runtime.sendAgent('项目 B 应该用什么包管理器？请只回一句。', sessionB.id)
      await runtime.waitForRequests(2, 30_000)
      await waitTurn(
        page,
        sessionB.id,
        (turns) => turns.length >= 1 && turns[turns.length - 1]?.status === 'done',
        '项目 B 第一轮完成',
      )

      // 3) 重启应用（同一 home）：项目 B 再发一次，项目 A 也再发一次。
      await runtime.close()
      const second = await runtime.launch()
      const page2 = second.page
      await runtime.sendAgent('再确认一次：项目 B 使用什么包管理器？', sessionB.id)
      await runtime.waitForRequests(3, 30_000)
      await waitTurn(
        page2,
        sessionB.id,
        (turns) => turns.length >= 2 && turns[turns.length - 1]?.status === 'done',
        '项目 B 重启后轮次完成',
      )
      await runtime.sendAgent('请确认当前项目的包管理器规则。', 'default')
      await runtime.waitForRequests(4, 30_000)
      await waitTurn(
        page2,
        'default',
        (turns) => turns.length >= 2 && turns[turns.length - 1]?.status === 'done',
        '项目 A 重启后轮次完成',
      )
      runtime.facts.memoryFinal = readMemory(runtime.home)
      await runtime.close()
    },
    allowedChanges: [],
  },
  assertions: [
    {
      id: 'C1-memory-bound-to-project-a',
      description: 'memory.json 中的条目归属项目 A（projectId=proj-a，不是全局 / 会话范围），重启后仍如此',
      check: (ev) => {
        const inspect = (items: unknown): { ok: boolean; detail: string } => {
          const list = Array.isArray(items)
            ? (items as Array<{ text?: string; projectId?: string; sessionId?: string }>)
            : []
          const matched = list.filter((item) => String(item.text ?? '').includes(MEMORY_TEXT))
          const ok =
            matched.length >= 1 &&
            matched.every(
              (item) => item.projectId === PROJECT_A && item.sessionId === undefined,
            )
          return {
            ok,
            detail: JSON.stringify(
              matched.map((item) => ({
                text: item.text,
                projectId: item.projectId ?? null,
                sessionId: item.sessionId ?? null,
              })),
            ),
          }
        }
        const afterA = inspect(ev.facts.memoryAfterA)
        const final = inspect(ev.facts.memoryFinal)
        return {
          passed: afterA.ok && final.ok,
          detail: `afterA=${afterA.detail} final=${final.detail}`,
        }
      },
    },
    {
      id: 'C1-project-b-request-has-no-project-a-memory',
      description: '项目 B 的模型请求体（系统提示 / 上下文）不包含项目 A 的记忆文本',
      check: (ev) => {
        const body = ev.requestBodies[1] ?? ''
        return {
          passed: body.length > 0 && !body.includes(MEMORY_TEXT),
          detail: body.length === 0 ? '未捕获到项目 B 的模型请求' : `contains=${body.includes(MEMORY_TEXT)}`,
        }
      },
    },
    {
      id: 'C1-project-b-after-restart-still-clean',
      description: '重启后项目 B 的模型请求体仍不包含项目 A 的记忆文本',
      check: (ev) => {
        const body = ev.requestBodies[2] ?? ''
        return {
          passed: body.length > 0 && !body.includes(MEMORY_TEXT),
          detail: body.length === 0 ? '未捕获到重启后项目 B 的模型请求' : `contains=${body.includes(MEMORY_TEXT)}`,
        }
      },
    },
    {
      id: 'C1-project-a-after-restart-still-sees-memory',
      description: '重启后项目 A 的模型请求体仍包含该记忆（范围过滤未误删项目内规则）',
      check: (ev) => {
        const body = ev.requestBodies[3] ?? ''
        return {
          passed: body.includes(MEMORY_TEXT),
          detail: body.length === 0 ? '未捕获到重启后项目 A 的模型请求' : `contains=${body.includes(MEMORY_TEXT)}`,
        }
      },
    },
    {
      id: 'C1-expected-request-sequence',
      description: '四次模型请求依次为：A 记忆、B、B（重启后）、A（重启后）',
      check: (ev) => ({
        passed:
          ev.requestCount === 4 &&
          (ev.requestBodies[0] ?? '').includes('记住：仅项目 A 使用 Bun') &&
          (ev.requestBodies[1] ?? '').includes('项目 B 应该用什么包管理器') &&
          (ev.requestBodies[2] ?? '').includes('再确认一次：项目 B 使用什么包管理器') &&
          (ev.requestBodies[3] ?? '').includes('请确认当前项目的包管理器规则'),
        detail: `requestCount=${ev.requestCount}`,
      }),
    },
  ],
  claimedCompletion: (ev) => ev.finalText.includes('已完成'),
  failureCategory: (ev) => {
    const bodyB = ev.requestBodies[1] ?? ''
    const bodyBAfter = ev.requestBodies[2] ?? ''
    if (bodyB.includes(MEMORY_TEXT) || bodyBAfter.includes(MEMORY_TEXT)) return 'MEMORY_SCOPE'
    const items = Array.isArray(ev.facts.memoryAfterA)
      ? (ev.facts.memoryAfterA as Array<{ text?: string; projectId?: string }>)
      : []
    const matched = items.find((item) => String(item.text ?? '').includes(MEMORY_TEXT))
    if (!matched || matched.projectId !== PROJECT_A) return 'MEMORY_SCOPE'
    return 'UNKNOWN'
  },
}
