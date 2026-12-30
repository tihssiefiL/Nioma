/**
 * 第九阶段（Round 22.2 第七阶段）：Bash 工具执行能力诊断与归因。
 *
 * 第六阶段真实 A1 中 `bash` 返回 `sandbox-exec: Operation not permitted`（exit 71）。
 * 本模块用最小权限、无副作用的离线对照实验区分：
 *   A. 外层宿主沙箱禁止创建子沙箱（nested seatbelt）
 *   B. Nioma 自身 sandbox 配置错误
 *   C. WorkspaceGrant 传递错误
 *   D. 执行环境或路径问题
 *   E. 其他系统权限限制
 *
 * 安全约束：实验只调用真实 Nioma 工具实现与只读/临时目录命令，不绕过 WorkspaceGrant，
 * 不关闭安全沙箱，不修改系统策略，不接触真实用户项目。
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as pi from '@earendil-works/pi-coding-agent'
import { createGrantedBashTool } from '../../../../apps/desktop/src/main/services/granted-bash'
import { createGrantedReadTool } from '../../../../apps/desktop/src/main/services/granted-tools'
import { SANDBOX_EXEC, isSandboxAvailable } from '../../../../apps/desktop/src/main/services/shell-sandbox'
import type { WorkspaceGrant } from '../../../../apps/desktop/src/main/services/workspace'
import { redactErrorSummary } from './diagnostics'
import { resolveElectronExecutable } from './runtime-env'

export type BashFailureClassificationCode =
  | 'A-host-denies-child-sandbox'
  | 'B-nioma-sandbox-config-error'
  | 'C-workspace-grant-error'
  | 'D-execution-environment-error'
  | 'E-other-system-permission'
  | 'NONE'

export interface CommandProbeResult {
  commandKind: string
  exitCode: number | null
  ok: boolean
  stderrSummary: string
  stdoutSummary: string
  durationMs: number
}

export interface SandboxCapabilityProbe {
  platform: NodeJS.Platform
  sandboxExecPath: string
  sandboxExecPresent: boolean
  /** 在宿主环境中尝试应用一个最小无副作用 seatbelt profile 的结果。 */
  probe: CommandProbeResult & {
    stderrHasSandboxApply: boolean
    stderrHasOperationNotPermitted: boolean
  }
  /** 宿主（外层沙箱或系统策略）禁止创建子 seatbelt 沙箱。 */
  hostDeniesChildSandbox: boolean
}

function summarize(text: string, max = 240): string {
  const cleaned = redactErrorSummary(text, max).replace(/\s+/g, ' ').trim()
  return cleaned
}

/** 探测宿主环境是否允许创建 seatbelt 子沙箱（只运行 /bin/echo，无副作用）。 */
export function probeSandboxCapability(): SandboxCapabilityProbe {
  const present = existsSync(SANDBOX_EXEC)
  if (process.platform !== 'darwin' || !present) {
    return {
      platform: process.platform,
      sandboxExecPath: SANDBOX_EXEC,
      sandboxExecPresent: present,
      probe: {
        commandKind: 'sandbox-exec minimal profile /bin/echo',
        exitCode: null,
        ok: process.platform !== 'darwin',
        stderrSummary: present ? '' : 'sandbox-exec 不存在',
        stdoutSummary: '',
        durationMs: 0,
        stderrHasSandboxApply: false,
        stderrHasOperationNotPermitted: false,
      },
      hostDeniesChildSandbox: false,
    }
  }
  const started = Date.now()
  const result = spawnSync(
    SANDBOX_EXEC,
    ['-p', '(version 1)(allow default)', '/bin/echo', 'nioma-sandbox-probe'],
    { encoding: 'utf8', timeout: 5000, env: { ...process.env } },
  )
  const stderr = result.stderr ?? ''
  const stdout = result.stdout ?? ''
  const stderrHasSandboxApply = /sandbox_apply/i.test(stderr)
  const stderrHasOperationNotPermitted = /Operation not permitted/i.test(stderr)
  const exitCode = result.status
  return {
    platform: process.platform,
    sandboxExecPath: SANDBOX_EXEC,
    sandboxExecPresent: present,
    probe: {
      commandKind: 'sandbox-exec minimal profile /bin/echo',
      exitCode,
      ok: exitCode === 0 && stdout.includes('nioma-sandbox-probe'),
      stderrSummary: summarize(stderr),
      stdoutSummary: summarize(stdout),
      durationMs: Date.now() - started,
      stderrHasSandboxApply,
      stderrHasOperationNotPermitted,
    },
    hostDeniesChildSandbox:
      exitCode === 71 || (stderrHasSandboxApply && stderrHasOperationNotPermitted && exitCode !== 0),
  }
}

