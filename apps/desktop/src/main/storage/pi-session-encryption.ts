/**
 * 第二十轮：Pi SDK 会话记录的加密持久化（仅 isolated-test 隔离实验模式）。
 *
 * 背景：Pi SDK 1.10 的 SessionManager 没有可注入的存储抽象，文件模式会写明文
 * JSONL；公开的内存模式（`SessionManager.inMemory`）不落盘，配合公开 API
 * `getHeader()/getEntries()` 即可由 Nioma 接管持久化。本模块是运行在
 * utilityProcess 中的加密存储层，不修改 node_modules、不触碰 Pi 私有字段。
 *
 * 复用现有隔离加密基建：
 * - `EncryptedAppendLog`：单条追加 O(1) 的加密追加日志（AES-256-GCM 信封、
 *   AAD 绑定 purpose/instance/sessionId#序号、fsync、所有权锁、索引可重建）；
 * - `FileKeyProvider` + `MockSystemKeyring`（isolated-test 根密钥来自环境变量，
 *   不写日志/不落明文；真实系统钥匙串仍未验证，因此其它模式一律拒绝启用）；
 * - `writeJsonAtomicDurable`：写入原子持久化（临时文件 + fsync + rename）。
 *
 * 记录格式（每条记录是一个加密信封，明文头只含非敏感元数据）：
 * - header 记录：`{ kind:'header', sessionId, header }`（Pi session header）；
 * - entry 记录：`{ kind:'entry', sessionId, index, entry }`（严格顺序，index 从 0 递增）；
 * - checkpoint 记录：`{ kind:'checkpoint', sessionId, entries, chain, leafId?, at }`；
 *   `chain` 是从 header 开始、逐条 entry JSON 的 SHA-256 链，用于发现记录缺失/篡改。
 *
 * 存在性标记（与事件存储 `transcript.meta.json` 同类，只含非敏感元数据）：
 * - `pending`：首次创建前写入；失败/中断不会留下“看似正常”的已激活记录；
 * - `active`：已提交（committedEntries / committedChain 是外部锚点），用于区分
 *   “从未有过会话记录”与“已有记录丢失/被截断”，缺失时绝不静默当空会话；
 * - 标记损坏/格式不支持/会话不匹配一律显式失败。
 *
 * 恢复语义：
 * - 尾部不完整帧（崩溃中断写入，未被确认）在可写打开时显式修复并记录字节数；
 * - 记录篡改/中间缺失/校验链不匹配/已提交记录被截断 → 显式失败，不返回部分历史；
 * - 密钥不可用/不匹配 → 显式失败，绝不返回空、绝不改写旧密文、绝不回退明文。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  AppendLogError,
  EncryptedAppendLog,
  type AppendLogCheckpointHooks,
} from './prototype/encrypted-append-store'
import { writeJsonAtomicDurable, sha256Hex } from './prototype/durable-fs'
import type { TransactionWriteContext } from './transaction-write-observer.ts'
import { withStorageWriteTransaction } from './prototype/write-coordinator'
import { EnvelopeError } from './prototype/envelope'
import { FileKeyProvider, KeyError, MockSystemKeyring, type KeyProviderOptions } from './prototype/key-provider'
import { assessEncryptedStorageStartup } from './encrypted-experiment'
import { readStorageState } from './prototype/storage-state'

export const PI_TRANSCRIPT_FORMAT = 'nioma-pi-transcript'
export const PI_TRANSCRIPT_RECORD_VERSION = 1
export const PI_TRANSCRIPT_MARKER_FORMAT = 'nioma-pi-transcript-meta'
export const PI_TRANSCRIPT_MARKER_VERSION = 1
export const PI_TRANSCRIPT_PURPOSE = 'pi-transcript'
const DEFAULT_CHECKPOINT_EVERY = 100

export type PiTranscriptErrorCode =
  | 'PI_TRANSCRIPT_CORRUPT'
  | 'PI_TRANSCRIPT_TRUNCATED'
  | 'PI_TRANSCRIPT_MISSING'
  | 'PI_TRANSCRIPT_KEY_UNAVAILABLE'
  | 'PI_TRANSCRIPT_READ_FAILED'
  | 'PI_TRANSCRIPT_WRITE_FAILED'
  | 'PI_TRANSCRIPT_LOCKED'
  | 'PI_TRANSCRIPT_MODE_BLOCKED'
  | 'PI_TRANSCRIPT_FORMAT_UNSUPPORTED'

export class PiTranscriptError extends Error {
  readonly code: PiTranscriptErrorCode
  readonly detail: string
  readonly causeCode?: string
  readonly retryable: boolean
  constructor(
    code: PiTranscriptErrorCode,
    message: string,
    options: { causeCode?: string; retryable?: boolean } = {},
  ) {
    super(`${code}: ${message}`)
    this.name = 'PiTranscriptError'
    this.code = code
    this.detail = message
    this.causeCode = options.causeCode
    this.retryable = options.retryable ?? false
  }
}

export interface PiTranscriptHeader {
  type: 'session'
  version?: number
  id: string
  timestamp?: string
  cwd: string
  parentSession?: string
  [key: string]: unknown
}

export interface PiTranscriptEntry {
  type: string
  id: string
  parentId: string | null
  timestamp?: string
  [key: string]: unknown
}

export interface PiTranscriptMarkerRecord {
  format: typeof PI_TRANSCRIPT_MARKER_FORMAT
  version: number
  sessionId: string
  state: 'pending' | 'active'
  createdAt: number
  activatedAt?: number
  updatedAt?: number
  /** 已提交 entry 数（外部锚点；崩溃后少于该值即视为截断）。 */
  committedEntries?: number
  /** 已提交前缀的链摘要（不包含明文，仅 SHA-256 十六进制）。 */
  committedChain?: string | null
}

