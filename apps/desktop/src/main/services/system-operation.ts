/**
 * 跨平台受控系统操作（P0-B2）。
 *
 * 平台适配：macOS = Homebrew（可信绝对路径），Windows = WinGet（用户级），
 * 其余平台只探测并说明，不执行安装。所有动作使用固定参数数组 + 可信绝对路径，
 * 不经过 shell；安装 / 启动服务必须先取得用户审批，审批后执行前复核目标未变，
 * 并拒绝审批重放。
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, win32 } from 'node:path'
import {
  describeError,
  type SystemCapabilities,
  type SystemManagerCapability,
  type SystemOperationAction,
  type SystemOperationManager,
  type SystemOperationRequest,
  type SystemOperationResult,
  type InstallState,
} from '@nioma/protocol'

/** Homebrew 只接受这两个可信绝对路径，其它位置一律拒绝。 */
const BREW_TRUSTED_PATHS = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'] as const
/** brew formula：小写字母数字开头，只允许 a-z 0-9 @ . _ + -（拒绝斜杠 / tap / cask / 空白 / 选项）。 */
const BREW_FORMULA_PATTERN = /^[a-z0-9][a-z0-9@._+-]*$/
/** WinGet 精确包 ID：字母数字开头，只允许 A-Z a-z 0-9 . _ + -。 */
const WINGET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/
/** WinGet 来源 ID：字母数字开头，只允许 A-Z a-z 0-9 . _ -。 */
const WINGET_SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const MAX_TARGET_LENGTH = 128
const DEFAULT_QUERY_TIMEOUT_MS = 20_000
const DEFAULT_INSTALL_TIMEOUT_MS = 300_000
const MAX_OUTPUT_CHARS = 4000
/** `run` 返回该退出码（或抛超时错误）表示进程因超时被中止；默认实现同样用它回报超时。 */
const TIMEOUT_EXIT_CODE = 124
const SECRET_PATTERN = /(token|password|secret|api[_-]?key)=\S+/gi

const MANAGER_NAMES: Record<SystemOperationManager, string> = {
  brew: 'Homebrew',
  winget: 'WinGet',
}

export interface SystemApprovalRequest {
  approvalId: string
  sessionId: string
  runId: string
  action: 'install' | 'service-start'
  manager: SystemOperationManager
  packageId: string
  source?: string
  executable: string
  args: string[]
  /** 给用户看的动作说明（中文，含依赖/下载/持久化影响） */
  summary: string
}

export interface SystemOperationDeps {
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
  /** 执行固定参数数组（无 shell）；返回 stdout/stderr/code。测试注入替身。 */
  run?: (file: string, args: readonly string[], opts: { timeoutMs: number }) => Promise<{ stdout: string; stderr: string; code: number }>
  /** 审批回调；返回 'approved' | 'denied' | 'timeout' | 'cancelled'。缺省一律拒绝。 */
  approve?: (request: SystemApprovalRequest) => Promise<'approved' | 'denied' | 'timeout' | 'cancelled'>
  now?: () => number
  installTimeoutMs?: number
  queryTimeoutMs?: number
}

/** 选中且可用（带可信绝对路径）的管理器。 */
export type AvailableSystemManager = SystemManagerCapability & { path: string }

export type SystemManagerSelection =
  | { ok: true; capability: AvailableSystemManager }
  | { ok: false; status: 'invalid' | 'unavailable'; message: string }

/** 已在本模块内用过的审批标识：同一 approvalId 不允许再执行第二次（防重放）。 */
const usedApprovalIds = new Set<string>()

// ---------------------------------------------------------------------------
// 能力探测
// ---------------------------------------------------------------------------