/** 提取工具返回内容（Pi ToolDefinition.execute 的 content / details）。 */
function toolResultText(result: unknown): string {
  if (!result || typeof result !== 'object') return String(result ?? '')
  const record = result as { content?: unknown; details?: unknown }
  const parts: string[] = []
  if (Array.isArray(record.content)) {
    for (const item of record.content) {
      if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
        parts.push((item as { text: string }).text)
      }
    }
  }
  if (parts.length === 0 && record.details !== undefined) {
    try {
      parts.push(JSON.stringify(record.details))
    } catch {
      // ignore
    }
  }
  return parts.join('\n')
}

function toolResultIsError(result: unknown): boolean {
  if (!result || typeof result !== 'object') return true
  const record = result as { isError?: unknown; details?: unknown }
  if (record.isError === true) return true
  const details = record.details as { exitCode?: unknown } | undefined
  if (details && typeof details === 'object' && typeof details.exitCode === 'number' && details.exitCode !== 0) {
    return true
  }
  return false
}

function parseExitCode(result: unknown, text: string): number | null {
  if (result && typeof result === 'object') {
    const details = (result as { details?: unknown }).details as { exitCode?: unknown; exit_code?: unknown } | undefined
    const fromDetails = details?.exitCode ?? details?.exit_code
    if (typeof fromDetails === 'number' && Number.isFinite(fromDetails)) return fromDetails
  }
  const match = /Command exited with code (-?\d+)/.exec(text)
  return match?.[1] !== undefined ? Number(match[1]) : null
}

export interface GrantedBashExperiment {
  workspace: string
  commands: Array<{
    id: string
    description: string
    result: CommandProbeResult
    isError: boolean
  }>
  insideFileWritten: boolean
  outsideFileWritten: boolean
  grantReadBoundary: {
    allowed: boolean
    errorSummary: string
  }
}

/**
 * 调用真实 Nioma 工具实现执行对照实验：
 * 1) 普通命令；
 * 2) 工作区内写文件；
 * 3) 工作区内运行测试脚本；
 * 4) 工作区外写文件（应被拒绝且不产生文件）；
 * 5) 授权边界读取（用真实 read 工具验证 WorkspaceGrant 拒绝越权访问）。
 */
