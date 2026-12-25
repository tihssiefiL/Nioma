/**
 * 「当前启动的服务」扫描：把本机正在监听的端口归属到 Agent 会话 / 内置终端，
 * 并支持停止归属明确的服务。
 *
 * 只展示归属明确的端口：
 * - Agent 会话：`ProcessRegistry` 登记的进程组，且组内进程的启动时间与登记时间
 *   吻合（系统会复用 pid/pgid，只比编号会把无关进程算到旧会话头上）；
 * - 内置终端：终端 PTY 根进程（Shell）的子孙进程，按进程树归属而不是进程组
 *   （交互式 Shell 的 job control 会给每个前台任务新建进程组）；
 * - Nioma 自身进程（主进程/工具进程等）的端口不展示；其余未能归属到会话
 *   或终端的端口作为「外部服务」展示（来源标注祖先应用名），但不可停止。
 *
 * 解析逻辑都是纯函数并注入 `exec` / 进程表，便于单测在无 Electron、无 lsof 的环境里跑。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import {
  describeError,
  type ErrorCode,
  type ListeningService,
  type ServiceStopInput,
  type ServiceStopResult,
  type ServicesSnapshot,
} from '@nioma/protocol'
import { ProcessRegistry, processRegistryPath } from './process-registry'

export type { ListeningService, ServicesSnapshot }

/** 系统命令的执行结果（注入点）。 */
export interface ExecResult {
  status: number | null
  stdout: string
  stderr: string
  error?: unknown
}

export type ExecFile = (command: string, args: string[]) => ExecResult

/** 监听端口的一条原始记录（一个 pid 的一个地址/端口）。 */
export interface ListenCell {
  pid: number
  command: string
  address: string
  port: number
}

/** 进程表里的一行：归属判断、类型识别与停止策略都基于它。 */
export interface ProcessInfo {
  pid: number
  ppid: number
  pgid: number
  /** 进程启动时间（毫秒）；`etime` 不可解析时为 null。 */
  startedAt: number | null
  commandLine: string
  /** 可执行文件名（命令行首段取 basename）。 */
  name: string
}

const EXEC_TIMEOUT_MS = 2_000
const EXEC_MAX_BUFFER = 1024 * 1024
const MAX_COMMAND_LINE = 240
const MAX_ANCESTOR_DEPTH = 64

/** 已知的开发相关应用可执行名 → 展示名（小写匹配）。识别不了就回退进程名。 */
const KNOWN_EXTERNAL_APPS: Record<string, string> = {
  ghostty: 'Ghostty',
  iterm2: 'iTerm',
  Terminal: 'Terminal.app',
  Code: 'VS Code',
  cursor: 'Cursor',
  webstorm: 'WebStorm',
  idea: 'IntelliJ IDEA',
  pycharm: 'PyCharm',
  goorm: 'GoLand',
  phpstorm: 'PhpStorm',
  ruby: 'RubyMine',
  clion: 'CLion',
  rustrover: 'RustRover',
  hyper: 'Hyper',
  warp: 'Warp',
  alacritty: 'Alacritty',
  kitty: 'kitty',
  wezterm: 'WezTerm',
  tmux: 'tmux',
}

/** detectServiceKind 能识别出的全部确定类型：外部服务只在命中这些类型时展示。 */
const KNOWN_SERVICE_KINDS = new Set([
  'Vite',
  'Next.js',
  'Nuxt',
  'Astro',
  'SvelteKit',
  'Angular',
  'React',
  'Vue',
  'Remix',
  'Webpack',
  'Storybook',
  'Kotlin Daemon',
  'Gradle Daemon',
  'Spring Boot',
  'Java',
  'Uvicorn',
  'Gunicorn',
  'Django',
  'Flask',
  'FastAPI',
  'Streamlit',
  'Jupyter',
  'Python',
  'Node',
  'Deno',
  'Bun',
  'Go',
  'Rust',
  'PHP',
  'Ruby',
  '.NET',
  'PostgreSQL',
  'MySQL',
  'Redis',
  'MongoDB',
  'Docker',
])

/**
 * 不可展示的外部进程：Nioma 自身（除主进程外的其它 Electron 进程）与系统守护进程。
 * 它们的端口与开发服务无关，列出来只会制造噪音。
 */