export type PiTranscriptPresence =
  | 'none'
  | 'pending-empty'
  | 'present'
  | 'missing'
  | 'inconsistent'
  | 'corrupt'
  | 'unsupported'
  | 'unavailable'

export interface PiTranscriptInspection {
  presence: PiTranscriptPresence
  marker?: PiTranscriptMarkerRecord
  reason?: string
}

export interface LoadedPiTranscript {
  sessionId: string
  header: PiTranscriptHeader
  entries: PiTranscriptEntry[]
  /** 追加日志中的记录总数（header + entry + checkpoint）。 */
  recordCount: number
  chain: string
  marker: PiTranscriptMarkerRecord
  checkpoints: Array<{ entries: number; chain: string; leafId?: string | null; at?: number }>
  incompleteTail?: { offset: number; bytes: number }
  repairedTailBytes?: number
}

export interface PiTranscriptStoreOptions {
  /** 加密根目录（`<configDir>/encrypted-experiment`）。 */
  rootDir: string
  provider: FileKeyProvider
  purpose?: string
  syncMode?: 'each' | 'close'
  now?: () => number
  checkpointEvery?: number
  hooks?: AppendLogCheckpointHooks
  maxFrameBytes?: number
  /** 仅迁移事务传入的实例级写入归属上下文。 */
  writeContext?: TransactionWriteContext | null
}

export interface PiSessionEncryptionConfig {
  mode: 'plaintext' | 'encrypted' | 'blocked'
  rootDir: string
  provider?: FileKeyProvider
  reason?: string
  code?: string
  decision?: string
}


/**
 * Pi 会话记录使用的密钥提供器包装：
 * - 已存在的数据密钥读取走无锁路径（getOrCreateKey(create:false)），避免主进程
 *   与 utilityProcess 同时写会话/事件时争抢密钥注册表锁；
 * - 仅在首次创建密钥时使用注册表锁，并对短时占用做有限重试后明确失败。
 * 不改变 FileKeyProvider 的既有语义，其它调用方仍按原方式工作。
 */
export class PiTranscriptKeyProvider extends FileKeyProvider {
  constructor(options: KeyProviderOptions) {
    super(options)
  }

  override getOrCreateKey(
    purpose: string,
    options: { create?: boolean } = {},
  ): ReturnType<FileKeyProvider['getOrCreateKey']> {
    try {
      return super.getOrCreateKey(purpose, { create: false })
    } catch (error) {
      if (!(error instanceof KeyError) || error.code !== 'KEY_MISSING') throw error
      if (options.create === false) throw error
    }
    let lastError: unknown
    for (let attempt = 0; attempt < 25; attempt += 1) {
      try {
        return super.getOrCreateKey(purpose, { create: true })
      } catch (error) {
        lastError = error
        const busy =
          error instanceof KeyError &&
          error.code === 'KEY_UNAVAILABLE' &&
          typeof error.reason === 'string' &&
          error.reason.includes('busy')
        if (!busy || attempt === 24) throw error
        // 同步等待 20ms 后重试（运行在 utilityProcess/主进程的同步追加路径上）
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
    }
    throw lastError
  }
}

function isSafeSessionId(sessionId: string): boolean {
  return (
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    sessionId.length <= 256 &&
    sessionId !== '.' &&
    sessionId !== '..' &&
    !sessionId.includes('/') &&
    !sessionId.includes('\\') &&
    !/[\u0000-\u001f\u007f]/.test(sessionId)
  )
}

function assertSessionId(sessionId: string): void {
  if (!isSafeSessionId(sessionId)) {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '会话标识无效')
  }
}

function transcriptDir(rootDir: string, sessionId: string): string {
  // 独立于会话事件日志目录（sessions/<id>）：避免会话日志的存在性探测把
  // Pi 记录目录误判为“缺失的事件日志残留”，也便于分叉目标先写记录后建事件。
  return join(resolve(rootDir), 'pi-transcripts', sessionId)
}
function transcriptFilePath(rootDir: string, sessionId: string): string {
  return join(transcriptDir(rootDir, sessionId), 'transcript.append.enc')
}
function transcriptMarkerPath(rootDir: string, sessionId: string): string {
  return join(transcriptDir(rootDir, sessionId), 'transcript.meta.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateHeader(value: unknown): PiTranscriptHeader {
  if (!isRecord(value)) {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '会话 header 不是对象')
  }
  if (value.type !== 'session') {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '会话 header 类型无效')
  }
  if (typeof value.id !== 'string' || value.id.length === 0) {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '会话 header 缺少 id')
  }
  if (typeof value.cwd !== 'string' || value.cwd.length === 0) {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '会话 header 缺少 cwd')
  }
  if (value.timestamp !== undefined && typeof value.timestamp !== 'string') {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '会话 header timestamp 无效')
  }
  if (value.version !== undefined && typeof value.version !== 'number') {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '会话 header version 无效')
  }
  if (value.parentSession !== undefined && typeof value.parentSession !== 'string') {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '会话 header parentSession 无效')
  }
  return value as PiTranscriptHeader
}

function validateEntry(
  value: unknown,
  seenIds: Set<string>,
): PiTranscriptEntry {
  if (!isRecord(value)) {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '会话 entry 不是对象')
  }
  if (typeof value.type !== 'string' || value.type.length === 0) {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '会话 entry 缺少 type')
  }
  if (typeof value.id !== 'string' || value.id.length === 0) {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '会话 entry 缺少 id')
  }
  if (value.parentId !== null && typeof value.parentId !== 'string') {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', `会话 entry ${value.id} 的 parentId 无效`)
  }
  if (seenIds.has(value.id)) {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', `会话 entry id 重复：${value.id}`)
  }
  if (typeof value.parentId === 'string' && !seenIds.has(value.parentId)) {
    throw new PiTranscriptError(
      'PI_TRANSCRIPT_CORRUPT',
      `会话 entry ${value.id} 引用了不存在或尚未出现的父记录 ${value.parentId}`,
    )
  }
  if (value.timestamp !== undefined && typeof value.timestamp !== 'string') {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', `会话 entry ${value.id} 的 timestamp 无效`)
  }
  return value as PiTranscriptEntry
}

