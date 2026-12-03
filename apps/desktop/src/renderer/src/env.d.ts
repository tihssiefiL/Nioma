import type {
  ChannelInput,
  ChannelPublic,
  ChannelTestResult,
  RuntimeEvent,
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
      channels: {
        list(): Promise<ChannelPublic[]>
        save(input: ChannelInput): Promise<ChannelPublic>
        remove(id: string): Promise<void>
        test(id: string): Promise<ChannelTestResult>
      }
    }
  }
}
