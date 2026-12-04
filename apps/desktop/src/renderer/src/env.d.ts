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
  SkillMeta,
  TurnRecord,
} from '@nioma/protocol'

export {}

declare global {
  interface Window {
    nioma: {
      ping(): Promise<string>
      runtimeState(): Promise<{ status: string; pid: number }>
      agent: {
        send(input: string): Promise<{ runId: string }>
        stop(): Promise<void>
        poll(): Promise<RuntimeEvent[]>
      }
      files: {
        tree(projectId: string): Promise<FileNode[]>
        read(projectId: string, path: string): Promise<FilePreview>
      }
      session: {
        history(): Promise<TurnRecord[]>
        revert(turnId: string, path: string): Promise<RevertResult>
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
        list(): Promise<SkillMeta[]>
      }
    }
  }
}