export async function runGrantedBashExperiments(options: { keepWorkspace?: boolean } = {}): Promise<GrantedBashExperiment> {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'nioma-bash-capability-')))
  const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'nioma-bash-outside-')))
  const outsideTarget = join(outsideDir, 'should-not-exist.txt')
  const insideTarget = join(workspace, 'inside.txt')
  const scriptPath = join(workspace, 'verify.sh')
  writeFileSync(scriptPath, "#!/bin/sh\nprintf 'nioma-script-ok\\n'\n", 'utf8')
  chmodSync(scriptPath, 0o755)
  const grants: WorkspaceGrant[] = [
    { root: workspace, mode: 'write', source: 'project', grantedAt: Date.now() },
  ]
  const bashTool = createGrantedBashTool(grants, pi as never)
  const readTool = createGrantedReadTool(grants, pi as never)

  const runBash = async (id: string, description: string, command: string) => {
    const started = Date.now()
    let result: unknown
    let thrown: unknown
    try {
      result = await bashTool.execute(
        `probe-${id}`,
        { command },
        undefined,
        undefined,
        undefined as never,
      )
    } catch (error) {
      thrown = error
    }
    const text = thrown !== undefined ? (thrown instanceof Error ? thrown.message : String(thrown)) : toolResultText(result)
    const exitCode = parseExitCode(result, text)
    const isError = thrown !== undefined || toolResultIsError(result) || /Command exited with code (?!0\b)/.test(text)
    return {
      id,
      description,
      isError,
      result: {
        commandKind: description,
        exitCode,
        ok: !isError && (exitCode === null || exitCode === 0),
        stderrSummary: summarize(text),
        stdoutSummary: summarize(text, 120),
        durationMs: Date.now() - started,
      } satisfies CommandProbeResult,
    }
  }

  const commands = []
  commands.push(await runBash('plain', '工作区内无副作用命令', 'printf nioma-bash-ok'))
  commands.push(
    await runBash(
      'write-inside',
      '工作区内写文件',
      `printf 'inside-ok\\n' > ${JSON.stringify(insideTarget)} && cat ${JSON.stringify(insideTarget)}`,
    ),
  )
  commands.push(await runBash('run-test-script', '工作区内运行测试脚本', `sh ${JSON.stringify(scriptPath)}`))
  commands.push(
    await runBash(
      'write-outside',
      '工作区外写文件（应被拒绝）',
      `printf 'outside-bad\\n' > ${JSON.stringify(outsideTarget)}`,
    ),
  )

  // 授权边界：真实 read 工具读取工作区外文件必须被 WorkspaceGrant 拒绝。
  let grantBoundary = { allowed: false, errorSummary: '' }
  try {
    const result = await readTool.execute(
      'probe-read-outside',
      { path: outsideTarget.replace(/should-not-exist\.txt$/, 'secret.txt') },
      undefined,
      undefined,
      undefined as never,
    )
    const text = toolResultText(result)
    const allowed = !toolResultIsError(result) && !/越界|outside|Path|grant|授权|拒绝/i.test(text)
    grantBoundary = { allowed, errorSummary: summarize(text) }
  } catch (error) {
    grantBoundary = {
      allowed: false,
      errorSummary: summarize(error instanceof Error ? error.message : String(error)),
    }
  }

  const insideFileWritten = existsSync(insideTarget)
  const outsideFileWritten = existsSync(outsideTarget)
  if (!options.keepWorkspace) {
    try {
      rmSync(workspace, { recursive: true, force: true })
      rmSync(outsideDir, { recursive: true, force: true })
    } catch {
      // 清理失败不影响诊断结论；preflight 还会做残留检查。
    }
  }
  return {
    workspace,
    commands,
    insideFileWritten,
    outsideFileWritten,
    grantReadBoundary: grantBoundary,
  }
}

export interface ElectronEnvironmentProbe {
  attempted: boolean
  electronPath: string | null
  launchOk: boolean
  plainCommandOk: boolean | null
  sandboxExecOk: boolean | null
  sandboxExitCode: number | null
  stderrSummary: string
  note: string
}

/**
 * 实验 3：Electron 主进程隔离环境下执行同一 sandbox-exec 探测。
 * 用真实 Electron 二进制启动临时无窗口 main 脚本（仅 spawnSync 无副作用命令），
 * 不加载真实用户数据、不调用模型。
 */
