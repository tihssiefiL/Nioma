import type { SessionInfo } from '@nioma/protocol'
import type { SessionIndicatorStatus } from './session-status'

/**
 * Project-level rollup of the session sidebar indicators.
 *
 * Session indicators are already derived globally (background sessions of
 * other projects keep their chat caches warm), but the session list only
 * renders the active project's rows. Rolling the same map up to the project
 * row keeps "running / needs you" visible after a project switch without
 * changing the project → session navigation model.
 */
export interface ProjectIndicator {
  /** Highest-priority status among the project's sessions. */
  status: SessionIndicatorStatus
  /** How many sessions wait on the user; 0 unless status is `blocked`. */
  blockedCount: number
}

/** Same order as the session sidebar: blocked > running > failed > completed. */
const PRIORITY: readonly SessionIndicatorStatus[] = ['blocked', 'running', 'failed', 'completed']

function rank(status: SessionIndicatorStatus): number {
  return PRIORITY.indexOf(status)
}

/**
 * Pure derivation. Sessions without an indicator are idle and contribute
 * nothing; chat sessions (no project) are skipped. Archived sessions still
 * count — archiving collapses a row, it does not stop a run or answer a
 * pending question, so their state must survive the rollup.
 */
export function deriveProjectIndicators(
  sessions: readonly SessionInfo[],
  indicators: ReadonlyMap<string, SessionIndicatorStatus>,
): Map<string, ProjectIndicator> {
  const map = new Map<string, ProjectIndicator>()
  for (const session of sessions) {
    if (session.mode !== 'agent' || !session.projectId) continue
    const status = indicators.get(session.id)
    if (!status) continue
    const current = map.get(session.projectId)
    const blockedCount = (current?.blockedCount ?? 0) + (status === 'blocked' ? 1 : 0)
    map.set(session.projectId, {
      status: current && rank(current.status) <= rank(status) ? current.status : status,
      blockedCount,
    })
  }
  return map
}

/**
 * Merge several project indicators into one, for the collapsed archive group
 * header: a blocked project hidden inside a folded group must still surface
 * its state on the toggle row.
 */
export function mergeProjectIndicators(
  entries: Iterable<ProjectIndicator>,
): ProjectIndicator | undefined {
  let top: ProjectIndicator | undefined
  for (const entry of entries) {
    if (!top || rank(entry.status) < rank(top.status)) {
      top = { status: entry.status, blockedCount: entry.blockedCount }
    } else if (entry.status === 'blocked') {
      top = { status: top.status, blockedCount: top.blockedCount + entry.blockedCount }
    }
  }
  return top
}