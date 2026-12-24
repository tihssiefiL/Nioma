import { win32 } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  detectSystemCapabilities,
  runSystemOperation,
  selectSystemManager,
  type SystemApprovalRequest,
  type SystemOperationDeps,
} from './system-operation'

type RunCall = { file: string; args: string[]; timeoutMs: number }

interface FixtureOptions {
  packageId?: string
  exists?: (path: string) => boolean
  approve?: (request: SystemApprovalRequest) => Promise<'approved' | 'denied' | 'timeout' | 'cancelled'>
  preinstalled?: string
  /** 安装成功后写入的版本；null 表示安装命令成功但不写入（用于模拟安装后复查失败）。 */
  installVersion?: string | null
  installResult?: { stdout?: string; stderr?: string; code?: number }
  actionResult?: { stdout?: string; stderr?: string; code?: number }
  /** 覆盖 `list` 查询的结果（模拟包管理器报错 / 无法解析的输出）。 */
  queryResult?: { stdout?: string; stderr?: string; code?: number }
  /** `brew services info --json` 返回的状态：started / stopped / error / none。 */
  serviceStatus?: string
}

interface Fixture {
  deps: SystemOperationDeps
  calls: RunCall[]
  approveCalls: SystemApprovalRequest[]
  state: { installedVersion: string | null }
}

const INSTALL_TIMEOUT_MS = 123_456
const QUERY_TIMEOUT_MS = 6_000
const BREW_PATH = '/opt/homebrew/bin/brew'

