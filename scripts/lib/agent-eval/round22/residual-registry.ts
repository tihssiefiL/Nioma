/**
 * 评测运行自有临时资源的残留登记与恢复（Round 22.2 第三阶段）。
 *
 * 仅用于「本次评测运行明确创建的临时路径」：
 * - 创建时登记到专属目录（tmpdir/nioma-eval-ownership/<pid>-<runId>.json，0600）；
 * - 正常释放成功后立即撤销登记，登记清空即删除 manifest；
 * - 进程被 SIGKILL 等无法执行 finally 的方式终止后，下一次运行启动时只读取本目录
 *   的 manifest，并对「仍登记、进程已不存在、路径位于 tmpdir 且前缀属于评测自有
 *   前缀」的条目执行恢复删除；
 * - 绝不扫描其他任务目录或用户数据，也不读取/打印任何凭据内容。
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'

export const OWNERSHIP_OWNER = 'nioma-round22-eval'
export const ALLOWED_TEMP_PREFIXES = ['nioma-'] as const

export interface OwnedResourceEntry {
  path: string
  kind: string
  containsCredentials: boolean
  registeredAt: number
}

export interface OwnershipManifest {
  owner: typeof OWNERSHIP_OWNER
  version: 1
  runId: string
  pid: number
  startedAt: number
  updatedAt: number
  entries: OwnedResourceEntry[]
}

export interface RecoveryReport {
  ok: boolean
  recovered: string[]
  failures: string[]
  manifestsProcessed: number
  manifestsRemoved: number
  skippedLive: number
}

export function ownershipDir(): string {
  return join(tmpdir(), 'nioma-eval-ownership')
}

function isInside(parent: string, child: string): boolean {
  const p = resolve(parent)
  const c = resolve(child)
  return c === p || c.startsWith(`${p}${sep}`)
}

function realUserHomes(): string[] {
  try {
    const home = process.env.HOME
    if (!home) return []
    return [resolve(join(home, '.nioma')), resolve(join(home, '.nioma-dev'))]
  } catch {
    return []
  }
}

export function isValidOwnedTempPath(
  path: string,
  options: { tmpRoot?: string; allowedPrefixes?: readonly string[] } = {},
): boolean {
  if (!path || !isAbsolute(path)) return false
  const tmpRoot = resolve(options.tmpRoot ?? tmpdir())
  const normalized = resolve(path)
  if (normalized === tmpRoot) return false
  if (!isInside(tmpRoot, normalized)) return false
  const prefixes = options.allowedPrefixes ?? ALLOWED_TEMP_PREFIXES
  const name = basename(normalized)
  if (!prefixes.some((prefix) => name.startsWith(prefix))) return false
  for (const home of realUserHomes()) {
    if (isInside(home, normalized) || normalized === home) return false
  }
  return true
}

function atomicWriteJson(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(tmp, 0o600)
  } catch {
    // 某些文件系统不支持 chmod；权限失败不阻止写入。
  }
  renameSync(tmp, path)
  try {
    chmodSync(path, 0o600)
  } catch {
    // ignore
  }
}

const activeRegistries = new Set<EvalRunRegistry>()

/** 当前仍登记的本次运行自有临时路径（供进程异常退出兜底报告使用）。 */
export function activeOwnedEntries(): OwnedResourceEntry[] {
  const out: OwnedResourceEntry[] = []
  for (const registry of activeRegistries) {
    for (const entry of registry.list()) out.push(entry)
  }
  return out
}

export class EvalRunRegistry {
  readonly runId: string
  readonly manifestPath: string
  readonly rootDir: string
  readonly pid: number
  private readonly tmpRoot: string
  private entries: OwnedResourceEntry[] = []
  private startedAt = Date.now()
  private initialized = false
  private finished = false

  constructor(options: { runId?: string; rootDir?: string; pid?: number; tmpRoot?: string } = {}) {
    this.pid = options.pid ?? process.pid
    const safeRunId = (options.runId ?? `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`).replace(/[^A-Za-z0-9._-]/g, '_')
    this.runId = safeRunId
    this.rootDir = resolve(options.rootDir ?? ownershipDir())
    this.tmpRoot = resolve(options.tmpRoot ?? tmpdir())
    this.manifestPath = join(this.rootDir, `${this.pid}-${safeRunId}.json`)
    activeRegistries.add(this)
  }

