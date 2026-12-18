/**
 * 「当前启动的服务」扫描：把本机正在监听的端口归属到 Agent 会话 / 内置终端 / Nioma 自身。
 *
 * 只认**我们自己登记的进程组**（`ProcessRegistry`）里的监听端口：用户机上其他程序的
 * 端口不展示，避免噪声，也不让界面看起来像在窥探无关进程。
 *
 * 解析逻辑全是纯函数并注入 `exec`，便于单测在无 Electron、无 lsof 的环境里跑。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import type { ListeningService, ServicesSnapshot } from '@nioma/protocol'
import { ProcessRegistry, processRegistryPath, resolvePgid } from './process-registry'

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

const EXEC_TIMEOUT_MS = 2_000
const EXEC_MAX_BUFFER = 1024 * 1024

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

/** 一个进程组的归属信息（供拼装用）。 */
export interface OwnerEntry {
  pgid: number
  owner: ListeningService['owner']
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

export interface AssembleInput {
  cells: readonly ListenCell[]
  /** pid → pgid。没有映射的 pid 视为归属不明，直接丢弃。 */
  pgidOfPid: (pid: number) => number | null
  /** pgid → 归属（会话/终端/Nioma）。找不到归属的进程组同样丢弃。 */
  ownerOfPgid: (pgid: number) => ListeningService['owner'] | null
  /** 命令行（lsof 未给时用 `ps` 的结果兜底）；返回空字符串表示未知。 */
  commandOfPid?: (pid: number) => string
  now?: () => number
  /** 之前已见过的服务（用于保留 firstSeenAt）。 */
  previous?: ReadonlyMap<string, number>
}

/**
 * 拼装最终列表：一个 pid 一条（端口合并），归属不明丢弃，按端口升序。
 * `firstSeenAt` 从 `previous` 按 `id` 继承，避免每次扫描都显示「刚刚启动」。
 */
export function assembleServices(input: AssembleInput): Map<string, ListeningService> {
  const now = input.now ?? Date.now
  const result = new Map<string, ListeningService>()
  const byPid = mergeCellsByPid(input.cells)

  for (const [pid, cells] of byPid) {
    const pgid = input.pgidOfPid(pid)
    if (pgid === null) continue
    const owner = input.ownerOfPgid(pgid)
    if (!owner) continue

    const ports = [...new Set(cells.map((cell) => cell.port))].sort((a, b) => a - b)
    if (ports.length === 0) continue
    const address = cells[0]?.address ?? '*'
    const command = cells.find((cell) => cell.command)?.command ?? input.commandOfPid?.(pid) ?? ''
    const id = `${pid}:${ports.join(',')}`
    const firstSeenAt = input.previous?.get(id) ?? now()

    result.set(id, { id, ports, address, command, pid, owner, firstSeenAt })
  }

  return result
}

export interface ServiceScannerDeps {
  /** 读取某会话的登记表。返回 pid/pgid/label 列表。 */
  sessionOwners: () => Array<{ sessionId: string; entries: Array<{ pid: number; pgid: number; label: string }> }>
  /** 查询会话标题与是否存在。 */
  sessionTitle: (sessionId: string) => string | null
  /** 运行中的终端列表（含 pid）。 */
  terminalOwners: () => Array<{ id: string; name: string; pid?: number; projectId: string; projectName: string }>
  /** Nioma 自身的监听服务（如 Worker MCP），无则 null。 */
  selfService: () => { label: string; port: number } | null
  platform?: NodeJS.Platform
  exec?: ExecFile
  /** pid → 进程组（默认用 `ps -o pgid=`），测试可注入。 */
  pgidOfPid?: (pid: number) => number | null
  /** pid → 进程名（lsof 缺失时预算）。默认空实现。 */
  commandOfPid?: (pid: number) => string
  now?: () => number
  /** 结果缓存时间；默认 2 秒（状态栏 5 秒轮询已足够）。 */
  cacheMs?: number
}

/**
 * 扫描器：把「进程组归属」与「监听端口」拼成界面要的 `ServicesSnapshot`。
 * 扫描是同步的，但只包含一个 2 秒超时的系统命令；缓存避免短时间内重复扫。
 */
export class ServiceScanner {
  private readonly deps: ServiceScannerDeps
  private readonly cacheMs: number
  private cached: ServicesSnapshot | null = null
  private lastSeen = new Map<string, number>()

