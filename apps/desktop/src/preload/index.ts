import { contextBridge, ipcRenderer } from 'electron'
import { CHANNEL_IPC, IPC } from '@nioma/protocol'
import type { ChannelInput, ChannelPublic, ChannelTestResult } from '@nioma/protocol'

const api = {
  ping: (): Promise<string> => ipcRenderer.invoke(IPC.PING),
  runtimeState: (): Promise<{ status: string; pid: number }> => ipcRenderer.invoke(IPC.RUNTIME_STATE),
  channels: {
    list: (): Promise<ChannelPublic[]> => ipcRenderer.invoke(CHANNEL_IPC.LIST),
    save: (input: ChannelInput): Promise<ChannelPublic> =>
      ipcRenderer.invoke(CHANNEL_IPC.SAVE, input),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(CHANNEL_IPC.DELETE, id),
    test: (id: string): Promise<ChannelTestResult> => ipcRenderer.invoke(CHANNEL_IPC.TEST, id),
  },
}

contextBridge.exposeInMainWorld('nioma', api)
