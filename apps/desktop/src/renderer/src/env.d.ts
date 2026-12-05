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
  UiPrefs,
} from '@nioma/protocol'

export {}

declare global {
  interface Window {
    nioma: {
      ping(): Promise<string>
      runtimeState(): Promise<{ status: string; pid: number }>
      shortcutState(): Promise<ShortcutState>
      agent: {
        send(
          input: string,
          sessionId: string,
          referencedPaths?: string[],
          attachmentIds?: string[],
        ): Promise<{ runId: string }>
        stop(): Promise<void>
        poll(): Promise<RuntimeEvent[]>
        pending(): Promise<InteractionRequest[]>
        respond(
          interactionId: string,
          payload: { decision?: 'once' | 'session' | 'deny'; feedback?: string; answers?: string[][] },
        ): Promise<boolean>
      }
      files: {
        tree(projectId: string): Promise<FileNode[]>
        read(projectId: string, path: string): Promise<FilePreview>
        create(projectId: string, path: string): Promise<FilePreview>
        delete(projectId: string, path: string): Promise<boolean>
        import(projectId: string): Promise<string[]>
        importDir(projectId: string): Promise<string[]>
        importPaths(projectId: string, paths: string[]): Promise<string[]>
        getPathForFile(file: File): string
      }
      attachments: {
        pick(sessionId: string): Promise<AttachmentInfo[]>
        createText(sessionId: string, text: string): Promise<AttachmentInfo>
        createImage(
          sessionId: string,
          data: string,
          name?: string,
          mimeType?: string,
        ): Promise<AttachmentInfo>
        list(sessionId: string): Promise<AttachmentInfo[]>
        preview(sessionId: string, attachmentId: string): Promise<AttachmentPreview>
        remove(sessionId: string, attachmentId: string): Promise<void>
        generatedTree(sessionId: string): Promise<FileNode[]>
        readGenerated(sessionId: string, path: string): Promise<FilePreview>
        removeGenerated(sessionId: string, path: string): Promise<void>
      }
      session: {
        list(): Promise<SessionInfo[]>
        create(input?: SessionCreateInput): Promise<SessionInfo>
        remove(id: string): Promise<void>
        history(sessionId: string): Promise<TurnRecord[]>
        setChannel(sessionId: string, channelId: string): Promise<SessionInfo>
        revert(sessionId: string, turnId: string, path: string): Promise<RevertResult>
        todos: {
          list(sessionId: string): Promise<TodoItem[]>
          add(sessionId: string, text: string): Promise<TodoItem>
          toggle(sessionId: string, id: string): Promise<TodoItem>
          remove(sessionId: string, id: string): Promise<void>
        }
      }
      projects: {
        list(): Promise<ProjectInfo[]>
        add(): Promise<ProjectInfo | null>
        remove(id: string): Promise<void>
        setContextFiles(id: string, files: string[]): Promise<ProjectInfo>
      }
      channels: {
        list(): Promise<ChannelPublic[]>
        save(input: ChannelInput): Promise<ChannelPublic>
        remove(id: string): Promise<void>
        test(id: string): Promise<ChannelTestResult>
      }
      memory: {
        list(): Promise<MemoryItem[]>
        add(input: MemoryInput): Promise<MemoryItem>
        update(
          id: string,
          patch: Partial<Pick<MemoryItem, 'text' | 'source' | 'confidence' | 'projectId'>>,
        ): Promise<MemoryItem>
        remove(id: string): Promise<void>
      }
      skills: {
        list(): Promise<SkillInfo[]>
      }
      ui: {
        get(): Promise<UiPrefs>
        set(prefs: UiPrefs): Promise<UiPrefs>
      }
      clipboard: {
        write(text: string): Promise<void>
      }
    }
  }
}