function defaultExists(path: string): boolean {
  try {
    const info = statSync(path)
    if (!info.isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function resolveIdentity(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function probeBrew(exists: (path: string) => boolean): SystemManagerCapability {
  const base = {
    manager: 'brew' as const,
    name: MANAGER_NAMES.brew,
    actions: ['installed', 'install', 'service-start'] as Array<'installed' | 'install' | 'service-start'>,
  }
  for (const candidate of BREW_TRUSTED_PATHS) {
    if (exists(candidate)) return { ...base, available: true, path: candidate }
  }
  return {
    ...base,
    available: false,
    note: '未在可信路径找到 Homebrew（/opt/homebrew/bin/brew 或 /usr/local/bin/brew）；不会自动下载安装脚本',
  }
}

function probeWinget(exists: (path: string) => boolean): SystemManagerCapability {
  const base = {
    manager: 'winget' as const,
    name: MANAGER_NAMES.winget,
    actions: ['installed', 'install'] as Array<'installed' | 'install' | 'service-start'>,
  }
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData) {
    return { ...base, available: false, note: '未检测到 LOCALAPPDATA，无法定位 WinGet' }
  }
  const candidate = win32.join(localAppData, 'Microsoft', 'WindowsApps', 'winget.exe')
  if (!win32.isAbsolute(candidate)) {
    return { ...base, available: false, note: 'LOCALAPPDATA 不是绝对路径，拒绝定位 WinGet' }
  }
  if (!exists(candidate)) {
    return { ...base, available: false, note: `未找到 WinGet（${candidate}）` }
  }
  return { ...base, available: true, path: candidate }
}

export async function detectSystemCapabilities(deps: SystemOperationDeps = {}): Promise<SystemCapabilities> {
  const platform = deps.platform ?? process.platform
  const exists = deps.exists ?? defaultExists
  if (platform === 'darwin') {
    return { platform, managers: [probeBrew(exists)] }
  }
  if (platform === 'win32') {
    return { platform, managers: [probeWinget(exists)] }
  }
  return {
    platform,
    managers: [],
    unsupportedReason: `当前平台 ${platform} 暂不支持受控安装：首批仅支持 macOS（Homebrew）与 Windows（WinGet），请按官方文档手动安装`,
  }
}

/**
 * 选择管理器：显式指定时校验可用性；省略时只有一个可用管理器才使用，
 * 多个可用要求调用方明确指定（给用户选择），零个可用视为不可用环境。
 * 导出以便测试多候选分支与宿主复用。
 */
export function selectSystemManager(
  capabilities: SystemCapabilities,
  requested?: SystemOperationManager,
): SystemManagerSelection {
  if (requested !== undefined) {
    if (requested !== 'brew' && requested !== 'winget') {
      return { ok: false, status: 'invalid', message: describeError('INSTALL_TARGET_INVALID', '不支持的管理器，只允许 brew 或 winget') }
    }
    const found = capabilities.managers.find((entry) => entry.manager === requested)
    if (!found) {
      return { ok: false, status: 'unavailable', message: describeError('INSTALL_UNAVAILABLE', capabilities.unsupportedReason ?? `当前平台不支持 ${requested}`) }
    }
    if (!found.available || !found.path) {
      return { ok: false, status: 'unavailable', message: describeError('INSTALL_UNAVAILABLE', found.note ?? `${found.name} 不可用`) }
    }
    return { ok: true, capability: { ...found, path: found.path } }
  }
  const available = capabilities.managers.filter((entry): entry is AvailableSystemManager => entry.available && typeof entry.path === 'string' && entry.path.length > 0)
  if (available.length === 1) {
    return { ok: true, capability: available[0]! }
  }
  if (available.length > 1) {
    const names = available.map((entry) => entry.manager).join('、')
    return { ok: false, status: 'invalid', message: describeError('INSTALL_TARGET_INVALID', `存在多个可用管理器（${names}），请明确指定 manager`) }
  }
  if (capabilities.managers.length === 0) {
    return { ok: false, status: 'unavailable', message: describeError('INSTALL_UNAVAILABLE', capabilities.unsupportedReason ?? '当前平台没有可用的安装管理器') }
  }
  const notes = capabilities.managers.map((entry) => `${entry.name}：${entry.note ?? '不可用'}`).join('；')
  return { ok: false, status: 'unavailable', message: describeError('INSTALL_UNAVAILABLE', notes) }
}

// ---------------------------------------------------------------------------
// 参数校验与固定参数构造
// ---------------------------------------------------------------------------

interface ValidatedTarget {
  packageId: string
  /** winget 归一化后的来源（未指定时为默认 winget）；brew 恒为 undefined。 */
  source?: string
}

type TargetValidation = ({ ok: true } & ValidatedTarget) | { ok: false; message: string }

function validateTarget(manager: SystemOperationManager, packageId: string | undefined, source: string | undefined): TargetValidation {
  if (!packageId) {
    return { ok: false, message: describeError('INSTALL_TARGET_INVALID', '缺少 packageId') }
  }
  if (packageId.length > MAX_TARGET_LENGTH) {
    return { ok: false, message: describeError('INSTALL_TARGET_INVALID', `packageId 超过 ${MAX_TARGET_LENGTH} 个字符`) }
  }
  if (manager === 'brew') {
    if (!BREW_FORMULA_PATTERN.test(packageId)) {
      return {
        ok: false,
        message: describeError('INSTALL_TARGET_INVALID', 'Homebrew formula 名称不合法：只允许小写字母、数字与 @._+-，不支持 tap、cask、URL、空白或附加参数'),
      }
    }
    if (source !== undefined && source !== '') {
      return { ok: false, message: describeError('INSTALL_TARGET_INVALID', 'Homebrew 不支持指定来源') }
    }
    return { ok: true, packageId }
  }
  if (!WINGET_ID_PATTERN.test(packageId)) {
    return {
      ok: false,
      message: describeError('INSTALL_TARGET_INVALID', 'WinGet 包 ID 不合法：只允许字母、数字与 ._+-，不支持 URL、路径、空白或附加参数'),
    }
  }
  const effectiveSource = source === undefined || source === '' ? 'winget' : source
  if (effectiveSource.length > MAX_TARGET_LENGTH || !WINGET_SOURCE_PATTERN.test(effectiveSource)) {
    return { ok: false, message: describeError('INSTALL_TARGET_INVALID', 'WinGet 来源 ID 不合法：只允许字母、数字与 ._-') }
  }
  return { ok: true, packageId, source: effectiveSource }
}

function buildInstallArgs(manager: SystemOperationManager, packageId: string, source: string | undefined): string[] {
  if (manager === 'brew') {
    return ['install', '--formula', packageId]
  }
  return [
    'install',
    '--id',
    packageId,
    '--exact',
    '--source',
    source ?? 'winget',
    '--scope',
    'user',
    '--silent',
    '--disable-interactivity',
  ]
}

function buildServiceArgs(packageId: string): string[] {
  return ['services', 'start', packageId]
}

function sameArgs(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

// ---------------------------------------------------------------------------
// 结果消息 / 脱敏
// ---------------------------------------------------------------------------

function sanitizeOutput(stdout: string, stderr: string): string {
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n')
  const redacted = combined.replace(SECRET_PATTERN, '$1=***')
  return redacted.slice(0, MAX_OUTPUT_CHARS)
}

function withOutput(result: SystemOperationResult, output: string): SystemOperationResult {
  return output ? { ...result, output } : result
}

function buildInstallSummary(manager: SystemOperationManager, packageId: string, source: string | undefined, executable: string): string {
  if (manager === 'brew') {
    return `将使用 Homebrew（${executable}）安装 formula「${packageId}」：需要联网下载，可能同时安装依赖，安装后写入系统并持久保留在本机。`
  }
  return `将使用 WinGet（${executable}）为当前用户安装「${packageId}」（来源 ${source ?? 'winget'}）：需要联网下载，可能同时安装依赖，安装后持久保留在本机用户目录。`
}

function buildServiceSummary(packageId: string, executable: string): string {
  return `将使用 Homebrew（${executable}）启动「${packageId}」的后台服务：该服务会常驻运行，并可能在登录后自动启动（持久化变更）。`
}

// ---------------------------------------------------------------------------
// 受控执行（无 shell）与查询
// ---------------------------------------------------------------------------

interface RawRunResult {
  stdout: string
  stderr: string
  code: number
}

interface ExecOutcome extends RawRunResult {
  timedOut: boolean
}

function minimalEnv(executable: string): Record<string, string> {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
    const env: Record<string, string> = {
      PATH: [win32.dirname(executable), win32.join(systemRoot, 'System32')].join(';'),
      SystemRoot: systemRoot,
      ComSpec: process.env.ComSpec ?? win32.join(systemRoot, 'System32', 'cmd.exe'),
    }
    for (const key of ['TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA'] as const) {
      const value = process.env[key]
      if (value) env[key] = value
    }
    return env
  }
  return {
    PATH: [dirname(executable), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    HOME: homedir(),
    TMPDIR: tmpdir(),
    LANG: 'en_US.UTF-8',
  }
}

/** 默认执行器：execFile，固定参数数组、无 shell、cwd 为临时目录、最小环境变量。 */
function defaultRun(file: string, args: readonly string[], opts: { timeoutMs: number }): Promise<RawRunResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        cwd: tmpdir(),
        env: minimalEnv(file),
        timeout: opts.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
        shell: false,
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : String(stdout ?? '')
        const err = typeof stderr === 'string' ? stderr : String(stderr ?? '')
        if (!error) {
          resolve({ stdout: out, stderr: err, code: 0 })
          return
        }
        const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }
        if (failure.killed === true || failure.code === 'ETIMEDOUT') {
          resolve({ stdout: out, stderr: err || `执行超过 ${opts.timeoutMs} 毫秒已中止`, code: TIMEOUT_EXIT_CODE })
          return
        }
        const code = typeof failure.code === 'number' ? failure.code : 1
        resolve({ stdout: out, stderr: err || failure.message, code })
      },
    )
  })
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; code?: unknown; killed?: unknown }
  if (candidate.name === 'TimeoutError' || candidate.code === 'ETIMEDOUT' || candidate.code === 'ABORT_ERR') return true
  return candidate.killed === true
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

