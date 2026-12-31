/**
 * Round 22.2 第七阶段：第六阶段真实场景离线闭环回归（真实 Electron + Pi SDK +
 * Recording Proxy + Mock Provider + 真实 Nioma 文件工具）。
 *
 * 需要构建产物 apps/desktop/out/main/index.js（缺失时先构建）。
 * 宿主禁止嵌套 seatbelt 时结果必须为 BLOCKED（Bash 真实执行失败），
 * 不得伪造 Bash 成功；其余离线链路检查必须全部通过。
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveEvalBunExecutable } from './runtime-env'
import { probeSandboxCapability } from './bash-capability'
import { runStage6RehearsalSeries } from './stage6-rehearsal'

const repoRoot = resolve('.')
const outMain = join(repoRoot, 'apps', 'desktop', 'out', 'main', 'index.js')

beforeAll(() => {
  process.env.NIOMA_E2E_NO_SANDBOX = '1'
  if (!existsSync(outMain)) {
    const bun = resolveEvalBunExecutable()
    execFileSync(bun, ['run', 'scripts/run-tool.ts', 'electron-vite', 'build'], {
      cwd: repoRoot,
      stdio: 'ignore',
      timeout: 180_000,
    })
  }
})

describe('Round 22.2 第七阶段：第六阶段场景离线闭环', () => {
  it(
    '真实离线链路可复现（宿主无嵌套 sandbox 权限时如实 BLOCKED）',
    async () => {
      const outDir = mkdtempSync(join(tmpdir(), 'nioma-stage6-rehearsal-test-'))
      try {
        const summary = await runStage6RehearsalSeries({
          outDir,
          runs: 1,
          logger: () => undefined,
        })
        expect(summary.realModelRequests).toBe(0)
        expect(summary.unknownBillingGuardVerified).toBe(true)
        expect(summary.results).toHaveLength(1)
        const run = summary.results[0]!
        const sandbox = probeSandboxCapability()
        const nonBashChecks = run.checks.filter((item) => item.id !== 'bash-real-execution-success')
        expect(nonBashChecks.every((item) => item.passed)).toBe(true)
        const bashCheck = run.checks.find((item) => item.id === 'bash-real-execution-success')
        expect(bashCheck).toBeDefined()
        if (sandbox.probe.ok && !sandbox.hostDeniesChildSandbox) {
          expect(
            summary.status,
            JSON.stringify({ checks: run.checks.filter((item) => !item.passed), failedItems: run.failedItems ?? [] }),
          ).toBe('PASS')
          expect(bashCheck?.passed).toBe(true)
          expect(summary.toolPreflight.ok).toBe(true)
        } else {
          expect(summary.status).toBe('BLOCKED')
          expect(bashCheck?.passed).toBe(false)
          expect(run.blocker?.classification).toBe('HOST_SANDBOX_DENIES_CHILD_SANDBOX')
          expect(run.blocker?.responsibility).toBe('host-environment')
          expect(run.offlineCheck.residualResources).toEqual([])
          expect(run.offlineCheck.cleanup?.ok).toBe(true)
          // 14 项检查中仅 Bash 真实执行为失败，其余（含 tool-followup、无 COST_UNKNOWN、无重试、独立验收）全部通过。
          expect(run.checks.filter((item) => !item.passed).map((item) => item.id)).toEqual([
            'bash-real-execution-success',
          ])
        }
        expect(existsSync(join(outDir, 'stage6-rehearsal-summary.json'))).toBe(true)
        const saved = JSON.parse(readFileSync(join(outDir, 'stage6-rehearsal-summary.json'), 'utf8')) as {
          status: string
        }
        expect(saved.status).toBe(summary.status)
      } finally {
        rmSync(outDir, { recursive: true, force: true })
      }
    },
    120_000,
  )
})
