import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from '../config-paths'

/**
 * Append-only audit trail for risky-command decisions. Local JSONL under
 * `<config>/audit/YYYY-MM-DD.jsonl`; one line per approval/deny event so the
 * user can always reconstruct who allowed what, and when.
 */

export type AuditDecision =
  | 'approved-once'
  | 'approved-session'
  | 'session-allowlist'
  | 'denied-user'
  | 'denied-policy'
  | 'denied-timeout'
  | 'denied-cancelled'
  | 'error'

export interface AuditEntry {
  ts: number
  sessionId: string
  runId: string
  tool: string
  command: string
  cwd: string
  verdict: 'allow' | 'ask' | 'deny'
  ruleId?: string
  ruleTitle?: string
  decision: AuditDecision
  feedback?: string
  durationMs?: number
}

// The value branch must consume `Bearer <token>` as a whole (otherwise the
// key=value rule masks only the word "Bearer" and leaks the token), and the
// unquoted branch must stop at quotes so closing quotes survive masking.
const SECRET_PATTERN =
  /((?:access[_-]?token|refresh[_-]?token|token|secret|password|passwd|api[_-]?key|authorization)\s*[=:]\s*)(Bearer\s+[A-Za-z0-9._~+/=-]+|"[^"]*"|'[^']*'|[^\s;&|"']+)/gi
const BEARER_PATTERN = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/g

/** Mask obvious credentials before anything reaches the audit log. */
export function redactSecrets(text: string): string {
  return text.replace(SECRET_PATTERN, '$1***').replace(BEARER_PATTERN, '$1***')
}

export function auditFilePath(ts: number, dir = join(getConfigDir(), 'audit')): string {
  const date = new Date(ts)
  const stamp = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-')
  return join(dir, `${stamp}.jsonl`)
}

/** Best effort: auditing must never break a tool call. */
export function appendAudit(entry: AuditEntry): void {
  try {
    const file = auditFilePath(entry.ts)
    mkdirSync(join(getConfigDir(), 'audit'), { recursive: true })
    appendFileSync(
      file,
      `${JSON.stringify({
        ...entry,
        command: redactSecrets(entry.command).slice(0, 500),
        feedback: entry.feedback ? redactSecrets(entry.feedback).slice(0, 500) : undefined,
      })}\n`,
      'utf8',
    )
  } catch {
    // Ignore disk errors: an audit failure must not block or mask the tool result.
  }
}