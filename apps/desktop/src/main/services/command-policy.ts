import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, parse, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import type { RiskRuleInfo } from '@nioma/protocol'

/**
 * Deterministic shell-command risk classifier.
 *
 * Prompt instructions are probabilistic; this module is the deterministic
 * boundary that decides whether a command is allowed, needs explicit user
 * approval, or is refused outright. It parses the command into program
 * invocations (including `sh -c`, `eval`, `xargs` and `find -exec` nesting)
 * instead of matching raw substrings, so a filename that merely contains
 * "rm" does not trip the rules.
 */

export type RiskVerdict = 'allow' | 'ask' | 'deny'

export interface ProcessInfo {
  pid: number
  ppid: number
  pgid: number
  command: string
}

export interface RiskHit {
  rule: RiskRuleInfo
  verdict: Exclude<RiskVerdict, 'allow'>
  /** Raw shell segment that triggered the rule. */
  segment: string
  /** Target PIDs for `kill` (negative values are process groups). */
  targets?: number[]
  /** Pattern argument for pkill / killall. */
  pattern?: string
  /** Targets as written for filesystem rules (rm). */
  paths?: string[]
}

export interface CommandAssessment {
  verdict: RiskVerdict
  hits: RiskHit[]
  /** Highest-severity hit, used by the approval dialog and audit log. */
  primary?: RiskHit
  /** Normalized command text (whitespace collapsed). */
  normalized: string
  /** Opaque session-allowlist key: command + cwd. */
  signature: string
}

export interface AssessOptions {
  cwd: string
  workspaceRoots?: string[]
  /** Process groups started by this session's own bash calls. */
  ownedPgids?: number[]
  /** Test seams. */
  listProcesses?: () => ProcessInfo[]
  resolvePgid?: (pid: number) => number | null
}

interface Segment {
  raw: string
  argv: string[]
}

interface Invocation {
  name: string
  args: string[]
  segment: string
}

const RULES = {
  sudo: {
    id: 'sudo',
    title: '管理员权限命令',
    reason: 'sudo/doas 会以管理员权限执行，智能体禁止发起。',
  },
  disk: {
    id: 'disk',
    title: '磁盘操作',
    reason: 'mkfs/diskutil/dd 会破坏磁盘数据。',
  },
  power: {
    id: 'power',
    title: '系统电源命令',
    reason: 'shutdown/reboot/halt 会关闭或重启系统。',
  },
  forkBomb: {
    id: 'fork-bomb',
    title: 'Fork 炸弹',
    reason: '该模式会耗尽系统进程资源。',
  },
  rmCritical: {
    id: 'rm-critical',
    title: '删除系统关键目录',
    reason: '递归删除根目录、用户主目录或系统目录，属于不可逆破坏。',
  },
  chmodCritical: {
    id: 'chmod-critical',
    title: '修改系统目录权限',
    reason: '递归修改根目录权限会破坏系统安全与可用性。',
  },
  killByName: {
    id: 'kill-by-name',
    title: '按名称杀进程',
    reason: 'pkill/killall 按名字模糊匹配，会误杀用户自己启动的进程（包括其他项目的 dev server）。',
  },
  killForeign: {
    id: 'kill-foreign',
    title: '终止非本会话进程',
    reason: '目标进程不是本次会话启动的，可能是用户自己的程序。',
  },
  rmRecursive: {
    id: 'rm-recursive',
    title: '递归删除',
    reason: '递归/强制删除会不可逆地移除目录内容。',
  },
  gitDestructive: {
    id: 'git-destructive',
    title: '破坏性 Git 操作',
    reason: '该操作会丢弃未提交的修改或改写远端历史。',
  },
  remoteExec: {
    id: 'remote-exec',
    title: '远程脚本执行',
    reason: '从网络下载脚本并直接交给 shell 执行，内容不可审计。',
  },
  chmodRecursive: {
    id: 'chmod-recursive',
    title: '递归修改权限',
    reason: '递归修改属主/权限会影响整棵目录树。',
  },
  publish: {
    id: 'publish',
    title: '发布软件包',
    reason: '发布会把内容推送到公共仓库，产生外部副作用。',
  },
  serviceControl: {
    id: 'service-control',
    title: '系统服务控制',
    reason: '停止/禁用系统服务会影响本机其他程序。',
  },
  findDelete: {
    id: 'find-delete',
    title: '按条件批量删除',
    reason: 'find -delete / -exec rm 会批量删除匹配的文件。',
  },
} satisfies Record<string, RiskRuleInfo>

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/
const WRAPPERS = new Set([
  'command',
  'builtin',
  'exec',
  'nohup',
  'time',
  'caffeinate',
  'stdbuf',
])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh'])
const PACKAGE_MANAGERS = new Set(['npm', 'yarn', 'pnpm', 'bun'])

