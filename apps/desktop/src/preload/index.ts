import { contextBridge, ipcRenderer, webUtils } from 'electron'
import {
  AGENT_IPC,
  ATTACHMENT_IPC,
  CHANNEL_IPC,
  FILE_IPC,
  CLIPBOARD_IPC,
  IPC,
  MEMORY_IPC,
  PROJECT_IPC,
  SESSION_IPC,
  SKILL_IPC,
  UI_IPC,
} from '@nioma/protocol'
import type {
  ChannelInput,
  ChannelPublic,
  ChannelTestResult,
  AttachmentInfo,
  AttachmentPreview,
  FileNode,
  FilePreview,
  InteractionRequest,
  MemoryInput,
  MemoryItem,
  ProjectInfo,
  RevertResult,
  RuntimeEvent,
  SessionCreateInput,
  SessionInfo,
  ShortcutState,
  SkillInfo,
  TodoItem,
  TurnRecord,
  UiBootstrap,
  UiPrefs,
} from '@nioma/protocol'

// Apply the persisted theme before first paint to avoid a dark/light flash.
// Runs in the isolated world but shares the DOM; main resolves 'system'.
try {
  const boot = ipcRenderer.sendSync(UI_IPC.GET_SYNC) as UiBootstrap | undefined
  if (boot?.resolved === 'dark' || boot?.resolved === 'light') {
    document.documentElement.dataset.theme = boot.resolved
  }
} catch {
  // Fall back to the CSS default (dark).
}

