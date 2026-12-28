import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomicDurable } from './durable-fs.ts'
import type { TransactionWriteContext } from '../transaction-write-observer.ts'

/**
 * 加密业务存储的初始化状态（唯一权威来源，第十九轮）。
 *
 * 目的：区分「真正的新安装 / 合法空数据」与「已有存储但关键元数据丢失」。
 * 权威状态文件位于加密根目录的 `state/storage-state.json`（非敏感元数据，
 * 只含格式版本、初始化完成标记、generation 与时间），与业务密文分目录存放：
 * - 元数据目录整体丢失不会连带丢失初始化证据；
 * - 状态文件缺失但已有任意加密业务数据时视为异常（不回退明文、不自动重建）；
 * - 状态文件损坏/版本不支持时进入只读错误状态，不覆盖旧数据。
 */

export const STORAGE_STATE_FORMAT = 'nioma-encrypted-storage-state' as const
export const STORAGE_STATE_SCHEMA_VERSION = 1 as const

export interface StorageStateRecord {
  format: typeof STORAGE_STATE_FORMAT
  /** 状态结构版本；未知版本不猜测、不覆盖。 */
  schemaVersion: number
  /** 安装实例标识（与密钥提供器 instanceId 对齐，仅诊断用，不参与密钥派生）。 */
  installationId: string
  /** 初始化完成代数：每次成功写入业务元数据后递增，用于诊断。 */
  generation: number
  /**
   * 项目索引是否曾经成功写入过。
   * false 只代表「尚未创建任何项目元数据」（合法空安装）。
   * 一旦为 true，元数据文件缺失就是数据异常，而不是新安装。
   */
  projectIndex: {
    initialized: boolean
    schemaVersion: number
  }
  /** 长期记忆加密文件是否曾经成功写入（缺省视为 false，向后兼容旧状态）。 */
  memory?: {
    initialized: boolean
    schemaVersion: number
  }
  createdAt: number
  updatedAt: number
}

export type StorageStateReadResult =
  | { kind: 'absent' }
  | { kind: 'ok'; state: StorageStateRecord }
  | { kind: 'unsupported'; message: string }
  | { kind: 'corrupt'; message: string }

export function storageStatePath(rootDir: string): string {
  return join(rootDir, 'state', 'storage-state.json')
}

function validateStateRecord(parsed: unknown): StorageStateReadResult {
  if (typeof parsed !== 'object' || parsed === null) {
    return { kind: 'corrupt', message: '存储初始化状态格式无效' }
  }
  const record = parsed as Partial<StorageStateRecord>
  if (record.format !== STORAGE_STATE_FORMAT) {
    return { kind: 'corrupt', message: '存储初始化状态格式标识不匹配' }
  }
  if (record.schemaVersion !== STORAGE_STATE_SCHEMA_VERSION) {
    return {
      kind: 'unsupported',
      message: `存储初始化状态版本不支持：${String(record.schemaVersion)}`,
    }
  }
  const projectIndex = record.projectIndex as
    | { initialized?: unknown; schemaVersion?: unknown }
    | undefined
  if (
    typeof record.installationId !== 'string' ||
    record.installationId.length === 0 ||
    typeof record.generation !== 'number' ||
    !Number.isFinite(record.generation) ||
    record.generation < 0 ||
    !projectIndex ||
    typeof projectIndex.initialized !== 'boolean' ||
    typeof projectIndex.schemaVersion !== 'number'
  ) {
    return { kind: 'corrupt', message: '存储初始化状态字段无效' }
  }
  return {
    kind: 'ok',
    state: {
      format: STORAGE_STATE_FORMAT,
      schemaVersion: STORAGE_STATE_SCHEMA_VERSION,
      installationId: record.installationId,
      generation: record.generation,
      projectIndex: {
        initialized: projectIndex.initialized,
        schemaVersion: projectIndex.schemaVersion,
      },
      ...(record.memory && typeof record.memory === 'object'
        ? {
            memory: {
              initialized: (record.memory as { initialized?: unknown }).initialized === true,
              schemaVersion:
                typeof (record.memory as { schemaVersion?: unknown }).schemaVersion === 'number'
                  ? ((record.memory as { schemaVersion: number }).schemaVersion)
                  : 1,
            },
          }
        : {}),
      createdAt: typeof record.createdAt === 'number' ? record.createdAt : 0,
      updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
    },
  }
}