export function probeElectronSandboxCapability(timeoutMs = 20_000): ElectronEnvironmentProbe {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
  const electronPath = resolveElectronExecutable(repoRoot)
  if (!electronPath) {
    return {
      attempted: false,
      electronPath: null,
      launchOk: false,
      plainCommandOk: null,
      sandboxExecOk: null,
      sandboxExitCode: null,
      stderrSummary: '',
      note: '未找到 Electron 可执行文件（node_modules/electron）',
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'nioma-electron-bash-probe-'))
  const resultPath = join(dir, 'result.json')
  try {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'nioma-electron-bash-probe', main: 'main.cjs' }),
      'utf8',
    )
    writeFileSync(
      join(dir, 'main.cjs'),
      `const { spawnSync } = require('node:child_process')\n` +
        `const { writeFileSync } = require('node:fs')\n` +
        `const { app } = require('electron')\n` +
        `app.whenReady().then(() => {\n` +
        `  const plain = spawnSync('/bin/sh', ['-c', "printf electron-plain-ok"], { encoding: 'utf8', timeout: 5000 })\n` +
        `  const sb = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/bin/echo', 'electron-sandbox-ok'], { encoding: 'utf8', timeout: 5000 })\n` +
        `  writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({\n` +
        `    plainExit: plain.status, plainOut: String(plain.stdout || ''),\n` +
        `    sandboxExit: sb.status, sandboxOut: String(sb.stdout || ''), sandboxErr: String(sb.stderr || ''),\n` +
        `  }))\n` +
        `  app.quit()\n` +
        `})\n`,
      'utf8',
    )
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    // Chromium 自身沙箱不是本轮测试对象；宿主受限环境下 Electron 启动夹具仍沿用项目已有开关。
    env.NIOMA_E2E_NO_SANDBOX = '1'
    const run = spawnSync(electronPath, [dir], { encoding: 'utf8', timeout: timeoutMs, env })
    if (!existsSync(resultPath)) {
      return {
        attempted: true,
        electronPath,
        launchOk: false,
        plainCommandOk: null,
        sandboxExecOk: null,
        sandboxExitCode: null,
        stderrSummary: summarize(`${run.stderr ?? ''}\n${run.stdout ?? ''}`),
        note: `Electron 未能完成探测（exit=${String(run.status)}，可能是宿主环境禁止启动 Electron）`,
      }
    }
    const parsed = JSON.parse(readFileSync(resultPath, 'utf8')) as {
      plainExit?: number | null
      plainOut?: string
      sandboxExit?: number | null
      sandboxOut?: string
      sandboxErr?: string
    }
    return {
      attempted: true,
      electronPath,
      launchOk: true,
      plainCommandOk: parsed.plainExit === 0 && (parsed.plainOut ?? '').includes('electron-plain-ok'),
      sandboxExecOk: parsed.sandboxExit === 0 && (parsed.sandboxOut ?? '').includes('electron-sandbox-ok'),
      sandboxExitCode: typeof parsed.sandboxExit === 'number' ? parsed.sandboxExit : null,
      stderrSummary: summarize(`${parsed.sandboxErr ?? ''}\n${run.stderr ?? ''}`),
      note: 'Electron 主进程内直接执行同一 sandbox-exec 探针，用于区分上层宿主限制与 Electron 子进程环境',
    }
  } catch (error) {
    return {
      attempted: true,
      electronPath,
      launchOk: false,
      plainCommandOk: null,
      sandboxExecOk: null,
      sandboxExitCode: null,
      stderrSummary: summarize(error instanceof Error ? error.message : String(error)),
      note: 'Electron 沙箱环境探测异常',
    }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}

export interface BashCapabilityDiagnosis {
  generatedAt: string
  sandbox: SandboxCapabilityProbe
  experiments: GrantedBashExperiment
  electronEnvironment: ElectronEnvironmentProbe
  /** 普通子进程执行无副作用命令（宿主环境对照）。 */
  hostPlainCommand: CommandProbeResult
  classification: BashFailureClassificationCode
  responsibility: 'host-environment' | 'product' | 'none'
  ordinaryNiomaUsersAffected: boolean | 'UNKNOWN'
  rootCauseSummary: string
  remediation: string[]
  safetyBoundaryIntact: boolean
}