export function isHiddenExternalProcess(proc: ProcessInfo): boolean {
  const line = proc.commandLine.toLowerCase()
  if (line.includes('/nioma.app/') || line.includes('\nioma.app\\')) return true
  if (line.includes('/system/library/') || line.includes('/usr/libexec/') || line.includes('/usr/sbin/'))
    return true
  if (line.startsWith('/system/') || line.startsWith('/usr/lib/') || line.startsWith('/sbin/')) return true
  return false
}

/**
 * 从进程树里识别监听进程的外部来源应用：沿祖先链找第一个已知 app 的
 * 可执行名（如 Ghostty / WebStorm），找不到回退最顶层已知进程的名称。
 */
export function externalAppName(pid: number, processes: readonly ProcessInfo[]): string {
  const byPid = new Map(processes.map((proc) => [proc.pid, proc]))
  let cursor = pid
  let fallback = ''
  for (let depth = 0; cursor > 1 && depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    const proc = byPid.get(cursor)
    if (!proc) break
    const name = proc.name.toLowerCase()
    const known = KNOWN_EXTERNAL_APPS[name]
    if (known) return known
    if (!fallback && proc.name && proc.pid !== pid) fallback = proc.name
    cursor = proc.ppid
  }
  return fallback
}

/** 登记时间与进程启动时间的允许偏差：Shell 启动后立刻写登记，etime 只有秒级精度。 */
const SESSION_START_TOLERANCE_MS = 60_000
/** 终端记录创建到 PTY Spawn 的允许偏差。 */
const TERMINAL_START_TOLERANCE_MS = 120_000

/** 默认执行器：同步、带超时、任何异常都不抛给调用方（由返回值/error 表达）。 */
export function defaultExec(command: string, args: string[]): ExecResult {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: EXEC_MAX_BUFFER,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  }
}

/**
 * 解析 `lsof -nP -iTCP -sTCP:LISTEN -Fpcn` 的字段输出。
 *
 * 字段行形如：
 *   p123 / cnode / f3 / n127.0.0.1:3000
 * 每遇到新的 `p` 行开启一条新记录；`n` 行给出地址与端口（`*:3000` / `[::1]:5173`）。
 * 同 pid 多个监听复用同一个 command；解析不了的端口直接跳过。
 */
export function parseLsofListen(output: string): ListenCell[] {
  const cells: ListenCell[] = []
  let pid: number | null = null
  let command = ''
  for (const raw of output.split('\n')) {
    const line = raw.trimEnd()
    if (!line) continue
    const tag = line[0]
    const value = line.slice(1)
    if (tag === 'p') {
      const parsed = Number(value)
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : null
      command = ''
    } else if (tag === 'c') {
      command = value
    } else if (tag === 'n' && pid !== null) {
      const cell = parseListenAddress(value)
      if (cell) cells.push({ pid, command, address: cell.address, port: cell.port })
    }
  }
  return cells
}

/** `127.0.0.1:3000` / `*:3000` / `[::1]:5173` / `[::]:80` → { address, port }。 */
export function parseListenAddress(value: string): { address: string; port: number } | null {
  // IPv6 带方括号：最后一个 `]:` 之后是端口。
  const bracket = value.lastIndexOf(']:')
  if (value.startsWith('[') && bracket > 0) {
    const address = value.slice(0, bracket + 1)
    const port = Number(value.slice(bracket + 2))
    return Number.isInteger(port) && port > 0 ? { address, port } : null
  }
  const colon = value.lastIndexOf(':')
  if (colon <= 0) return null
  const address = value.slice(0, colon)
  const port = Number(value.slice(colon + 1))
  return Number.isInteger(port) && port > 0 ? { address, port } : null
}

/**
 * 解析 Windows `netstat -ano` 的 LISTENING 行。
 *
 * 行形如：`TCP  127.0.0.1:3000  0.0.0.0:0  LISTENING  12345`
 * 地址列可能是 `[::]:3000`；状态列按 `LISTENING` 过滤（大小写不敏感）。
 */
export function parseNetstatListen(output: string): ListenCell[] {
  const cells: ListenCell[] = []
  for (const raw of output.split('\n')) {
    const parts = raw.trim().split(/\s+/)
    if (parts.length < 5) continue
    const [proto, local, , state, pidText] = parts
    if (proto !== 'TCP' || state?.toUpperCase() !== 'LISTENING') continue
    const pid = Number(pidText)
    if (!Number.isInteger(pid) || pid <= 0) continue
    const parsed = local ? parseListenAddress(local) : null
    if (!parsed) continue
    cells.push({ pid, command: '', address: parsed.address, port: parsed.port })
  }
  return cells
}