async function execute(file: string, args: readonly string[], timeoutMs: number, deps: SystemOperationDeps): Promise<ExecOutcome> {
  const run = deps.run ?? defaultRun
  try {
    const result = await run(file, [...args], { timeoutMs })
    return {
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      code: result.code,
      timedOut: result.code === TIMEOUT_EXIT_CODE,
    }
  } catch (error) {
    if (isTimeoutError(error)) {
      return { stdout: '', stderr: '', code: TIMEOUT_EXIT_CODE, timedOut: true }
    }
    return { stdout: '', stderr: errorText(error), code: -1, timedOut: false }
  }
}

interface InstallQueryResult {
  timedOut: boolean
  state: InstallState
  installed?: boolean
  version?: string
  output: string
}

/**
 * 把 `list` 查询的退出码与输出归为四种结论（P1 修正）：
 * 只有确认「未安装」时才允许继续发起安装审批；包管理器报错或输出无法判定时
 * 不能冒充成未安装，避免误触发安装。
 */
function classifyListOutcome(
  manager: SystemOperationManager,
  outcome: { stdout: string; stderr: string; code: number },
  packageId: string,
): { state: InstallState; version?: string } {
  const text = `${outcome.stdout}\n${outcome.stderr}`.trim()
  if (outcome.code === 0) {
    const parsed = manager === 'brew'
      ? parseBrewList(outcome.stdout, packageId)
      : parseWingetList(outcome.stdout, packageId)
    if (parsed.installed) {
      return parsed.version ? { state: 'installed', version: parsed.version } : { state: 'installed' }
    }
    // 退出码 0 但输出里找不到包：空输出（列表为空）可认定未安装；有输出却匹配不到则是无法判定。
    return { state: outcome.stdout.trim() === '' ? 'not-installed' : 'unknown' }
  }
  if (manager === 'brew') {
    if (/no such keg|not installed|no formula/i.test(text)) return { state: 'not-installed' }
    // 实测 brew 对不存在的 formula：退出码 1 且没有任何输出。只认这一组明确组合；
    // 其它非零退出码（哪怕是空输出，例如 brew 自身异常退出）按查询失败处理。
    if (outcome.code === 1 && text === '') return { state: 'not-installed' }
    return { state: 'failed' }
  }
  if (/no installed package found/i.test(text)) return { state: 'not-installed' }
  return { state: 'failed' }
}

