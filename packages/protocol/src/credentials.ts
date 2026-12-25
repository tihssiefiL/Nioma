/**
 * 凭据保护状态（P0，独立于 SQLite）。
 *
 * 凭据条目由独立的 32 字节数据密钥经 AES-256-GCM 加密，数据密钥只以
 * Electron safeStorage 系统保护后的形式落盘（用途、版本、标识同存）。
 * 系统保护不可用、密钥丢失、文件损坏时保留原数据，不静默退回明文或
 * 文件密钥；状态经这里统一暴露给渲染层。
 */
export const CREDENTIAL_PROTECTION_STATES = [
  'fresh',
  'ready',
  'unavailable',
  'key-missing',
  'corrupt',
] as const

export type CredentialProtectionState = (typeof CREDENTIAL_PROTECTION_STATES)[number]

/** 当前权威的数据版本：旧版 master.key/secrets.json、新版受保护密钥或尚无数据。 */
export type CredentialActiveVersion = 'none' | 'legacy' | 'v2'

export interface CredentialProtectionStatus {
  state: CredentialProtectionState
  /**
   * 系统保护后端：macOS `keychain`、Windows `dpapi`，
   * Linux `gnome_libsecret` / `kwallet*`，不可用的 `basic_text` / `unknown`。
   */
  backend: string
  /** 系统保护是否可用（Linux 上 basic_text 视为不可用）。 */
  available: boolean
  /** 新填写的凭据是否只能保存在本次会话内存中（不写盘，恢复可读后也不会自动保存）。 */
  memoryOnly: boolean
  /** 既有持久化凭据当前是否可读。 */
  persistedReadable: boolean
  activeVersion: CredentialActiveVersion
  /** 旧版 master.key / secrets.json 仍在磁盘（迁移待完成或清理未成功）。 */
  legacyBackup: boolean
  /** 已加载但无法解密的条目数（其余条目仍可用）。 */
  unreadableEntries: number
  /** 面向用户的说明；错误态带 `CODE: 中文说明` 后缀细节。 */
  message: string
  /** 可执行的下一步建议（解锁、重试、恢复原密钥等）。 */
  hint?: string
}

export const CREDENTIALS_IPC = {
  STATUS: 'credentials:status',
  RETRY: 'credentials:retry',
  /** 主进程状态变化后推送完整状态（不含密钥）。 */
  CHANGED: 'credentials:changed',
} as const

export type CredentialsIpcChannel = (typeof CREDENTIALS_IPC)[keyof typeof CREDENTIALS_IPC]
