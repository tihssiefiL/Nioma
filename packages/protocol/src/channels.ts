export const IPC = {
  PING: 'app:ping',
  RUNTIME_STATE: 'runtime:state',
  SHORTCUT_STATE: 'shortcut:state',
  TASK_NOTIFICATION: 'task:notification',
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]

/** Registration state of the system-wide summon hotkey. */
export interface ShortcutState {
  accelerator: string
  registered: boolean
}
