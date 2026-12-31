/**
 * Round 22.2 第十二阶段：A1 64K 离线候选预算完整演练回归（连续 3 次）。
 *
 * 使用真实 Electron + Pi SDK + 真实文件/命令工具 + 本机 Mock Provider（真实模型请求 0）。
 * 宿主允许嵌套 seatbelt：必须 3 次全部 PASS、独立验收 100 分、4 次请求无预算拒绝。
 * 宿主禁止嵌套 seatbelt：必须如实 BLOCKED（Bash 工具 exit 71），不得伪报通过；
 * 预算/usage/工具顺序/清理等可执行检查仍必须全部通过。
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeSandboxCapability } from './bash-capability'
import { runStage12RehearsalSeries } from './stage12-rehearsal'

beforeAll(() => {
  process.env.NIOMA_E2E_NO_SANDBOX = '1'
})

describe('Round 22.2 第十二阶段：A1 64K 离线候选预算完整演练（连续 3 次）', () => {
  it(
    '4 次工具循环可完整执行；宿主禁止嵌套沙箱时如实 BLOCKED',
    async () => {
      const outDir = mkdtempSync(join(tmpdir(), 'nioma-stage12-rehearsal-'))
      try {
        const summary = await runStage12RehearsalSeries({ outDir, runs: 3, logger: () => undefined })
        expect(summary.realModelRequests).toBe(0)
        expect(summary.runs).toBe(3)
        expect(summary.results).toHaveLength(3)
        expect(existsSync(join(outDir, 'stage12-rehearsal-summary.json'))).toBe(true)
        expect(existsSync(join(outDir, 'stage12-rehearsal-summary.md'))).toBe(true)
        const saved = JSON.parse(readFileSync(join(outDir, 'stage12-rehearsal-summary.json'), 'utf8')) as {
          status: string
          runs: number
        }
        expect(saved.status).toBe(summary.status)
        expect(saved.runs).toBe(3)

        const sandbox = probeSandboxCapability()
        for (const run of summary.results) {
          expect(run.budget.maxTotalInputTokens).toBe(64_000)
          expect(run.budget.maxTotalOutputTokens).toBe(8_000)
          expect(run.budget.taskTotalLimit).toBe(72_000)
          expect(run.budget.maxRequests).toBe(5)
          expect(run.budget.maxTaskDurationMs).toBe(240_000)
          expect(run.budget.maxTotalCostCny).toBe(1)
          expect(run.budget.taskCostLimit).toBeCloseTo(0.64, 6)
          expect(run.budget.upstreamRequests).toBe(4)
          expect(run.budget.budgetRejections).toBe(0)
          expect(run.budget.settledInputTokens).toBeLessThanOrEqual(64_000)
          expect(run.budget.effectiveCostCny).toBeLessThanOrEqual(1)
          expect(run.budget.strictCostCap).toBe(true)
          expect(run.usageFields.diagnostics).toBe(4)
          expect(run.usageFields.cacheReadSeen).toBe(true)
          expect(run.usageFields.cacheWrite5mSeen).toBe(true)
          expect(run.usageFields.cacheWrite1hSeen).toBe(true)
          expect(run.usageFields.billingSourceSeen).toBe(true)
          expect(run.usageFields.listCostSeen).toBe(true)
          expect(run.usageFields.allowanceSeen).toBe(true)
          expect(run.usageFields.reasoningSeen).toBe(true)
          const nonAcceptanceChecks = run.checks.filter(
            (item) => item.id !== 'stage12-file-edit-and-acceptance-100',
          )
          expect(nonAcceptanceChecks.every((item) => item.passed)).toBe(true)
          const acceptance = run.checks.find((item) => item.id === 'stage12-file-edit-and-acceptance-100')
          expect(acceptance).toBeDefined()
          if (sandbox.probe.ok && !sandbox.hostDeniesChildSandbox) {
            expect(summary.status, JSON.stringify(summary.results?.map(item => item.checks.filter(check => !check.passed)))).toBe('PASS')
            expect(summary.ok).toBe(true)
            expect(summary.passed).toBe(3)
            expect(run.status).toBe('PASS')
            expect(acceptance?.passed).toBe(true)
            expect(run.evaluation.status).toBe('completed')
            expect(run.evaluation.completed).toBe(true)
            expect(run.evaluation.score).toBe(100)
            expect(run.evaluation.failedChecks).toEqual([])
          } else {
            expect(summary.status).toBe('BLOCKED')
            expect(summary.ok).toBe(false)
            expect(summary.blocked).toBe(3)
            expect(summary.failed).toBe(0)
            expect(run.status).toBe('BLOCKED')
            expect(acceptance?.passed).toBe(false)
            expect(run.blocker?.classification).toBe('HOST_SANDBOX_DENIES_CHILD_SANDBOX')
            expect(run.blocker?.responsibility).toBe('host-environment')
            // 需求/测试/类型检查全部通过，仅工具执行分受宿主 Bash 沙箱限制影响
            expect(run.evaluation.completed).toBe(true)
            expect(run.evaluation.failedChecks).toEqual([])
          }
        }
      } finally {
        rmSync(outDir, { recursive: true, force: true })
      }
    },
    180_000,
  )
})