const CRITICAL_ROOTS = [
  '/',
  '/System',
  '/Library',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/private/etc',
  '/var',
  '/Applications',
  '/Users',
]

const FORK_BOMB = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/
const REMOTE_EXEC =
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:ba|z|da)?sh\s+-c\s+["'][^"']*\$\((?:curl|wget)/

export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ')
}

/** Allowlist key: exact normalized command + working directory. */
export function commandSignature(command: string, cwd: string): string {
  return JSON.stringify([resolve(cwd), normalizeCommand(command)])
}

function splitSegments(command: string): Segment[] {
  const segments: Segment[] = []
  let chunk = ''
  let quote: '"' | "'" | null = null
  let escaped = false

  const push = (): void => {
    const raw = chunk.trim()
    chunk = ''
    if (!raw) return
    const argv = splitArgv(raw)
    if (argv.length > 0) segments.push({ raw, argv })
  }

  for (const ch of command) {
    if (escaped) {
      chunk += ch
      escaped = false
      continue
    }
    if (quote === "'") {
      chunk += ch
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      chunk += ch
      if (ch === '\\') escaped = true
      else if (ch === '"') quote = null
      continue
    }
    if (ch === '\\') {
      chunk += ch
      escaped = true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      chunk += ch
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      push()
      continue
    }
    chunk += ch
  }
  push()
  return segments
}

function splitArgv(raw: string): string[] {
  const argv: string[] = []
  let token = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  let has = false

  for (const ch of raw) {
    if (escaped) {
      token += ch
      has = true
      escaped = false
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      else token += ch
      has = true
      continue
    }
    if (quote === '"') {
      if (ch === '\\') escaped = true
      else if (ch === '"') quote = null
      else token += ch
      has = true
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      has = true
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      if (has) {
        argv.push(token)
        token = ''
        has = false
      }
      continue
    }
    token += ch
    has = true
  }
  if (has) argv.push(token)
  return argv
}

/** Index of the first real program token, skipping env assignments/wrappers. */
function firstProgramIndex(argv: string[]): number {
  let i = 0
  while (i < argv.length) {
    const token = argv[i] as string
    if (ENV_ASSIGN.test(token)) {
      i += 1
      continue
    }
    const name = basename(token)
    if (WRAPPERS.has(name)) {
      i += 1
      while (i < argv.length && (argv[i] as string).startsWith('-')) i += 1
      continue
    }
    if (name === 'env' || name === 'nice') {
      i += 1
      while (
        i < argv.length &&
        ((argv[i] as string).startsWith('-') || ENV_ASSIGN.test(argv[i] as string))
      ) {
        i += 1
      }
      continue
    }
    return i
  }
  return -1
}