function mapError(error: unknown, phase: 'read' | 'write'): PiTranscriptError {
  if (error instanceof PiTranscriptError) return error
  if (error instanceof KeyError) {
    return new PiTranscriptError('PI_TRANSCRIPT_KEY_UNAVAILABLE', error.message, {
      causeCode: error.code,
      retryable: error.code === 'KEY_UNAVAILABLE' || error.code === 'KEY_DENIED',
    })
  }
  if (error instanceof EnvelopeError) {
    return new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', `密文信封校验失败：${error.message}`, {
      causeCode: error.code,
    })
  }
  if (error instanceof AppendLogError) {
    switch (error.code) {
      case 'LOCKED':
        return new PiTranscriptError('PI_TRANSCRIPT_LOCKED', error.message, {
          causeCode: error.code,
          retryable: true,
        })
      case 'INCOMPLETE_TAIL':
        return new PiTranscriptError('PI_TRANSCRIPT_TRUNCATED', error.message, {
          causeCode: error.code,
          retryable: true,
        })
      case 'FORMAT_UNSUPPORTED':
        return new PiTranscriptError('PI_TRANSCRIPT_FORMAT_UNSUPPORTED', error.message, {
          causeCode: error.code,
        })
      case 'CORRUPT':
      case 'INTEGRITY_FAILED':
      case 'RECORD_SESSION_MISMATCH':
      case 'SESSION_MISMATCH':
        return new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', error.message, {
          causeCode: error.code,
        })
      case 'RESTORE_CONFLICT':
        return new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', error.message, {
          causeCode: error.code,
        })
      case 'OWNERSHIP_LOST':
        return new PiTranscriptError(
          phase === 'write' ? 'PI_TRANSCRIPT_WRITE_FAILED' : 'PI_TRANSCRIPT_READ_FAILED',
          error.message,
          { causeCode: error.code, retryable: true },
        )
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  const causeCode =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : undefined
  return new PiTranscriptError(
    phase === 'write' ? 'PI_TRANSCRIPT_WRITE_FAILED' : 'PI_TRANSCRIPT_READ_FAILED',
    message,
    { ...(causeCode ? { causeCode } : {}) },
  )
}

/**
 * 解析运行时的 Pi 会话加密模式（与 main 的实验解析器采用同一隔离门禁）。
 * - `plaintext`：未启用实验（默认路径，行为完全不变）；
 * - `blocked`：实验配置不完整/状态异常（fail-closed，禁止以明文读写会话记录）；
 * - `encrypted`：isolated-test 且权威状态正常，返回 rootDir 与密钥提供器。
 */
export function resolvePiSessionEncryption(options: {
  env?: NodeJS.ProcessEnv
  configDir: string
}): PiSessionEncryptionConfig {
  const env = options.env ?? process.env
  const assessment = assessEncryptedStorageStartup({
    env,
    configDir: options.configDir,
  })
  if (assessment.mode === 'plaintext') {
    return {
      mode: 'plaintext',
      rootDir: assessment.rootDir,
      reason: assessment.reason,
      decision: assessment.decision,
    }
  }
  if (assessment.mode === 'blocked') {
    return {
      mode: 'blocked',
      rootDir: assessment.rootDir,
      reason: assessment.reason,
      code: assessment.code ?? 'PI_TRANSCRIPT_MODE_BLOCKED',
      decision: assessment.decision,
    }
  }
  // 与 main 启动解析器一致：迁移未完成 / 恢复待处理时整体阻塞，不进入加密写入。
  const rootDir = assessment.rootDir
  if (existsSync(join(rootDir, 'migration-state.json'))) {
    try {
      const migration = JSON.parse(
        readFileSync(join(rootDir, 'migration-state.json'), 'utf8'),
      ) as { state?: unknown }
      if (migration.state !== 'completed') {
        return {
          mode: 'blocked',
          rootDir,
          reason: '检测到未完成的加密迁移状态；在恢复完成前禁止读写 Pi 会话记录',
          code: 'MIGRATION_INCOMPLETE',
          decision: 'encrypted-migration-incomplete',
        }
      }
    } catch {
      return {
        mode: 'blocked',
        rootDir,
        reason: '加密迁移状态文件损坏；禁止读写 Pi 会话记录',
        code: 'MIGRATION_INCOMPLETE',
        decision: 'encrypted-migration-incomplete',
      }
    }
  }
  try {
    // 恢复暂存/恢复锁存在时禁止写入（与 main 一致）。
    const entries = readdirSync(rootDir)
    if (entries.some((name) => name.startsWith('.restore-tmp-') || name.endsWith('.nioma-restore-lock'))) {
      return {
        mode: 'blocked',
        rootDir,
        reason: '检测到中断的恢复暂存或恢复锁；在恢复完成前禁止读写 Pi 会话记录',
        code: 'RESTORE_PENDING',
        decision: 'encrypted-backup-pending',
      }
    }
  } catch {
    /* 根目录不可读时由后续密钥/日志打开显式失败 */
  }
  const stateInfo = readStorageState(rootDir)
  if (stateInfo.kind !== 'ok') {
    return {
      mode: 'blocked',
      rootDir,
      reason:
        stateInfo.kind === 'absent'
          ? '加密存储初始化状态缺失，拒绝以实验模式读写 Pi 会话记录'
          : stateInfo.message,
      code: stateInfo.kind === 'absent' ? 'STORAGE_STATE_MISSING' : 'STORAGE_STATE_INVALID',
      decision: 'encrypted-state-missing',
    }
  }
  const rootKeyHex = env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
  if (!/^[0-9a-fA-F]{64}$/.test(rootKeyHex)) {
    return {
      mode: 'blocked',
      rootDir,
      reason: 'isolated-test 模式缺少有效的 32 字节十六进制测试根密钥',
      code: 'KEY_UNAVAILABLE',
      decision: 'encrypted-key-unavailable',
    }
  }
  try {
    const keyring = new MockSystemKeyring(
      'nioma-encryption-experiment',
      Buffer.from(rootKeyHex, 'hex'),
    )
    const provider = new PiTranscriptKeyProvider({
      dataDir: join(rootDir, 'keys'),
      keyring,
      namespace: 'experiment',
    })
    return { mode: 'encrypted', rootDir, provider, decision: 'encrypted-ready' }
  } catch (error) {
    return {
      mode: 'blocked',
      rootDir,
      reason: `无法初始化 Pi 会话记录的密钥提供器：${error instanceof Error ? error.message : String(error)}`,
      code: error instanceof KeyError ? error.code : 'KEY_UNAVAILABLE',
      decision: 'encrypted-key-unavailable',
    }
  }
}

