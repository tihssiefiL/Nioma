import {
  appendShellOutput,
  type ShellCommandEntry,
  type ShellCommandPush,
  type ShellHistory,
} from '@nioma/protocol'

/**
 * 执行记录在渲染层的纯逻辑：把推送合并进快照、把一条记录转成可复制的文本。
 *
 * 单独成文件是为了能在没有 DOM 的测试里直接断言：面板本身只负责画，「哪条记录
 * 变成什么状态」「复制出去是什么样子」都在这里定，两边不会漂移。
 */

/** 引用到会话时最多带多少行输出：引用是提醒，不是把整个日志塞进输入框。 */
export const QUOTE_MAX_LINES = 24
/** 引用到会话时的字符上限（与草稿上限保持同一量级）。 */
export const QUOTE_MAX_CHARS = 1_200

/** 推送到达后更新本地快照；语义与主进程的裁剪规则保持一致（dropped 由主进程给）。 */
export function applyShellPush(history: ShellHistory, push: ShellCommandPush): ShellHistory {
  if (push.kind === 'start') {
    const entries = [...history.entries, push.entry]
    const dropped = Math.min(push.dropped, entries.length)
    return {
      ...history,
      entries: dropped > 0 ? entries.slice(dropped) : entries,
      truncated: history.truncated || dropped > 0,
    }
  }

  if (push.kind === 'chunk') {
    return {
      ...history,
      entries: history.entries.map((entry) =>
        entry.id === push.id ? appendShellOutput(entry, push.chunk, undefined, push.lastOutputAt) : entry,
      ),
    }
  }

  // 结束事件带整条记录的最终快照：主进程可能已经按上限裁过输出，直接替换。
  return {
    ...history,
    entries: history.entries.map((entry) => (entry.id === push.entry.id ? push.entry : entry)),
  }
}

/** 状态文案：成功/失败是结论，超时与被中断要说出「为什么没有退出码」。 */
export function shellStatusLabel(entry: ShellCommandEntry): string {
  switch (entry.status) {
    case 'running':
      return '执行中'
    case 'ok':
      return '成功'
    case 'failed':
      return typeof entry.exitCode === 'number' ? `失败 · 退出码 ${entry.exitCode}` : '失败'
    case 'timeout':
      return '超时'
    case 'cancelled':
      return '已中断'
  }
}

/** 耗时：毫秒级给小数，超过一分钟用 1m02s，避免一长串毫秒数难读。 */
export function formatShellDuration(startedAt: number, endedAt?: number): string {
  if (endedAt === undefined) return ''
  const ms = Math.max(0, endedAt - startedAt)
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1_000)
  return `${minutes}m${String(seconds).padStart(2, '0')}s`
}

/** 面板卡片上的一行摘要：来源 + 状态 + 耗时。 */
export function shellRecordSummary(entry: ShellCommandEntry): string {
  const source = entry.source === 'shell' ? '持久 shell' : 'bash'
  const duration = formatShellDuration(entry.startedAt, entry.endedAt)
  return [source, shellStatusLabel(entry), duration].filter(Boolean).join(' · ')
}

/** 复制一条记录：命令 + 输出，保持终端里看到的顺序。 */
export function shellRecordText(entry: ShellCommandEntry): string {
  const head = `#${entry.seq} ${shellRecordSummary(entry)}`
  const command = `$ ${entry.command}`
  const output = entry.output.replace(/\s+$/, '')
  const note = entry.outputTruncated ? '\n[更早的输出已超出保留上限]' : ''
  return `${head}\n${command}${output ? `\n${output}` : ''}${note}`
}

/**
 * 引用到会话的文本：Markdown 引用块，直接粘进输入框也能被模型读懂。
 *
 * 输出只带尾部若干行 —— 用户引用一条记录通常是想说「这段报错怎么修」，
 * 前几百行构建日志对对话没有帮助，还会挤掉真正的问题描述。
 */
export function shellRecordQuote(entry: ShellCommandEntry): string {
  const head = `> 命令记录 #${entry.seq} · ${shellRecordSummary(entry)}`
  const command = `> $ ${entry.command}`

  const raw = entry.output.replace(/\s+$/, '')
  let body: string[] = []
  if (raw) {
    const lines = raw.split('\n')
    const clipped = lines.length > QUOTE_MAX_LINES ? lines.slice(-QUOTE_MAX_LINES) : lines
    let text = clipped.join('\n')
    if (text.length > QUOTE_MAX_CHARS) text = text.slice(text.length - QUOTE_MAX_CHARS)
    const omitted = lines.length > QUOTE_MAX_LINES || clipped.join('\n').length > text.length
    body = text.split('\n').map((line) => `> ${line}`)
    if (omitted) body.unshift('> …（只带出末尾一段输出）')
    if (entry.outputTruncated) body.unshift('> …（更早的输出已超出保留上限）')
  } else {
    body = ['>（没有输出）']
  }

  return [head, command, ...body].join('\n')
}

/** 复制全部记录：按序号顺序拼起来，中间空一行。 */
export function shellHistoryText(entries: readonly ShellCommandEntry[]): string {
  return entries.map(shellRecordText).join('\n\n')
}

/**
 * 输出里像错误的行：只认明确的错误标志，不按关键词猜。
 *
 * 面板给这些行加一层淡红底纹，用户扫一眼就能定位失败现场；把普通包含
 * "error" 单词的文案也染红会让整片输出变成红色噪声。
 */
const ERROR_LINE_PATTERNS: RegExp[] = [
  /^npm ERR!/,
  /^✗/,
  /\berror TS\d+/,
  /^E[A-Z]{2,}\d*:/,
  /^\s*(Error|ERROR|FATAL|FAILED)\b/,
  /\b(fatal error|command not found|no such file or directory)\b/i,
]

export function isShellErrorLine(line: string): boolean {
  return ERROR_LINE_PATTERNS.some((pattern) => pattern.test(line))
}