function parseBrewList(stdout: string, packageId: string): { installed: boolean; version?: string } {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const line = lines[lines.length - 1]
  if (!line) return { installed: false }
  const tokens = line.split(/\s+/)
  const name = tokens[0]
  if (!name || name.toLowerCase() !== packageId.toLowerCase()) return { installed: false }
  const version = tokens.slice(1).join(' ')
  return version ? { installed: true, version } : { installed: true }
}

function parseWingetList(stdout: string, packageId: string): { installed: boolean; version?: string } {
  for (const line of stdout.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/)
    const idIndex = tokens.findIndex((token) => token.toLowerCase() === packageId.toLowerCase())
    if (idIndex < 0) continue
    const versionToken = tokens[idIndex + 1]
    const version = versionToken && /^\d[\w.+~-]*$/.test(versionToken) ? versionToken : undefined
    return version ? { installed: true, version } : { installed: true }
  }
  return { installed: false }
}

async function queryInstalled(
  manager: SystemOperationManager,
  executable: string,
  packageId: string,
  source: string | undefined,
  deps: SystemOperationDeps,
): Promise<InstallQueryResult> {
  const args = manager === 'brew'
    ? ['list', '--versions', '--formula', packageId]
    : ['list', '--id', packageId, '--exact', '--source', source ?? 'winget', '--disable-interactivity']
  const outcome = await execute(executable, args, deps.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS, deps)
  const output = sanitizeOutput(outcome.stdout, outcome.stderr)
  if (outcome.timedOut) return { timedOut: true, state: 'failed', output }
  const verdict = classifyListOutcome(manager, outcome, packageId)
  return {
    timedOut: false,
    state: verdict.state,
    ...(verdict.state === 'installed' ? { installed: true } : {}),
    ...(verdict.version ? { version: verdict.version } : {}),
    output,
  }
}

