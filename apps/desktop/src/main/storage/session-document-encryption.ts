import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { AnalysisState } from '@nioma/protocol'
import type {
  AnalysisPersistence,
  AnalysisReadResult,
} from '../services/analysis-store'
import type {
  SessionTaskPersistence,
  SessionTaskReadResult,
} from '../services/session-task-store'
import type {
  ShellHistoryPersistence,
  ShellHistoryReadResult,
} from '../services/shell-history-store'
import { EncryptedStore } from './prototype/encrypted-store.ts'
import { EnvelopeError } from './prototype/envelope.ts'
import { KeyError, type DataKey, type FileKeyProvider } from './prototype/key-provider.ts'
import { bumpStorageGeneration, readStorageState } from './prototype/storage-state.ts'
import type { TransactionWriteContext } from './transaction-write-observer.ts'

/**
 * 会话文档（任务计划 / 多 Agent 分析状态）的隔离加密持久化（第二十一轮）。
 *
 * - 文件位于 `<rootDir>/tasks/<sessionId>.enc` 与 `<rootDir>/analysis/<sessionId>.enc`，
 *   purpose 分别为 `session-tasks` / `session-analysis`（与项目元数据、会话事件、
 *   记忆、搜索索引密钥分离）；
 * - 复用既有 EncryptedStore（AES-256-GCM 信封 + 临时文件原子替换），临时文件里
 *   也只有密文，不会生成明文 tasks.json/analysis.json 或明文临时文件；
 * - 读取失败、密钥不可用、密文损坏、结构无效全部显式返回错误，绝不当作空数据；
 * - 写入前校验唯一权威初始化状态与安装实例一致，避免在 blocked/错配状态下写入。
 */

export const SESSION_TASK_PURPOSE = 'session-tasks'
export const SESSION_ANALYSIS_PURPOSE = 'session-analysis'
export const SHELL_HISTORY_PURPOSE = 'shell-history'
const TASK_DIR = 'tasks'
const ANALYSIS_DIR = 'analysis'
const SHELL_DIR = 'shell'

interface ErrorState {
  kind: 'error'
  code: string
  message: string
  retryable: boolean
  recoveryRequired: boolean
}

function mapError(error: unknown, fallbackCode: string): ErrorState {
  if (error instanceof KeyError) {
    const retryable = error.code === 'KEY_UNAVAILABLE' || error.code === 'KEY_DENIED'
    return {
      kind: 'error',
      code: error.code,
      message: error.message,
      retryable,
      recoveryRequired: !retryable,
    }
  }
  if (error instanceof EnvelopeError) {
    return {
      kind: 'error',
      code: error.code,
      message: `加密会话文档校验失败（${error.code}）`,
      retryable: false,
      recoveryRequired: true,
    }
  }
  if (error instanceof SyntaxError) {
    return {
      kind: 'error',
      code: 'STORE_CORRUPT',
      message: '加密会话文档密文格式无效',
      retryable: false,
      recoveryRequired: true,
    }
  }
  const code = (error as NodeJS.ErrnoException | null)?.code
  const fsError = typeof code === 'string' && /^E[A-Z]+$/.test(code)
  return {
    kind: 'error',
    code: fsError ? `STORE_IO_${code}` : fallbackCode,
    message: `加密会话文档操作失败：${error instanceof Error ? error.message : String(error)}`,
    retryable: true,
    recoveryRequired: false,
  }
}

function makeError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

interface DocumentContext {
  rootDir: string
  provider: FileKeyProvider
  now: () => number
  writeContext?: TransactionWriteContext | null
}

