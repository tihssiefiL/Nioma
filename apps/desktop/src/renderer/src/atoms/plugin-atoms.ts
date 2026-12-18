import { atom } from 'jotai'
import type { PluginSnapshot, SessionInfo } from '@nioma/protocol'

export interface PluginsSnapshotState {
  snapshot: PluginSnapshot
  /** False until the first read finished, so consumers can avoid a flash. */
  loaded: boolean
}

const EMPTY_SNAPSHOT: PluginSnapshot = { plugins: [], errors: [] }

/**
 * One shared view of the plugin registry.
 *
 * The plugin center, the composer picker and the detail drawer are different
 * windows onto the same store: enabling, configuring or installing a plugin
 * must show up everywhere without a reload. Mutating IPC calls return a fresh
 * snapshot, which is written straight into this atom.
 */
export const pluginSnapshotAtom = atom<PluginsSnapshotState>({
  snapshot: EMPTY_SNAPSHOT,
  loaded: false,
})

/** Apply a snapshot returned by a mutating IPC call (install/enable/...). */
export const applyPluginSnapshotAtom = atom(
  null,
  (_get, set, snapshot: PluginSnapshot): void => {
    set(pluginSnapshotAtom, { snapshot, loaded: true })
  },
)

/** Re-read the registry; safe to call on mount and after any mutation. */
export const refreshPluginsAtom = atom(null, async (_get, set): Promise<void> => {
  const snapshot = await pluginsBridge().list()
  set(pluginSnapshotAtom, { snapshot, loaded: true })
})

/**
 * 首轮前在输入框指定的插件；仅在尚无 Agent 会话时作为草稿暂存。
 * 与 `draftSkillPinsAtom` 同一语义：首次发送建会话后由 ChatView 写入会话。
 */
export const draftPluginPinsAtom = atom<string[]>([])

// ---------------------------------------------------------------------------
// Preload 入口：window.nioma.plugins.* 与 session.setPlugins（env.d.ts 已声明）
// ---------------------------------------------------------------------------

export function pluginsBridge(): Window['nioma']['plugins'] {
  return window.nioma.plugins
}

export function setSessionPlugins(sessionId: string, ids: string[]): Promise<SessionInfo> {
  return window.nioma.session.setPlugins(sessionId, ids)
}