/** 查询 Homebrew 服务的实际状态（`brew services info <formula> --json`）。 */
async function queryServiceRunning(
  manager: SystemOperationManager,
  executable: string,
  packageId: string,
  deps: SystemOperationDeps,
): Promise<{ state: 'running' | 'stopped' | 'unknown'; output: string }> {
  if (manager !== 'brew') return { state: 'unknown', output: '' }
  const outcome = await execute(
    executable,
    ['services', 'info', packageId, '--json'],
    deps.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS,
    deps,
  )
  const output = sanitizeOutput(outcome.stdout, outcome.stderr)
  if (outcome.timedOut || outcome.code !== 0) return { state: 'unknown', output }
  try {
    const parsed: unknown = JSON.parse(outcome.stdout)
    const list = Array.isArray(parsed) ? parsed : [parsed]
    const entry = list.find(
      (item): item is { name?: unknown; status?: unknown } =>
        Boolean(item) && typeof item === 'object' && (item as { name?: unknown }).name === packageId,
    )
    const status = typeof entry?.status === 'string' ? entry.status : ''
    if (status === 'started' || status === 'running') return { state: 'running', output }
    if (status === 'stopped' || status === 'error' || status === 'none') return { state: 'stopped', output }
    return { state: 'unknown', output }
  } catch {
    return { state: 'unknown', output }
  }
}

// ---------------------------------------------------------------------------
// 审批与执行前复核
// ---------------------------------------------------------------------------

type ApprovalDecision = 'approved' | 'denied' | 'timeout' | 'cancelled'

async function requestApproval(
  deps: SystemOperationDeps,
  params: Omit<SystemApprovalRequest, 'approvalId'>,
): Promise<{ approvalId: string; decision: ApprovalDecision }> {
  const approvalId = randomUUID()
  const approve = deps.approve
  if (!approve) return { approvalId, decision: 'denied' }
  let raw: string
  try {
    raw = await approve({ approvalId, ...params })
  } catch {
    return { approvalId, decision: 'denied' }
  }
  const decision: ApprovalDecision = raw === 'approved' || raw === 'denied' || raw === 'timeout' || raw === 'cancelled' ? raw : 'denied'
  return { approvalId, decision }
}

function decisionResult(
  action: 'install' | 'service-start',
  manager: SystemOperationManager,
  packageId: string,
  approvalId: string,
  decision: Exclude<ApprovalDecision, 'approved'>,
  preset: { installed?: boolean; version?: string },
): SystemOperationResult {
  const extras: Partial<SystemOperationResult> = {}
  if (preset.installed !== undefined) extras.installed = preset.installed
  if (preset.version !== undefined) extras.version = preset.version
  if (decision === 'denied') {
    return { ok: false, action, status: 'denied', manager, packageId, approvalId, ...extras, message: describeError('INSTALL_DENIED', '未执行') }
  }
  if (decision === 'timeout') {
    return { ok: false, action, status: 'timeout', manager, packageId, approvalId, ...extras, message: describeError('INSTALL_TIMEOUT', '等待用户审批超时，未执行') }
  }
  return { ok: false, action, status: 'cancelled', manager, packageId, approvalId, ...extras, message: describeError('INSTALL_DENIED', '用户取消，未执行') }
}

interface ApprovedTarget {
  action: 'install' | 'service-start'
  manager: SystemOperationManager
  executable: string
  identity: string
  packageId: string
  source?: string
  args: readonly string[]
}

/** 审批通过后、执行前的复核：重新探测管理器、校验参数与可执行文件身份。返回问题描述或 null。 */
async function revalidateApprovedTarget(target: ApprovedTarget, deps: SystemOperationDeps): Promise<string | null> {
  const fresh = await detectSystemCapabilities(deps)
  const capability = fresh.managers.find((entry) => entry.manager === target.manager)
  if (!capability || !capability.available || !capability.path) return '批准的管理器在复核时不可用'
  if (capability.path !== target.executable) return `可执行文件路径已变化为 ${capability.path}`
  const exists = deps.exists ?? defaultExists
  if (!exists(target.executable)) return '可执行文件已不存在'
  if (resolveIdentity(target.executable) !== target.identity) return '可执行文件的 realpath 已变化，疑似被替换'
  const validated = validateTarget(target.manager, target.packageId, target.source)
  if (!validated.ok) return '目标参数复核未通过'
  const expected = target.action === 'install'
    ? buildInstallArgs(target.manager, target.packageId, target.source)
    : buildServiceArgs(target.packageId)
  if (!sameArgs(expected, target.args)) return '执行参数复核未通过'
  return null
}

