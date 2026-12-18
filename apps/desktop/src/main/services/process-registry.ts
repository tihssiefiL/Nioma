import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'

/**
 * Process ownership ledger.
 *
 * Every bash invocation started by the agent is registered (pid + process
 * group + label) by a shell prelude. Cleanup and `kill` validation only ever
 * touch groups listed here, so Nioma can never reap processes it did not start
 * — the failure mode that made `pkill -f vite` catastrophic.
 */

export interface ProcessEntry {
  invocationId?: string
  pid: number
  pgid: number
  startedAt: number
  label: string
}

const MAX_LABEL = 160

export function processRegistryPath(dir: string, sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)
  return join(dir, `${safe}.tsv`)
}

/** Remove registry files older than maxAgeMs (best effort, startup only). */
export function cleanProcessRegistries(
  dir: string,
  maxAgeMs: number,
  now: number = Date.now(),
): number {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }

  let removed = 0
  for (const entry of entries) {
    if (!entry.endsWith('.tsv')) continue
    const path = join(dir, entry)
    try {
      const stat = statSync(path)
      if (!stat.isFile()) continue
      if (now - stat.mtimeMs < maxAgeMs) continue
      rmSync(path, { force: true })
      removed += 1
    } catch {
      // Best effort: a file we cannot stat/remove is left alone.
    }
  }
  return removed
}

export function resolvePgid(pid: number): number | null {
  if (!Number.isFinite(pid) || pid <= 0) return null
  const result = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: 1500,
  })
  if (result.status !== 0) return null
  const value = Number((result.stdout ?? '').trim())
  return Number.isFinite(value) && value > 0 ? value : null
}

function groupAlive(pgid: number): boolean {
  if (pgid <= 1) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    // EPERM means the group exists but belongs to someone else — not ours.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export class ProcessRegistry {
  private readonly filePath: string
  private readonly selfPgid: number | null

  constructor(filePath: string, options: { createDir?: boolean } = {}) {
    this.filePath = filePath
    this.selfPgid = resolvePgid(process.pid)
    if (options.createDir !== false) mkdirSync(dirname(filePath), { recursive: true })
  }

  get path(): string {
    return this.filePath
  }

  /** True when the group is Nioma's own process group — never kill ourselves. */
  private isSelf(pgid: number): boolean {
    return this.selfPgid !== null && pgid === this.selfPgid
  }

  /** Live entries, newest first. Dead groups are filtered out. */
  list(): ProcessEntry[] {
    if (!existsSync(this.filePath)) return []

    let raw = ''
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch {
      return []
    }

    const byPgid = new Map<number, ProcessEntry>()
    for (const line of raw.split('\n')) {
      const fields = line.split('\t')
      if (fields.length < 5 || fields[0] !== 'start') continue
      const pid = Number(fields[1])
      const pgid = Number(fields[2])
      const startedAt = Number(fields[3])
      if (!Number.isFinite(pid) || !Number.isFinite(pgid) || pid <= 0 || pgid <= 1) continue
      if (this.isSelf(pgid)) continue
      if (!groupAlive(pgid)) continue

      let label = ''
      try {
        label = Buffer.from(fields[4] ?? '', 'base64').toString('utf8').slice(0, MAX_LABEL)
      } catch {
        // Keep an empty label when the encoded payload is corrupt.
      }
      const existing = byPgid.get(pgid)
      if (!existing || existing.startedAt <= startedAt) {
        byPgid.set(pgid, { pid, pgid, startedAt, label, invocationId: fields[5] })
      }
    }

    return [...byPgid.values()].sort((a, b) => b.startedAt - a.startedAt)
  }

  // 主进程与 Agent 分属不同进程，沿用登记表传递本次执行的停止意图。
  markServiceStop(id: string, active: boolean): void {
    try {
      appendFileSync(this.path, `stop\t${id}\t${Number(active)}\n`)
    } catch {
      // 日志分类失败不能阻止服务停止。
    }
  }

  isServiceStopExit(id: string, code: number | null): boolean {
    if (code !== null && code !== 143 && code !== 137) return false
    try {
      const prefix = `stop\t${id}\t`
      return readFileSync(this.path, 'utf8').split('\n').reverse().find((line) => line.startsWith(prefix)) === prefix + '1'
    } catch {
      return false
    }
  }

  ownedPgids(): number[] {
    return this.list().map((entry) => entry.pgid)
  }

  isOwnedPgid(pgid: number): boolean {
    if (pgid <= 1 || this.isSelf(pgid)) return false
    return this.list().some((entry) => entry.pgid === pgid)
  }

  isOwnedPid(pid: number): boolean {
    const pgid = resolvePgid(pid)
    return pgid !== null && this.isOwnedPgid(pgid)
  }

  /** Signal a group only when it belongs to this ledger. */
  killOwnedGroup(pgid: number, signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (!this.isOwnedPgid(pgid)) return false
    try {
      process.kill(-pgid, signal)
      return true
    } catch {
      return false
    }
  }

  /**
   * App-exit cleanup: TERM every live owned group, then KILL survivors after
   * a short grace period. Never touches any group not in the ledger.
   */
  async shutdownAll(graceMs = 250): Promise<void> {
    const groups = this.ownedPgids()
    if (groups.length === 0) return

    for (const pgid of groups) {
      try {
        process.kill(-pgid, 'SIGTERM')
      } catch {
        // Group may have exited between list() and kill().
      }
    }

    await new Promise((resolveDelay) => setTimeout(resolveDelay, graceMs))

    for (const pgid of groups) {
      if (!groupAlive(pgid)) continue
      try {
        process.kill(-pgid, 'SIGKILL')
      } catch {
        // Best effort.
      }
    }
  }
}

/**
 * Shell prelude: record this shell's pid + process group before running the
 * user command. Append-only TSV keeps concurrent shells from clobbering each
 * other. The label is base64 so arbitrary command text cannot break parsing.
 *
 * Must run in the OUTER (unsandboxed) shell: the macOS seatbelt sandbox denies
 * /bin/ps, so an inner prelude cannot resolve its pgid. The outer shell is the
 * detached process-group leader and every sandboxed descendant shares its
 * group, so one entry covers the whole invocation tree.
 */
export function processRegistrationPrelude(
  registryPath: string,
  label: string,
  invocationId = '',
): string {
  const encoded = Buffer.from(label.slice(0, MAX_LABEL), 'utf8').toString('base64')
  return [
    `__nioma_registry=${shellQuote(registryPath)}`,
    '__nioma_pgid=$(ps -o pgid= -p $$ 2>/dev/null | tr -d " ")',
    `if [ -n "$__nioma_pgid" ]; then printf 'start\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$$" "$__nioma_pgid" "$(date +%s)" '${encoded}' ${shellQuote(invocationId)} >> "$__nioma_registry"; fi`,
  ].join('\n')
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}