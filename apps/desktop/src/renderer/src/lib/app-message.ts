import { stripIpcWrapper } from './ipc-error'

export type MessageTone = 'info' | 'success' | 'warn' | 'error'

/** A `CODE: 说明（细节）` protocol string split into its displayable parts. */
export interface ParsedMessage {
  /** The human sentence, e.g. 对话还太短，没有可压缩的历史. */
  text: string
  /** Stable protocol code, kept as a muted badge instead of leading the text. */
  code?: string
  /** Optional trailing detail the handler appended in full-width parens. */
  detail?: string
}

/** Codes are UPPER_SNAKE; a colon plus a space separates them from the text. */
const CODE_PREFIX = /^([A-Z][A-Z0-9_]*):\s+/
/** `describeError(code, detail)` appends `（detail）` — always full-width. */
const TRAILING_DETAIL = /（([^（）]*)）$/

/**
 * Codes that mean "nothing went wrong, the app just declined":
 * a red error toast would overstate them.
 */
const CODE_TONES: Record<string, MessageTone> = {
  COMPACT_NOTHING: 'info',
  COMPACT_IN_PROGRESS: 'info',
  RUN_IN_PROGRESS: 'warn',
}

export function parseAppMessage(raw: string): ParsedMessage {
  const message = stripIpcWrapper(String(raw))
  const codeMatch = message.match(CODE_PREFIX)
  const code = codeMatch?.[1]

  let rest = codeMatch ? message.slice(codeMatch[0].length) : message
  let detail: string | undefined
  const detailMatch = rest.match(TRAILING_DETAIL)
  if (detailMatch) {
    detail = detailMatch[1]
    rest = rest.slice(0, detailMatch.index)
  }

  return {
    text: rest.trim() || message,
    ...(code ? { code } : {}),
    ...(detail ? { detail } : {}),
  }
}

/** Tone for a parsed protocol code: known benign codes stay quiet. */
export function toneForCode(code: string | undefined): MessageTone {
  if (!code) return 'error'
  return CODE_TONES[code] ?? 'error'
}
