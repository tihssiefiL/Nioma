export {}

declare global {
  interface Window {
    nioma: {
      ping(): Promise<string>
      runtimeState(): Promise<{ status: string; pid: number }>
    }
  }
}