function parseInvocations(argv: string[], segment: string, depth = 0): Invocation[] {
  if (depth > 4) return []
  const start = firstProgramIndex(argv)
  if (start === -1) return []

  const name = basename(argv[start] as string)
  const args = argv.slice(start + 1)
  const invocations: Invocation[] = [{ name, args, segment }]

  if (SHELLS.has(name)) {
    const cIndex = args.findIndex((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg))
    const script = cIndex >= 0 ? args[cIndex + 1] : undefined
    if (script) {
      for (const inner of splitSegments(script)) {
        invocations.push(...parseInvocations(inner.argv, inner.raw, depth + 1))
      }
    }
    return invocations
  }

  if (name === 'eval') {
    for (const inner of splitSegments(args.join(' '))) {
      invocations.push(...parseInvocations(inner.argv, inner.raw, depth + 1))
    }
    return invocations
  }

  if (name === 'xargs') {
    let i = 0
    const valueFlags = new Set(['-I', '-n', '-P', '-L', '-s', '-d', '-E', '-a'])
    while (i < args.length) {
      const token = args[i] as string
      if (token === '--') {
        i += 1
        break
      }
      if (!token.startsWith('-')) break
      const flag = token.slice(0, 2)
      i += valueFlags.has(flag) && token.length === 2 ? 2 : 1
    }
    if (i < args.length) {
      invocations.push(...parseInvocations(args.slice(i), segment, depth + 1))
    }
    return invocations
  }

  if (name === 'find') {
    const execIndex = args.findIndex((arg) => arg === '-exec' || arg === '-execdir')
    if (execIndex >= 0) {
      invocations.push(...parseInvocations(args.slice(execIndex + 1), segment, depth + 1))
    }
    return invocations
  }

  return invocations
}

function lastNonFlag(args: string[]): string | undefined {
  let value: string | undefined
  for (const arg of args) {
    if (!arg.startsWith('-')) value = arg
  }
  return value
}

function parseRm(args: string[]): {
  recursive: boolean
  force: boolean
  targets: string[]
} {
  let recursive = false
  let force = false
  const targets: string[] = []
  let afterDoubleDash = false

  for (const arg of args) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
      const flags = arg.replace(/^--?/, '')
      if (arg === '--recursive' || /[rR]/.test(flags)) recursive = true
      if (arg === '--force' || (/[fF]/.test(flags) && !arg.startsWith('--'))) force = true
      continue
    }
    targets.push(arg)
  }
  return { recursive, force, targets }
}

function expandHome(target: string): string {
  if (target === '~' || target === '$HOME' || target === '${HOME}') return homedir()
  if (target.startsWith('~/')) return resolve(homedir(), target.slice(2))
  return target
}

