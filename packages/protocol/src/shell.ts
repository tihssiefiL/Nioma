/**
 * 会话持久 shell 的只读镜像。
 *
 * shell 本身跑在 Agent 的 utilityProcess 里，主进程看不到它的 stdout。这里定义的
 * 通道只做一件事：把已经发生的输出摊给用户看。它不回写输入、不改变命令语义，
 * 也不参与授权判断 —— 所以它不是终端，只是终端旁边的观察窗。
 */

export const SHELL_IPC = {
  /** 取某会话当前累计的输出，用于打开面板时补历史。 */
  TRANSCRIPT: 'shell:transcript',
} as const

export type ShellIpcChannel = (typeof SHELL_IPC)[keyof typeof SHELL_IPC]

export const SHELL_PUSH = {
  /** 主进程 → 渲染层：会话 shell 产生了新的输出片段。 */
  OUTPUT: 'shell:output',
} as const

/**
 * 每会话保留的展示字符上限。
 *
 * 面板是给人看的，不是审计日志：留得住最近的构建/测试输出就够了，超出就丢最旧的
 * 并在快照里如实标明「前面还有过内容」，而不是假装从头开始。
 */
export const SHELL_TRANSCRIPT_LIMIT = 120_000

export interface ShellOutputPush {
  sessionId: string
  /** 增量片段，可能是多行；不保证按命令边界对齐。 */
  chunk: string
}

export interface ShellTranscript {
  sessionId: string
  /** 仍保留的输出；可能只是尾部。 */
  output: string
  /** 是否因上限丢弃过更早的输出。 */
  truncated: boolean
}

/** 追加一段输出，返回更新后的记录（有界，丢最旧）。 */
export function appendShellTranscript(
  current: ShellTranscript,
  chunk: string,
  limit = SHELL_TRANSCRIPT_LIMIT,
): ShellTranscript {
  const combined = current.output + chunk
  if (combined.length <= limit) {
    return { sessionId: current.sessionId, output: combined, truncated: current.truncated }
  }
  return {
    sessionId: current.sessionId,
    output: combined.slice(combined.length - limit),
    truncated: true,
  }
}

/** 空快照：会话还没跑过 shell，或记录已被回收。 */
export function emptyShellTranscript(sessionId: string): ShellTranscript {
  return { sessionId, output: '', truncated: false }
}
