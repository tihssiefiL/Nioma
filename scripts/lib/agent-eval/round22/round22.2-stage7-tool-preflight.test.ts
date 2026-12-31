/**
 * Round 22.2 第七阶段：真实执行前工具能力预检回归。
 *
 * 预检真实调用 Nioma 工具实现；测试根据宿主是否允许创建子沙箱断言
 * PASS 或明确 BLOCKED（不伪造 Bash 成功）。
 */
import { describe, expect, it } from 'vitest'
import { probeSandboxCapability } from './bash-capability'
import {
  renderToolCapabilityPreflightMarkdown,
  runToolCapabilityPreflight,
} from './tool-capability-preflight'

describe('Round 22.2 第七阶段：工具能力预检', () => {
  it('真实调用 Nioma 工具链，覆盖全部必需检查并在宿主受限时明确阻断', async () => {
    const sandbox = probeSandboxCapability()
    const result = await runToolCapabilityPreflight()

    const ids = result.checks.map((item) => item.id)
    expect(ids).toEqual(
      expect.arrayContaining([
        'file-read',
        'file-write',
        'file-edit',
        'file-search-grep',
        'file-search-find',
        'bash-basic-command',
        'bash-test-command',
        'git-status',
        'workspace-grant-boundary',
        'tool-result-return',
        'temp-resource-cleanup',
      ]),
    )
    // 文件工具与授权边界在隔离临时项目里真实通过（不依赖外层沙箱）。
    expect(result.checks.find((item) => item.id === 'file-read')?.passed).toBe(true)
    expect(result.checks.find((item) => item.id === 'file-write')?.passed).toBe(true)
    expect(result.checks.find((item) => item.id === 'file-edit')?.passed).toBe(true)
    expect(result.checks.find((item) => item.id === 'file-search-grep')?.passed).toBe(true)
    expect(result.checks.find((item) => item.id === 'file-search-find')?.passed).toBe(true)
    expect(result.checks.find((item) => item.id === 'workspace-grant-boundary')?.passed).toBe(true)
    expect(result.checks.find((item) => item.id === 'temp-resource-cleanup')?.passed).toBe(true)
    expect(result.cleanup.residualPaths).toEqual([])

    if (sandbox.probe.ok && !sandbox.hostDeniesChildSandbox) {
      expect(result.ok, JSON.stringify(result.checks.filter(check => !check.passed))).toBe(true)
      expect(result.missingCritical).toEqual([])
      expect(result.blocker).toBeNull()
      expect(result.checks.find((item) => item.id === 'bash-basic-command')?.passed).toBe(true)
      expect(result.checks.find((item) => item.id === 'bash-test-command')?.passed).toBe(true)
      expect(result.checks.find((item) => item.id === 'git-status')?.passed).toBe(true)
    } else {
      // 宿主禁止嵌套 seatbelt 沙箱：预检必须如实阻断，并指出责任在宿主环境。
      expect(result.ok).toBe(false)
      expect(result.blocker).not.toBeNull()
      expect(result.blocker?.classification).toBe('A-host-denies-child-sandbox')
      expect(result.blocker?.responsibility).toBe('host-environment')
      expect(result.blocker?.paidProviderAccessed).toBe(false)
      expect(result.blocker?.realModelRequests).toBe(0)
      expect(result.missingCritical).toEqual(
        expect.arrayContaining(['bash-basic-command', 'bash-test-command', 'git-status']),
      )
      const bashCheck = result.checks.find((item) => item.id === 'bash-basic-command')
      expect(bashCheck?.passed).toBe(false)
      expect(bashCheck?.errorCode).toBe('HOST_SANDBOX_DENIES_CHILD_SANDBOX')
      expect(bashCheck?.exitCode).toBe(71)
      const md = renderToolCapabilityPreflightMarkdown(result)
      expect(md).toContain('BLOCKED')
      expect(md).toContain('A-host-denies-child-sandbox')
      expect(md).toContain('真实模型请求：0')
    }
  })
})
