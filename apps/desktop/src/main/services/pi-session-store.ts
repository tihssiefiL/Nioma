import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from '../config-paths'

/**
 * Pi keeps an append-only transcript per session. Nioma stores one per
 * conversation so every turn resumes the same context instead of starting
 * from an empty in-memory session; this module owns only the bookkeeping
 * (where the file lives and which one belongs to a session), not Pi itself.
 */
export interface PiSessionLike {
  getSessionFile(): string | undefined
}

export interface PiSessionApi<T extends PiSessionLike> {
  open(path: string, dir: string, cwd: string): T
  create(cwd: string, dir: string): T
}

/** Root for Nioma's own per-session data (sibling of the event log). */
export function piSessionRoot(): string {
  return join(getConfigDir(), 'sessions')
}

export function piSessionDir(root: string, sessionId: string): string {
  return join(root, sessionId, 'pi')
}

function pointerPath(root: string, sessionId: string): string {
  return join(piSessionDir(root, sessionId), 'current.json')
}

/**
 * The transcript recorded for this conversation, or undefined when there is
 * none yet or it was removed by hand. A dangling pointer is treated as "no
 * transcript" so the next run starts a clean one instead of throwing.
 */
export function recordedPiSession(root: string, sessionId: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(pointerPath(root, sessionId), 'utf8')) as { path?: unknown }
    if (typeof raw.path === 'string' && existsSync(raw.path)) return raw.path
  } catch {
    // No pointer yet (first run) or unreadable file: start fresh.
  }
  return undefined
}

/** Remember which transcript belongs to this conversation. */
export function recordPiSession(root: string, sessionId: string, path: string): void {
  try {
    mkdirSync(piSessionDir(root, sessionId), { recursive: true })
    writeFileSync(pointerPath(root, sessionId), JSON.stringify({ path }), 'utf8')
  } catch {
    // The pointer only saves a directory scan; losing it must not fail a run.
  }
}

/**
 * Resume this conversation's transcript, or create one on the first run.
 * Returns both the manager and the file it points at (Pi only materializes a
 * file once a message exists).
 */
export function openPiSessionManager<T extends PiSessionLike>(
  api: PiSessionApi<T>,
  args: { root: string; sessionId: string; cwd: string },
): { manager: T; file: string | undefined } {
  const dir = piSessionDir(args.root, args.sessionId)
  mkdirSync(dir, { recursive: true })
  const existing = recordedPiSession(args.root, args.sessionId)
  const manager = existing
    ? api.open(existing, dir, args.cwd)
    : api.create(args.cwd, dir)
  return { manager, file: manager.getSessionFile() }
}