/** 只读读取状态文件；不自动创建、不修复、不覆盖。 */
export function readStorageState(rootDir: string): StorageStateReadResult {
  const path = storageStatePath(rootDir)
  if (!existsSync(path)) return { kind: 'absent' }
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { kind: 'absent' }
    return {
      kind: 'corrupt',
      message: `无法读取存储初始化状态：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { kind: 'corrupt', message: '存储初始化状态 JSON 损坏' }
  }
  return validateStateRecord(parsed)
}

export function writeStorageState(
  rootDir: string,
  state: StorageStateRecord,
  writeContext?: TransactionWriteContext | null,
): void {
  writeJsonAtomicDurable(
    storageStatePath(rootDir),
    state,
    writeContext ? { writeContext } : {},
  )
}

function nonEmptyDirEntry(dir: string, ignore: (name: string) => boolean = () => false): boolean {
  try {
    const st = statSync(dir)
    if (!st.isDirectory()) return false
    return readdirSync(dir).some((name) => !ignore(name))
  } catch {
    return false
  }
}

export interface EncryptedDataSignals {
  any: boolean
  metaFiles: boolean
  sessionData: boolean
  generationMarkers: boolean
  keyRegistry: boolean
  backups: boolean
  memory: boolean
  tasks: boolean
  analysis: boolean
  spool: boolean
}

/** 探测加密根目录内是否已存在任何业务数据/初始化痕迹（不读取内容）。 */
export function detectEncryptedData(rootDir: string): EncryptedDataSignals {
  const metaDir = join(rootDir, 'meta')
  const sessionsDir = join(rootDir, 'sessions')
  const markerDir = join(sessionsDir, '.session-generations')
  const metaFiles = nonEmptyDirEntry(metaDir)
  const sessionData = nonEmptyDirEntry(sessionsDir, (name) => name === '.session-generations')
  const generationMarkers = nonEmptyDirEntry(markerDir)
  let keyRegistry = false
  try {
    const keysDir = join(rootDir, 'keys')
    keyRegistry = readdirSync(keysDir).some((name) => name.includes('keys.json'))
  } catch {
    keyRegistry = false
  }
  const backups = nonEmptyDirEntry(join(rootDir, 'backups'))
  const memory = nonEmptyDirEntry(join(rootDir, 'memory'))
  const tasks = nonEmptyDirEntry(join(rootDir, 'tasks'))
  const analysis = nonEmptyDirEntry(join(rootDir, 'analysis'))
  const spool = nonEmptyDirEntry(join(rootDir, 'spool'))
  return {
    any:
      metaFiles ||
      sessionData ||
      generationMarkers ||
      keyRegistry ||
      backups ||
      memory ||
      tasks ||
      analysis ||
      spool,
    metaFiles,
    sessionData,
    generationMarkers,
    keyRegistry,
    backups,
    memory,
    tasks,
    analysis,
    spool,
  }
}

export interface CreateInitialStorageStateOptions {
  rootDir: string
  installationId: string
  now?: () => number
  writeContext?: TransactionWriteContext | null
}

/**
 * 真正空白安装时写入初始状态（projectIndex.initialized=false）。
 * 调用方必须先确认状态文件不存在且没有任何加密数据。
 */
export function createInitialStorageState(options: CreateInitialStorageStateOptions): StorageStateRecord {
  const now = options.now ?? Date.now
  const existing = readStorageState(options.rootDir)
  if (existing.kind !== 'absent') {
    throw new Error('存储初始化状态已存在或不可用，拒绝重新创建')
  }
  const signals = detectEncryptedData(options.rootDir)
  if (signals.any) {
    throw new Error('检测到已有加密数据但缺少初始化状态，拒绝按新安装初始化')
  }
  const ts = now()
  const state: StorageStateRecord = {
    format: STORAGE_STATE_FORMAT,
    schemaVersion: STORAGE_STATE_SCHEMA_VERSION,
    installationId: options.installationId,
    generation: 0,
    projectIndex: { initialized: false, schemaVersion: 1 },
    createdAt: ts,
    updatedAt: ts,
  }
  writeStorageState(options.rootDir, state, options.writeContext)
  return state
}

/** 首次写入项目索引前，把初始化完成标记持久化（先落状态再写数据）。 */
export function markProjectIndexInitialized(
  rootDir: string,
  installationId: string,
  now: () => number = Date.now,
  writeContext?: TransactionWriteContext | null,
): StorageStateRecord {
  const existing = readStorageState(rootDir)
  if (existing.kind !== 'ok') {
    throw new Error('存储初始化状态不可用，拒绝写入项目元数据')
  }
  if (existing.state.installationId !== installationId) {
    throw new Error('存储初始化状态与当前安装实例不匹配')
  }
  if (existing.state.projectIndex.initialized) return existing.state
  const next: StorageStateRecord = {
    ...existing.state,
    projectIndex: { ...existing.state.projectIndex, initialized: true },
    updatedAt: now(),
  }
  writeStorageState(rootDir, next, writeContext)
  return next
}

/** 成功写入业务元数据后递增 generation（诊断用，失败不覆盖已成功的数据）。 */
export function bumpStorageGeneration(
  rootDir: string,
  now: () => number = Date.now,
  writeContext?: TransactionWriteContext | null,
): StorageStateRecord | null {
  const existing = readStorageState(rootDir)
  if (existing.kind !== 'ok') return null
  const next: StorageStateRecord = {
    ...existing.state,
    generation: existing.state.generation + 1,
    updatedAt: now(),
  }
  writeStorageState(rootDir, next, writeContext)
  return next
}

/** 首次写入加密长期记忆前把初始化完成标记持久化（先落状态再写数据）。 */
export function markMemoryInitialized(
  rootDir: string,
  installationId: string,
  now: () => number = Date.now,
  writeContext?: TransactionWriteContext | null,
): StorageStateRecord {
  const existing = readStorageState(rootDir)
  if (existing.kind !== 'ok') {
    throw new Error('存储初始化状态不可用，拒绝写入加密长期记忆')
  }
  if (existing.state.installationId !== installationId) {
    throw new Error('存储初始化状态与当前安装实例不匹配，拒绝写入加密长期记忆')
  }
  if (existing.state.memory?.initialized) return existing.state
  const next: StorageStateRecord = {
    ...existing.state,
    memory: { initialized: true, schemaVersion: 1 },
    updatedAt: now(),
  }
  writeStorageState(rootDir, next, writeContext)
  return next
}