interface MarkerRead {
  kind: 'absent' | 'ok' | 'corrupt' | 'unsupported' | 'mismatch' | 'unavailable'
  record?: PiTranscriptMarkerRecord
  reason?: string
}

function readMarker(rootDir: string, sessionId: string): MarkerRead {
  const path = transcriptMarkerPath(rootDir, sessionId)
  try {
    const st = statSync(path)
    if (!st.isFile()) return { kind: 'corrupt', reason: 'Pi 会话标记不是普通文件' }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' }
    return {
      kind: 'unavailable',
      reason: `无法访问 Pi 会话标记（${code ?? 'unknown'}）`,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return {
      kind: 'corrupt',
      reason: `Pi 会话标记不可读或 JSON 损坏：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!isRecord(parsed)) return { kind: 'corrupt', reason: 'Pi 会话标记格式无效' }
  if (parsed.format !== PI_TRANSCRIPT_MARKER_FORMAT) {
    return { kind: 'corrupt', reason: 'Pi 会话标记格式标识不匹配' }
  }
  if (parsed.version !== PI_TRANSCRIPT_MARKER_VERSION) {
    return { kind: 'unsupported', reason: `Pi 会话标记版本不支持：${String(parsed.version)}` }
  }
  if (parsed.sessionId !== sessionId) {
    return { kind: 'mismatch', reason: 'Pi 会话标记与 sessionId 不一致' }
  }
  if (parsed.state !== 'pending' && parsed.state !== 'active') {
    return { kind: 'corrupt', reason: 'Pi 会话标记状态无效' }
  }
  if (typeof parsed.createdAt !== 'number' || !Number.isFinite(parsed.createdAt)) {
    return { kind: 'corrupt', reason: 'Pi 会话标记缺少创建时间' }
  }
  if (parsed.state === 'active') {
    if (
      typeof parsed.committedEntries !== 'number' ||
      !Number.isInteger(parsed.committedEntries) ||
      parsed.committedEntries < 0 ||
      (parsed.committedChain !== null && typeof parsed.committedChain !== 'string') ||
      (typeof parsed.committedChain === 'string' && !/^[0-9a-f]{64}$/.test(parsed.committedChain))
    ) {
      return { kind: 'corrupt', reason: 'Pi 会话标记的已提交锚点无效' }
    }
    if (parsed.committedEntries > 0 && typeof parsed.committedChain !== 'string') {
      return { kind: 'corrupt', reason: 'Pi 会话标记缺少已提交链摘要' }
    }
  }
  return { kind: 'ok', record: parsed as unknown as PiTranscriptMarkerRecord }
}

function writeMarker(
  rootDir: string,
  marker: PiTranscriptMarkerRecord,
  writeContext?: TransactionWriteContext | null,
): void {
  writeJsonAtomicDurable(
    transcriptMarkerPath(rootDir, marker.sessionId),
    marker,
    writeContext ? { writeContext } : {},
  )
}


/** 仅检查加密追加日志是否只有明文头行（0 条记录），用于区分 pending 空日志与有记录日志。 */
function logHasNoRecords(filePath: string): boolean {
  try {
    const stat = statSync(filePath)
    if (!stat.isFile() || stat.size === 0) return false
    const text = readFileSync(filePath, 'utf8')
    const newline = text.indexOf('\n')
    return newline >= 0 && newline === text.length - 1
  } catch {
    return false
  }
}

function chainOfHeader(header: PiTranscriptHeader): string {
  return sha256Hex(JSON.stringify(header))
}
function chainOfEntry(previous: string, entry: PiTranscriptEntry): string {
  return sha256Hex(`${previous}\n${JSON.stringify(entry)}`)
}

interface ParsedLog {
  header: PiTranscriptHeader
  entries: PiTranscriptEntry[]
  recordCount: number
  chain: string
  checkpoints: Array<{ entries: number; chain: string; leafId?: string | null; at?: number }>
  incompleteTail?: { offset: number; bytes: number }
}

function parseLogRecords(
  log: EncryptedAppendLog,
  sessionId: string,
  marker: PiTranscriptMarkerRecord | undefined,
): ParsedLog {
  const info = log.info
  const incompleteTail = info.incompleteTail
  let header: PiTranscriptHeader | null = null
  let chain = ''
  const entries: PiTranscriptEntry[] = []
  const seen = new Set<string>()
  const checkpoints: ParsedLog['checkpoints'] = []
  let recordIndex = 0
  let chainAtCommitted: string | null = null
  const committedEntries = marker?.state === 'active' ? marker.committedEntries ?? 0 : 0
  if (marker?.state === 'active') {
    if (marker.committedEntries === 0) chainAtCommitted = ''
    if (committedEntries > 0 && marker.committedChain === undefined) {
      throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', 'Pi 会话标记缺少已提交链摘要')
    }
  }

  for (const { index, record } of log.iterateAll()) {
    recordIndex = index + 1
    if (!isRecord(record)) {
      throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', `Pi 会话记录 #${index} 不是对象`)
    }
    if (record.sessionId !== sessionId) {
      throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', `Pi 会话记录 #${index} 所属会话不匹配`)
    }
    const kind = record.kind
    if (kind === 'header') {
      if (recordIndex !== 1) {
        throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', 'Pi 会话 header 记录位置无效')
      }
      if (record.v !== PI_TRANSCRIPT_RECORD_VERSION) {
        throw new PiTranscriptError(
          'PI_TRANSCRIPT_FORMAT_UNSUPPORTED',
          `Pi 会话记录版本不支持：${String(record.v)}`,
        )
      }
      header = validateHeader(record.header)
      chain = chainOfHeader(header)
      if (committedEntries === 0) chainAtCommitted = chain
      continue
    }
    if (!header) {
      throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', 'Pi 会话记录缺少 header')
    }
    if (kind === 'entry') {
      if (record.index !== entries.length) {
        throw new PiTranscriptError(
          'PI_TRANSCRIPT_CORRUPT',
          `Pi 会话 entry 序号不连续（期望 ${entries.length}，实际 ${String(record.index)}）`,
        )
      }
      const entry = validateEntry(record.entry, seen)
      seen.add(entry.id)
      entries.push(entry)
      chain = chainOfEntry(chain, entry)
      if (entries.length === committedEntries) chainAtCommitted = chain
      continue
    }
    if (kind === 'checkpoint') {
      if (
        typeof record.entries !== 'number' ||
        record.entries !== entries.length ||
        typeof record.chain !== 'string' ||
        record.chain !== chain
      ) {
        throw new PiTranscriptError(
          'PI_TRANSCRIPT_CORRUPT',
          `Pi 会话 checkpoint 校验失败（记录条数或链摘要不匹配）`,
        )
      }
      checkpoints.push({
        entries: record.entries,
        chain: record.chain,
        ...(record.leafId === undefined ? {} : { leafId: record.leafId as string | null }),
        ...(typeof record.at === 'number' ? { at: record.at } : {}),
      })
      continue
    }
    throw new PiTranscriptError(
      'PI_TRANSCRIPT_FORMAT_UNSUPPORTED',
      `未知的 Pi 会话记录类型：${String(kind)}`,
    )
  }

  if (!header) {
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', 'Pi 会话日志为空（缺少 header 记录）')
  }
  if (recordIndex !== info.recordCount) {
    throw new PiTranscriptError(
      'PI_TRANSCRIPT_CORRUPT',
      `Pi 会话记录数与日志索引不一致（索引 ${info.recordCount}，实际 ${recordIndex}）`,
    )
  }
  if (marker?.state === 'active') {
    const committed = marker.committedEntries ?? 0
    if (entries.length < committed) {
      throw new PiTranscriptError(
        'PI_TRANSCRIPT_TRUNCATED',
        `Pi 会话已提交 ${committed} 条记录，但日志仅能恢复 ${entries.length} 条，拒绝按截断历史继续`,
      )
    }
    if (chainAtCommitted === null || chainAtCommitted !== (marker.committedChain ?? '')) {
      throw new PiTranscriptError(
        'PI_TRANSCRIPT_CORRUPT',
        'Pi 会话已提交前缀的链摘要不匹配（记录可能被替换或篡改）',
      )
    }
  }
  return {
    header,
    entries,
    recordCount: recordIndex,
    chain,
    checkpoints,
    ...(incompleteTail ? { incompleteTail } : {}),
  }
}

export class EncryptedPiTranscriptStore {
  readonly rootDir: string
  readonly provider: FileKeyProvider
  readonly purpose: string
  readonly syncMode: 'each' | 'close'
  readonly now: () => number
  readonly checkpointEvery: number
  readonly hooks: AppendLogCheckpointHooks | undefined
  readonly maxFrameBytes: number | undefined
  readonly writeContext: TransactionWriteContext | null

  constructor(options: PiTranscriptStoreOptions) {
    this.rootDir = resolve(options.rootDir)
    this.provider = options.provider
    this.purpose = options.purpose ?? PI_TRANSCRIPT_PURPOSE
    this.syncMode = options.syncMode ?? 'each'
    this.now = options.now ?? Date.now
    this.checkpointEvery = Math.max(0, Math.floor(options.checkpointEvery ?? DEFAULT_CHECKPOINT_EVERY))
    this.hooks = options.hooks
    this.maxFrameBytes = options.maxFrameBytes
    this.writeContext = options.writeContext ?? null
  }

  transcriptPath(sessionId: string): string {
    assertSessionId(sessionId)
    return transcriptFilePath(this.rootDir, sessionId)
  }

  markerPath(sessionId: string): string {
    assertSessionId(sessionId)
    return transcriptMarkerPath(this.rootDir, sessionId)
  }

  /** 只读探测会话记录状态（不读取/解密记录内容）。 */
  inspect(sessionId: string): PiTranscriptInspection {
    assertSessionId(sessionId)
    const marker = readMarker(this.rootDir, sessionId)
    const filePath = transcriptFilePath(this.rootDir, sessionId)
    let fileExists = false
    try {
      const st = statSync(filePath)
      if (!st.isFile()) {
        return { presence: 'corrupt', reason: 'Pi 会话记录路径不是普通文件' }
      }
      fileExists = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { presence: 'unavailable', reason: `无法访问 Pi 会话记录（${code ?? 'unknown'}）` }
      }
    }
    if (marker.kind === 'corrupt') return { presence: 'corrupt', reason: marker.reason }
    if (marker.kind === 'unsupported') return { presence: 'unsupported', reason: marker.reason }
    if (marker.kind === 'mismatch') return { presence: 'inconsistent', reason: marker.reason }
    if (marker.kind === 'unavailable') return { presence: 'unavailable', reason: marker.reason }
    if (marker.kind === 'absent') {
      if (fileExists) {
        return {
          presence: 'inconsistent',
          reason: '存在加密会话记录但缺少存在性标记，拒绝按新会话处理',
        }
      }
      return { presence: 'none' }
    }
    const record = marker.record!
    if (record.state === 'pending') {
      if (!fileExists || logHasNoRecords(filePath)) {
        return { presence: 'pending-empty', marker: record }
      }
      return { presence: 'present', marker: record }
    }
    if (!fileExists) {
      return {
        presence: 'missing',
        marker: record,
        reason: 'Pi 会话标记为已激活，但加密会话记录文件缺失',
      }
    }
    return { presence: 'present', marker: record }
  }

  hasTranscript(sessionId: string): boolean {
    const state = this.inspect(sessionId).presence
    return state === 'present' || state === 'missing' || state === 'inconsistent' || state === 'corrupt' || state === 'unsupported' || state === 'unavailable'
  }

  private openLog(
    sessionId: string,
    access: 'read' | 'write',
    create: boolean,
  ): EncryptedAppendLog {
    const filePath = transcriptFilePath(this.rootDir, sessionId)
    try {
      return EncryptedAppendLog.open({
        filePath,
        sessionId,
        provider: this.provider,
        purpose: this.purpose,
        syncMode: this.syncMode,
        now: this.now,
        access,
        create,
        ...(this.hooks ? { hooks: this.hooks } : {}),
        ...(this.maxFrameBytes !== undefined ? { maxFrameBytes: this.maxFrameBytes } : {}),
        ...(this.writeContext ? { writeContext: this.writeContext } : {}),
      })
    } catch (error) {
      throw mapError(error, access === 'write' ? 'write' : 'read')
    }
  }

  private loadWithLog(
    sessionId: string,
    log: EncryptedAppendLog,
    marker: PiTranscriptMarkerRecord | undefined,
  ): ParsedLog {
    try {
      return parseLogRecords(log, sessionId, marker)
    } catch (error) {
      throw mapError(error, 'read')
    }
  }

  /**
   * 只读加载完整会话记录。返回 null 表示从未有过记录（合法新会话）。
   * 缺失/损坏/密钥不可用/截断均显式抛错，不返回空历史。
   */
  readTranscript(sessionId: string): LoadedPiTranscript | null {
    const inspection = this.inspect(sessionId)
    switch (inspection.presence) {
      case 'none':
      case 'pending-empty':
        return null
      case 'missing':
        throw new PiTranscriptError('PI_TRANSCRIPT_MISSING', inspection.reason ?? 'Pi 会话记录缺失')
      case 'inconsistent':
        throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', inspection.reason ?? 'Pi 会话记录状态不一致')
      case 'corrupt':
        throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', inspection.reason ?? 'Pi 会话记录已损坏')
      case 'unsupported':
        throw new PiTranscriptError(
          'PI_TRANSCRIPT_FORMAT_UNSUPPORTED',
          inspection.reason ?? 'Pi 会话记录格式不支持',
        )
      case 'unavailable':
        throw new PiTranscriptError('PI_TRANSCRIPT_READ_FAILED', inspection.reason ?? 'Pi 会话记录不可访问')
      case 'present':
        break
    }
    const log = this.openLog(sessionId, 'read', false)
    try {
      const parsed = this.loadWithLog(sessionId, log, inspection.marker)
      return this.toLoaded(sessionId, parsed, inspection.marker!)
    } catch (error) {
      throw mapError(error, 'read')
    } finally {
      log.close()
    }
  }

  private toLoaded(
    sessionId: string,
    parsed: ParsedLog,
    marker: PiTranscriptMarkerRecord,
    repairedTailBytes?: number,
  ): LoadedPiTranscript {
    return {
      sessionId,
      header: parsed.header,
      entries: parsed.entries,
      recordCount: parsed.recordCount,
      chain: parsed.chain,
      marker,
      checkpoints: parsed.checkpoints,
      ...(parsed.incompleteTail ? { incompleteTail: parsed.incompleteTail } : {}),
      ...(repairedTailBytes !== undefined ? { repairedTailBytes } : {}),
    }
  }

  /**
   * 重新打开已存在的会话记录并持有写锁；同时读取/校验完整历史。
   * 尾部不完整帧在此显式修复（未确认写入），修复字节数记录在返回对象上。
   */
  openExistingWriter(sessionId: string, known?: LoadedPiTranscript): EncryptedPiTranscriptWriter {
    const inspection = this.inspect(sessionId)
    if (inspection.presence === 'missing') {
      throw new PiTranscriptError('PI_TRANSCRIPT_MISSING', inspection.reason ?? 'Pi 会话记录缺失')
    }
    if (inspection.presence === 'corrupt') {
      throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', inspection.reason ?? 'Pi 会话记录已损坏')
    }
    if (inspection.presence === 'unsupported') {
      throw new PiTranscriptError(
        'PI_TRANSCRIPT_FORMAT_UNSUPPORTED',
        inspection.reason ?? 'Pi 会话记录格式不支持',
      )
    }
    if (inspection.presence !== 'present') {
      throw new PiTranscriptError(
        'PI_TRANSCRIPT_MISSING',
        inspection.reason ?? 'Pi 会话记录不存在',
      )
    }
    const log = this.openLog(sessionId, 'write', false)
    try {
      const info = log.info
      let repairedTailBytes: number | undefined
      if (info.incompleteTail) {
        const repair = log.repairIncompleteTail()
        repairedTailBytes = repair.truncatedBytes
      }
      if (known && log.info.recordCount !== known.recordCount) {
        throw new PiTranscriptError(
          'PI_TRANSCRIPT_CORRUPT',
          `Pi 会话记录在读取后发生变化（读取 ${known.recordCount} 条，当前 ${log.info.recordCount} 条），拒绝基于过期状态写入`,
          { retryable: true },
        )
      }
      const marker = inspection.marker!
      const parsed = known
        ? {
            header: known.header,
            entries: known.entries,
            recordCount: known.recordCount,
            chain: known.chain,
            checkpoints: known.checkpoints,
          }
        : this.loadWithLog(sessionId, log, marker)
      const loaded = known
        ? {
            ...known,
            ...(repairedTailBytes !== undefined ? { repairedTailBytes } : {}),
          }
        : this.toLoaded(sessionId, parsed, marker, repairedTailBytes)
      return new EncryptedPiTranscriptWriter({
        store: this,
        sessionId,
        log,
        marker,
        parsed,
        loaded,
        ...(repairedTailBytes !== undefined ? { repairedTailBytes } : {}),
      })
    } catch (error) {
      try {
        log.close()
      } catch {
        /* ignore */
      }
      throw mapError(error, 'write')
    }
  }

  /**
   * 创建新的会话记录写入器（marker 先进入 pending，只有 commit() 成功后激活）。
   * 若已存在 pending 但 0 条记录的空日志，可直接复用继续写；已有记录则拒绝覆盖。
   */
  createWriter(sessionId: string): EncryptedPiTranscriptWriter {
    const inspection = this.inspect(sessionId)
    if (inspection.presence === 'present') {
      throw new PiTranscriptError(
        'PI_TRANSCRIPT_CORRUPT',
        '会话已有 Pi 记录，拒绝以新建方式覆盖',
      )
    }
    if (
      inspection.presence === 'missing' ||
      inspection.presence === 'inconsistent' ||
      inspection.presence === 'corrupt' ||
      inspection.presence === 'unsupported' ||
      inspection.presence === 'unavailable'
    ) {
      throw new PiTranscriptError(
        inspection.presence === 'unsupported'
          ? 'PI_TRANSCRIPT_FORMAT_UNSUPPORTED'
          : inspection.presence === 'missing'
            ? 'PI_TRANSCRIPT_MISSING'
            : 'PI_TRANSCRIPT_CORRUPT',
        inspection.reason ?? 'Pi 会话记录状态不允许创建',
      )
    }
    let marker = inspection.marker
    if (!marker) {
      marker = {
        format: PI_TRANSCRIPT_MARKER_FORMAT,
        version: PI_TRANSCRIPT_MARKER_VERSION,
        sessionId,
        state: 'pending',
        createdAt: this.now(),
        updatedAt: this.now(),
        committedEntries: 0,
        committedChain: null,
      }
      try {
        writeMarker(this.rootDir, marker, this.writeContext)
      } catch (error) {
        throw mapError(error, 'write')
      }
    }
    const log = this.openLog(sessionId, 'write', true)
    try {
      if (log.info.recordCount !== 0) {
        throw new PiTranscriptError(
          'PI_TRANSCRIPT_CORRUPT',
          `新建 Pi 会话记录时日志已包含 ${log.info.recordCount} 条记录，拒绝覆盖`,
        )
      }
      return new EncryptedPiTranscriptWriter({
        store: this,
        sessionId,
        log,
        marker,
        parsed: null,
        loaded: null,
      })
    } catch (error) {
      try {
        log.close()
      } catch {
        /* ignore */
      }
      throw mapError(error, 'write')
    }
  }

  /** 原子写入一个完整的新会话记录（分叉目标使用），成功后激活并关闭。 */
  writeNewTranscript(
    sessionId: string,
    header: PiTranscriptHeader,
    entries: PiTranscriptEntry[],
  ): { recordCount: number; entryCount: number; chain: string } {
    const writer = this.createWriter(sessionId)
    try {
      writer.appendHeader(header)
      writer.appendEntries(entries)
      writer.commit(null)
      writer.close()
      return {
        recordCount: writer.recordCount,
        entryCount: writer.entryCount,
        chain: writer.chain,
      }
    } catch (error) {
      try {
        writer.close()
      } catch {
        /* ignore */
      }
      throw mapError(error, 'write')
    }
  }
}