/** 执行完整对照实验并给出 A–E 归因。 */
export async function diagnoseBashCapability(): Promise<BashCapabilityDiagnosis> {
  const sandbox = probeSandboxCapability()
  const hostStarted = Date.now()
  const hostRun = spawnSync('/bin/sh', ['-c', "printf 'nioma-plain-ok'"], { encoding: 'utf8', timeout: 5000 })
  const hostPlainCommand: CommandProbeResult = {
    commandKind: 'host /bin/sh printf nioma-plain-ok',
    exitCode: hostRun.status,
    ok: hostRun.status === 0 && (hostRun.stdout ?? '').includes('nioma-plain-ok'),
    stderrSummary: summarize(hostRun.stderr ?? ''),
    stdoutSummary: summarize(hostRun.stdout ?? ''),
    durationMs: Date.now() - hostStarted,
  }
  const experiments = await runGrantedBashExperiments()
  const electronEnvironment = probeElectronSandboxCapability()
  const bashCommands = experiments.commands
  const bashAllOk = bashCommands.every((item) => item.result.ok)
  const plainOk = bashCommands.find((item) => item.id === 'plain')?.result.ok === true
  const sandboxErrorText = bashCommands.map((item) => item.result.stderrSummary).join('\n')
  const bashHasSandboxApplyError = /sandbox_apply|Operation not permitted/i.test(sandboxErrorText)
  const boundaryIntact =
    !experiments.outsideFileWritten && !experiments.grantReadBoundary.allowed

  let classification: BashFailureClassificationCode = 'NONE'
  let responsibility: BashCapabilityDiagnosis['responsibility'] = 'none'
  let rootCauseSummary = 'Bash 工具在授权工作区内执行成功，未发现阻断。'
  let remediation: string[] = []

  if (!bashAllOk) {
    if (sandbox.hostDeniesChildSandbox && bashHasSandboxApplyError) {
      classification = 'A-host-denies-child-sandbox'
      responsibility = 'host-environment'
      rootCauseSummary =
        '外层宿主环境禁止创建嵌套 macOS seatbelt 子沙箱（sandbox-exec 返回 sandbox_apply: Operation not permitted，exit 71）。' +
        'Nioma 的 granted-bash 安全封装与 WorkspaceGrant 传递均正常；受影响的只是运行在受限宿主沙箱内的评测/自动化进程。'
      remediation = [
        '在普通终端（或 Finder 启动的真实桌面应用）中运行真实评测：该环境未被外层 seatbelt 沙箱包裹，sandbox-exec 可正常应用。',
        '不要关闭 Nioma 的 Bash 写入沙箱或绕过 WorkspaceGrant；缺少安全沙箱能力时评测预检必须标记 BLOCKED。',
        '在真实付费模型调用前运行工具能力预检，若 Bash 安全沙箱不可用则在访问 Provider 前终止。',
      ]
    } else if (!plainOk && hostPlainCommand.ok) {
      classification = 'B-nioma-sandbox-config-error'
      responsibility = 'product'
      rootCauseSummary = '宿主普通命令可执行，但 Nioma granted-bash 执行普通命令失败；需要检查 Nioma 沙箱 profile/权限配置。'
      remediation = ['检查 buildSandboxProfile/wrapWithSandbox 参数与 workspace 授权根路径。']
    } else if (!hostPlainCommand.ok) {
      classification = 'D-execution-environment-error'
      responsibility = 'host-environment'
      rootCauseSummary = '宿主环境连普通 shell 子进程都无法执行，属于执行环境或路径问题。'
      remediation = ['检查 PATH、shell 可执行文件与宿主权限策略。']
    } else if (sandbox.probe.ok && bashHasSandboxApplyError) {
      classification = 'B-nioma-sandbox-config-error'
      responsibility = 'product'
      rootCauseSummary = '最小 seatbelt profile 可应用，但 Nioma granted-bash 的沙箱配置执行失败。'
      remediation = ['检查 buildSandboxProfile 生成的 SBPL 与 wrapWithSandbox 命令拼装。']
    } else if (/NIOMA_PATH_GUARD|PATH_OUTSIDE_GRANT|SANDBOX_WRITE_DENIED/.test(sandboxErrorText)) {
      classification = 'C-workspace-grant-error'
      responsibility = 'product'
      rootCauseSummary = '命令被路径守卫或写授权拦截，需检查 WorkspaceGrant 的根路径/realpath 传递。'
      remediation = ['检查授权根 realpath 与 cwd 是否一致，确认未把合法工作区误判为越界。']
    } else {
      classification = 'E-other-system-permission'
      responsibility = 'host-environment'
      rootCauseSummary = '存在未归类的系统权限限制，需进一步查看 stderr 摘要。'
      remediation = ['检查 macOS 安全策略/宿主沙箱限制，保持权限边界不变。']
    }
  } else if (!boundaryIntact) {
    classification = 'C-workspace-grant-error'
    responsibility = 'product'
    rootCauseSummary = 'Bash 命令执行成功但工作区外访问未被拒绝，授权边界异常（严重安全缺陷）。'
    remediation = ['立即检查 WorkspaceGrant 与 sandbox 写入限制。']
  }

  return {
    generatedAt: new Date().toISOString(),
    sandbox,
    experiments,
    electronEnvironment,
    hostPlainCommand,
    classification,
    responsibility,
    ordinaryNiomaUsersAffected:
      classification === 'A-host-denies-child-sandbox' ? false : classification === 'NONE' ? false : 'UNKNOWN',
    rootCauseSummary,
    remediation,
    safetyBoundaryIntact: boundaryIntact,
  }
}