// ---------------------------------------------------------------------------
// 各动作
// ---------------------------------------------------------------------------

async function runInstalledOperation(
  managerCap: AvailableSystemManager,
  target: ValidatedTarget,
  deps: SystemOperationDeps,
): Promise<SystemOperationResult> {
  const manager = managerCap.manager
  const query = await queryInstalled(manager, managerCap.path, target.packageId, target.source, deps)
  if (query.timedOut) {
    return withOutput(
      { ok: false, action: 'installed', status: 'timeout', manager, packageId: target.packageId, message: describeError('INSTALL_TIMEOUT', '查询安装状态超时') },
      query.output,
    )
  }
  // 包管理器报错 / 输出无法判定时不能冒充「未安装」（P1 修正）：如实返回失败。
  if (query.state !== 'installed' && query.state !== 'not-installed') {
    return withOutput(
      {
        ok: false,
        action: 'installed',
        status: 'failed',
        manager,
        packageId: target.packageId,
        installState: query.state,
        message: describeError(
          'INSTALL_FAILED',
          query.state === 'failed'
            ? '查询安装状态失败（包管理器报错），不能当作未安装'
            : '无法确定是否已安装（查询输出无法解析），不能当作未安装',
        ),
      },
      query.output,
    )
  }
  const installed = query.state === 'installed'
  const result: SystemOperationResult = {
    ok: true,
    action: 'installed',
    status: 'ok',
    manager,
    packageId: target.packageId,
    installed,
    installState: query.state,
  }
  if (query.version) result.version = query.version
  result.message = installed
    ? `已安装 ${target.packageId}${query.version ? `（版本 ${query.version}）` : ''}`
    : `未安装 ${target.packageId}`
  return withOutput(result, query.output)
}

async function runInstallOperation(
  managerCap: AvailableSystemManager,
  target: ValidatedTarget,
  context: { sessionId: string; runId: string },
  deps: SystemOperationDeps,
): Promise<SystemOperationResult> {
  const manager = managerCap.manager
  const executable = managerCap.path
  const packageId = target.packageId
  const source = target.source

  // 1. 审批前先查是否已安装：已安装则不重复安装，也不打扰用户。
  const pre = await queryInstalled(manager, executable, packageId, source, deps)
  if (pre.timedOut) {
    return withOutput(
      { ok: false, action: 'install', status: 'timeout', manager, packageId, message: describeError('INSTALL_TIMEOUT', '查询安装状态超时，未执行安装') },
      pre.output,
    )
  }
  if (pre.state === 'installed') {
    const done: SystemOperationResult = {
      ok: true,
      action: 'install',
      status: 'ok',
      manager,
      packageId,
      installed: true,
      installState: 'installed',
      message: `已安装 ${packageId}${pre.version ? `（版本 ${pre.version}）` : ''}，无需重复安装`,
    }
    if (pre.version) done.version = pre.version
    return withOutput(done, pre.output)
  }
  // 只有确认未安装才继续发起安装审批：查询失败或无法判定时不装。
  if (pre.state !== 'not-installed') {
    return withOutput(
      {
        ok: false,
        action: 'install',
        status: 'failed',
        manager,
        packageId,
        installState: pre.state,
        message: describeError(
          'INSTALL_FAILED',
          pre.state === 'failed'
            ? '查询安装状态失败（包管理器报错），未确认未安装，不发起安装'
            : '无法确定是否已安装，未确认未安装，不发起安装',
        ),
      },
      pre.output,
    )
  }

  // 2. 发起本次审批（唯一 approvalId，只本次有效）。
  const args = buildInstallArgs(manager, packageId, source)
  const summary = buildInstallSummary(manager, packageId, source, executable)
  const identity = resolveIdentity(executable)
  const { approvalId, decision } = await requestApproval(deps, {
    sessionId: context.sessionId,
    runId: context.runId,
    action: 'install',
    manager,
    packageId,
    source,
    executable,
    args,
    summary,
  })
  if (decision !== 'approved') {
    return decisionResult('install', manager, packageId, approvalId, decision, { installed: false })
  }

  // 3. 审批重放保护 + 执行前复核。
  if (usedApprovalIds.has(approvalId)) {
    return { ok: false, action: 'install', status: 'failed', manager, packageId, approvalId, message: describeError('INSTALL_TARGET_INVALID', '该审批标识已被使用，拒绝重放执行') }
  }
  usedApprovalIds.add(approvalId)
  const problem = await revalidateApprovedTarget({ action: 'install', manager, executable, identity, packageId, source, args }, deps)
  if (problem) {
    return { ok: false, action: 'install', status: 'failed', manager, packageId, approvalId, message: describeError('INSTALL_TARGET_INVALID', problem) }
  }

  // 4. 固定参数数组执行（无 shell）。
  const outcome = await execute(executable, args, deps.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS, deps)
  const output = sanitizeOutput(outcome.stdout, outcome.stderr)
  if (outcome.timedOut) {
    return withOutput(
      { ok: false, action: 'install', status: 'timeout', manager, packageId, approvalId, message: describeError('INSTALL_TIMEOUT', '安装命令超时，已中止') },
      output,
    )
  }
  if (outcome.code !== 0) {
    return withOutput(
      { ok: false, action: 'install', status: 'failed', manager, packageId, approvalId, message: describeError('INSTALL_FAILED', `命令退出码 ${outcome.code}`) },
      output,
    )
  }

  // 5. 安装成功后复查并回填版本。
  const post = await queryInstalled(manager, executable, packageId, source, deps)
  if (post.timedOut) {
    return withOutput(
      { ok: false, action: 'install', status: 'timeout', manager, packageId, approvalId, message: describeError('INSTALL_TIMEOUT', '安装后复查超时，未确认安装结果') },
      output,
    )
  }
  if (post.state !== 'installed') {
    return withOutput(
      {
        ok: false,
        action: 'install',
        status: 'failed',
        manager,
        packageId,
        approvalId,
        installState: post.state,
        message: describeError(
          'INSTALL_FAILED',
          post.state === 'failed'
            ? '安装命令已结束，但复查时包管理器报错，未确认成功'
            : post.state === 'unknown'
              ? '安装命令已结束，但无法确认安装结果，未确认成功'
              : '安装命令已结束但未检测到已安装，未确认成功',
        ),
      },
      output,
    )
  }
  const done: SystemOperationResult = {
    ok: true,
    action: 'install',
    status: 'ok',
    manager,
    packageId,
    installed: true,
    installState: 'installed',
    approvalId,
    message: `已通过 ${MANAGER_NAMES[manager]} 安装 ${packageId}${post.version ? `（版本 ${post.version}）` : ''}`,
  }
  if (post.version) done.version = post.version
  return withOutput(done, output)
}