/** 扫一次本机监听端口；失败返回空列表（由 `partial` 表达）。 */
export function scanListeningCells(
  platform: NodeJS.Platform = process.platform,
  exec: ExecFile = defaultExec,
): { cells: ListenCell[]; partial: boolean } {
  if (platform === 'win32') {
    const result = exec('netstat', ['-ano'])
    if (result.status !== 0 || result.error) return { cells: [], partial: true }
    return { cells: parseNetstatListen(result.stdout), partial: false }
  }
  const result = exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'])
  // lsof 在没有命中时退出码为 1，但这不是失败：空输出就是没有监听。
  if (result.error) return { cells: [], partial: true }
  if (result.status !== 0 && result.status !== 1) return { cells: [], partial: true }
  return { cells: parseLsofListen(result.stdout), partial: false }
}

/** 解析 `ps -o etime=`：`SS` / `MM:SS` / `HH:MM:SS` / `DD-HH:MM:SS` → 秒。 */
export function parseEtimeSeconds(value: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(value.trim())
  if (!match) return null
  const days = Number(match[1] ?? 0)
  const hours = Number(match[2] ?? 0)
  const minutes = Number(match[3])
  const seconds = Number(match[4])
  if (![days, hours, minutes, seconds].every(Number.isFinite)) return null
  return days * 86_400 + hours * 3_600 + minutes * 60 + seconds
}

