import { contextBridge, ipcRenderer } from 'electron'
import { AGENT_IPC, CHANNEL_IPC, FILE_IPC, IPC, PROJECT_IPC, SESSION_IPC } from '@nioma/protocol'
import type {
  ChannelInput,
  ChannelPublic,
  ChannelTestResult,
  FileNode,
  FilePreview,
  ProjectInfo,
  RevertResult,
  RuntimeEvent,
  TurnRecord,
} from '@nioma/protocol'

const api = {
  ping: (): Promise<string> => ipcRenderer.invoke(IPC.PING),
  runtimeState: (): Promise<{ status: string; pid: number }> => ipcRenderer.invoke(IPC.RUNTIME_STATE),
  agent: {
    send: (input: string): Promise<{ runId: string }> => ipcRenderer.invoke(AGENT_IPC.SEND, input),
    stop: (): Promise<void> => ipcRenderer.invoke(AGENT_IPC.STOP),
    poll: (): Promise<RuntimeEvent[]> => ipcRenderer.invoke(AGENT_IPC.POLL),
  },
  files: {
    tree: (projectId: string): Promise<FileNode[]> => ipcRenderer.invoke(FILE_IPC.TREE, projectId),
    read: (projectId: string, path: string): Promise<FilePreview> =>
      ipcRenderer.invoke(FILE_IPC.READ, projectId, path),
  },
  session: {
    history: (): Promise<TurnRecord[]> => ipcRenderer.invoke(SESSION_IPC.HISTORY),
    revert: (turnId: string, path: string): Promise<RevertResult> =>
      ipcRenderer.invoke(SESSION_IPC.REVERT, turnId, path),
  },
  projects: {
    list: (): Promise<ProjectInfo[]> => ipcRenderer.invoke(PROJECT_IPC.LIST),
    add: (): Promise<ProjectInfo | null> => ipcRenderer.invoke(PROJECT_IPC.ADD),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(PROJECT_IPC.REMOVE, id),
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