function stateCheck(
  ctx: DocumentContext,
): { ok: true } | { ok: false; error: ErrorState } {
  const stateInfo = readStorageState(ctx.rootDir)
  if (stateInfo.kind === 'absent') {
    return {
      ok: false,
      error: {
        kind: 'error',
        code: 'STORAGE_STATE_MISSING',
        message: '存储初始化状态缺失，拒绝读写加密会话文档',
        retryable: false,
        recoveryRequired: true,
      },
    }
  }
  if (stateInfo.kind === 'unsupported') {
    return {
      ok: false,
      error: {
        kind: 'error',
        code: 'STORE_FORMAT_UNSUPPORTED',
        message: stateInfo.message,
        retryable: false,
        recoveryRequired: true,
      },
    }
  }
  if (stateInfo.kind === 'corrupt') {
    return {
      ok: false,
      error: {
        kind: 'error',
        code: 'STORAGE_STATE_CORRUPT',
        message: stateInfo.message,
        retryable: false,
        recoveryRequired: true,
      },
    }
  }
  if (stateInfo.state.installationId !== ctx.provider.instanceId) {
    return {
      ok: false,
      error: {
        kind: 'error',
        code: 'STORAGE_INSTANCE_MISMATCH',
        message: '存储初始化状态与当前安装实例不匹配，拒绝读写加密会话文档',
        retryable: false,
        recoveryRequired: true,
      },
    }
  }
  return { ok: true }
}

function describeStateError(ctx: DocumentContext): ErrorState | null {
  const checked = stateCheck(ctx)
  return checked.ok ? null : checked.error
}

function readDocument(
  ctx: DocumentContext,
  store: EncryptedStore,
  relativePath: string,
  fallbackCode: string,
): { kind: 'ok'; value: unknown } | { kind: 'missing' } | ErrorState {
  const stateError = describeStateError(ctx)
  if (stateError) return stateError
  const file = join(store.dir, relativePath)
  if (!existsSync(file)) return { kind: 'missing' }
  try {
    const value = store.readJsonOrNull(relativePath)
    if (value === null) return { kind: 'missing' }
    return { kind: 'ok', value }
  } catch (error) {
    return mapError(error, fallbackCode)
  }
}

function writeDocument(
  ctx: DocumentContext,
  store: EncryptedStore,
  purpose: string,
  relativePath: string,
  value: unknown,
  fallbackCode: string,
): void {
  const stateError = describeStateError(ctx)
  if (stateError) throw makeError(stateError.code, stateError.message)
  let key: DataKey
  try {
    // 明确在写入前解包/创建密钥：钥匙串不可用时不触碰磁盘，更不能降级明文。
    key = ctx.provider.getOrCreateKey(purpose, { create: true })
  } catch (error) {
    const mapped = mapError(error, fallbackCode)
    throw makeError(mapped.code, mapped.message)
  }
  void key
  // 已有文件必须先能成功解密：损坏/密钥不匹配/读取失败时拒绝覆盖。
  if (existsSync(join(store.dir, relativePath))) {
    try {
      store.readJsonOrNull(relativePath)
    } catch (error) {
      const mapped = mapError(error, 'STORE_WRITE_VERIFY_FAILED')
      throw makeError(mapped.code, `已有加密数据无法解密，拒绝覆盖：${mapped.message}`)
    }
  }
  try {
    store.writeJson(relativePath, value)
  } catch (error) {
    const mapped = mapError(error, fallbackCode)
    throw makeError(mapped.code, mapped.message)
  }
  try {
    bumpStorageGeneration(ctx.rootDir, ctx.now, ctx.writeContext)
  } catch {
    // generation 仅用于诊断，失败不影响已成功写入的业务数据。
  }
}

export interface EncryptedSessionDocumentOptions {
  rootDir: string
  provider: FileKeyProvider
  now?: () => number
  writeContext?: TransactionWriteContext | null
}

function assertSafeSessionId(sessionId: string): string {
  const trimmed = sessionId.trim()
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
    throw makeError('SESSION_ID_INVALID', '会话 ID 无效')
  }
  return trimmed
}

export function createEncryptedSessionTaskPersistence(
  options: EncryptedSessionDocumentOptions,
): SessionTaskPersistence {
  const ctx: DocumentContext = {
    rootDir: resolve(options.rootDir),
    provider: options.provider,
    now: options.now ?? Date.now,
    writeContext: options.writeContext,
  }
  const store = new EncryptedStore({
    dir: join(ctx.rootDir, TASK_DIR),
    provider: ctx.provider,
    purpose: SESSION_TASK_PURPOSE,
    writeContext: ctx.writeContext,
  })
  return {
    read(sessionId: string): SessionTaskReadResult {
      const id = assertSafeSessionId(sessionId)
      return readDocument(ctx, store, `${id}.json.enc`, 'TASK_READ_FAILED')
    },
    write(sessionId: string, data): void {
      const id = assertSafeSessionId(sessionId)
      writeDocument(ctx, store, SESSION_TASK_PURPOSE, `${id}.json.enc`, data, 'TASK_WRITE_FAILED')
    },
  }
}