  private ensureInit(): void {
    if (this.initialized) return
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 })
    try {
      chmodSync(this.rootDir, 0o700)
    } catch {
      // ignore
    }
    this.startedAt = Date.now()
    this.persist()
    this.initialized = true
  }

  private persist(): void {
    const manifest: OwnershipManifest = {
      owner: OWNERSHIP_OWNER,
      version: 1,
      runId: this.runId,
      pid: this.pid,
      startedAt: this.startedAt,
      updatedAt: Date.now(),
      entries: this.entries,
    }
    atomicWriteJson(this.manifestPath, manifest)
  }

  /** 登记本次运行明确拥有的临时路径；拒绝登记 tmpdir 之外或非评测前缀路径。 */
  track(path: string, options: { kind?: string; containsCredentials?: boolean } = {}): void {
    if (this.finished) throw new Error(`资源登记已结束，不能再登记：${path}`)
    if (!isValidOwnedTempPath(path, { tmpRoot: this.tmpRoot })) {
      throw new Error(`拒绝登记非本次评测自有临时路径：${path}`)
    }
    const normalized = resolve(path)
    const existing = this.entries.find((entry) => resolve(entry.path) === normalized)
    if (existing) {
      if (options.containsCredentials === true && !existing.containsCredentials) {
        existing.containsCredentials = true
        if (this.initialized) this.persist()
      }
      return
    }
    this.ensureInit()
    this.entries.push({
      path: normalized,
      kind: options.kind ?? 'temp-dir',
      containsCredentials: options.containsCredentials === true,
      registeredAt: Date.now(),
    })
    this.persist()
  }

  /** 释放成功后撤销登记；登记文件随最后一条撤销而删除。 */
  untrack(path: string): void {
    const normalized = resolve(path)
    const before = this.entries.length
    this.entries = this.entries.filter((entry) => resolve(entry.path) !== normalized)
    if (this.entries.length === before) return
    if (this.entries.length === 0) {
      this.removeManifest()
      return
    }
    if (this.initialized) this.persist()
  }

  list(): OwnedResourceEntry[] {
    return [...this.entries]
  }

  private removeManifest(): void {
    try {
      rmSync(this.manifestPath, { force: true })
    } catch {
      // manifest 清理失败留给下次恢复时处理。
    }
  }

  /** 运行结束：若没有未释放条目则删除 manifest。 */
  finish(): void {
    this.finished = true
    if (this.entries.length === 0) this.removeManifest()
    activeRegistries.delete(this)
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

function parseManifest(raw: string): OwnershipManifest | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (record.owner !== OWNERSHIP_OWNER || record.version !== 1) return null
    if (typeof record.runId !== 'string' || typeof record.pid !== 'number' || !Array.isArray(record.entries)) return null
    const entries: OwnedResourceEntry[] = []
    for (const item of record.entries) {
      if (!item || typeof item !== 'object') continue
      const e = item as Record<string, unknown>
      if (typeof e.path !== 'string') continue
      entries.push({
        path: e.path,
        kind: typeof e.kind === 'string' ? e.kind : 'temp-dir',
        containsCredentials: e.containsCredentials === true,
        registeredAt: typeof e.registeredAt === 'number' ? e.registeredAt : 0,
      })
    }
    return {
      owner: OWNERSHIP_OWNER,
      version: 1,
      runId: record.runId,
      pid: record.pid,
      startedAt: typeof record.startedAt === 'number' ? record.startedAt : 0,
      updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
      entries,
    }
  } catch {
    return null
  }
}

/**
 * 恢复被异常终止（如 SIGKILL）遗留的、本次评测自有临时资源。
 * 只读取专属 ownership 目录内的 manifest，只删除 manifest 明确登记且校验通过的路径。
 */
export function recoverStaleResiduals(options: {
  rootDir?: string
  tmpRoot?: string
  isProcessAlive?: (pid: number) => boolean
  remove?: (path: string) => void
} = {}): RecoveryReport {
  const rootDir = resolve(options.rootDir ?? ownershipDir())
  const tmpRoot = resolve(options.tmpRoot ?? tmpdir())
  const alive = options.isProcessAlive ?? isProcessAlive
  const remove = options.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true }))
  const report: RecoveryReport = {
    ok: true,
    recovered: [],
    failures: [],
    manifestsProcessed: 0,
    manifestsRemoved: 0,
    skippedLive: 0,
  }
  if (!existsSync(rootDir)) return report
  let names: string[] = []
  try {
    names = readdirSync(rootDir).filter((name) => name.endsWith('.json'))
  } catch (error) {
    report.ok = false
    report.failures.push(`读取残留登记目录失败：${error instanceof Error ? error.message : String(error)}`)
    return report
  }
  for (const name of names.sort()) {
    const manifestPath = join(rootDir, name)
    let manifest: OwnershipManifest | null = null
    try {
      manifest = parseManifest(readFileSync(manifestPath, 'utf8'))
    } catch (error) {
      report.ok = false
      report.failures.push(`读取残留登记失败 ${name}：${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (!manifest) {
      report.ok = false
      report.failures.push(`残留登记格式无效，已跳过（未删除任何路径）：${name}`)
      continue
    }
    report.manifestsProcessed += 1
    if (alive(manifest.pid)) {
      report.skippedLive += 1
      continue
    }
    const remaining: OwnedResourceEntry[] = []
    for (const entry of manifest.entries) {
      if (!isValidOwnedTempPath(entry.path, { tmpRoot })) {
        report.failures.push(`登记路径不在本次评测自有临时范围，拒绝删除：${entry.path}`)
        remaining.push(entry)
        report.ok = false
        continue
      }
      try {
        if (existsSync(entry.path)) {
          const stat = lstatSync(entry.path)
          // 不跟随符号链接删除目标；rmSync 对符号链接本身移除。
          if (stat.isSymbolicLink()) remove(entry.path)
          else remove(entry.path)
          report.recovered.push(entry.path)
        }
      } catch (error) {
        report.ok = false
        report.failures.push(`恢复清理失败 ${entry.path}：${error instanceof Error ? error.message : String(error)}`)
        remaining.push(entry)
      }
    }
    if (remaining.length === 0) {
      try {
        rmSync(manifestPath, { force: true })
        report.manifestsRemoved += 1
      } catch (error) {
        report.ok = false
        report.failures.push(`删除残留登记失败 ${name}：${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      const next: OwnershipManifest = { ...manifest, entries: remaining, updatedAt: Date.now() }
      try {
        atomicWriteJson(manifestPath, next)
      } catch (error) {
        report.ok = false
        report.failures.push(`更新残留登记失败 ${name}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return report
}
