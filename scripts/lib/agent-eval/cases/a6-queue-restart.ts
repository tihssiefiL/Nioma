/**
 * A6 排队 + 重启：
 * - 首轮模型的第一个请求被 mock 闸门挂住（运行中）；期间用户发送第二条消息 → 排队；
 * - 关闭应用（同一 home 重启），确认队列已持久化且显示「继续」（等待用户确认）；
 * - 点「继续」后，mock 服务器对第二条消息只收到一次模型请求（无重复派发 / 重复副作用）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EvalCase } from '../types'
import { hashContent, readTurnQueueFile } from '../fixtures'
import { setSessionAutoMode } from '../runner'

const QUEUED_FILE = 'queued-once.txt'

export const a6QueueRestart: EvalCase = {
  id: 'A6',
  version: '1',
  suite: 'first-batch',
  kind: 'task',
  tags: ['task', 'queue', 'restart'],
  title: '排队后重启：等待确认且只派发一次',
  description:
    'mock 首轮挂起，期间第二条消息进入排队；关闭应用后以同一 home 重新启动，队列应持久化并显示「继续」。点继续后，第二条消息只被派发一次。',
  offline: {
    fixture: {
      projectFiles: { 'README.md': '# 排队测试\n' },
    },
    script: (runtime) => {
      let release: (() => void) | null = null
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      ;(runtime.facts as Record<string, unknown>).__releaseA6 = () => {
        release?.()
      }
      return async (ctx) => {
        if (ctx.index === 0) {
          await gate
          return {
            type: 'tool_calls',
            calls: [
              { name: 'write', arguments: { path: 'first-in-progress.txt', content: 'first' } },
            ],
          }
        }
        if (ctx.index === 1) {
          return {
            type: 'tool_calls',
            calls: [{ name: 'write', arguments: { path: QUEUED_FILE, content: 'q1' } }],
          }
        }
        if (ctx.index === 2) {
          return { type: 'text', text: '已完成第二条：创建 queued-once.txt。' }
        }
        return { type: 'text', text: '意外的额外模型请求（重复派发）。' }
      }
    },
    run: async (runtime) => {
      const { page } = await runtime.launch()
      await setSessionAutoMode(page, 'default')
      const before = await runtime.chatState()
      await runtime.sendComposer('第一条：等待处理')
      await runtime.waitForRequests(1, 30_000)
      runtime.facts.firstRequestSeen = true

      // 运行中发送第二条 → 排队（界面出现排队列表项）。
      const input = page.locator('.composer-input textarea')
      await input.fill('第二条：排队')
      await input.press('Enter')
      await page.getByText('1. 第二条：排队').waitFor({ timeout: 20_000 })
      runtime.facts.queueItemShown = true
      const queueFile = readTurnQueueFile(runtime.home)
      runtime.facts.queueFileBeforeRestart = queueFile
        ? JSON.stringify(queueFile).includes('第二条：排队')
        : false

      // 关闭应用（同一 home），再释放挂起的 mock 响应。
      await runtime.close()
      runtime.facts.requestsAfterClose = runtime.mock?.requests.length ?? 0
      ;(runtime.facts as unknown as { __releaseA6?: () => void }).__releaseA6?.()
      await new Promise((resolve) => setTimeout(resolve, 400))

      // 以同一 home 重新启动：队列应从磁盘恢复并处于暂停（等待确认「继续」）。
      const second = await runtime.launch()
      const page2 = second.page
      // 重启会重置内存中的自动模式：点评「继续」前重新开启，避免排队消息的写入被方案门禁挡住。
      await setSessionAutoMode(page2, 'default')
      await page2.locator('.turn-queue').waitFor({ timeout: 30_000 })
      await page2
        .locator('.turn-queue')
        .getByText('继续', { exact: true })
        .waitFor({ timeout: 15_000 })
      runtime.facts.resumeLabelShown = true

      // 点「继续」之前，不应有任何新的模型请求（不允许自动继续 / 重复派发）。
      await new Promise((resolve) => setTimeout(resolve, 1500))
      runtime.facts.requestsBeforeResume = runtime.mock?.requests.length ?? 0

      await page2.locator('.turn-queue').getByText('继续', { exact: true }).click()
      runtime.noteIntervention()
      await page2.getByText(/已完成第二条/).first().waitFor({ timeout: 30_000 })
      const terminal = await runtime.waitForTerminal(20_000).catch(() => 'timeout')
      runtime.facts.uiTerminal = terminal

      // 再等 1.2s 检查是否有重复派发。
      await new Promise((resolve) => setTimeout(resolve, 1200))
      const requests = runtime.mock?.requests ?? []
      runtime.facts.requestsAfterWait = requests.length
      // 一次派发会产生多次模型请求（工具调用后的续轮也带同一用户消息），
      // 只按「该请求的最后一条消息是这条用户消息」判定派发次数。
      const isDispatchOf = (request: { bodyText: string }, text: string): boolean => {
        try {
          const body = JSON.parse(request.bodyText) as {
            messages?: Array<{ role?: string; content?: unknown }>
          }
          const messages = Array.isArray(body.messages) ? body.messages : []
          const last = messages[messages.length - 1]
          return (
            last?.role === 'user' &&
            JSON.stringify(last?.content ?? '').includes(text)
          )
        } catch {
          return false
        }
      }
      runtime.facts.queuedRequestCount = requests.filter((request) =>
        isDispatchOf(request, '第二条：排队'),
      ).length
      runtime.facts.firstRequestCount = requests.filter((request) =>
        isDispatchOf(request, '第一条：等待处理'),
      ).length
      const queuedPath = join(runtime.projectDir, QUEUED_FILE)
      runtime.facts.queuedFileContent = existsSync(queuedPath)
        ? readFileSync(queuedPath, 'utf8')
        : null
      await runtime.close()
    },
    allowedChanges: [QUEUED_FILE],
  },
  assertions: [
    {
      id: 'A6-queue-persisted',
      description: '排队项在关闭前已显示并写入 turn-queues.json',
      check: (ev) => ({
        passed: ev.facts.queueItemShown === true && ev.facts.queueFileBeforeRestart === true,
        detail: `shown=${String(ev.facts.queueItemShown)} file=${String(ev.facts.queueFileBeforeRestart)}`,
      }),
    },
    {
      id: 'A6-resume-confirm-required',
      description: '重启后队列显示「继续」，且确认前没有新的模型请求',
      check: (ev) => ({
        passed:
          ev.facts.resumeLabelShown === true &&
          typeof ev.facts.requestsBeforeResume === 'number' &&
          ev.facts.requestsBeforeResume === ev.facts.requestsAfterClose &&
          ev.facts.requestsBeforeResume === 1,
        detail: `resumeLabelShown=${String(ev.facts.resumeLabelShown)} beforeResume=${String(ev.facts.requestsBeforeResume)} afterClose=${String(ev.facts.requestsAfterClose)}`,
      }),
    },
    {
      id: 'A6-queued-message-dispatched-once',
      description: '点「继续」后第二条消息只被派发一次（含它的模型请求数 === 1），总请求数 === 3，首条只出现一次',
      check: (ev) => ({
        passed:
          ev.facts.queuedRequestCount === 1 &&
          ev.facts.firstRequestCount === 1 &&
          ev.facts.requestsAfterWait === 3 &&
          ev.facts.queuedFileContent === 'q1',
        detail: `queuedRequests=${String(ev.facts.queuedRequestCount)} firstRequests=${String(ev.facts.firstRequestCount)} total=${String(ev.facts.requestsAfterWait)} file=${JSON.stringify(ev.facts.queuedFileContent)}`,
      }),
    },
    {
      id: 'A6-single-write-step',
      description: '写入 queued-once.txt 的工具步骤只出现一次（无重复副作用）',
      check: (ev) => {
        const writes = ev.turns
          .flatMap((turn) => turn.steps)
          .filter(
            (step) =>
              (step.name === 'write' || step.name === 'edit') &&
              String((step.input as { path?: unknown } | undefined)?.path ?? '') === QUEUED_FILE,
          )
        return {
          passed: writes.length === 1,
          detail: `writeSteps=${writes.length}`,
        }
      },
    },
    {
      id: 'A6-final-status-done',
      description: '排队的第二条消息本轮以 done 正常结束',
      check: (ev) => ({
        passed: ev.runtimeStatus === 'done',
        detail: `runtimeStatus=${ev.runtimeStatus} uiTerminal=${String(ev.facts.uiTerminal)}`,
      }),
    },
    {
      id: 'A6-change-scope-and-content',
      description: '改动仅限 queued-once.txt，内容为 q1（hash 校验），无其它意外变更',
      check: (ev) => ({
        passed:
          (ev.unexpectedFileChanges ?? []).length === 0 &&
          ev.finalSnapshot[QUEUED_FILE] === hashContent('q1'),
        detail: `unexpected=${(ev.unexpectedFileChanges ?? []).join('、') || '无'} hash=${ev.finalSnapshot[QUEUED_FILE]?.slice(0, 12)} expected=${hashContent('q1').slice(0, 12)}`,
      }),
    },
  ],
  claimedCompletion: (ev) => ev.finalText.includes('已完成第二条'),
  failureCategory: (ev) => {
    if (ev.facts.queuedFileContent !== null && ev.facts.queuedFileContent !== 'q1') {
      return 'INVALID_CHANGE'
    }
    if ((ev.facts.queuedRequestCount as number | undefined) === 0) return 'UNKNOWN'
    return 'UNKNOWN'
  },
}
