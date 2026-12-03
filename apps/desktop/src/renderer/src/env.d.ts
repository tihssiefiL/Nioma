import type {
  ChannelInput,
  ChannelPublic,
  ChannelTestResult,
  FileNode,
  FilePreview,
  ProjectInfo,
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
    }
  }
}