function createBrewFixture(options: FixtureOptions = {}): Fixture {
  const packageId = options.packageId ?? 'git'
  const state: Fixture['state'] = { installedVersion: options.preinstalled ?? null }
  const calls: RunCall[] = []
  const approveCalls: SystemApprovalRequest[] = []
  const exists = options.exists ?? ((path: string) => path === BREW_PATH)

  const run: NonNullable<SystemOperationDeps['run']> = async (file, args, opts) => {
    calls.push({ file, args: [...args], timeoutMs: opts.timeoutMs })
    if (args[0] === 'list') {
      if (options.queryResult) {
        return {
          stdout: options.queryResult.stdout ?? '',
          stderr: options.queryResult.stderr ?? '',
          code: options.queryResult.code ?? 0,
        }
      }
      if (state.installedVersion) {
        return { stdout: `${packageId} ${state.installedVersion}\n`, stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 1 }
    }
    if (args[0] === 'install') {
      const result = options.installResult ?? {}
      const code = result.code ?? 0
      if (code === 0 && options.installVersion !== null) {
        state.installedVersion = options.installVersion ?? '2.45.0'
      }
      return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', code }
    }
    if (args[0] === 'services') {
      if (args[1] === 'info') {
        return {
          stdout: JSON.stringify([{ name: packageId, status: options.serviceStatus ?? 'started' }]),
          stderr: '',
          code: 0,
        }
      }
      const result = options.actionResult ?? { stdout: 'Successfully started service\n' }
      return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', code: result.code ?? 0 }
    }
    return { stdout: '', stderr: `unexpected args: ${args.join(' ')}`, code: 1 }
  }

  const approve: NonNullable<SystemOperationDeps['approve']> = async (request) => {
    approveCalls.push(request)
    return options.approve ? options.approve(request) : 'approved'
  }

  return {
    deps: {
      platform: 'darwin',
      exists,
      run,
      approve,
      installTimeoutMs: INSTALL_TIMEOUT_MS,
      queryTimeoutMs: QUERY_TIMEOUT_MS,
    },
    calls,
    approveCalls,
    state,
  }
}

function wingetPath(): string {
  return win32.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps', 'winget.exe')
}

function createWingetFixture(options: FixtureOptions = {}): Fixture {
  const packageId = options.packageId ?? 'Git.Git'
  const state: Fixture['state'] = { installedVersion: options.preinstalled ?? null }
  const calls: RunCall[] = []
  const approveCalls: SystemApprovalRequest[] = []
  const expectedPath = wingetPath()
  const exists = options.exists ?? ((path: string) => path === expectedPath)

  const run: NonNullable<SystemOperationDeps['run']> = async (file, args, opts) => {
    calls.push({ file, args: [...args], timeoutMs: opts.timeoutMs })
    if (args[0] === 'list') {
      if (state.installedVersion) {
        const table = [
          'Name  Id       Version  Source',
          '----  -------  -------  ------',
          `Git   ${packageId}  ${state.installedVersion}  winget`,
        ].join('\n')
        return { stdout: `${table}\n`, stderr: '', code: 0 }
      }
      return { stdout: 'No installed package found matching input criteria.\n', stderr: '', code: -1978335189 }
    }
    if (args[0] === 'install') {
      const result = options.installResult ?? {}
      const code = result.code ?? 0
      if (code === 0 && options.installVersion !== null) {
        state.installedVersion = options.installVersion ?? '2.47.1'
      }
      return { stdout: result.stdout ?? 'Successfully installed\n', stderr: result.stderr ?? '', code }
    }
    return { stdout: '', stderr: `unexpected args: ${args.join(' ')}`, code: 1 }
  }

  const approve: NonNullable<SystemOperationDeps['approve']> = async (request) => {
    approveCalls.push(request)
    return options.approve ? options.approve(request) : 'approved'
  }

  return {
    deps: {
      platform: 'win32',
      exists,
      run,
      approve,
      installTimeoutMs: INSTALL_TIMEOUT_MS,
      queryTimeoutMs: QUERY_TIMEOUT_MS,
    },
    calls,
    approveCalls,
    state,
  }
}

function installInput(packageId = 'git', extra: { manager?: 'brew' | 'winget'; source?: string } = {}) {
  return { action: 'install' as const, packageId, sessionId: 'session-1', runId: 'run-1', ...extra }
}

// ---------------------------------------------------------------------------
// 能力探测
// ---------------------------------------------------------------------------

describe('detectSystemCapabilities', () => {
  it('macOS 只在可信绝对路径探测 Homebrew，并声明三个动作', async () => {
    const capabilities = await detectSystemCapabilities({ platform: 'darwin', exists: (path) => path === BREW_PATH })
    expect(capabilities.platform).toBe('darwin')
    expect(capabilities.unsupportedReason).toBeUndefined()
    expect(capabilities.managers).toHaveLength(1)
    expect(capabilities.managers[0]).toMatchObject({
      manager: 'brew',
      name: 'Homebrew',
      available: true,
      path: BREW_PATH,
      actions: ['installed', 'install', 'service-start'],
    })
  })

  it('macOS 回退到 /usr/local/bin/brew，非可信路径不认', async () => {
    const fallback = await detectSystemCapabilities({
      platform: 'darwin',
      exists: (path) => path === '/usr/local/bin/brew',
    })
    expect(fallback.managers[0]).toMatchObject({ available: true, path: '/usr/local/bin/brew' })

    const untrusted = await detectSystemCapabilities({
      platform: 'darwin',
      exists: (path) => path === '/tmp/evil/brew',
    })
    expect(untrusted.managers[0]?.available).toBe(false)
    expect(untrusted.managers[0]?.path).toBeUndefined()
  })

  it('macOS 找不到 Homebrew 时 available:false 并说明原因，不自动下载脚本', async () => {
    const capabilities = await detectSystemCapabilities({ platform: 'darwin', exists: () => false })
    const brew = capabilities.managers[0]
    expect(brew?.available).toBe(false)
    expect(brew?.note).toContain('Homebrew')
    expect(brew?.note).toContain('不会自动下载安装脚本')
  })

  it('Windows 只探测 LOCALAPPDATA 下的 winget.exe，且不声明 service-start', async () => {
    process.env.LOCALAPPDATA = 'C:\\Users\\tester\\AppData\\Local'
    const expected = wingetPath()
    expect(expected).toBe('C:\\Users\\tester\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe')

    const capabilities = await detectSystemCapabilities({ platform: 'win32', exists: (path) => path === expected })
    expect(capabilities.managers).toHaveLength(1)
    expect(capabilities.managers[0]).toMatchObject({
      manager: 'winget',
      name: 'WinGet',
      available: true,
      path: expected,
      actions: ['installed', 'install'],
    })

    const missing = await detectSystemCapabilities({ platform: 'win32', exists: () => false })
    expect(missing.managers[0]?.available).toBe(false)
    expect(missing.managers[0]?.note).toContain(expected)

    delete process.env.LOCALAPPDATA
    const noEnv = await detectSystemCapabilities({ platform: 'win32', exists: () => true })
    expect(noEnv.managers[0]?.available).toBe(false)
    expect(noEnv.managers[0]?.note).toContain('LOCALAPPDATA')
  })

  it('Linux 及其他平台 managers 为空并给出 unsupportedReason', async () => {
    for (const platform of ['linux', 'freebsd'] as NodeJS.Platform[]) {
      const capabilities = await detectSystemCapabilities({ platform, exists: () => true })
      expect(capabilities.platform).toBe(platform)
      expect(capabilities.managers).toEqual([])
      expect(capabilities.unsupportedReason).toContain(platform)
    }
  })
})

// ---------------------------------------------------------------------------
// installed 查询
// ---------------------------------------------------------------------------

describe('installed 查询', () => {
  it('macOS 用固定参数 brew list --versions --formula 查询并解析版本', async () => {
    const fixture = createBrewFixture({ preinstalled: '2.45.0' })
    const result = await runSystemOperation({ action: 'installed', packageId: 'git', sessionId: 's', runId: 'r' }, fixture.deps)
    expect(result).toMatchObject({ ok: true, action: 'installed', status: 'ok', manager: 'brew', packageId: 'git', installed: true, version: '2.45.0' })
    expect(fixture.calls).toHaveLength(1)
    expect(fixture.calls[0]!.file).toBe(BREW_PATH)
    expect(fixture.calls[0]!.args).toEqual(['list', '--versions', '--formula', 'git'])
    expect(fixture.calls[0]!.timeoutMs).toBe(QUERY_TIMEOUT_MS)
    expect(fixture.approveCalls).toHaveLength(0)
  })

  it('macOS 未安装时 installed:false，查询不需要审批', async () => {
    const fixture = createBrewFixture()
    const result = await runSystemOperation({ action: 'installed', packageId: 'git', sessionId: 's', runId: 'r' }, fixture.deps)
    expect(result).toMatchObject({ ok: true, status: 'ok', installed: false })
    expect(result.version).toBeUndefined()
    expect(fixture.approveCalls).toHaveLength(0)
  })

  it('包管理器报错（非零退出 + 错误输出）时返回 failed + installState=failed，不当作未安装', async () => {
    const fixture = createBrewFixture({
      queryResult: { code: 1, stderr: 'Error: brew broke\n' },
    })
    const result = await runSystemOperation(
      { action: 'installed', packageId: 'git', sessionId: 's', runId: 'r' },
      fixture.deps,
    )
    expect(result).toMatchObject({ ok: false, status: 'failed', manager: 'brew', packageId: 'git', installState: 'failed' })
    expect(result.installed).toBeUndefined()
  })

  it('退出码 0 但输出无法解析时返回 installState=unknown，不冒充未安装', async () => {
    const fixture = createBrewFixture({ queryResult: { code: 0, stdout: 'weird-output\n' } })
    const result = await runSystemOperation(
      { action: 'installed', packageId: 'git', sessionId: 's', runId: 'r' },
      fixture.deps,
    )
    expect(result).toMatchObject({ ok: false, status: 'failed', installState: 'unknown' })
  })

  it('brew 退出码 2 且无输出：按查询失败处理，不当作未安装', async () => {
    const fixture = createBrewFixture({ queryResult: { code: 2 } })
    const result = await runSystemOperation(
      { action: 'installed', packageId: 'git', sessionId: 's', runId: 'r' },
      fixture.deps,
    )
    expect(result).toMatchObject({ ok: false, status: 'failed', installState: 'failed' })
    expect(result.installed).toBeUndefined()
  })

  it('brew 退出码 1 且无输出：按未安装处理（实测 brew 行为）', async () => {
    const fixture = createBrewFixture({ queryResult: { code: 1 } })
    const result = await runSystemOperation(
      { action: 'installed', packageId: 'git', sessionId: 's', runId: 'r' },
      fixture.deps,
    )
    expect(result).toMatchObject({ ok: true, status: 'ok', installed: false, installState: 'not-installed' })
  })

  it('查询失败时不发起安装审批', async () => {
    const fixture = createBrewFixture({
      queryResult: { code: 1, stderr: 'Error: brew broke\n' },
    })
    const result = await runSystemOperation(installInput('git'), fixture.deps)
    expect(result).toMatchObject({ ok: false, status: 'failed', installState: 'failed' })
    expect(fixture.approveCalls).toHaveLength(0)
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list'])
  })

  it('WinGet 查询带精确 ID、来源与禁用交互参数', async () => {
    process.env.LOCALAPPDATA = 'C:\\Users\\tester\\AppData\\Local'
    const fixture = createWingetFixture({ preinstalled: '2.47.1' })
    const result = await runSystemOperation({ action: 'installed', packageId: 'Git.Git', sessionId: 's', runId: 'r' }, fixture.deps)
    expect(result).toMatchObject({ ok: true, status: 'ok', manager: 'winget', installed: true, version: '2.47.1' })
    expect(fixture.calls[0]!.args).toEqual(['list', '--id', 'Git.Git', '--exact', '--source', 'winget', '--disable-interactivity'])
    expect(fixture.calls[0]!.file).toBe(wingetPath())
  })

  it('查询超时返回 timeout + INSTALL_TIMEOUT', async () => {
    const fixture = createBrewFixture()
    fixture.deps.run = async () => ({ stdout: '', stderr: '', code: 124 })
    const result = await runSystemOperation({ action: 'installed', packageId: 'git', sessionId: 's', runId: 'r' }, fixture.deps)
    expect(result.ok).toBe(false)
    expect(result.status).toBe('timeout')
    expect(result.message?.startsWith('INSTALL_TIMEOUT:')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// macOS brew install / service-start
// ---------------------------------------------------------------------------

describe('macOS brew install', () => {
  it('审批通过后执行固定参数安装，成功并复查版本回填', async () => {
    const fixture = createBrewFixture()
    const result = await runSystemOperation(installInput('git'), fixture.deps)

    expect(result).toMatchObject({
      ok: true,
      action: 'install',
      status: 'ok',
      manager: 'brew',
      packageId: 'git',
      installed: true,
      version: '2.45.0',
    })
    expect(result.approvalId).toBeTruthy()

    // 调用顺序：审批前 list → install → 审批后复查 list；全部走可信路径、无 shell 参数拼接。
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list', 'install', 'list'])
    for (const call of fixture.calls) {
      expect(call.file).toBe(BREW_PATH)
    }
    const installCall = fixture.calls[1]!
    expect(installCall.args).toEqual(['install', '--formula', 'git'])
    expect(installCall.timeoutMs).toBe(INSTALL_TIMEOUT_MS)
    expect(fixture.calls[0]!.args).toEqual(['list', '--versions', '--formula', 'git'])
    expect(fixture.calls[2]!.args).toEqual(['list', '--versions', '--formula', 'git'])

    // 审批请求绑定会话、轮次、动作、目标与可执行文件，附中文说明。
    expect(fixture.approveCalls).toHaveLength(1)
    const request = fixture.approveCalls[0]!
    expect(request).toMatchObject({
      sessionId: 'session-1',
      runId: 'run-1',
      action: 'install',
      manager: 'brew',
      packageId: 'git',
      executable: BREW_PATH,
      args: ['install', '--formula', 'git'],
      approvalId: result.approvalId,
    })
    expect(request.summary).toContain('Homebrew')
    expect(request.summary).toContain('下载')
    expect(request.summary).toContain('持久')
  })

  it('已安装时直接返回 ok + installed:true + version，不重复安装也不发起审批', async () => {
    const fixture = createBrewFixture({ preinstalled: '2.45.0' })
    const result = await runSystemOperation(installInput('git'), fixture.deps)
    expect(result).toMatchObject({ ok: true, status: 'ok', installed: true, version: '2.45.0' })
    expect(result.approvalId).toBeUndefined()
    expect(fixture.approveCalls).toHaveLength(0)
    expect(fixture.calls).toHaveLength(1)
    expect(fixture.calls[0]!.args).toEqual(['list', '--versions', '--formula', 'git'])
  })

  it('用户拒绝时不执行安装，返回 denied + INSTALL_DENIED 并回填 approvalId', async () => {
    const fixture = createBrewFixture({ approve: async () => 'denied' })
    const result = await runSystemOperation(installInput('git'), fixture.deps)
    expect(result).toMatchObject({ ok: false, status: 'denied', manager: 'brew', packageId: 'git' })
    expect(result.message?.startsWith('INSTALL_DENIED:')).toBe(true)
    expect(result.approvalId).toBeTruthy()
    expect(result.approvalId).toBe(fixture.approveCalls[0]!.approvalId)
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list'])
  })

  it('缺少审批回调时按拒绝处理', async () => {
    const fixture = createBrewFixture()
    const deps = { ...fixture.deps, approve: undefined }
    const result = await runSystemOperation(installInput('git'), deps)
    expect(result.status).toBe('denied')
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list'])
  })

  it('等待审批超时返回 timeout + INSTALL_TIMEOUT，不执行安装', async () => {
    const fixture = createBrewFixture({ approve: async () => 'timeout' })
    const result = await runSystemOperation(installInput('git'), fixture.deps)
    expect(result).toMatchObject({ ok: false, status: 'timeout' })
    expect(result.message?.startsWith('INSTALL_TIMEOUT:')).toBe(true)
    expect(result.approvalId).toBeTruthy()
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list'])
  })

  it('用户取消审批返回 cancelled，不执行安装', async () => {
    const fixture = createBrewFixture({ approve: async () => 'cancelled' })
    const result = await runSystemOperation(installInput('git'), fixture.deps)
    expect(result).toMatchObject({ ok: false, status: 'cancelled' })
    expect(result.approvalId).toBeTruthy()
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list'])
  })

  it('安装命令超时返回 timeout + INSTALL_TIMEOUT，不复查', async () => {
    const fixture = createBrewFixture({ installResult: { code: 124 } })
    const result = await runSystemOperation(installInput('git'), fixture.deps)
    expect(result).toMatchObject({ ok: false, status: 'timeout' })
    expect(result.message?.startsWith('INSTALL_TIMEOUT:')).toBe(true)
    expect(result.approvalId).toBeTruthy()
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list', 'install'])
  })

  it('非零退出码返回 failed + INSTALL_FAILED，附脱敏输出', async () => {
    const fixture = createBrewFixture({ installResult: { code: 1, stderr: 'Error: brew failed token=abc123\n' } })
    const result = await runSystemOperation(installInput('git'), fixture.deps)
    expect(result).toMatchObject({ ok: false, status: 'failed' })
    expect(result.message?.startsWith('INSTALL_FAILED:')).toBe(true)
    expect(result.message).toContain('1')
    expect(result.output).toContain('brew failed')
    expect(result.output).toContain('token=***')
    expect(result.output).not.toContain('abc123')
    expect(result.approvalId).toBeTruthy()
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list', 'install'])
  })

  it('安装命令成功但复查未检测到已安装时返回 failed + INSTALL_FAILED', async () => {
    const fixture = createBrewFixture({ installVersion: null })
    const result = await runSystemOperation(installInput('git'), fixture.deps)
    expect(result).toMatchObject({ ok: false, status: 'failed' })
    expect(result.message?.startsWith('INSTALL_FAILED:')).toBe(true)
    expect(result.approvalId).toBeTruthy()
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list', 'install', 'list'])
  })

  it('输出截断到 4000 字符并脱敏 token/password/secret/api_key', async () => {
    const noisy = `token=abc123 api_key=sec789 password=hunter2 secret=shh\n${'A'.repeat(5000)}`
    const fixture = createBrewFixture({ installResult: { stdout: noisy, code: 0 } })
    const result = await runSystemOperation(installInput('git'), fixture.deps)
    expect(result.status).toBe('ok')
    const output = result.output ?? ''
    expect(output.length).toBe(4000)
    expect(output).toContain('token=***')
    expect(output).toContain('api_key=***')
    expect(output).toContain('password=***')
    expect(output).toContain('secret=***')
    expect(output).not.toContain('abc123')
    expect(output).not.toContain('sec789')
    expect(output).not.toContain('hunter2')
  })
})

describe('macOS 审批后执行前复核', () => {
  it('审批后可执行文件消失：拒绝执行并返回 failed + INSTALL_TARGET_INVALID', async () => {
    let phase: 'before' | 'after' = 'before'
    const fixture = createBrewFixture({
      exists: (path) => path === BREW_PATH && phase === 'before',
      approve: async () => {
        phase = 'after'
        return 'approved'
      },
    })
    const result = await runSystemOperation(installInput('git'), fixture.deps)
    expect(result).toMatchObject({ ok: false, status: 'failed' })
    expect(result.message?.startsWith('INSTALL_TARGET_INVALID:')).toBe(true)
    expect(result.approvalId).toBeTruthy()
    expect(fixture.approveCalls[0]!.executable).toBe(BREW_PATH)
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list'])
  })

  it('审批后可信路径换成另一个候选（目标被替换）：拒绝执行', async () => {
    let phase: 'before' | 'after' = 'before'
    const fixture = createBrewFixture({
      exists: (path) =>
        (path === BREW_PATH && phase === 'before') || (path === '/usr/local/bin/brew' && phase === 'after'),
      approve: async () => {
        phase = 'after'
        return 'approved'
      },
    })
    const result = await runSystemOperation(installInput('git'), fixture.deps)
    expect(result).toMatchObject({ ok: false, status: 'failed' })
    expect(result.message?.startsWith('INSTALL_TARGET_INVALID:')).toBe(true)
    expect(result.message).toContain('/usr/local/bin/brew')
    expect(fixture.approveCalls[0]!.executable).toBe(BREW_PATH)
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list'])
  })

  it('每次审批生成唯一 approvalId，且每个审批只执行一次安装（防重放）', async () => {
    const fixture = createBrewFixture()
    const first = await runSystemOperation(installInput('git'), fixture.deps)
    fixture.state.installedVersion = null
    const second = await runSystemOperation(installInput('git'), fixture.deps)

    expect(first.status).toBe('ok')
    expect(second.status).toBe('ok')
    expect(first.approvalId).toBeTruthy()
    expect(second.approvalId).toBeTruthy()
    expect(first.approvalId).not.toBe(second.approvalId)
    expect(fixture.approveCalls.map((request) => request.approvalId)).toEqual([first.approvalId, second.approvalId])
    expect(fixture.calls.filter((call) => call.args[0] === 'install')).toHaveLength(2)
    expect(fixture.calls.filter((call) => call.args[0] === 'install')).toHaveLength(fixture.approveCalls.length)
  })
})

describe('macOS brew service-start', () => {
  it('用户拒绝启动服务时返回 denied，同时保留已安装结果（installed + version）', async () => {
    const fixture = createBrewFixture({ packageId: 'redis', preinstalled: '7.2.0', approve: async () => 'denied' })
    const result = await runSystemOperation(
      { action: 'service-start', packageId: 'redis', sessionId: 's', runId: 'r' },
      fixture.deps,
    )
    expect(result).toMatchObject({ ok: false, status: 'denied', manager: 'brew', packageId: 'redis', installed: true, version: '7.2.0' })
    expect(result.message?.startsWith('INSTALL_DENIED:')).toBe(true)
    expect(result.approvalId).toBeTruthy()
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list'])
    expect(fixture.approveCalls[0]).toMatchObject({
      action: 'service-start',
      manager: 'brew',
      packageId: 'redis',
      executable: BREW_PATH,
      args: ['services', 'start', 'redis'],
    })
    expect(fixture.approveCalls[0]!.summary).toContain('服务')
  })

  it('审批通过后执行 brew services start', async () => {
    const fixture = createBrewFixture({ packageId: 'redis', preinstalled: '7.2.0' })
    const result = await runSystemOperation(
      { action: 'service-start', packageId: 'redis', sessionId: 's', runId: 'r' },
      fixture.deps,
    )
    expect(result).toMatchObject({ ok: true, status: 'ok', manager: 'brew', packageId: 'redis', installed: true, version: '7.2.0' })
    expect(result.approvalId).toBeTruthy()
    expect(result.message).toContain('已启动')
    // list → services start → services info 复查实际状态
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list', 'services', 'services'])
    expect(fixture.calls[1]!.args).toEqual(['services', 'start', 'redis'])
    expect(fixture.calls[1]!.timeoutMs).toBe(INSTALL_TIMEOUT_MS)
    expect(fixture.calls[2]!.args).toEqual(['services', 'info', 'redis', '--json'])
  })

  it('启动命令成功但服务未在运行：返回 failed，不报「已启动」', async () => {
    const fixture = createBrewFixture({ packageId: 'redis', preinstalled: '7.2.0', serviceStatus: 'stopped' })
    const result = await runSystemOperation(
      { action: 'service-start', packageId: 'redis', sessionId: 's', runId: 'r' },
      fixture.deps,
    )
    expect(result).toMatchObject({ ok: false, status: 'failed', manager: 'brew', packageId: 'redis', installed: true })
    expect(result.message).toContain('未在运行')
    expect(result.message?.startsWith('INSTALL_FAILED:')).toBe(true)
  })

  it('查询安装状态时包管理器报错：不发起服务审批，不当作未安装', async () => {
    const fixture = createBrewFixture({
      packageId: 'redis',
      queryResult: { code: 1, stderr: 'Error: some brew failure\n' },
    })
    const result = await runSystemOperation(
      { action: 'service-start', packageId: 'redis', sessionId: 's', runId: 'r' },
      fixture.deps,
    )
    expect(result).toMatchObject({ ok: false, status: 'failed', installState: 'failed' })
    expect(fixture.approveCalls).toHaveLength(0)
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list'])
  })

  it('未安装的包不发起服务审批，返回 failed + INSTALL_FAILED', async () => {
    const fixture = createBrewFixture({ packageId: 'redis' })
    const result = await runSystemOperation(
      { action: 'service-start', packageId: 'redis', sessionId: 's', runId: 'r' },
      fixture.deps,
    )
    expect(result).toMatchObject({ ok: false, status: 'failed', installed: false })
    expect(result.message?.startsWith('INSTALL_FAILED:')).toBe(true)
    expect(fixture.approveCalls).toHaveLength(0)
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list'])
  })

  it('服务启动非零退出返回 failed + INSTALL_FAILED', async () => {
    const fixture = createBrewFixture({
      packageId: 'redis',
      preinstalled: '7.2.0',
      actionResult: { code: 1, stderr: 'Error: service failed\n' },
    })
    const result = await runSystemOperation(
      { action: 'service-start', packageId: 'redis', sessionId: 's', runId: 'r' },
      fixture.deps,
    )
    expect(result).toMatchObject({ ok: false, status: 'failed', installed: true, version: '7.2.0' })
    expect(result.message?.startsWith('INSTALL_FAILED:')).toBe(true)
    expect(result.output).toContain('service failed')
  })
})

// ---------------------------------------------------------------------------
// Windows winget
// ---------------------------------------------------------------------------

describe('Windows winget', () => {
  beforeEach(() => {
    process.env.LOCALAPPDATA = 'C:\\Users\\tester\\AppData\\Local'
  })
  afterEach(() => {
    delete process.env.LOCALAPPDATA
  })

  it('安装成功只调用 winget 固定参数（用户级、静默、不接受许可协议），从不调用 brew', async () => {
    const fixture = createWingetFixture()
    const result = await runSystemOperation(installInput('Git.Git'), fixture.deps)
    expect(result).toMatchObject({
      ok: true,
      status: 'ok',
      manager: 'winget',
      packageId: 'Git.Git',
      installed: true,
      version: '2.47.1',
    })
    expect(result.approvalId).toBeTruthy()

    const expectedPath = wingetPath()
    for (const call of fixture.calls) {
      expect(call.file).toBe(expectedPath)
      expect(call.file).not.toContain('brew')
      expect(call.args.join(' ')).not.toContain('brew')
    }
    expect(fixture.calls.map((call) => call.args[0])).toEqual(['list', 'install', 'list'])
    const installArgs = fixture.calls[1]!.args
    expect(installArgs).toEqual([
      'install',
      '--id',
      'Git.Git',
      '--exact',
      '--source',
      'winget',
      '--scope',
      'user',
      '--silent',
      '--disable-interactivity',
    ])
    expect(installArgs).not.toContain('--accept-package-agreements')
    expect(installArgs).not.toContain('--accept-source-agreements')

    const request = fixture.approveCalls[0]!
    expect(request).toMatchObject({
      action: 'install',
      manager: 'winget',
      packageId: 'Git.Git',
      source: 'winget',
      executable: expectedPath,
      args: installArgs,
    })
    expect(request.summary).toContain('WinGet')
    expect(request.summary).toContain('当前用户')
  })

  it('显式来源 msstore 会进入固定 --source 参数', async () => {
    const fixture = createWingetFixture()
    const result = await runSystemOperation(installInput('Git.Git', { source: 'msstore' }), fixture.deps)
    expect(result.status).toBe('ok')
    const installArgs = fixture.calls[1]!.args
    expect(installArgs).toContain('--source')
    expect(installArgs[installArgs.indexOf('--source') + 1]).toBe('msstore')
    expect(fixture.approveCalls[0]!.source).toBe('msstore')
  })

  it('WinGet 不支持 service-start：返回 unsupported，不审批也不执行', async () => {
    const fixture = createWingetFixture({ preinstalled: '2.47.1' })
    const result = await runSystemOperation(
      { action: 'service-start', packageId: 'Git.Git', sessionId: 's', runId: 'r' },
      fixture.deps,
    )
    expect(result).toMatchObject({ ok: false, action: 'service-start', status: 'unsupported', manager: 'winget' })
    expect(result.message?.startsWith('INSTALL_UNAVAILABLE:')).toBe(true)
    expect(fixture.calls).toHaveLength(0)
    expect(fixture.approveCalls).toHaveLength(0)
  })

  it('Windows 上显式指定 brew 返回 unavailable，不执行任何命令', async () => {
    const fixture = createWingetFixture()
    const result = await runSystemOperation(installInput('git', { manager: 'brew' }), fixture.deps)
    expect(result).toMatchObject({ ok: false, status: 'unavailable', manager: 'brew' })
    expect(result.message?.startsWith('INSTALL_UNAVAILABLE:')).toBe(true)
    expect(fixture.calls).toHaveLength(0)
    expect(fixture.approveCalls).toHaveLength(0)
  })

  it('非法 WinGet 包 ID / 来源返回 invalid + INSTALL_TARGET_INVALID，不审批不执行', async () => {
    const fixture = createWingetFixture()
    const badIds = [
      'Git.Git --accept-package-agreements',
      'https://evil.example/Git.Git',
      '..\\evil',
      'Git Git',
      'Git.Git;calc',
      'Git.Git\n',
      '',
    ]
    for (const packageId of badIds) {
      const result = await runSystemOperation(installInput(packageId), fixture.deps)
      expect(result.status).toBe('invalid')
      expect(result.message?.startsWith('INSTALL_TARGET_INVALID:')).toBe(true)
    }
    for (const source of ['evil source', 'bad!source', 'https://evil.example', 'a/b']) {
      const result = await runSystemOperation(installInput('Git.Git', { source }), fixture.deps)
      expect(result.status).toBe('invalid')
      expect(result.message?.startsWith('INSTALL_TARGET_INVALID:')).toBe(true)
    }
    expect(fixture.calls).toHaveLength(0)
    expect(fixture.approveCalls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 参数校验 / 平台不可用 / 管理器选择
// ---------------------------------------------------------------------------

describe('参数校验与平台限制', () => {
  it('非法 Homebrew formula（斜杠/tap/cask/URL/空白/选项注入）返回 invalid，不审批不执行', async () => {
    const fixture = createBrewFixture()
    const badIds = [
      '../evil',
      'homebrew/core/git',
      'git cask',
      'git --force',
      'Git',
      'git;rm -rf /',
      'https://evil.example/git',
      'git\n',
      'git&',
      '',
    ]
    for (const packageId of badIds) {
      const result = await runSystemOperation(installInput(packageId), fixture.deps)
      expect(result.status).toBe('invalid')
      expect(result.message?.startsWith('INSTALL_TARGET_INVALID:')).toBe(true)
      expect(result.ok).toBe(false)
    }
    expect(fixture.calls).toHaveLength(0)
    expect(fixture.approveCalls).toHaveLength(0)
  })

  it('Homebrew 拒绝伪造来源', async () => {
    const fixture = createBrewFixture()
    const result = await runSystemOperation(installInput('git', { source: 'evil' }), fixture.deps)
    expect(result.status).toBe('invalid')
    expect(result.message?.startsWith('INSTALL_TARGET_INVALID:')).toBe(true)
    expect(fixture.calls).toHaveLength(0)
    expect(fixture.approveCalls).toHaveLength(0)
  })

  it('未知管理器返回 invalid + INSTALL_TARGET_INVALID', async () => {
    const fixture = createBrewFixture()
    const result = await runSystemOperation(
      installInput('git', { manager: 'scoop' as unknown as 'brew' }),
      fixture.deps,
    )
    expect(result.status).toBe('invalid')
    expect(result.message?.startsWith('INSTALL_TARGET_INVALID:')).toBe(true)
    expect(fixture.calls).toHaveLength(0)
  })

  it('Linux 返回 unsupportedReason；install 返回 unavailable 且不审批不执行', async () => {
    const calls: RunCall[] = []
    const approveCalls: SystemApprovalRequest[] = []
    const deps: SystemOperationDeps = {
      platform: 'linux',
      exists: () => true,
      run: async (file, args, opts) => {
        calls.push({ file, args: [...args], timeoutMs: opts.timeoutMs })
        return { stdout: '', stderr: '', code: 0 }
      },
      approve: async (request) => {
        approveCalls.push(request)
        return 'approved'
      },
    }
    const capabilities = await runSystemOperation({ action: 'capabilities', sessionId: 's', runId: 'r' }, deps)
    expect(capabilities.ok).toBe(true)
    expect(capabilities.capabilities?.managers).toEqual([])
    expect(capabilities.capabilities?.unsupportedReason).toContain('linux')

    const install = await runSystemOperation(installInput('git'), deps)
    expect(install).toMatchObject({ ok: false, status: 'unavailable' })
    expect(install.message?.startsWith('INSTALL_UNAVAILABLE:')).toBe(true)
    const explicit = await runSystemOperation(installInput('git', { manager: 'brew' }), deps)
    expect(explicit.status).toBe('unavailable')
    expect(calls).toHaveLength(0)
    expect(approveCalls).toHaveLength(0)
  })

  it('macOS 缺失 Homebrew 时返回 unavailable 并带原因，不执行不审批', async () => {
    const fixture = createBrewFixture({ exists: () => false })
    const result = await runSystemOperation(installInput('git'), fixture.deps)
    expect(result).toMatchObject({ ok: false, status: 'unavailable' })
    expect(result.message?.startsWith('INSTALL_UNAVAILABLE:')).toBe(true)
    expect(result.message).toContain('Homebrew')
    expect(fixture.calls).toHaveLength(0)
    expect(fixture.approveCalls).toHaveLength(0)
  })

  it('capabilities 动作返回平台与管理器能力，不执行命令', async () => {
    const fixture = createBrewFixture()
    const result = await runSystemOperation({ action: 'capabilities', sessionId: 's', runId: 'r' }, fixture.deps)
    expect(result).toMatchObject({ ok: true, action: 'capabilities', status: 'ok' })
    expect(result.capabilities?.platform).toBe('darwin')
    expect(result.capabilities?.managers[0]).toMatchObject({ manager: 'brew', available: true, path: BREW_PATH })
    expect(fixture.calls).toHaveLength(0)
    expect(fixture.approveCalls).toHaveLength(0)
  })

  it('manager 多候选时省略 manager 返回 invalid 并列出候选', () => {
    const capabilities = {
      platform: 'darwin',
      managers: [
        { manager: 'brew' as const, name: 'Homebrew', available: true, path: BREW_PATH, actions: ['installed', 'install', 'service-start'] as Array<'installed' | 'install' | 'service-start'> },
        { manager: 'winget' as const, name: 'WinGet', available: true, path: 'C:\\winget.exe', actions: ['installed', 'install'] as Array<'installed' | 'install' | 'service-start'> },
      ],
    }
    const selection = selectSystemManager(capabilities)
    expect(selection.ok).toBe(false)
    if (selection.ok) return
    expect(selection.status).toBe('invalid')
    expect(selection.message.startsWith('INSTALL_TARGET_INVALID:')).toBe(true)
    expect(selection.message).toContain('brew')
    expect(selection.message).toContain('winget')

    // 显式指定时可选中单个管理器。
    const picked = selectSystemManager(capabilities, 'winget')
    expect(picked.ok).toBe(true)

    // 零个可用返回 unavailable。
    const none = selectSystemManager({
      platform: 'darwin',
      managers: [{ manager: 'brew', name: 'Homebrew', available: false, actions: ['installed', 'install', 'service-start'], note: '未找到 Homebrew' }],
    })
    expect(none.ok).toBe(false)
    if (!none.ok) {
      expect(none.status).toBe('unavailable')
      expect(none.message.startsWith('INSTALL_UNAVAILABLE:')).toBe(true)
      expect(none.message).toContain('Homebrew')
    }
  })
})