export function createEncryptedAnalysisPersistence(
  options: EncryptedSessionDocumentOptions,
): AnalysisPersistence {
  const ctx: DocumentContext = {
    rootDir: resolve(options.rootDir),
    provider: options.provider,
    now: options.now ?? Date.now,
    writeContext: options.writeContext,
  }
  const store = new EncryptedStore({
    dir: join(ctx.rootDir, ANALYSIS_DIR),
    provider: ctx.provider,
    purpose: SESSION_ANALYSIS_PURPOSE,
    writeContext: ctx.writeContext,
  })
  return {
    read(sessionId: string): AnalysisReadResult {
      const id = assertSafeSessionId(sessionId)
      const result = readDocument(ctx, store, `${id}.json.enc`, 'ANALYSIS_READ_FAILED')
      if (result.kind === 'ok') return { kind: 'ok', state: result.value }
      return result
    },
    write(state: AnalysisState): void {
      const id = assertSafeSessionId(state.sessionId)
      writeDocument(ctx, store, SESSION_ANALYSIS_PURPOSE, `${id}.json.enc`, state, 'ANALYSIS_WRITE_FAILED')
    },
  }
}

export function createEncryptedShellHistoryPersistence(
  options: EncryptedSessionDocumentOptions,
): ShellHistoryPersistence {
  const ctx: DocumentContext = {
    rootDir: resolve(options.rootDir),
    provider: options.provider,
    now: options.now ?? Date.now,
    writeContext: options.writeContext,
  }
  const store = new EncryptedStore({
    dir: join(ctx.rootDir, SHELL_DIR),
    provider: ctx.provider,
    purpose: SHELL_HISTORY_PURPOSE,
    writeContext: ctx.writeContext,
  })
  return {
    read(sessionId: string): ShellHistoryReadResult {
      const id = assertSafeSessionId(sessionId)
      return readDocument(ctx, store, `${id}.json.enc`, 'SHELL_HISTORY_READ_FAILED')
    },
    write(sessionId, history): void {
      const id = assertSafeSessionId(sessionId)
      writeDocument(ctx, store, SHELL_HISTORY_PURPOSE, `${id}.json.enc`, history, 'SHELL_HISTORY_WRITE_FAILED')
    },
  }
}

export function createBlockedSessionTaskPersistence(reason: string): SessionTaskPersistence {
  const blocked = (): never => {
    throw makeError('STORAGE_BLOCKED', `加密存储启动门禁已阻止访问：${reason}`)
  }
  return {
    read: () => ({
      kind: 'error',
      code: 'STORAGE_BLOCKED',
      message: `加密存储启动门禁已阻止读取任务计划：${reason}`,
      retryable: false,
      recoveryRequired: true,
    }),
    write: blocked,
  }
}

export function createBlockedShellHistoryPersistence(reason: string): ShellHistoryPersistence {
  return {
    read: () => ({
      kind: 'error',
      code: 'STORAGE_BLOCKED',
      message: `加密存储启动门禁已阻止读取执行记录：${reason}`,
      retryable: false,
      recoveryRequired: true,
    }),
    write: () => {
      throw makeError('STORAGE_BLOCKED', `加密存储启动门禁已阻止写入执行记录：${reason}`)
    },
  }
}

export function createBlockedAnalysisPersistence(reason: string): AnalysisPersistence {
  return {
    read: () => ({
      kind: 'error',
      code: 'STORAGE_BLOCKED',
      message: `加密存储启动门禁已阻止读取分析状态：${reason}`,
      retryable: false,
      recoveryRequired: true,
    }),
    write: () => {
      throw makeError('STORAGE_BLOCKED', `加密存储启动门禁已阻止写入分析状态：${reason}`)
    },
  }
}