export interface PiTranscriptWriterOptions {
  store: EncryptedPiTranscriptStore
  sessionId: string
  log: EncryptedAppendLog
  marker: PiTranscriptMarkerRecord
  parsed: ParsedLog | null
  loaded: LoadedPiTranscript | null
  repairedTailBytes?: number
  incompleteTailRemoved?: boolean
}

export class EncryptedPiTranscriptWriter {
  readonly sessionId: string
  private readonly store: EncryptedPiTranscriptStore
  private readonly log: EncryptedAppendLog
  private marker: PiTranscriptMarkerRecord
  private headerId: string | null = null
  private entryCountValue = 0
  private chainValue = ''
  private recordCountValue = 0
  private readonly seenIds = new Set<string>()
  private readonly checkpointEvery: number
  private checkpointCount = 0
  private lastCheckpointEntries = -1
  private lastCheckpointChain = ''
  private committedEntriesValue = 0
  private committedChainValue: string | null = null
  private closed = false
  readonly repairedTailBytes: number | undefined
  readonly loaded: LoadedPiTranscript | null

  constructor(options: PiTranscriptWriterOptions) {
    this.store = options.store
    this.sessionId = options.sessionId
    this.log = options.log
    this.marker = options.marker
    this.checkpointEvery = options.store.checkpointEvery
    this.repairedTailBytes = options.repairedTailBytes
    this.loaded = options.loaded
    if (options.parsed) {
      this.headerId = options.parsed.header.id
      this.entryCountValue = options.parsed.entries.length
      this.chainValue = options.parsed.chain
      this.recordCountValue = options.parsed.recordCount
      this.checkpointCount = options.parsed.checkpoints.length
      for (const entry of options.parsed.entries) this.seenIds.add(entry.id)
      if (options.parsed.checkpoints.length > 0) {
        const last = options.parsed.checkpoints[options.parsed.checkpoints.length - 1]!
        this.lastCheckpointEntries = last.entries
        this.lastCheckpointChain = last.chain
      }
    }
    this.committedEntriesValue = options.marker.committedEntries ?? 0
    this.committedChainValue = options.marker.committedChain ?? null
  }