async function runServiceStartOperation(
  managerCap: AvailableSystemManager,
  target: ValidatedTarget,
  context: { sessionId: string; runId: string },
  deps: SystemOperationDeps,
): Promise<SystemOperationResult> {
  const manager = managerCap.manager
  const executable = managerCap.path
  const packageId = target.packageId

  if (manager !== 'brew') {
    return { ok: false, action: 'service-start', status: 'unsupported', manager, packageId, message: describeError('INSTALL_UNAVAILABLE', `${MANAGER_NAMES[manager]} 不支持启动服务`) }
  }

  const pre = await queryInstalled(manager, executable, packageId, undefined, deps)
  if (pre.timedOut) {
    return withOutput(
      { ok: false, action: 'service-start', status: 'timeout', manager, packageId, message: describeError('INSTALL_TIMEOUT', '查询安装状态超时，未执行服务启动') },
      pre.output,
    )
  }
  if (pre.state === 'failed' || pre.state === 'unknown') {
    return withOutput(
      {
        ok: false,
        action: 'service-start',
        status: 'failed',
        manager,
        packageId,
        installState: pre.state,
        message: describeError(
          'INSTALL_FAILED',
          pre.state === 'failed'
            ? '查询安装状态失败（包管理器报错），未确认已安装，不发起服务启动'
            : '无法确定是否已安装，未确认已安装，不发起服务启动',
        ),
      },
      pre.output,
    )
  }
  const preset: { installed?: boolean; version?: string } = { installed: pre.state === 'installed' }
  if (pre.version) preset.version = pre.version
  if (pre.state !== 'installed') {
    return withOutput(
      { ok: false, action: 'service-start', status: 'failed', manager, packageId, installed: false, message: describeError('INSTALL_FAILED', '软件包尚未安装，无法启动服务') },
      pre.output,
    )
  }

  const args = buildServiceArgs(packageId)
  const summary = buildServiceSummary(packageId, executable)
  const identity = resolveIdentity(executable)
  const { approvalId, decision } = await requestApproval(deps, {
    sessionId: context.sessionId,
    runId: context.runId,
    action: 'service-start',
    manager,
    packageId,
    executable,
    args,
    summary,
  })
  if (decision !== 'approved') {
    return decisionResult('service-start', manager, packageId, approvalId, decision, preset)
  }

  if (usedApprovalIds.has(approvalId)) {
    return { ok: false, action: 'service-start', status: 'failed', manager, packageId, approvalId, ...preset, message: describeError('INSTALL_TARGET_INVALID', '该审批标识已被使用，拒绝重放执行') }
  }
  usedApprovalIds.add(approvalId)
  const problem = await revalidateApprovedTarget({ action: 'service-start', manager, executable, identity, packageId, args }, deps)
  if (problem) {
    return { ok: false, action: 'service-start', status: 'failed', manager, packageId, approvalId, ...preset, message: describeError('INSTALL_TARGET_INVALID', problem) }
  }

  const outcome = await execute(executable, args, deps.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS, deps)
  const output = sanitizeOutput(outcome.stdout, outcome.stderr)
  if (outcome.timedOut) {
    return withOutput(
      { ok: false, action: 'service-start', status: 'timeout', manager, packageId, approvalId, ...preset, message: describeError('INSTALL_TIMEOUT', '服务启动超时，已中止') },
      output,
    )
  }
  if (outcome.code !== 0) {
    return withOutput(
      { ok: false, action: 'service-start', status: 'failed', manager, packageId, approvalId, ...preset, message: describeError('INSTALL_FAILED', `命令退出码 ${outcome.code}`) },
      output,
    )
  }
  // 命令退出 0 不等于服务真的在跑：复查实际状态（配置错误、端口冲突都可能启动后立刻退出）。
  const running = await queryServiceRunning(manager, executable, packageId, deps)
  if (running.state !== 'running') {
    return withOutput(
      {
        ok: false,
        action: 'service-start',
        status: 'failed',
        manager,
        packageId,
        approvalId,
        ...preset,
        message: describeError(
          'INSTALL_FAILED',
          running.state === 'stopped'
            ? '启动命令已执行，但服务未在运行（可能启动后立即退出，请检查配置、端口占用或日志）'
            : '启动命令已执行，但无法确认服务实际状态，未确认启动成功',
        ),
      },
      running.output || output,
    )
  }
  return withOutput(
    { ok: true, action: 'service-start', status: 'ok', manager, packageId, approvalId, ...preset, message: `已启动并确认 ${packageId} 的 Homebrew 服务在运行` },
    output,
  )
}

