export {}

declare global {
  interface Window {
    nioma: {
      ping(): Promise<string>
    }
  }
}
