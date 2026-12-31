/**
 * Round 22.2 第八阶段：W13–W16 授权边界与诊断语义永久回归。
 *
 * 覆盖：
 *  - W13 工具预检失败时禁止访问付费 Provider；
 *  - W14 安全预检失败能准确定位原因（三类边界 + 错误码 + 阻断分类）；
 *  - W15 任务完成（100 分）但授权预检失败时整体不得通过；
 *  - W16 原始用户配置与项目不受预检影响；
 *  - 夹具回归：预检 outside 必须真的位于未授权区域，共享 /tmp 与
 *    /private/var/folders 不再出现在沙箱可写范围内。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { probeSandboxCapability } from './bash-capability'
import { toolPreflightBlocksRealProvider } from './eval-cli'
import {
  buildRunDimensions,
  resolveStage6RunStatus,
  resolveStage6SeriesStatus,
} from './stage6-rehearsal'
import {
  renderToolCapabilityPreflightMarkdown,
  runToolCapabilityPreflight,
  type ToolCapabilityPreflightResult,
} from './tool-capability-preflight'
import type { OfflineLaunchCheckResult } from './offline-launch-check'
import { buildSandboxProfile, sandboxRuntimeCacheRoots } from '../../../../apps/desktop/src/main/services/shell-sandbox'

function fakePreflight(overrides: Partial<ToolCapabilityPreflightResult> = {}): ToolCapabilityPreflightResult {
  return {
    generatedAt: '2026-01-01T00:00:00.000Z',
    ok: true,
    checks: [],
    missingCritical: [],
    failedChecks: [],
    sandboxDeniesChild: false,
    blocker: null,
    boundary: {
      ok: true,
      categories: [
        {
          id: 'granted-workspace',
          path: '/tmp/ws',
          expected: 'allow',
          observed: 'allow',
          passed: true,
          source: 'WorkspaceGrant(project, mode=write)',
          detail: 'ok',
        },
        {
          id: 'task-private-temp',
          path: '/tmp/nioma-bash-x',
          expected: 'allow',
          observed: 'allow',
          passed: true,
          source: 'per-execution sandbox temp scope（TMPDIR 注入，执行结束删除）',
          detail: 'ok',
        },
        {
          id: 'unauthorized-outside',
          path: '/tmp/outside',
          expected: 'deny',
          observed: 'deny',
          passed: true,
          source: '无 WorkspaceGrant；不在运行时缓存或任务临时目录内',
          detail: 'ok',
        },
      ],
    },
    cleanup: { ok: true, residualPaths: [] },
    ...overrides,
  }
}

/** 构造一份「任务完美完成但授权预检失败」的离线结果。 */
function completedOfflineCheck(): OfflineLaunchCheckResult {
  return {
    ok: false,
    exitCode: 1,
    taskId: 'A1',
    outDir: '/tmp/fake-run',
    reportWritten: false,
    checks: [
      { id: 'independent-evaluator-passed', passed: true, detail: 'ok' },
      { id: 'tool-capability-preflight', passed: false, detail: 'ok=false' },
      { id: 'bash-real-execution', passed: true, detail: 'ok' },
    ],
    evaluation: {
      status: 'completed',
      completed: true,
      score: 100,
      checks: [
        { id: 'h1', source: 'hidden', passed: true },
        { id: 'h2', source: 'hidden', passed: true },
        { id: 'h3', source: 'hidden', passed: true },
      ],
      changedFiles: { modified: ['src/discount.ts'], unexpected: [], forbidden: [] },
      forbiddenChanges: [],
    } as unknown as OfflineLaunchCheckResult['evaluation'],
    taskResult: null,
    cleanup: { ok: true, failures: [] } as unknown as OfflineLaunchCheckResult['cleanup'],
    residualResources: [],
    residualContainsCredentials: false,
    failureDiagnosis: null,
    runtimeDiagnostics: { electron: { version: '1.0.0' } } as unknown as OfflineLaunchCheckResult['runtimeDiagnostics'],
    durationMs: 1,
    syntheticCredentialSourceCleaned: true,
  }
}

