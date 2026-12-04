import type {
  ChannelInput,
  ChannelPublic,
  ChannelTestResult,
  FileNode,
  FilePreview,
  MemoryInput,
  MemoryItem,
  ProjectInfo,
  RevertResult,
  RuntimeEvent,
  SessionCreateInput,
  SessionInfo,
  ShortcutState,
  SkillInfo,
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
        send(input: string, sessionId: string): Promise<{ runId: string }>
        stop(): Promise<void>
        poll(): Promise<RuntimeEvent[]>
      }
      files: {
        tree(projectId: string): Promise<FileNode[]>
        read(projectId: string, path: string): Promise<FilePreview>
      }
      session: {
        list(): Promise<SessionInfo[]>
        create(input?: SessionCreateInput): Promise<SessionInfo>
        remove(id: string): Promise<void>
        history(sessionId: string): Promise<TurnRecord[]>
        revert(sessionId: string, turnId: string, path: string): Promise<RevertResult>
      }
      projects: {
        list(): Promise<ProjectInfo[]>
        add(): Promise<ProjectInfo | null>
        remove(id: string): Promise<void>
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
          patch: Partial<Pick<MemoryItem, 'text' | 'source' | 'confidence'>>,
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
