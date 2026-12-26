/**
 * 会话执行记录（原名「Shell 面板」）。
 *
 * shell 本身跑在 Agent 的 utilityProcess 里，主进程看不到它的 stdout。这里定义的
 * 通道把已经发生的执行摊给用户看：每条命令一条记录，带序号、命令、输出、退出码与
 * 耗时。它不回写输入、不改变命令语义，也不参与授权判断 —— 所以它不是终端，只是
 * 终端旁边的执行记录本。
 *
 * 记录按命令切分而不是一条连续的字符流：连续几十条命令的输出连成一片时，
 * 既看不出哪段属于哪条命令，也没法单独复制或引用其中一条。
 */

export const SHELL_IPC = {
  /** 取某会话的执行记录，用于打开面板时补历史。 */
  HISTORY: 'shell:history',
} as const

export type ShellIpcChannel = (typeof SHELL_IPC)[keyof typeof SHELL_IPC]

export const SHELL_PUSH = {
  /** 主进程 → 渲染层：某条记录开始 / 追加输出 / 结束。 */
  COMMAND: 'shell:command',
} as const

/** 单条命令保留的输出字符上限：够看清失败现场，又不至于把一条记录撑爆。 */
export const SHELL_COMMAND_OUTPUT_LIMIT = 20_000
/** 每会话保留的命令条数上限：超出丢最旧的，序号继续递增，不假装从头开始。 */
export const SHELL_COMMAND_LIMIT = 100
/** 每会话记录允许占用的总字符数：防止几十条长输出把磁盘和内存拖穿。 */
export const SHELL_HISTORY_CHAR_LIMIT = 400_000

/** 命令从哪条链路发起：一次性 bash 工具，还是跨轮保留状态的持久 shell。 */
export type ShellCommandSource = 'bash' | 'shell'

export type ShellCommandStatus = 'running' | 'ok' | 'failed' | 'timeout' | 'cancelled'

/** 结束态：`running` 只存在于执行过程中，不会写进结束事件。 */
export type ShellCommandEndStatus = Exclude<ShellCommandStatus, 'running'>

export interface ShellCommandEntry {
  /** 运行时生成的标识：同一条命令的开始、输出与结束靠它归位。 */
  id: string
  /** 该会话内的执行序号，从 1 开始；删掉旧记录也不重排。 */
  seq: number
  command: string
  source: ShellCommandSource
  status: ShellCommandStatus
  startedAt: number
  endedAt?: number
  lastOutputAt?: number
  /** shell 报告的退出码；被信号杀掉或拿不到时为 null。 */
  exitCode?: number | null
  /** 命令结束后的工作目录（能拿到时才有）。 */
  cwd?: string
  output: string
  /** 输出超出上限，前面已丢弃。 */
  outputTruncated: boolean
}

export interface ShellHistory {
  sessionId: string
  /** 按执行顺序排列的记录，最旧在前。 */
  entries: ShellCommandEntry[]
  /** 有更早的记录因上限被丢弃。 */
  truncated: boolean
  /** 下一条记录要用的序号；单独存是因为记录全被丢弃后无法从 entries 推出。 */
  nextSeq: number
}

/** 一条命令的开始 / 变化 / 结束，逐条推给渲染层。 */
export type ShellCommandPush =
  | {
      sessionId: string
      kind: 'start'
      entry: ShellCommandEntry
      /** 因上限被丢弃的最旧记录条数；渲染层据此同步裁剪。 */
      dropped: number
    }
  | {
      sessionId: string
      kind: 'chunk'
      id: string
      chunk: string
      lastOutputAt?: number
      outputTruncated: boolean
    }
  | { sessionId: string; kind: 'end'; entry: ShellCommandEntry }

export function emptyShellHistory(sessionId: string): ShellHistory {
  return { sessionId, entries: [], truncated: false, nextSeq: 1 }
}

export interface ShellCommandStartInput {
  id: string
  command: string
  source: ShellCommandSource
  startedAt: number
  cwd?: string
}

/**
 * 开一条新记录。
 *
 * 返回新历史与刚建好的记录；`dropped` 是被上限挤掉的最旧记录条数，调用方据此
 * 让渲染层做同样的裁剪，而不是在两边各写一份规则。
 */
export function beginShellCommand(
  history: ShellHistory,
  input: ShellCommandStartInput,
  limits: { commands?: number; chars?: number } = {},
): { history: ShellHistory; entry: ShellCommandEntry; dropped: number } {
  const commandLimit = limits.commands ?? SHELL_COMMAND_LIMIT
  const charLimit = limits.chars ?? SHELL_HISTORY_CHAR_LIMIT

  const entry: ShellCommandEntry = {
    id: input.id,
    seq: history.nextSeq,
    command: input.command,
    source: input.source,
    status: 'running',
    startedAt: input.startedAt,
    output: '',
    outputTruncated: false,
    ...(input.cwd ? { cwd: input.cwd } : {}),
  }

  let entries = [...history.entries, entry]
  let dropped = 0
  while (entries.length > commandLimit) {
    entries = entries.slice(1)
    dropped += 1
  }
  // 总字符预算：先按条数裁，再按体积裁，直到只剩当前这条。
  while (entries.length > 1 && totalChars(entries) > charLimit) {
    entries = entries.slice(1)
    dropped += 1
  }

  return {
    history: {
      sessionId: history.sessionId,
      entries,
      truncated: history.truncated || dropped > 0,
      nextSeq: history.nextSeq + 1,
    },
    entry,
    dropped,
  }
}

/** 往一条记录追加输出；超出单条上限时留尾部并标记已丢弃过前面。 */
export function appendShellOutput(
  entry: ShellCommandEntry,
  chunk: string,
  limit = SHELL_COMMAND_OUTPUT_LIMIT,
  lastOutputAt = Date.now(),
): ShellCommandEntry {
  if (!chunk) return entry
  const combined = entry.output + chunk
  if (combined.length <= limit) return { ...entry, lastOutputAt, output: combined }
  return {
    ...entry,
    lastOutputAt,
    output: combined.slice(combined.length - limit),
    outputTruncated: true,
  }
}

export interface ShellCommandEndInput {
  status: ShellCommandEndStatus
  exitCode: number | null
  endedAt: number
  cwd?: string
}

/** 结算一条记录；找不到 id（例如被上限丢掉）时返回 null，由调用方忽略。 */
export function endShellCommand(
  history: ShellHistory,
  id: string,
  input: ShellCommandEndInput,
): { history: ShellHistory; entry: ShellCommandEntry } | null {
  const index = history.entries.findIndex((entry) => entry.id === id)
  const previous = index >= 0 ? history.entries[index] : undefined
  if (!previous) return null

  const entry: ShellCommandEntry = {
    ...previous,
    status: input.status,
    exitCode: input.exitCode,
    endedAt: input.endedAt,
    ...(input.cwd ? { cwd: input.cwd } : {}),
  }
  const entries = history.entries.map((item, at) => (at === index ? entry : item))
  return { history: { ...history, entries }, entry }
}

/** 记录总数（序号单调递增，但被丢弃后条目会少于最大序号）。 */
export function totalChars(entries: readonly ShellCommandEntry[]): number {
  let total = 0
  for (const entry of entries) total += entry.output.length + entry.command.length
  return total
}