/** 命令行首段的可执行文件名（取 basename）。 */
export function processNameFromCommandLine(commandLine: string): string {
  const first = commandLine.trim().split(/\s+/)[0] ?? ''
  const unquoted = first.replace(/^["']|["']$/g, '')
  const base = unquoted.split('/').filter(Boolean).pop() ?? unquoted
  return base.slice(0, 64)
}

/** 解析 `ps -axww -o pid=,ppid=,pgid=,etime=,command=`。 */
export function parsePsTable(output: string, nowMs: number): ProcessInfo[] {
  const processes: ProcessInfo[] = []
  for (const raw of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(raw)
    if (!match) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const pgid = Number(match[3])
    const commandLine = match[5] ?? ''
    if (!Number.isInteger(pid) || pid <= 0 || !commandLine) continue
    const elapsed = parseEtimeSeconds(match[4] ?? '')
    processes.push({
      pid,
      ppid: Number.isInteger(ppid) && ppid >= 0 ? ppid : 0,
      pgid: Number.isInteger(pgid) && pgid > 0 ? pgid : pid,
      startedAt: elapsed === null ? null : nowMs - elapsed * 1000,
      commandLine,
      name: processNameFromCommandLine(commandLine),
    })
  }
  return processes
}

/** 扫一次进程表；系统不支持或命令失败时返回 null。Windows 暂不支持归属。 */
export function scanProcessTable(
  platform: NodeJS.Platform = process.platform,
  exec: ExecFile = defaultExec,
  nowMs: number = Date.now(),
): ProcessInfo[] | null {
  if (platform === 'win32') return null
  const result = exec('ps', ['-axww', '-o', 'pid=,ppid=,pgid=,etime=,command='])
  if (result.error || result.status !== 0) return null
  return parsePsTable(result.stdout, nowMs)
}

/**
 * 从命令行识别服务类型：优先框架（Vite / Next.js / Spring Boot…），其次运行时
 * （Node / Java / Python…），识别不了回退进程名。
 */
export function detectServiceKind(commandLine: string, name = ''): string {
  const line = commandLine.toLowerCase()
  const exe = (name || processNameFromCommandLine(commandLine)).toLowerCase().split('/').pop() ?? ''
  const match = (...patterns: RegExp[]): boolean => patterns.some((pattern) => pattern.test(line))

  if (match(/\sorg\.jetbrains\.kotlin\.daemon\.kotlincompiledaemon(?:\s|$)/)) return 'Kotlin Daemon'
  if (match(/\sorg\.gradle\.launcher\.daemon\.bootstrap\.gradledaemon(?:\s|$)/)) return 'Gradle Daemon'
  if (match(/(?:^|[\s/])vite(?:\.js)?(?=$|[\s/])/)) return 'Vite'
  if (match(/next\/dist\/bin\/next/, /(?:^|\s)next-server/, /(?:^|\s)next\s+(?:dev|start)/)) return 'Next.js'
  if (match(/(?:^|[\s/])nuxt(?:\.js)?(?=$|[\s/])/)) return 'Nuxt'
  if (match(/(?:^|[\s/])astro(?=$|[\s/])/)) return 'Astro'
  if (match(/svelte-kit|@sveltejs\/kit/)) return 'SvelteKit'
  if (match(/@angular\/cli/, /(?:^|\s)ng\s+serve/)) return 'Angular'
  if (match(/react-scripts/)) return 'React'
  if (match(/vue-cli-service/)) return 'Vue'
  if (match(/@remix-run/, /(?:^|\s)remix-serve/)) return 'Remix'
  if (match(/webpack(?:-dev-server)?/)) return 'Webpack'
  if (match(/(?:^|\s)storybook(?:$|\s)/)) return 'Storybook'
  if (match(/spring-boot/, /org\.springframework/, /springframework\.boot/)) return 'Spring Boot'
  if (exe === 'java' || /(?:^|[/\s])java(?:\s|$)/.test(line)) return 'Java'
  if (match(/(?:^|\s)uvicorn(?:\s|$)/)) return 'Uvicorn'
  if (match(/(?:^|\s)gunicorn(?:\s|$)/)) return 'Gunicorn'
  if (match(/manage\.py\S*\s+runserver/, /(?:^|\s)django/)) return 'Django'
  if (match(/(?:^|\s)flask(?:\s|$)/, /import\s+flask/)) return 'Flask'
  if (match(/fastapi/)) return 'FastAPI'
  if (match(/(?:^|\s)streamlit(?:\s|$)/)) return 'Streamlit'
  if (match(/jupyter-(?:lab|notebook|server)/)) return 'Jupyter'
  if (/^python[\d.]*$/.test(exe)) return 'Python'
  if (/^(?:node|nodejs|npm|npx|pnpm|yarn|tsx|ts-node)$/.test(exe)) return 'Node'
  if (exe === 'deno') return 'Deno'
  if (exe === 'bun') return 'Bun'
  if (exe === 'go') return 'Go'
  if (exe === 'cargo' || /target\/(?:debug|release)\//.test(line)) return 'Rust'
  if (exe === 'php' || /artisan(?:\s|$)/.test(line)) return 'PHP'
  if (/^(?:ruby|rails|puma|unicorn)$/.test(exe)) return 'Ruby'
  if (exe === 'dotnet') return '.NET'
  if (/^(?:postgres|postmaster)$/.test(exe)) return 'PostgreSQL'
  if (/^(?:mysqld|mariadbd)$/.test(exe)) return 'MySQL'
  if (exe === 'redis-server') return 'Redis'
  if (exe === 'mongod') return 'MongoDB'
  if (exe === 'docker-proxy' || /com\.docker\./.test(line)) return 'Docker'
  return name || processNameFromCommandLine(commandLine) || '进程'
}

export function serviceEntry(kind: string, line: string): string | undefined {
  if (kind === 'Kotlin Daemon') {
    return /kotlin-(?:compiler|daemon)(?:-embeddable)?-([\d.]+(?:-[\w.-]+)?)\.jar/i.exec(line)?.[1]
  }
  if (kind === 'Gradle Daemon') return /\.GradleDaemon\s+([\d.]+)/.exec(line)?.[1]
  return /(?:^|\s)(?:-jar\s+)?(?:[^\s]+\/)?([\w.-]+\.(?:jar|[cm]?js|ts|py))(?=\s|$)/.exec(line)?.[1]
}

function serviceIdentity(kind: string, proc: ProcessInfo, parent?: ProcessInfo) {
  const entry = serviceEntry(kind, proc.commandLine)
  if (!parent || parent.pid <= 1) return { entry }
  const parentKind = detectServiceKind(parent.commandLine, parent.name)
  const version = parentKind === 'Gradle Daemon' ? serviceEntry(parentKind, parent.commandLine) : undefined
  return { entry, parent: [parentKind, version, `(PID ${parent.pid})`].filter(Boolean).join(' ') }
}

/** 把同一 pid 的多个监听 cell 合并，端口去重升序。 */
export function mergeCellsByPid(cells: readonly ListenCell[]): Map<number, ListenCell[]> {
  const byPid = new Map<number, ListenCell[]>()
  for (const cell of cells) {
    const list = byPid.get(cell.pid)
    if (list) list.push(cell)
    else byPid.set(cell.pid, [cell])
  }
  return byPid
}

/** 登记时间戳兼容秒（Shell 的 `date +%s`）与毫秒（测试/旧记录）。 */
function normalizeTimestampMs(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null
  return value > 1e12 ? value : value * 1000
}

/**
 * 会话登记条目是否仍然指同一个进程组：组内至少有一个进程的启动时间与登记
 * 时间吻合。pid/pgid 被系统复用后，新进程的启动时间会明显晚于登记时间。
 */
export function sessionEntryMatches(
  entry: { pgid: number; startedAt: number },
  processes: readonly ProcessInfo[],
): boolean {
  const registeredAt = normalizeTimestampMs(entry.startedAt)
  if (registeredAt === null || entry.pgid <= 1) return false
  return processes.some(
    (proc) =>
      proc.pgid === entry.pgid &&
      proc.startedAt !== null &&
      Math.abs(proc.startedAt - registeredAt) <= SESSION_START_TOLERANCE_MS,
  )
}

/** 收集某进程及其全部子孙的 pid。 */
export function subtreePids(rootPid: number, processes: readonly ProcessInfo[]): number[] {
  const children = new Map<number, number[]>()
  for (const proc of processes) {
    const list = children.get(proc.ppid)
    if (list) list.push(proc.pid)
    else children.set(proc.ppid, [proc.pid])
  }
  const result: number[] = []
  const stack = [rootPid]
  const seen = new Set<number>()
  while (stack.length > 0) {
    const pid = stack.pop() as number
    if (seen.has(pid)) continue
    seen.add(pid)
    result.push(pid)
    for (const child of children.get(pid) ?? []) stack.push(child)
  }
  return result
}

/** 扫描器内部解析出的一条服务（只在主进程使用，不进入协议）。 */
export interface ResolvedTarget {
  pid: number
  pgid: number
  /** 会话归属：已校验的登记进程组。 */
  sessionPgid?: number
  markStop?: (active: boolean) => void
  /** 终端归属：终端 Shell 根进程号。 */
  terminalRootPid?: number
}

/** 停止一个服务时要结束的目标：整体结束进程组，或逐个结束 pid。 */
export interface StopPlan {
  pgid: number | null
  pids: number[]
}

/**
 * 计算停止计划：只会覆盖归属明确的目标，且绝不包含终端 Shell 本身。
 *
 * - 会话服务：结束登记进程组（与 ProcessRegistry 的回收语义一致）；
 * - 终端服务：监听进程在独立任务组（有 job control）时只结束该任务组；
 *   与 Shell 同组时只结束监听进程的子树，避免把终端 Shell 一起杀掉。
 */
export function planStop(target: ResolvedTarget, processes: readonly ProcessInfo[]): StopPlan | null {
  if (target.pid === process.pid || target.pid <= 1) return null
  if (target.terminalRootPid !== undefined) {
    const root = target.terminalRootPid
    if (target.pid === root) return null
    const byPid = new Map(processes.map((proc) => [proc.pid, proc]))
    const inTerminal = (pid: number): boolean => {
      let cursor = pid
      for (let depth = 0; cursor > 1 && depth < MAX_ANCESTOR_DEPTH; depth += 1) {
        if (cursor === root) return true
        const proc = byPid.get(cursor)
        if (!proc) return false
        cursor = proc.ppid
      }
      return false
    }
    if (!inTerminal(target.pid)) return null
    const groupMembers = processes.filter((proc) => proc.pgid === target.pgid).map((proc) => proc.pid)
    if (
      target.pgid > 1 &&
      target.pgid !== root &&
      groupMembers.length > 0 &&
      groupMembers.every(inTerminal)
    ) {
      return { pgid: target.pgid, pids: groupMembers }
    }
    const pids = subtreePids(target.pid, processes).filter((pid) => pid !== root && pid !== process.pid)
    return pids.length > 0 ? { pgid: null, pids } : null
  }
  if (target.sessionPgid !== undefined) {
    const pgid = target.sessionPgid
    if (pgid <= 1) return null
    const members = processes.filter((proc) => proc.pgid === pgid).map((proc) => proc.pid)
    return members.length > 0 ? { pgid, pids: members } : null
  }
  return null
}

/** 服务层错误：消息已经是 `CODE: 中文说明`，可直接透传给渲染层。 */
export class ServiceStopError extends Error {
  constructor(
    readonly code: ErrorCode,
    detail?: string,
  ) {
    super(describeError(code, detail))
    this.name = 'ServiceStopError'
  }
}

function defaultSignal(plan: StopPlan, signal: NodeJS.Signals): void {
  if (plan.pgid !== null) {
    try {
      process.kill(-plan.pgid, signal)
    } catch {
      // 进程组可能刚好退出。
    }
    return
  }
  for (const pid of plan.pids) {
    try {
      process.kill(pid, signal)
    } catch {
      // 进程可能刚好退出。
    }
  }
}

function defaultAlivePids(pids: readonly number[]): number[] {
  const alive: number[] = []
  for (const pid of pids) {
    try {
      process.kill(pid, 0)
      alive.push(pid)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') alive.push(pid)
    }
  }
  return alive
}

export interface SessionRegistryEntry {
  markStop?: (active: boolean) => void
  pid: number
  pgid: number
  label: string
  startedAt: number
}

export interface SessionRegistrySource {
  sessionId: string
  entries: SessionRegistryEntry[]
}

/** 内置终端归属：pid 是终端 Shell 的 PTY 进程号，createdAt 是记录创建时间（毫秒）。 */
export interface TerminalOwnerSource {
  id: string
  name: string
  pid?: number
  projectId: string
  projectName: string
  createdAt: number
}

export interface ServiceScannerDeps {
  /** 读取某会话的登记表。返回 pid/pgid/label/startedAt 列表。 */
  sessionOwners: () => SessionRegistrySource[]
  /** 查询会话标题与是否存在。 */
  sessionTitle: (sessionId: string) => string | null
  /** 运行中的终端列表（含 pid 与创建时间）。 */
  terminalOwners: () => TerminalOwnerSource[]
  platform?: NodeJS.Platform
  exec?: ExecFile
  now?: () => number
  /** 结果缓存时间；默认 2 秒（状态栏 5 秒轮询已足够）。 */
  cacheMs?: number
  /** 进程表扫描（默认 `ps`）；返回 null 表示无法读取。测试可注入。 */
  processTable?: (nowMs: number) => ProcessInfo[] | null
  /** 停止服务：发送信号；默认对进程组 / 单个 pid 调用 `process.kill`。测试可注入。 */
  signal?: (plan: StopPlan, signal: NodeJS.Signals) => void
  /** 停止服务：探测仍存活的 pid；默认 `process.kill(pid, 0)`。测试可注入。 */
  alivePids?: (pids: readonly number[]) => number[]
  sleep?: (ms: number) => Promise<void>
  /** SIGTERM 后等待退出的宽限时间；默认 900 毫秒。 */
  stopGraceMs?: number
}

interface ResolvedScan {
  snapshot: ServicesSnapshot
  targets: Map<number, ResolvedTarget>
  processes: ProcessInfo[]
}

/**
 * 扫描器：把「进程表归属」与「监听端口」拼成界面要的 `ServicesSnapshot`，
 * 并在停止前重新扫描校验归属。扫描是同步的，只包含带 2 秒超时的系统命令；
 * 缓存避免短时间内重复扫。
 */
export class ServiceScanner {
  private readonly deps: ServiceScannerDeps
  private readonly cacheMs: number
  private resolved: ResolvedScan | null = null
  private lastSeen = new Map<string, number>()

  constructor(deps: ServiceScannerDeps) {
    this.deps = deps
    this.cacheMs = deps.cacheMs ?? 2_000
  }

  /** 取当前服务列表（带短缓存）。永不抛错。 */
  list(force = false): ServicesSnapshot {
    return this.load(force).snapshot
  }

  private load(force: boolean): ResolvedScan {
    const now = this.deps.now ?? Date.now
    if (!force && this.resolved && now() - this.resolved.snapshot.scannedAt < this.cacheMs) {
      return this.resolved
    }
    const resolved = this.scan()
    this.resolved = resolved
    return resolved
  }

  /**
   * 停止一个归属明确的服务：重新扫描并校验归属后，先 SIGTERM，宽限期后仍未退出
   * 再 SIGKILL。找不到目标 → SERVICE_NOT_FOUND；无法安全结束 → SERVICE_NOT_OWNED。
   */
  async stop(input: ServiceStopInput): Promise<ServiceStopResult> {
    const pid = Number((input as ServiceStopInput | null)?.pid)
    if (!Number.isInteger(pid) || pid <= 0) throw new ServiceStopError('SERVICE_NOT_FOUND')
    const resolved = this.load(true)
    const target = resolved.targets.get(pid)
    if (!target) throw new ServiceStopError('SERVICE_NOT_FOUND')
    const plan = planStop(target, resolved.processes)
    if (!plan || plan.pids.length === 0) throw new ServiceStopError('SERVICE_NOT_OWNED')

    const signal = this.deps.signal ?? defaultSignal
    const alivePids = this.deps.alivePids ?? defaultAlivePids
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const graceMs = this.deps.stopGraceMs ?? 900

    target.markStop?.(true)
    try {
      signal(plan, 'SIGTERM')
    } catch {
      // 信号发送失败按未退出处理，由后续存活探测给出结果。
    }
    if (await this.waitStopped(plan.pids, alivePids, sleep, graceMs)) {
      this.resolved = null
      return { pid, stopped: true }
    }
    try {
      signal(plan, 'SIGKILL')
    } catch {
      // 同上。
    }
    const stopped = await this.waitStopped(plan.pids, alivePids, sleep, Math.min(graceMs, 500))
    this.resolved = null
    if (!stopped) target.markStop?.(false)
    return { pid, stopped }
  }

  private async waitStopped(
    pids: readonly number[],
    alivePids: (pids: readonly number[]) => number[],
    sleep: (ms: number) => Promise<void>,
    timeoutMs: number,
  ): Promise<boolean> {
    if (alivePids(pids).length === 0) return true
    const deadline = Date.now() + timeoutMs
    const step = Math.min(100, Math.max(10, Math.floor(timeoutMs / 4)))
    while (Date.now() < deadline) {
      await sleep(step)
      if (alivePids(pids).length === 0) return true
    }
    return alivePids(pids).length === 0
  }

  private scan(): ResolvedScan {
    const now = this.deps.now ?? Date.now
    const scannedAt = now()
    const platform = this.deps.platform ?? process.platform
    const exec = this.deps.exec ?? defaultExec

    let cells: ListenCell[] = []
    let partial = false
    try {
      const scanned = scanListeningCells(platform, exec)
      cells = scanned.cells
      partial = scanned.partial
    } catch {
      cells = []
      partial = true
    }

    let processes: ProcessInfo[] = []
    if (cells.length > 0) {
      let table: ProcessInfo[] | null
      try {
        table = this.deps.processTable
          ? this.deps.processTable(scannedAt)
          : scanProcessTable(platform, exec, scannedAt)
      } catch {
        table = null
      }
      if (table === null) {
        partial = true
      } else {
        processes = table
      }
    }

    const byPid = new Map<number, ProcessInfo>()
    for (const proc of processes) byPid.set(proc.pid, proc)

    // 会话归属：登记的进程组 + 启动时间校验（防 pid/pgid 复用冒名顶替）。
    const stopMarkers = new Map<number, SessionRegistryEntry['markStop']>()
    const sessionByPgid = new Map<number, ListeningService['owner']>()
    for (const session of this.deps.sessionOwners()) {
      const title = this.deps.sessionTitle(session.sessionId) ?? '会话'
      for (const entry of session.entries) {
        if (entry.pgid <= 1) continue
        if (!sessionEntryMatches(entry, processes)) continue
        stopMarkers.set(entry.pgid, entry.markStop)
        sessionByPgid.set(entry.pgid, {
          kind: 'session',
          sessionId: session.sessionId,
          title,
          label: entry.label,
        })
      }
    }

    // 终端归属：以终端 Shell 根进程为准，监听进程沿 ppid 向上匹配。
    const terminalByRoot = new Map<number, ListeningService['owner']>()
    for (const terminal of this.deps.terminalOwners()) {
      if (typeof terminal.pid !== 'number' || terminal.pid <= 1) continue
      const proc = byPid.get(terminal.pid)
      if (!proc || proc.startedAt === null) continue
      if (Math.abs(proc.startedAt - terminal.createdAt) > TERMINAL_START_TOLERANCE_MS) continue
      terminalByRoot.set(terminal.pid, {
        kind: 'terminal',
        terminalId: terminal.id,
        name: terminal.name,
        projectId: terminal.projectId,
        projectName: terminal.projectName,
      })
    }

    const resolveOwner = (
      pid: number,
      proc: ProcessInfo,
    ): { owner: ListeningService['owner']; target: Omit<ResolvedTarget, 'pid' | 'pgid'> } | null => {
      // 1. 终端进程树：从父进程开始向上找终端根（根进程本身是 Shell，不算服务）。
      let cursor = proc.ppid
      for (let depth = 0; cursor > 1 && depth < MAX_ANCESTOR_DEPTH; depth += 1) {
        const terminal = terminalByRoot.get(cursor)
        if (terminal) return { owner: terminal, target: { terminalRootPid: cursor } }
        const parent = byPid.get(cursor)
        if (!parent) break
        cursor = parent.ppid
      }
      // 2. Agent 会话登记的进程组。
      const session = sessionByPgid.get(proc.pgid)
      if (session) return { owner: session, target: { sessionPgid: proc.pgid, markStop: stopMarkers.get(proc.pgid) } }
      // 3. 外部程序：仅展示，不产生停止目标。
      return {
        owner: { kind: 'external', app: externalAppName(proc.pid, processes) },
        target: {},
      }
    }

    const byPidCells = mergeCellsByPid(cells)
    const services: ListeningService[] = []
    const targets = new Map<number, ResolvedTarget>()

    for (const [pid, pidCells] of byPidCells) {
      if (pid <= 1 || pid === process.pid) continue
      const proc = byPid.get(pid)
      if (!proc) continue
      const ports = [...new Set(pidCells.map((cell) => cell.port))].sort((a, b) => a - b)
      if (ports.length === 0) continue
      const resolved = resolveOwner(pid, proc)
      if (!resolved) continue
      // 系统守护进程与 Nioma 自身进程与开发服务无关，不展示。
      if (isHiddenExternalProcess(proc)) continue
      // 外部服务没有可用的停止目标：不进 targets，界面也不渲染停止按钮。
      if (resolved.owner.kind === 'external') {
        const rawExternalCommandLine = proc.commandLine
        const externalCommand = proc.name || pidCells.find((cell) => cell.command)?.command || ''
        const externalKind = detectServiceKind(rawExternalCommandLine, externalCommand)
        // 只展示能识别出确定类型的外部服务（node/java/vite…），避免微信、
        // 终端 Shell 等无关进程的端口刷屏。
        if (!KNOWN_SERVICE_KINDS.has(externalKind)) continue
        const externalCommandLine =
          rawExternalCommandLine.length > MAX_COMMAND_LINE
            ? `${rawExternalCommandLine.slice(0, MAX_COMMAND_LINE - 1)}…`
            : rawExternalCommandLine
        const externalAddress = pidCells[0]?.address ?? '*'
        const externalId = `${pid}:${ports.join(',')}`
        services.push({
          id: externalId,
          ports,
          address: externalAddress,
          command: externalCommand,
          kind: externalKind,
          ...serviceIdentity(externalKind, proc, byPid.get(proc.ppid)),
          commandLine: externalCommandLine,
          pid,
          owner: resolved.owner,
          firstSeenAt: this.lastSeen.get(externalId) ?? scannedAt,
        })
        continue
      }

      const rawCommandLine = proc.commandLine
      const commandLine =
        rawCommandLine.length > MAX_COMMAND_LINE
          ? `${rawCommandLine.slice(0, MAX_COMMAND_LINE - 1)}…`
          : rawCommandLine
      const command = proc.name || pidCells.find((cell) => cell.command)?.command || ''
      const kind = detectServiceKind(rawCommandLine, command)
      const address = pidCells[0]?.address ?? '*'
      const id = `${pid}:${ports.join(',')}`
      services.push({
        id,
        ports,
        address,
        command,
        kind,
        ...serviceIdentity(kind, proc, byPid.get(proc.ppid)),
        commandLine,
        pid,
        owner: resolved.owner,
        firstSeenAt: this.lastSeen.get(id) ?? scannedAt,
      })
      targets.set(pid, { pid, pgid: proc.pgid, ...resolved.target })
    }

    services.sort((a, b) => {
      const left = a.ports[0] ?? 0
      const right = b.ports[0] ?? 0
      return left - right || a.pid - b.pid
    })
    this.lastSeen = new Map(services.map((service) => [service.id, service.firstSeenAt]))

    return { snapshot: { services, partial, scannedAt }, targets, processes }
  }
}

/** 列出进程登记目录下所有会话的登记表并读出活动条目（死组已由 `list()` 过滤）。 */
export function readSessionRegistries(directory: string): SessionRegistrySource[] {
  if (!existsSync(directory)) return []
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return []
  }
  const sessions: SessionRegistrySource[] = []
  for (const name of names) {
    if (!name.endsWith('.tsv')) continue
    const sessionId = name.slice(0, -4)
    const registry = new ProcessRegistry(processRegistryPath(directory, sessionId), {
      createDir: false,
    })
    const entries = registry.list().map((entry) => ({
      pid: entry.pid,
      pgid: entry.pgid,
      label: entry.label,
      startedAt: entry.startedAt,
      markStop: (active: boolean) => {
        if (entry.invocationId) registry.markServiceStop(entry.invocationId, active)
      },
    }))
    if (entries.length > 0) sessions.push({ sessionId, entries })
  }
  return sessions
}
