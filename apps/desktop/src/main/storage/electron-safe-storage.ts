import { safeStorage } from 'electron'
import type { SafeStorageAdapter } from './credential-store'

/**
 * Electron safeStorage 的主进程适配器。
 *
 * 密钥只在主进程内解开并用于本地 AES-256-GCM，不传入渲染层、Agent、
 * 命令行、环境变量或日志。Linux 后端检查由 CredentialStore 探测。
 */
export const electronSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  encryptString: (plainText) => safeStorage.encryptString(plainText),
  decryptString: (encrypted) => safeStorage.decryptString(encrypted),
  getSelectedStorageBackend: () => safeStorage.getSelectedStorageBackend(),
}
