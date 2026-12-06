import { atom } from 'jotai'
import type { McpServersSnapshot, McpServerConfig } from '@nioma/protocol'

export interface McpSnapshotState {
  servers: McpServerConfig[]
  /** Problems with `mcp.json` itself or with single hand-edited entries. */
  errors: string[]
  /** False until the first read finished, so consumers can avoid a flash. */
  loaded: boolean
}

/**
 * One shared view of the configured MCP servers.
 *
 * The settings page and the composer picker are the same window and must agree:
 * adding a server in settings has to appear in the composer as soon as the user
 * goes back, and disabling one has to stop counting as selected. Keeping the
 * snapshot in an atom (instead of one fetch per component) also means only one
 * read of `mcp.json` per change.
 */
export const mcpSnapshotAtom = atom<McpSnapshotState>({ servers: [], errors: [], loaded: false })

/** Apply a snapshot returned by a mutating IPC call (save/remove). */
export const applyMcpSnapshotAtom = atom(null, (_get, set, snapshot: McpServersSnapshot): void => {
  set(mcpSnapshotAtom, { servers: snapshot.servers, errors: snapshot.errors, loaded: true })
})

/** Re-read `mcp.json`; safe to call on mount and after any external edit. */
export const refreshMcpAtom = atom(null, async (_get, set): Promise<void> => {
  const snapshot = await window.nioma.mcp.list()
  set(mcpSnapshotAtom, { servers: snapshot.servers, errors: snapshot.errors, loaded: true })
})