function isDynamic(target: string): boolean {
  return /[*?[\]$`]/.test(target)
}

function criticalTarget(target: string, cwd: string): boolean {
  const expanded = expandHome(target)
  if (isDynamic(expanded)) {
    if (expanded === '/*' || expanded.startsWith('/System') || expanded.startsWith('/Users/*')) {
      return true
    }
    return false
  }
  const absolute = resolve(cwd, expanded)
  if (CRITICAL_ROOTS.includes(absolute)) return true
  // 任何文件系统根都是毁灭性的删除目标，包括 Windows 的 `C:\`：POSIX 根
  // 已被 CRITICAL_ROOTS 覆盖，这里补上「没有父目录」这一平台无关的判定。
  if (parse(absolute).root === absolute) return true
  if (absolute === homedir()) return true
  return false
}

function parseKillTargets(args: string[]): number[] {
  const targets: number[] = []
  let afterDoubleDash = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      // `kill -s TERM pid` consumes the signal name.
      if (arg === '-s' || arg === '-n' || arg === '--signal') i += 1
      continue
    }
    const value = Number(arg)
    if (Number.isFinite(value)) targets.push(value)
  }
  return targets
}

function gitSubcommand(args: string[]): { sub: string; rest: string[] } | null {
  const valueFlags = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace'])
  let i = 0
  while (i < args.length) {
    const token = args[i] as string
    if (token === '--') {
      i += 1
      break
    }
    if (token.startsWith('-')) {
      i += valueFlags.has(token) ? 2 : 1
      continue
    }
    return { sub: token, rest: args.slice(i + 1) }
  }
  return i < args.length ? { sub: args[i] as string, rest: args.slice(i + 1) } : null
}

function evaluateInvocation(
  invocation: Invocation,
  options: AssessOptions,
  ownedPgids: Set<number>,
  resolvePgid: (pid: number) => number | null,
): RiskHit[] {
  const { name, args, segment } = invocation
  const hits: RiskHit[] = []
  const push = (
    rule: RiskRuleInfo,
    verdict: Exclude<RiskVerdict, 'allow'>,
    extra: Partial<RiskHit> = {},
  ): void => {
    hits.push({ rule, verdict, segment, ...extra })
  }

  if (name === 'sudo' || name === 'doas') {
    push(RULES.sudo, 'deny')
    return hits
  }

  if (/^mkfs(\.|$)/.test(name)) {
    push(RULES.disk, 'deny')
    return hits
  }

  if (name === 'dd' && args.some((arg) => arg.startsWith('if='))) {
    push(RULES.disk, 'deny')
    return hits
  }

  if (name === 'diskutil') {
    const sub = args.find((arg) => !arg.startsWith('-')) ?? ''
    if (/^(erase|partition|reformat|zeroDisk|secureErase)/i.test(sub)) {
      push(RULES.disk, 'deny')
    }
    return hits
  }

  if (['shutdown', 'reboot', 'halt', 'poweroff'].includes(name)) {
    push(RULES.power, 'deny')
    return hits
  }

  if (name === 'rm') {
    const { recursive, force, targets } = parseRm(args)
    if (recursive) {
      const critical = targets.filter((target) => criticalTarget(target, options.cwd))
      if (critical.length > 0) {
        push(RULES.rmCritical, 'deny', { paths: critical })
      } else {
        push(RULES.rmRecursive, 'ask', { paths: targets })
      }
    } else if (force && targets.some((target) => criticalTarget(target, options.cwd))) {
      push(RULES.rmCritical, 'deny', { paths: targets })
    }
    return hits
  }

  if ((name === 'chmod' || name === 'chown') && args.some((arg) => arg === '-R' || arg === '--recursive' || /^-[a-zA-Z]*R[a-zA-Z]*$/.test(arg))) {
    const targets = args.filter((arg) => !arg.startsWith('-'))
    const critical = targets.filter((target) => criticalTarget(target, options.cwd))
    if (name === 'chmod' && critical.length > 0 && args.some((arg) => arg.includes('777'))) {
      push(RULES.chmodCritical, 'deny', { paths: critical })
    } else {
      push(RULES.chmodRecursive, 'ask', { paths: targets })
    }
    return hits
  }

  if (name === 'pkill' || name === 'killall') {
    push(RULES.killByName, 'ask', { pattern: lastNonFlag(args) })
    return hits
  }

  if (name === 'kill') {
    const targets = parseKillTargets(args)
    const foreign = targets.filter((target) => {
      if (target <= 0) {
        return !ownedPgids.has(-target)
      }
      const pgid = resolvePgid(target)
      return pgid === null || !ownedPgids.has(pgid)
    })
    if (foreign.length > 0) {
      push(RULES.killForeign, 'ask', { targets: foreign })
    }
    return hits
  }

  if (name === 'git') {
    const parsed = gitSubcommand(args)
    if (parsed) {
      const { sub, rest } = parsed
      let destructive = false
      if (sub === 'reset' && rest.includes('--hard')) destructive = true
      if (sub === 'clean' && rest.some((arg) => /^-[a-zA-Z]*f/.test(arg))) destructive = true
      if (sub === 'checkout' && (rest.includes('.') || rest[0] === '.')) destructive = true
      if (sub === 'restore' && rest.includes('.')) destructive = true
      if (sub === 'push' && rest.some((arg) => arg === '--force' || arg === '-f')) destructive = true
      if (sub === 'branch' && rest.some((arg) => arg === '-D' || arg === '--delete')) {
        destructive = false // deleting a local branch is recoverable via reflog; don't nag
      }
      if (sub === 'stash') {
        const action = rest.find((arg) => !arg.startsWith('-'))
        if (action === 'drop' || action === 'clear') destructive = true
      }
      if (destructive) push(RULES.gitDestructive, 'ask')
    }
    return hits
  }

  if (PACKAGE_MANAGERS.has(name)) {
    const sub = args.find((arg) => !arg.startsWith('-'))
    if (sub === 'publish') push(RULES.publish, 'ask')
    return hits
  }

  if (name === 'launchctl' || name === 'systemctl') {
    const sub = args.find((arg) => !arg.startsWith('-'))
    if (sub && ['stop', 'disable', 'mask', 'unload', 'bootout', 'kill'].includes(sub)) {
      push(RULES.serviceControl, 'ask')
    }
    return hits
  }

  if (name === 'find') {
    if (args.includes('-delete')) {
      push(RULES.findDelete, 'ask')
    } else {
      const execIndex = args.findIndex((arg) => arg === '-exec' || arg === '-execdir')
      if (execIndex >= 0) {
        const program = args[execIndex + 1]
        if (program && ['rm', 'sh', 'bash', 'zsh'].includes(basename(program))) {
          push(RULES.findDelete, 'ask')
        }
      }
    }
    return hits
  }

  return hits
}

function defaultListProcesses(): ProcessInfo[] {
  const result = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,command='], {
    encoding: 'utf8',
    timeout: 2000,
  })
  if (result.status !== 0 || !result.stdout) return []

  const processes: ProcessInfo[] = []
  for (const line of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!match) continue
    processes.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      command: match[4] ?? '',
    })
  }
  return processes
}

function defaultResolvePgid(pid: number): number | null {
  const result = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: 2000,
  })
  if (result.status !== 0) return null
  const value = Number((result.stdout ?? '').trim())
  return Number.isFinite(value) && value > 0 ? value : null
}

export function assessCommand(command: string, options: AssessOptions): CommandAssessment {
  const resolvePgid = options.resolvePgid ?? defaultResolvePgid
  const ownedPgids = new Set(options.ownedPgids ?? [])

  const hits: RiskHit[] = []
  for (const segment of splitSegments(command)) {
    for (const invocation of parseInvocations(segment.argv, segment.raw)) {
      hits.push(...evaluateInvocation(invocation, options, ownedPgids, resolvePgid))
    }
  }

  if (FORK_BOMB.test(command)) {
    hits.push({ rule: RULES.forkBomb, verdict: 'deny', segment: command })
  }
  if (REMOTE_EXEC.test(command)) {
    hits.push({ rule: RULES.remoteExec, verdict: 'ask', segment: command })
  }

  const denyHit = hits.find((hit) => hit.verdict === 'deny')
  const askHit = hits.find((hit) => hit.verdict === 'ask')
  const verdict: RiskVerdict = denyHit ? 'deny' : askHit ? 'ask' : 'allow'

  return {
    verdict,
    hits,
    primary: denyHit ?? askHit,
    normalized: normalizeCommand(command),
    signature: commandSignature(command, options.cwd),
  }
}

function describeProcess(process: ProcessInfo, owned: Set<number>): string {
  const tag = owned.has(process.pgid) ? '（本会话启动）' : ''
  return `PID ${process.pid} · PGID ${process.pgid}${tag} · ${process.command.slice(0, 160)}`
}

function isInsideRoots(path: string, roots: string[]): boolean {
  return roots.some((root) => {
    const absoluteRoot = resolve(root)
    const rel = relative(absoluteRoot, path)
    // 目录分隔符随平台变化，用 relative 而不是字符串前缀比较。
    return rel === '' || (rel.split(sep)[0] !== '..' && !isAbsolute(rel))
  })
}

function matchPattern(pattern: string, processes: ProcessInfo[]): ProcessInfo[] {
  let regex: RegExp | null = null
  try {
    regex = new RegExp(pattern)
  } catch {
    regex = null
  }
  return processes.filter((process) =>
    regex ? regex.test(process.command) : process.command.includes(pattern),
  )
}

/**
 * Build the "what would this affect" preview shown in the approval dialog.
 * Read-only probes only: `ps`, `stat`, directory listing.
 */
export function buildImpactPreview(
  assessment: CommandAssessment,
  options: AssessOptions,
): string[] {
  const listProcesses = options.listProcesses ?? defaultListProcesses
  const owned = new Set(options.ownedPgids ?? [])
  const roots = options.workspaceRoots ?? []
  const lines: string[] = []
  const seen = new Set<string>()

  const add = (line: string): void => {
    if (seen.has(line)) return
    seen.add(line)
    lines.push(line)
  }

  for (const hit of assessment.hits) {
    switch (hit.rule.id) {
      case 'kill-by-name': {
        const pattern = hit.pattern ?? ''
        const matches = pattern ? matchPattern(pattern, listProcesses()) : []
        if (matches.length === 0) {
          add(`未找到匹配「${pattern}」的进程；命令仍可能匹配到执行它的 shell 自身。`)
        } else {
          add(`将终止 ${matches.length} 个匹配「${pattern}」的进程：`)
          for (const process of matches.slice(0, 15)) {
            add(`  ${describeProcess(process, owned)}`)
          }
          if (matches.length > 15) add(`  … 另有 ${matches.length - 15} 个`)
        }
        break
      }
      case 'kill-foreign': {
        const processes = listProcesses()
        for (const target of hit.targets ?? []) {
          const process = processes.find((item) => item.pid === Math.abs(target))
          if (process) {
            add(`将终止 PID ${target}：${describeProcess(process, owned)}`)
          } else {
            add(`目标 PID ${target} 不存在或无法读取。`)
          }
        }
        break
      }
      case 'rm-recursive':
      case 'rm-critical': {
        for (const path of hit.paths ?? []) {
          const expanded = expandHome(path)
          const dynamic = isDynamic(expanded)
          const absolute = dynamic ? expanded : resolve(options.cwd, expanded)
          if (dynamic) {
            add(`${absolute}（含通配符，实际范围以 shell 展开为准）`)
            continue
          }
          if (!existsSync(absolute)) {
            add(`${absolute}（不存在）`)
            continue
          }
          let kind = ''
          try {
            const stat = statSync(absolute)
            if (stat.isDirectory()) {
              let count = 0
              try {
                count = readdirSync(absolute).length
              } catch {
                count = -1
              }
              kind = count >= 0 ? `目录，${count} 个项目` : '目录'
            } else {
              kind = `${stat.size} 字节`
            }
          } catch {
            kind = '无法读取'
          }
          const scope = roots.length === 0 ? '' : isInsideRoots(absolute, roots) ? '（工作区内）' : '（工作区外）'
          add(`${absolute} · ${kind}${scope}`)
        }
        break
      }
      case 'git-destructive': {
        add('会丢弃工作区未提交的修改或改写远端历史，且难以恢复。')
        break
      }
      case 'remote-exec': {
        add('将从网络下载脚本并直接执行，脚本内容未经审计。')
        break
      }
      case 'chmod-recursive':
      case 'chmod-critical': {
        for (const path of hit.paths ?? []) {
          add(`${resolve(options.cwd, expandHome(path))} 及其所有子项`)
        }
        break
      }
      case 'publish': {
        add('会向公共软件仓库发布内容，产生外部可见的副作用。')
        break
      }
      case 'service-control': {
        add('会影响本机系统服务的运行状态。')
        break
      }
      case 'find-delete': {
        add('会按条件批量删除匹配到的文件，难以逐项确认。')
        break
      }
      default: {
        add(hit.rule.reason)
      }
    }
  }

  return lines
}