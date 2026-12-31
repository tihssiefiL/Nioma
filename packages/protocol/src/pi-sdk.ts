export const PI_SDK_IPC = 'pi-sdk:manage'
export const piPolicies = ['off', 'notify', 'compatible', 'latest'] as const
export type PiPolicy = typeof piPolicies[number]
export type PiRequest =
  | { action: 'status' | 'check' }
  | { action: 'cleanup'; versions: string[] }
  | { action: 'install'; version: string }
  | { action: 'select'; version: string }
  | { action: 'policy'; policy: PiPolicy }
export interface PiStatus {
  current: string
  builtin: string
  selected: string
  installed: string[]
  removable: string[]
  cleanupMessage?: string
  latest?: string
  policy: PiPolicy
  busy: boolean
  error?: string
}