  get entryCount(): number {
    return this.entryCountValue
  }
  get headerSessionId(): string | null {
    return this.headerId
  }
  get chain(): string {
    return this.chainValue
  }
  get recordCount(): number {
    return this.recordCountValue
  }
  get checkpointsWritten(): number {
    return this.checkpointCount
  }
  get markerState(): 'pending' | 'active' {
    return this.marker.state
  }

  private assertOpen(): void {
    if (this.closed) throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', 'Pi 会话写入器已关闭')
  }

  private appendRecord(record: Record<string, unknown>): void {
    try {
      this.log.append(record)
      this.recordCountValue += 1
    } catch (error) {
      throw mapError(error, 'write')
    }
  }

  appendHeader(header: PiTranscriptHeader): void {
    this.assertOpen()
    if (this.recordCountValue !== 0 || this.headerId !== null) {
      throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', 'Pi 会话记录已包含 header，拒绝重复写入')
    }
    const validated = validateHeader(header)
    this.appendRecord({
      kind: 'header',
      v: PI_TRANSCRIPT_RECORD_VERSION,
      sessionId: this.sessionId,
      header: validated,
    })
    this.headerId = validated.id
    this.chainValue = chainOfHeader(validated)
  }

  appendEntry(entry: PiTranscriptEntry): void {
    this.assertOpen()
    if (this.headerId === null) {
      throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '写入 entry 前必须先写入 header')
    }
    const validated = validateEntry(entry, this.seenIds)
    this.appendRecord({
      kind: 'entry',
      sessionId: this.sessionId,
      index: this.entryCountValue,
      entry: validated,
    })
    this.seenIds.add(validated.id)
    this.entryCountValue += 1
    this.chainValue = chainOfEntry(this.chainValue, validated)
    if (
      this.checkpointEvery > 0 &&
      this.entryCountValue % this.checkpointEvery === 0
    ) {
      this.appendCheckpoint(null)
    }
  }

  appendEntries(entries: PiTranscriptEntry[]): void {
    for (const entry of entries) this.appendEntry(entry)
  }

  private appendCheckpoint(leafId: string | null): void {
    this.appendRecord({
      kind: 'checkpoint',
      sessionId: this.sessionId,
      entries: this.entryCountValue,
      chain: this.chainValue,
      leafId: leafId ?? null,
      at: this.store.now(),
    })
    this.checkpointCount += 1
    this.lastCheckpointEntries = this.entryCountValue
    this.lastCheckpointChain = this.chainValue
  }

  /**
   * 提交确认点：追加 checkpoint、fsync 日志、原子更新外部标记锚点。
   * 只有本方法成功返回后，本批 entries 才对外声明为“已确认写入”。
   */
  commit(leafId: string | null = null): void {
    this.assertOpen()
    if (this.headerId === null) return
    withStorageWriteTransaction(this.store.rootDir, 'pi-transcript-commit', () =>
      this.commitInner(leafId),
    )
  }

  private commitInner(leafId: string | null): void {
    if (
      this.marker.state === 'active' &&
      this.committedEntriesValue === this.entryCountValue &&
      this.committedChainValue === this.chainValue &&
      this.lastCheckpointEntries === this.entryCountValue &&
      this.lastCheckpointChain === this.chainValue
    ) {
      try {
        this.log.flush()
      } catch (error) {
        throw mapError(error, 'write')
      }
      return
    }
    if (
      this.lastCheckpointEntries !== this.entryCountValue ||
      this.lastCheckpointChain !== this.chainValue
    ) {
      this.appendCheckpoint(leafId)
    }
    try {
      this.log.flush()
    } catch (error) {
      throw mapError(error, 'write')
    }
    const next: PiTranscriptMarkerRecord = {
      ...this.marker,
      state: 'active',
      ...(this.marker.activatedAt === undefined && this.marker.state === 'pending'
        ? { activatedAt: this.store.now() }
        : {}),
      updatedAt: this.store.now(),
      committedEntries: this.entryCountValue,
      committedChain: this.chainValue,
    }
    try {
      writeMarker(this.store.rootDir, next, this.store.writeContext)
    } catch (error) {
      throw mapError(error, 'write')
    }
    this.marker = next
    this.committedEntriesValue = this.entryCountValue
    this.committedChainValue = this.chainValue
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.log.close()
    } catch (error) {
      throw mapError(error, 'write')
    }
    const failure = this.log.closeFailureReason
    if (failure) {
      throw new PiTranscriptError('PI_TRANSCRIPT_WRITE_FAILED', `关闭 Pi 会话记录失败：${failure}`)
    }
  }
}

/** 供测试/诊断：不对外开放写入口的路径查询。 */
export const piTranscriptPaths = {
  dir: transcriptDir,
  file: transcriptFilePath,
  marker: transcriptMarkerPath,
}
