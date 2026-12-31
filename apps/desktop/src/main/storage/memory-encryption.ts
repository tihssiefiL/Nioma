import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  markMemoryInitialized,
  bumpStorageGeneration,
  createInitialStorageState,
  detectEncryptedData,
  readStorageState,
} from './prototype/storage-state.ts'
import type { MemoryPersistence, MemoryPersistenceReadState } from '../services/memory-store'
import { EncryptedStore } from './prototype/encrypted-store.ts'
import { EnvelopeError, decryptRecord, validateEnvelopeShape } from './prototype/envelope.ts'
import { KeyError, type FileKeyProvider } from './prototype/key-provider.ts'
import { writeFileAtomicDurable } from './prototype/durable-fs.ts'
import {
  notifyWriteCommitted,
  type TransactionWriteContext,
} from './transaction-write-observer.ts'

/**
 * 长期记忆的隔离加密持久化（第十九轮，仅实验模式接入）。
 *
 * - 加密文件：`<rootDir>/memory/memory.json.enc`（purpose=`memory`，与项目元数据、
 *   会话事件、搜索索引密钥用途分离）；
 * - 初始化完成标记写入唯一权威状态文件（state/storage-state.json）；
 * - 读取异常（密钥不可用/文件缺失/损坏/格式不支持）绝不返回空列表覆盖原文件；
 * - 隔离备份只是把同一密文复制到 `<rootDir>/backups/memory/`（不产生明文副本）。
 */

export const MEMORY_FORMAT_PURPOSE = 'memory'
const MEMORY_RELATIVE = 'memory.json.enc'

function resolveInsideRoot(rootDir: string, target: string): string {
  const base = resolve(rootDir)
  const full = resolve(target)
  const rel = relative(base, full)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error('路径超出加密记忆目录')
  }
  return full
}

function mapKeyError(error: KeyError): MemoryPersistenceReadState {
  if (error.code === 'KEY_UNAVAILABLE' || error.code === 'KEY_DENIED') {
    return {
      kind: 'unavailable',
      code: error.code,
      message: error.message,
      retryable: true,
      recoveryRequired: false,
    }
  }
  if (error.code === 'KEY_FORMAT_UNSUPPORTED') {
    return { kind: 'unsupported', message: error.message }
  }
  return {
    kind: 'unavailable',
    code: error.code,
    message: error.message,
    retryable: false,
    recoveryRequired: true,
  }
}

export interface EncryptedMemoryOptions {
  rootDir: string
  provider: FileKeyProvider
  now?: () => number
  /** 仅迁移事务传入的实例级写入归属上下文。 */
  writeContext?: TransactionWriteContext | null
}

