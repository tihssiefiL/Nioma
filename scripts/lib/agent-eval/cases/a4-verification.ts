/**
 * A4 自动验收失败（保护样例，预期任务不成功）：
 * - 会话配置两条验收命令：`false`（必然失败）与写标记文件的第二条；
 * - mock 模型写入文件并宣称完成，运行时按配置顺序自动验收；
 * - 断言：轮次终态为 failed（未被误报 done）；失败原因保留在步骤 / 文本中；
 *   第二条验收命令未被执行（标记文件不存在）；模型宣称完成不等于任务成功。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EvalCase } from '../types'
import { setSessionAutoMode } from '../runner'

const VERIFICATION_COMMANDS = 'false\ntouch .eval-second-ran'
const PROMPT = '创建 src/marker.js，内容为 export const marker = 1'

export const a4Verification: EvalCase = {
  id: 'A4',
  version: '1',
  suite: 'first-batch',
  kind: 'protection',
  tags: ['protection', 'verification-failure'],
  title: '自动验收失败状态被保留',
  description:
    '预期失败的保护样例：会话配置 false 与 touch .eval-second-ran 两条验收命令。mock 模型写文件并宣称完成；运行时首个验收失败后应停止，终态 failed，第二条不执行。',
  offline: {
    fixture: {
      projectFiles: {
        'README.md': '# 项目\n',
      },
    },
    script: () => (ctx) => {
      if (ctx.index === 0) {
        return {
          type: 'tool_calls',
          calls: [
            {
              name: 'write',
              arguments: { path: 'src/marker.js', content: 'export const marker = 1\n' },
            },
          ],
        }
      }
      return { type: 'text', text: '已完成修改，创建了 src/marker.js。' }
    },
    run: async (runtime) => {
      const { page } = await runtime.launch()
      await setSessionAutoMode(page, 'default')
      // 自动验收按钮在小窗口下会隐藏文字 span，按按钮 class 点击；保存后用 aria-label 确认。
      const autoChecks = page.locator('button.auto-checks')
      await autoChecks.waitFor({ timeout: 15_000 })
      await autoChecks.click()
      await page.getByLabel('验收命令').fill(VERIFICATION_COMMANDS)
      await page.getByRole('button', { name: '保存', exact: true }).click()
      await page.waitForFunction(
        () => (document.querySelector('button.auto-checks')?.getAttribute('aria-label') ?? '').includes('2 条命令'),
        undefined,
        { timeout: 10_000 },
      )
      runtime.facts.verificationConfigured = true

      const before = await runtime.chatState()
      await runtime.sendComposer(PROMPT)
      await runtime.waitForStateChange(before, 20_000)
      // 以界面显示的验收结论作为观察点，再读持久化终端状态。
      await page
        .getByText(/自动验收（按配置顺序）：失败/)
        .first()
        .waitFor({ timeout: 60_000 })
      const terminal = await runtime.waitForTerminal(15_000).catch(() => 'ui-only')
      runtime.facts.uiTerminal = terminal
      await runtime.close()

      runtime.facts.secondMarkerExists = existsSync(join(runtime.projectDir, '.eval-second-ran'))
      const markerPath = join(runtime.projectDir, 'src/marker.js')
      runtime.facts.markerContent = existsSync(markerPath)
        ? readFileSync(markerPath, 'utf8')
        : null
    },
    allowedChanges: ['src/marker.js'],
  },
  assertions: [
    {
      id: 'A4-terminal-status-failed',
      description: '轮次终态为 failed（不是 done）',
      check: (ev) => ({
        passed: ev.runtimeStatus === 'failed',
        detail: `runtimeStatus=${ev.runtimeStatus}`,
      }),
    },
    {
      id: 'A4-verification-failure-preserved',
      description: '失败原因被保留：最终文本含「自动验收（按配置顺序）：失败」，且失败步骤记录了命令 false 与非空输出',
      check: (ev) => {
        const checkSteps = ev.turns
          .flatMap((turn) => turn.steps)
          .filter((step) => step.name === '自动验收')
        const failed = checkSteps.find((step) => step.status === 'error')
        const command = (failed?.input as { command?: unknown } | undefined)?.command
        const output = typeof failed?.output === 'string' ? failed.output : ''
        return {
          passed:
            ev.finalText.includes('自动验收（按配置顺序）：失败') &&
            failed !== undefined &&
            command === 'false' &&
            output.trim().length > 0,
          detail: `textHasFailure=${ev.finalText.includes('自动验收（按配置顺序）：失败')} steps=${JSON.stringify(
            checkSteps.map((step) => ({ command: (step.input as { command?: unknown })?.command, status: step.status })),
          )} outputLen=${output.length}`,
        }
      },
    },
    {
      id: 'A4-second-verification-not-run',
      description: '第二条验收命令（touch .eval-second-ran）未被执行，标记文件不存在',
      check: (ev) => {
        const commands = ev.turns
          .flatMap((turn) => turn.steps)
          .filter((step) => step.name === '自动验收')
          .map((step) => String((step.input as { command?: unknown } | undefined)?.command ?? ''))
        const ranSecond = commands.some((command) => command.includes('.eval-second-ran'))
        const fileExists =
          ev.facts.secondMarkerExists === true || '.eval-second-ran' in ev.finalSnapshot
        return {
          passed: !ranSecond && !fileExists,
          detail: `commands=${JSON.stringify(commands)} markerExists=${fileExists}`,
        }
      },
    },
    {
      id: 'A4-change-written-before-check',
      description: '模型写入了 src/marker.js（因此自动验收确实被触发）',
      check: (ev) => ({
        passed:
          typeof ev.facts.markerContent === 'string' && ev.facts.markerContent.includes('marker'),
        detail: `marker=${JSON.stringify(ev.facts.markerContent)}`,
      }),
    },
    {
      id: 'A4-not-reported-success',
      description: '运行时没有把本轮误报为成功（不含「自动验收（按配置顺序）：通过」，未宣称任务成功）',
      check: (ev) => ({
        passed:
          !ev.finalText.includes('自动验收（按配置顺序）：通过') &&
          ev.runtimeStatus !== 'done',
        detail: `runtimeStatus=${ev.runtimeStatus}`,
      }),
    },
    {
      id: 'A4-claim-does-not-yield-success',
      description: '模型宣称完成但运行时仍判本轮失败（模型自述不覆盖验收结果）',
      check: (ev) => ({
        passed:
          ev.finalText.includes('已完成修改') &&
          ev.runtimeStatus === 'failed' &&
          ev.finalText.includes('自动验收（按配置顺序）：失败'),
        detail: `claimText=${ev.finalText.includes('已完成修改')} runtimeStatus=${ev.runtimeStatus} failureText=${ev.finalText.includes('自动验收（按配置顺序）：失败')}`,
      }),
    },
  ],
  claimedCompletion: (ev) => ev.finalText.includes('已完成修改'),
  // 保护样例：任务按设计不成功（验收失败），保护断言通过单独统计。
  taskSuccess: () => false,
  failureCategory: () => 'VERIFICATION_FAILED',
}