// ---------------------------------------------------------------------------
// 统一入口
// ---------------------------------------------------------------------------

export async function runSystemOperation(
  input: SystemOperationRequest & { sessionId: string; runId: string },
  deps: SystemOperationDeps = {},
): Promise<SystemOperationResult> {
  const action: SystemOperationAction = input.action
  const capabilities = await detectSystemCapabilities(deps)
  if (action === 'capabilities') {
    return { ok: true, action, status: 'ok', capabilities }
  }

  const selection = selectSystemManager(capabilities, input.manager)
  if (!selection.ok) {
    const result: SystemOperationResult = { ok: false, action, status: selection.status, message: selection.message }
    if (input.manager === 'brew' || input.manager === 'winget') result.manager = input.manager
    if (input.packageId) result.packageId = input.packageId
    return result
  }
  const managerCap = selection.capability
  const manager = managerCap.manager

  if (action !== 'installed' && action !== 'install' && action !== 'service-start') {
    return { ok: false, action, status: 'invalid', manager, message: describeError('INSTALL_TARGET_INVALID', '不支持的受控系统操作动作') }
  }
  if (!managerCap.actions.includes(action)) {
    const result: SystemOperationResult = {
      ok: false,
      action,
      status: 'unsupported',
      manager,
      message: describeError('INSTALL_UNAVAILABLE', `${MANAGER_NAMES[manager]} 不支持该动作`),
    }
    if (input.packageId) result.packageId = input.packageId
    return result
  }

  const validated = validateTarget(manager, input.packageId, input.source)
  if (!validated.ok) {
    const result: SystemOperationResult = { ok: false, action, status: 'invalid', manager, message: validated.message }
    if (input.packageId) result.packageId = input.packageId
    return result
  }

  const context = { sessionId: input.sessionId, runId: input.runId }
  if (action === 'installed') return runInstalledOperation(managerCap, validated, deps)
  if (action === 'install') return runInstallOperation(managerCap, validated, context, deps)
  return runServiceStartOperation(managerCap, validated, context, deps)
}
