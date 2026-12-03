export const IPC = {
  PING: 'app:ping',
  RUNTIME_STATE: 'runtime:state',
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]