  constructor(deps: ServiceScannerDeps) {
    this.deps = deps
    this.cacheMs = deps.cacheMs ?? 2_000
  }

  /** 取当前服务列表（带短缓存）。永不抛错。 */
  list(force = false): ServicesSnapshot {
    const now = this.deps.now ?? Date.now
    if (!force && this.cached && now() - this.cached.scannedAt < this.cacheMs) {
      return this.cached
    }
    const snapshot = this.scan()
    this.cached = snapshot
    return snapshot
  }

  private scan(): ServicesSnapshot {
    const now = this.deps.now ?? Date.now
    const scannedAt = now()
    let cells: ListenCell[]
    let partial: boolean
    try {
      const scanned = scanListeningCells(this.deps.platform, this.deps.exec)
      cells = scanned.cells
      partial = scanned.partial
    } catch {
      cells = []
      partial = true
    }

    const ownerByPgid = new Map<number, ListeningService['owner']>()
    for (const session of this.deps.sessionOwners()) {
      const title = this.deps.sessionTitle(session.sessionId)
      for (const entry of session.entries) {
        if (entry.pgid <= 1) continue
        ownerByPgid.set(entry.pgid, {
          kind: 'session',
          sessionId: session.sessionId,
          title: title ?? '会话',
          label: entry.label,
        })
      }
    }

    const pgidCache = new Map<number, number | null>()
    const pgidOfPid = (pid: number): number | null => {
      const cached = pgidCache.get(pid)
      if (cached !== undefined) return cached
      const value = this.deps.pgidOfPid ? this.deps.pgidOfPid(pid) : resolvePgid(pid)
      pgidCache.set(pid, value)
      return value
    }

    for (const terminal of this.deps.terminalOwners()) {
      if (typeof terminal.pid !== 'number' || terminal.pid <= 0) continue
      const pgid = pgidOfPid(terminal.pid)
      if (pgid === null) continue
      ownerByPgid.set(pgid, {
        kind: 'terminal',
        terminalId: terminal.id,
        name: terminal.name,
        projectId: terminal.projectId,
        projectName: terminal.projectName,
      })
    }

    const self = this.deps.selfService()
    const assembled = assembleServices({
      cells,
      pgidOfPid,
      ownerOfPgid: (pgid) => ownerByPgid.get(pgid) ?? null,
      commandOfPid: this.deps.commandOfPid,
      now,
      previous: this.lastSeen,
    })

    if (self) {
      const id = `nioma:${self.port}`
      assembled.set(id, {
        id,
        ports: [self.port],
        address: '127.0.0.1',
        command: 'nioma',
        pid: 0,
        owner: { kind: 'nioma', label: self.label },
        firstSeenAt: this.lastSeen.get(id) ?? now(),
      })
    }

    const services = [...assembled.values()].sort((a, b) => {
      const left = a.ports[0] ?? 0
      const right = b.ports[0] ?? 0
      return left - right || a.pid - b.pid
    })
    this.lastSeen = new Map(services.map((service) => [service.id, service.firstSeenAt]))

    return { services, partial, scannedAt }
  }
}

/** 列出进程登记目录下所有会话的登记表并读出活动条目（死组已由 `list()` 过滤）。 */
export function readSessionRegistries(
  directory: string,
): Array<{ sessionId: string; entries: Array<{ pid: number; pgid: number; label: string }> }> {
  if (!existsSync(directory)) return []
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return []
  }
  const sessions: Array<{
    sessionId: string
    entries: Array<{ pid: number; pgid: number; label: string }>
  }> = []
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
    }))
    if (entries.length > 0) sessions.push({ sessionId, entries })
  }
  return sessions
}
