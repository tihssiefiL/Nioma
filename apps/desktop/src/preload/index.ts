import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '@nioma/protocol'

const api = {
  ping: (): Promise<string> => ipcRenderer.invoke(IPC.PING),
}

contextBridge.exposeInMainWorld('nioma', api)