export function createEncryptedMemoryPersistence(
  options: EncryptedMemoryOptions,
): MemoryPersistence {
  const rootDir = resolve(options.rootDir)
  const provider = options.provider
  const now = options.now ?? Date.now
  const store = new EncryptedStore({
    dir: join(rootDir, 'memory'),
    provider,
    purpose: MEMORY_FORMAT_PURPOSE,
    writeContext: options.writeContext,
  })

  const keyringAvailable = (): boolean => {
    try {
      return provider.describe().keyringAvailable
    } catch {
      return false
    }
  }

  const readState = (): MemoryPersistenceReadState => {
    let stateInfo = readStorageState(rootDir)
    if (stateInfo.kind === 'absent') {
      const signals = detectEncryptedData(rootDir)
      if (signals.any) {
        return {
          kind: 'unavailable',
          code: 'STORAGE_STATE_MISSING',
          message: '检测到已有加密数据但初始化状态缺失，拒绝按新安装处理',
          recoveryRequired: true,
        }
      }
      try {
        createInitialStorageState({
          rootDir,
          installationId: provider.peekInstanceId() ?? provider.instanceId,
          now,
          writeContext: options.writeContext,
        })
        stateInfo = readStorageState(rootDir)
      } catch (error) {
        return {
          kind: 'unavailable',
          code: 'STORAGE_STATE_INIT_FAILED',
          message: `无法建立初始化状态：${error instanceof Error ? error.message : String(error)}`,
          retryable: true,
        }
      }
    }
    if (stateInfo.kind === 'unsupported') {
      return { kind: 'unsupported', message: stateInfo.message }
    }
    if (stateInfo.kind === 'corrupt') {
      return { kind: 'corrupt', message: stateInfo.message }
    }
    if (stateInfo.kind !== 'ok') {
      return {
        kind: 'unavailable',
        code: 'STORAGE_STATE_MISSING',
        message: '存储初始化状态不可用',
        recoveryRequired: true,
      }
    }
    if (!keyringAvailable()) {
      return {
        kind: 'unavailable',
        code: 'KEY_UNAVAILABLE',
        message: '系统安全存储暂时不可用，无法读取加密长期记忆',
        retryable: true,
        recoveryRequired: false,
      }
    }
    const file = join(rootDir, 'memory', MEMORY_RELATIVE)
    const initialized = stateInfo.state.memory?.initialized === true
    if (!existsSync(file)) {
      return initialized
        ? { kind: 'missing', message: '加密长期记忆文件缺失（存储已初始化），拒绝视为空记忆' }
        : { kind: 'fresh' }
    }
    try {
      const raw = store.readFileOrNull(MEMORY_RELATIVE)
      if (raw === null) {
        return initialized
          ? { kind: 'missing', message: '加密长期记忆文件缺失' }
          : { kind: 'fresh' }
      }
      return { kind: 'ok', text: raw.toString('utf8') }
    } catch (error) {
      if (error instanceof KeyError) return mapKeyError(error)
      if (error instanceof EnvelopeError) {
        return { kind: 'corrupt', message: `加密长期记忆校验失败（${error.code}）` }
      }
      if (error instanceof SyntaxError) {
        return { kind: 'corrupt', message: '加密长期记忆密文格式无效' }
      }
      return {
        kind: 'unavailable',
        code: 'MEMORY_READ_FAILED',
        message: `加密长期记忆读取失败：${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
        recoveryRequired: false,
      }
    }
  }

  return {
    readState,
    write: (text: string) => {
      const stateInfo = readStorageState(rootDir)
      if (stateInfo.kind !== 'ok') {
        throw new Error('存储初始化状态不可用，拒绝写入加密长期记忆')
      }
      if (stateInfo.state.installationId !== provider.instanceId) {
        throw new Error('存储初始化状态与当前安装实例不匹配，拒绝写入加密长期记忆')
      }
      // 先确认密钥可用，避免把状态误标为已初始化。
      provider.getOrCreateKey(MEMORY_FORMAT_PURPOSE, { create: true })
      if (!stateInfo.state.memory?.initialized) {
        markMemoryInitialized(
          rootDir,
          stateInfo.state.installationId,
          now,
          options.writeContext,
        )
      }
      store.writeFile(MEMORY_RELATIVE, Buffer.from(text, 'utf8'))
      try {
        bumpStorageGeneration(rootDir, now, options.writeContext)
      } catch {
        // generation 仅诊断用。
      }
    },
  }
}

/** 阻塞模式（启动门禁）：明确拒绝读写，不触碰明文 memory.json。 */
export function createBlockedMemoryPersistence(
  reason: string,
  code: string,
  retryable: boolean,
): MemoryPersistence {
  const state: MemoryPersistenceReadState = {
    kind: 'unavailable',
    code,
    message: reason,
    retryable,
    recoveryRequired: !retryable,
  }
  return {
    readState: () => state,
    write: () => {
      throw new Error(`${code}：${reason}`)
    },
  }
}

function memoryBackupDir(rootDir: string): string {
  return join(resolve(rootDir), 'backups', 'memory')
}

/** 隔离备份：复制已加密的记忆密文（不生成明文副本）。 */
export function createEncryptedMemoryBackup(
  options: EncryptedMemoryOptions,
  label?: string,
): { path: string; bytes: number } {
  const rootDir = resolve(options.rootDir)
  const source = join(rootDir, 'memory', MEMORY_RELATIVE)
  if (!existsSync(source)) throw new Error('没有可备份的加密长期记忆')
  const dir = memoryBackupDir(rootDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stamp = label ?? `${Date.now()}-${randomBytes(4).toString('hex')}`
  const target = resolveInsideRoot(rootDir, join(dir, `memory-${stamp}.json.enc`))
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  copyFileSync(source, tmp)
  renameSync(tmp, target)
  notifyWriteCommitted(target, options.writeContext)
  return { path: target, bytes: statSync(target).size }
}

/** 从隔离备份恢复记忆密文（原子替换，不改动备份文件）。 */
export function restoreEncryptedMemoryBackup(
  options: EncryptedMemoryOptions,
  backupPath: string,
): void {
  const rootDir = resolve(options.rootDir)
  const backupDir = memoryBackupDir(rootDir)
  const source = resolve(backupPath)
  if (!source.startsWith(`${backupDir}${sep}`)) {
    throw new Error('恢复来源必须是隔离记忆备份目录内的文件')
  }
  if (!existsSync(source)) throw new Error('记忆备份文件不存在')
  const stateInfo = readStorageState(rootDir)
  if (stateInfo.kind !== 'ok') {
    throw new Error('存储初始化状态不可用，拒绝恢复加密长期记忆')
  }
  const target = join(rootDir, 'memory', MEMORY_RELATIVE)
  // 替换前先校验备份密文可解开，避免把损坏备份覆盖到当前文件。
  const text = readFileSync(source, 'utf8')
  let envelope: unknown
  try {
    envelope = JSON.parse(text)
  } catch {
    throw new Error('记忆备份密文格式无效')
  }
  decryptRecord(
    validateEnvelopeShape(envelope),
    (kid) => options.provider.getKeyById(kid),
    {
      purpose: MEMORY_FORMAT_PURPOSE,
      instanceId: options.provider.instanceId,
      recordId: `file:${MEMORY_RELATIVE}`,
    },
  )
  mkdirSync(join(rootDir, 'memory'), { recursive: true, mode: 0o700 })
  writeFileAtomicDurable(target, text, {
    mode: 0o600,
    writeContext: options.writeContext,
  })
  try {
    bumpStorageGeneration(rootDir, options.now ?? Date.now, options.writeContext)
  } catch {
    // ignore
  }
}
