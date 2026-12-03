import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '@nioma/protocol'

const api = {
  ping: (): Promise<string> => ipcRenderer.invoke(IPC.PING),
  runtimeState: (): Promise<{ status: string; pid: number }> => ipcRenderer.invoke(IPC.RUNTIME_STATE),
}

contextBridge.exposeInMainWorld('nioma', api)