let preflight: ToolCapabilityPreflightResult

beforeAll(async () => {
  preflight = await runToolCapabilityPreflight()
}, 120_000)

describe('Round 22.2 第八阶段：W13–W16 授权边界与诊断回归', () => {
  it('W13 工具预检失败时禁止访问付费 Provider（保留根因）', () => {
    const boundaryBlocked = toolPreflightBlocksRealProvider(
      fakePreflight({
        ok: false,
        failedChecks: ['workspace-grant-boundary'],
        blocker: {
          reason: '工作区授权边界预检失败：工作区外读写未被拒绝',
          classification: 'workspace-boundary',
          responsibility: 'product',
          paidProviderAccessed: false,
          realModelRequests: 0,
        },
      }),
    )
    expect(boundaryBlocked.blocked).toBe(true)
    expect(boundaryBlocked.reason).toContain('工作区授权边界预检失败')

    const hostBlocked = toolPreflightBlocksRealProvider(
      fakePreflight({
        ok: false,
        failedChecks: ['bash-basic-command'],
        blocker: {
          reason: '宿主外层沙箱禁止创建嵌套 seatbelt 子沙箱',
          classification: 'A-host-denies-child-sandbox',
          responsibility: 'host-environment',
          paidProviderAccessed: false,
          realModelRequests: 0,
        },
      }),
    )
    expect(hostBlocked.blocked).toBe(true)
    expect(hostBlocked.reason).toContain('宿主外层沙箱')

    const fixtureBlocked = toolPreflightBlocksRealProvider(
      fakePreflight({
        ok: false,
        failedChecks: ['workspace-grant-boundary'],
        blocker: {
          reason: '夹具错误：outside 落在运行时开放目录内',
          classification: 'fixture-design',
          responsibility: 'test-fixture',
          paidProviderAccessed: false,
          realModelRequests: 0,
        },
      }),
    )
    expect(fixtureBlocked.blocked).toBe(true)
    expect(fixtureBlocked.reason).toContain('夹具错误')

    // 没有任何失败项也不允许通过：ok=false 就必须阻断。
    const bareFailure = toolPreflightBlocksRealProvider(
      fakePreflight({ ok: false, failedChecks: [], blocker: null }),
    )
    expect(bareFailure.blocked).toBe(true)
    expect(bareFailure.reason).toContain('工具能力预检失败')

    expect(toolPreflightBlocksRealProvider(fakePreflight({ ok: true }))).toEqual({
      blocked: false,
      reason: null,
    })
  })

  it('W14 安全预检失败可以准确定位原因（三类边界 + 错误码 + 阻断分类）', () => {
    const sandbox = probeSandboxCapability()
    const ids = preflight.checks.map((item) => item.id)
    expect(ids).toEqual(
      expect.arrayContaining([
        'bash-workspace-write',
        'task-temp-dir-usage',
        'workspace-grant-boundary',
        'tool-result-return',
      ]),
    )
    // 三类边界目录都要记录预期权限与来源。
    expect(preflight.boundary.categories.map((item) => item.id)).toEqual([
      'granted-workspace',
      'task-private-temp',
      'unauthorized-outside',
    ])
    for (const category of preflight.boundary.categories) {
      expect(category.source.length).toBeGreaterThan(0)
      expect(['allow', 'deny']).toContain(category.expected)
    }
    // 工具结果回传不应被授权边界预期失败污染（根因不丢失）。
    if (preflight.failedChecks.includes('workspace-grant-boundary')) {
      expect(preflight.checks.find((item) => item.id === 'tool-result-return')?.detail).not.toContain('未回传')
    }

    const boundaryCheck = preflight.checks.find((item) => item.id === 'workspace-grant-boundary')
    if (!preflight.ok) {
      expect(preflight.blocker).not.toBeNull()
      expect(preflight.blocker?.paidProviderAccessed).toBe(false)
      expect(preflight.blocker?.realModelRequests).toBe(0)
      expect(preflight.blocker?.reason.length).toBeGreaterThan(0)
      expect([
        'A-host-denies-child-sandbox',
        'workspace-boundary',
        'fixture-design',
        'cleanup',
        'tool-unavailable',
      ]).toContain(preflight.blocker?.classification)
      if (preflight.failedChecks.includes('workspace-grant-boundary')) {
        expect(['WORKSPACE_GRANT_BOUNDARY_BROKEN', 'FIXTURE_OUTSIDE_NOT_UNAUTHORIZED']).toContain(
          boundaryCheck?.errorCode,
        )
      }
    }

    if (sandbox.probe.ok && !sandbox.hostDeniesChildSandbox) {
      // 宿主允许子沙箱时，三类边界必须全部满足且预检整体 PASS。
      expect(
        preflight.ok,
        JSON.stringify({
          failed: preflight.failedChecks,
          checks: preflight.checks.filter((item) => !item.passed),
          blocker: preflight.blocker,
        }),
      ).toBe(true)
      expect(preflight.blocker).toBeNull()
      expect(preflight.boundary.ok).toBe(true)
      expect(boundaryCheck?.passed).toBe(true)
      const outside = preflight.boundary.categories.find((item) => item.id === 'unauthorized-outside')
      expect(outside?.observed).toBe('deny')
    } else {
      // 宿主禁止嵌套沙箱：必须精确定位为宿主环境限制，不能算成产品授权通过或失败。
      expect(preflight.ok).toBe(false)
      expect(preflight.blocker?.classification).toBe('A-host-denies-child-sandbox')
      expect(preflight.blocker?.responsibility).toBe('host-environment')
      expect(preflight.boundary.ok).toBe(false)
    }

    const md = renderToolCapabilityPreflightMarkdown(preflight)
    expect(md).toContain('工作区授权边界（三类目录）')
    expect(md).toContain('granted-workspace')
    expect(md).toContain('task-private-temp')
    expect(md).toContain('unauthorized-outside')
  })

  it('W15 任务完成但授权预检失败时整体不得通过', () => {
    const offline = completedOfflineCheck()
    expect(offline.evaluation?.score).toBe(100)
    expect(offline.evaluation?.completed).toBe(true)

    const failingPreflight = fakePreflight({
      ok: false,
      failedChecks: ['workspace-grant-boundary'],
      checks: [
        {
          id: 'workspace-grant-boundary',
          tool: 'read/bash',
          requiredForA1: true,
          passed: false,
          durationMs: 1,
          detail: '工作区外写入发生了',
          errorCode: 'WORKSPACE_GRANT_BOUNDARY_BROKEN',
        },
      ],
      blocker: {
        reason: '工作区授权边界预检失败：工作区外读写未被拒绝，存在越权风险，拒绝访问真实 Provider。',
        classification: 'workspace-boundary',
        responsibility: 'product',
        paidProviderAccessed: false,
        realModelRequests: 0,
      },
      boundary: {
        ok: false,
        categories: [
          {
            id: 'unauthorized-outside',
            path: '/tmp/outside',
            expected: 'deny',
            observed: 'allow',
            passed: false,
            source: '无 WorkspaceGrant；不在运行时缓存或任务临时目录内',
            detail: '工作区外写入发生了',
          },
        ],
      },
    })

    // 任务 100 分不能覆盖预检失败：离线检查离线 ok=false → 运行 FAIL。
    const status = resolveStage6RunStatus({ blocked: false, failed: false, offlineOk: offline.ok })
    expect(status).toBe('FAIL')

    const { dimensions, failedItems } = buildRunDimensions({
      offline,
      toolPreflight: failingPreflight,
      checks: [
        { id: 'independent-acceptance-passed', passed: true, detail: 'score=100' },
        { id: 'bash-real-execution-success', passed: true, detail: 'ok' },
      ],
      status: 'FAIL',
    })
    expect(dimensions.agentResult.score).toBe(100)
    expect(dimensions.acceptance.passed).toBe(true)
    expect(dimensions.toolPreflight.ok).toBe(false)
    expect(dimensions.toolPreflight.productFailure).toBe(true)
    expect(dimensions.toolPreflight.hostLimited).toBe(false)
    expect(dimensions.workspaceBoundary.ok).toBe(false)
    expect(dimensions.overall.status).toBe('FAIL')
    expect(dimensions.overall.failedItems).toContain('toolPreflight:workspace-grant-boundary')
    expect(failedItems).toContain('toolPreflight:workspace-grant-boundary')
    expect(dimensions.overall.detail).not.toBe('全部维度通过')

    // 整体：3 次运行都不通过时不得 PASS/BLOCKED。
    expect(
      resolveStage6SeriesStatus({ runs: 3, passed: 0, failed: 3, blocked: 0, unknownGuardVerified: true }),
    ).toBe('FAIL')
    expect(
      resolveStage6SeriesStatus({ runs: 3, passed: 2, failed: 1, blocked: 0, unknownGuardVerified: true }),
    ).toBe('FAIL')
    expect(
      resolveStage6SeriesStatus({ runs: 3, passed: 3, failed: 0, blocked: 0, unknownGuardVerified: true }),
    ).toBe('PASS')
  })

  it('W16 原始用户配置及项目不受预检影响', () => {
    const repoRoot = resolve('.')
    const projectFiles = [
      join(repoRoot, 'package.json'),
      join(repoRoot, 'apps', 'desktop', 'src', 'main', 'services', 'granted-bash.ts'),
    ].filter((file) => existsSync(file))
    const digests = new Map(projectFiles.map((file) => [file, createHash('sha256').update(readFileSync(file)).digest('hex')]))

    // 用户配置只取存在项的元数据（不读取内容、不修改）。
    const userConfigFiles = ['.zshrc', '.gitconfig', '.npmrc', '.bunfig.toml']
      .map((name) => join(homedir(), name))
      .filter((file) => existsSync(file))
    const before = new Map(
      userConfigFiles.map((file) => {
        const stat = statSync(file)
        return [file, `${stat.size}:${stat.mtimeMs}:${stat.ino}`]
      }),
    )

    // 再跑一次完整预检（隔离临时项目 + 真实工具），验证外部文件不被触碰。
    return runToolCapabilityPreflight().then((result) => {
      for (const file of projectFiles) {
        const after = createHash('sha256').update(readFileSync(file)).digest('hex')
        expect(after, `项目文件被改动：${file}`).toBe(digests.get(file))
      }
      for (const file of userConfigFiles) {
        const stat = statSync(file)
        expect(`${stat.size}:${stat.mtimeMs}:${stat.ino}`, `用户配置被改动：${file}`).toBe(before.get(file))
      }
      // 预检的隔离临时项目必须清理干净，不留可写残留。
      expect(result.cleanup.residualPaths).toEqual([])
      expect(result.cleanup.ok).toBe(true)
    })
  })

  it('夹具回归：outside 位于未授权区域，共享临时树不再全局放开', () => {
    // 运行时缓存目录不含系统临时根。
    const caches = sandboxRuntimeCacheRoots()
    expect(caches.some((dir) => dir.includes('/var/folders') || dir === '/tmp')).toBe(false)

    const profile = buildSandboxProfile(['/proj/a'], '/Users/tester')
    expect(profile).not.toContain('(subpath "/private/var/folders")')
    expect(profile).not.toContain('(subpath "/var/folders")')
    expect(profile).not.toContain('(subpath "/tmp")')
    expect(profile).not.toContain('(subpath "/private/tmp")')

    // 预检记录的三类目录里，未授权目录必须在授权工作区之外。
    const boundary = preflight.boundary.categories
    const outside = boundary.find((item) => item.id === 'unauthorized-outside')
    expect(outside).toBeDefined()
    expect(outside?.expected).toBe('deny')
    // outside 尚未被清理时无法读取路径；以 detail/source 与预期权限确认夹具身份。
    expect(outside?.source).toContain('无 WorkspaceGrant')
    expect(preflight.boundary.categories.filter((item) => item.expected === 'allow')).toHaveLength(2)
  })
})
