import { contextBridge, ipcRenderer } from 'electron'
import { AGENT_IPC, CHANNEL_IPC, IPC } from '@nioma/protocol'
import type {
  ChannelInput,
  ChannelPublic,
  ChannelTestResult,
  RuntimeEvent,
} from '@nioma/protocol'

const api = {
  ping: (): Promise<string> => ipcRenderer.invoke(IPC.PING),
  runtimeState: (): Promise<{ status: string; pid: number }> => ipcRenderer.invoke(IPC.RUNTIME_STATE),
  agent: {
    send: (input: string): Promise<{ runId: string }> => ipcRenderer.invoke(AGENT_IPC.SEND, input),
    stop: (): Promise<void> => ipcRenderer.invoke(AGENT_IPC.STOP),
    poll: (): Promise<RuntimeEvent[]> => ipcRenderer.invoke(AGENT_IPC.POLL),
  },
  channels: {
    list: (): Promise<ChannelPublic[]> => ipcRenderer.invoke(CHANNEL_IPC.LIST),
    save: (input: ChannelInput): Promise<ChannelPublic> =>
      ipcRenderer.invoke(CHANNEL_IPC.SAVE, input),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(CHANNEL_IPC.DELETE, id),
    test: (id: string): Promise<ChannelTestResult> => ipcRenderer.invoke(CHANNEL_IPC.TEST, id),
  },
}

contextBridge.exposeInMainWorld('nioma', api)