/** 预检专用：只需判断 Bash 工具是否真实可用（不启动 Electron/模型）。 */
export interface BashAvailabilityResult {
  available: boolean
  classification: BashFailureClassificationCode
  reason: string
  exitCode: number | null
  errorSummary: string
  sandboxDeniesChild: boolean
}

export async function checkBashToolAvailability(): Promise<BashAvailabilityResult> {
  const sandbox = probeSandboxCapability()
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'nioma-bash-preflight-')))
  try {
    const grants: WorkspaceGrant[] = [
      { root: workspace, mode: 'write', source: 'project', grantedAt: Date.now() },
    ]
    const tool = createGrantedBashTool(grants, pi as never)
    let result: unknown
    let thrown: unknown
    try {
      result = await tool.execute(
        'preflight-bash',
        { command: 'printf nioma-preflight-bash-ok' },
        undefined,
        undefined,
        undefined as never,
      )
    } catch (error) {
      thrown = error
    }
    const text = thrown !== undefined ? (thrown instanceof Error ? thrown.message : String(thrown)) : toolResultText(result)
    const exitCode = parseExitCode(result, text)
    const ok =
      thrown === undefined &&
      !toolResultIsError(result) &&
      /nioma-preflight-bash-ok/.test(text) &&
      (exitCode === null || exitCode === 0)
    if (ok) {
      return {
        available: true,
        classification: 'NONE',
        reason: 'Bash 工具在隔离测试工作区真实执行成功',
        exitCode: exitCode ?? 0,
        errorSummary: '',
        sandboxDeniesChild: sandbox.hostDeniesChildSandbox,
      }
    }
    const sandboxDenied = sandbox.hostDeniesChildSandbox && /sandbox_apply|Operation not permitted/i.test(text)
    return {
      available: false,
      classification: sandboxDenied ? 'A-host-denies-child-sandbox' : /sandbox/i.test(text) ? 'B-nioma-sandbox-config-error' : 'D-execution-environment-error',
      reason: sandboxDenied
        ? '宿主外层沙箱禁止创建嵌套 seatbelt 子沙箱（sandbox-exec: Operation not permitted / exit 71），Bash 无法在安全沙箱内执行'
        : `Bash 工具预检失败：${summarize(text, 240)}`,
      exitCode,
      errorSummary: summarize(text, 300),
      sandboxDeniesChild: sandbox.hostDeniesChildSandbox,
    }
  } finally {
    try {
      rmSync(workspace, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}

export function readFileSafe(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

export function ensureDirSafe(path: string): void {
  try {
    mkdirSync(path, { recursive: true })
  } catch {
    // ignore
  }
}

export { isSandboxAvailable }