const api = {
  ping: (): Promise<string> => ipcRenderer.invoke(IPC.PING),
  runtimeState: (): Promise<{ status: string; pid: number }> => ipcRenderer.invoke(IPC.RUNTIME_STATE),
  shortcutState: (): Promise<ShortcutState> => ipcRenderer.invoke(IPC.SHORTCUT_STATE),
  agent: {
    send: (
      input: string,
      sessionId: string,
      referencedPaths?: string[],
      attachmentIds?: string[],
    ): Promise<{ runId: string }> =>
      ipcRenderer.invoke(
        AGENT_IPC.SEND,
        input,
        sessionId,
        referencedPaths ?? [],
        attachmentIds ?? [],
      ),
    stop: (): Promise<void> => ipcRenderer.invoke(AGENT_IPC.STOP),
    poll: (): Promise<RuntimeEvent[]> => ipcRenderer.invoke(AGENT_IPC.POLL),
    pending: (): Promise<InteractionRequest[]> => ipcRenderer.invoke(AGENT_IPC.PENDING),
    respond: (
      interactionId: string,
      payload: { decision?: 'once' | 'session' | 'deny'; feedback?: string; answers?: string[][] },
    ): Promise<boolean> => ipcRenderer.invoke(AGENT_IPC.RESPOND, interactionId, payload),
  },
  files: {
    tree: (projectId: string): Promise<FileNode[]> => ipcRenderer.invoke(FILE_IPC.TREE, projectId),
    read: (projectId: string, path: string): Promise<FilePreview> =>
      ipcRenderer.invoke(FILE_IPC.READ, projectId, path),
    create: (projectId: string, path: string): Promise<FilePreview> =>
      ipcRenderer.invoke(FILE_IPC.CREATE, projectId, path),
    delete: (projectId: string, path: string): Promise<boolean> =>
      ipcRenderer.invoke(FILE_IPC.DELETE, projectId, path),
    import: (projectId: string): Promise<string[]> => ipcRenderer.invoke(FILE_IPC.IMPORT, projectId),
    importDir: (projectId: string): Promise<string[]> =>
      ipcRenderer.invoke(FILE_IPC.IMPORT_DIR, projectId),
    importPaths: (projectId: string, paths: string[]): Promise<string[]> =>
      ipcRenderer.invoke(FILE_IPC.IMPORT_PATHS, projectId, paths),
    // Electron 32+ removed File.path; webUtils is the supported way to
    // resolve a dropped/picked File to its on-disk path.
    getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  },
  attachments: {
    pick: (sessionId: string): Promise<AttachmentInfo[]> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.PICK, sessionId),
    createText: (sessionId: string, text: string): Promise<AttachmentInfo> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.CREATE_TEXT, sessionId, text),
    createImage: (
      sessionId: string,
      data: string,
      name?: string,
      mimeType?: string,
    ): Promise<AttachmentInfo> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.CREATE_IMAGE, sessionId, data, name, mimeType),
    list: (sessionId: string): Promise<AttachmentInfo[]> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.LIST, sessionId),
    preview: (sessionId: string, attachmentId: string): Promise<AttachmentPreview> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.PREVIEW, sessionId, attachmentId),
    remove: (sessionId: string, attachmentId: string): Promise<void> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.REMOVE, sessionId, attachmentId),
    generatedTree: (sessionId: string): Promise<FileNode[]> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.GENERATED_TREE, sessionId),
    readGenerated: (sessionId: string, path: string): Promise<FilePreview> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.GENERATED_READ, sessionId, path),
    removeGenerated: (sessionId: string, path: string): Promise<void> =>
      ipcRenderer.invoke(ATTACHMENT_IPC.REMOVE_GENERATED, sessionId, path),
  },
  session: {
    list: (): Promise<SessionInfo[]> => ipcRenderer.invoke(SESSION_IPC.LIST),
    create: (input?: SessionCreateInput): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.CREATE, input),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(SESSION_IPC.REMOVE, id),
    history: (sessionId: string): Promise<TurnRecord[]> =>
      ipcRenderer.invoke(SESSION_IPC.HISTORY, sessionId),
    setChannel: (sessionId: string, channelId: string): Promise<SessionInfo> =>
      ipcRenderer.invoke(SESSION_IPC.SET_CHANNEL, sessionId, channelId),
    revert: (sessionId: string, turnId: string, path: string): Promise<RevertResult> =>
      ipcRenderer.invoke(SESSION_IPC.REVERT, sessionId, turnId, path),
    todos: {
      list: (sessionId: string): Promise<TodoItem[]> =>
        ipcRenderer.invoke(SESSION_IPC.TODO_LIST, sessionId),
      add: (sessionId: string, text: string): Promise<TodoItem> =>
        ipcRenderer.invoke(SESSION_IPC.TODO_ADD, sessionId, text),
      toggle: (sessionId: string, id: string): Promise<TodoItem> =>
        ipcRenderer.invoke(SESSION_IPC.TODO_TOGGLE, sessionId, id),
      remove: (sessionId: string, id: string): Promise<void> =>
        ipcRenderer.invoke(SESSION_IPC.TODO_REMOVE, sessionId, id),
    },
  },
  projects: {
    list: (): Promise<ProjectInfo[]> => ipcRenderer.invoke(PROJECT_IPC.LIST),
    add: (): Promise<ProjectInfo | null> => ipcRenderer.invoke(PROJECT_IPC.ADD),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(PROJECT_IPC.REMOVE, id),
    setContextFiles: (id: string, files: string[]): Promise<ProjectInfo> =>
      ipcRenderer.invoke(PROJECT_IPC.SET_CONTEXT_FILES, id, files),
  },
  channels: {
    list: (): Promise<ChannelPublic[]> => ipcRenderer.invoke(CHANNEL_IPC.LIST),
    save: (input: ChannelInput): Promise<ChannelPublic> =>
      ipcRenderer.invoke(CHANNEL_IPC.SAVE, input),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(CHANNEL_IPC.DELETE, id),
    test: (id: string): Promise<ChannelTestResult> => ipcRenderer.invoke(CHANNEL_IPC.TEST, id),
  },
  memory: {
    list: (): Promise<MemoryItem[]> => ipcRenderer.invoke(MEMORY_IPC.LIST),
    add: (input: MemoryInput): Promise<MemoryItem> => ipcRenderer.invoke(MEMORY_IPC.ADD, input),
    update: (
      id: string,
      patch: Partial<Pick<MemoryItem, 'text' | 'source' | 'confidence' | 'projectId'>>,
    ): Promise<MemoryItem> => ipcRenderer.invoke(MEMORY_IPC.UPDATE, id, patch),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(MEMORY_IPC.REMOVE, id),
  },
  skills: {
    list: (): Promise<SkillInfo[]> => ipcRenderer.invoke(SKILL_IPC.LIST),
  },
  ui: {
    get: (): Promise<UiPrefs> => ipcRenderer.invoke(UI_IPC.GET),
    set: (prefs: UiPrefs): Promise<UiPrefs> => ipcRenderer.invoke(UI_IPC.SET, prefs),
  },
  clipboard: {
    write: (text: string): Promise<void> => ipcRenderer.invoke(CLIPBOARD_IPC.WRITE, text),
  },
}

contextBridge.exposeInMainWorld('nioma', api)
