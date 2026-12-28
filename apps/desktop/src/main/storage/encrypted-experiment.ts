import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import {
  notifyWriteCommitted,
  type TransactionWriteContext,
} from './transaction-write-observer.ts'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { ProjectSessionStore, type ProjectSessionStorePersistence } from '../services/project-session-store'
import { MemoryStore, type MemoryPersistence } from '../services/memory-store'
import { SessionTaskStore, type SessionTaskPersistence } from '../services/session-task-store'
import { AnalysisStore, type AnalysisPersistence } from '../services/analysis-store'
import {
  ShellHistoryStore,
  type ShellHistoryPersistence,
} from '../services/shell-history-store'
import { ProjectTodoStore, type TodoPersistence } from '../services/project-todo-store'
import { ScheduleStore, type SchedulePersistence } from '../services/schedule-store'
import type { AttachmentPersistence } from '../services/attachment-service'
import {
  createBlockedAnalysisPersistence,
  createBlockedSessionTaskPersistence,
  createBlockedShellHistoryPersistence,
  createEncryptedAnalysisPersistence,
  createEncryptedSessionTaskPersistence,
  createEncryptedShellHistoryPersistence,
} from './session-document-encryption'
import {
  createBlockedMemoryPersistence,
  createEncryptedMemoryPersistence,
} from './memory-encryption'
import { SessionLog, type SessionLogStorage } from '../services/session-log'
import {
  createBlockedFileStorage,
  createEncryptedFileStorage,
  type ProtectedFileStorage,
} from './protected-file-storage'
import { createAttachmentPersistence, createBlockedAttachmentPersistence } from './attachment-encryption'
import {
  createBlockedSchedulePersistence,
  createBlockedTodoPersistence,
  createSchedulePersistence,
  createTodoPersistence,
} from './service-persistence'
import { hasIncompleteRestore } from './experiment-restore-journal.ts'
import {
  EncryptedSessionLogStorage,
  SessionStorageError,
} from './prototype/encrypted-session-log-storage.ts'
import { EncryptedStore } from './prototype/encrypted-store.ts'
import { KeyError, FileKeyProvider, MockSystemKeyring } from './prototype/key-provider.ts'
import { EnvelopeError } from './prototype/envelope.ts'
import {
  bumpStorageGeneration,
  createInitialStorageState,
  detectEncryptedData,
  markProjectIndexInitialized,
  readStorageState,
  type StorageStateReadResult,
} from './prototype/storage-state.ts'
import type { PersistenceReadState } from '../services/project-session-store'

/**
 * 有限生产存储接入的实验性开关（第十八轮，默认关闭；第十九轮增加权威状态）。
 *
 * 安全边界：
 * - 仅当显式设置 NIOMA_ENCRYPTION_EXPERIMENT=1 且具备完整隔离配置时启用；
 * - 要求存在隔离的 NIOMA_HOME（测试/实验目录），且绝不能指向正式 ~/.nioma 或
 *   ~/.nioma-dev（即使环境变量写错也 fail-closed 回退现有明文路径）；
 * - 仅支持 isolated-test 模式（Mock 系统钥匙串 + 每次运行随机测试根密钥），
 *   真实系统钥匙串持久化尚未通过生产验证，因此不在此路径启用；
 * - 即使启用也不迁移任何已有明文数据：加密目录内无数据则按新会话开始；
 *   已有明文数据保持原路径不变；
 * - 普通用户不设置变量时返回 null，main 仍创建原 SessionLog / ProjectSessionStore。
 */

/** 启动数据权威决策：普通启动必须明确落在其中一种模式，不允许静默双写。 */
export type StartupStorageMode = 'plaintext' | 'encrypted' | 'blocked'

export type StartupDataDecision =
  | 'fresh-install'
  | 'plaintext-existing'
  | 'encrypted-ready'
  | 'encrypted-config-incomplete'
  | 'encrypted-key-unavailable'
  | 'encrypted-state-missing'
  | 'encrypted-metadata-missing'
  | 'encrypted-metadata-corrupt'
  | 'encrypted-format-unsupported'
  | 'encrypted-permission-denied'
  | 'encrypted-migration-incomplete'
  | 'encrypted-backup-pending'
  | 'encrypted-session-log-missing'
  | 'encrypted-session-marker-error'
  | 'storage-error'

export interface StartupAssessment {
  decision: StartupDataDecision
  mode: StartupStorageMode
  writable: boolean
  rootDir: string
  reason: string
  requiresRecovery: boolean
  retryable: boolean
  encryptedDataPresent: boolean
  code?: string
}

export interface EncryptedExperimentResolution {
  enabled: boolean
  reason?: string
  /** 统一启动决策：plaintext / encrypted / blocked。 */
  storageMode?: StartupStorageMode
  startup?: StartupAssessment
  blocked?: boolean
  rootDir?: string
  sessionsDir?: string
  storage?: EncryptedSessionLogStorage
  provider?: FileKeyProvider
  metaPersistence?: ProjectSessionStorePersistence
  sessionLog?: SessionLog
  projectStoreFactory?: (configDir: string) => ProjectSessionStore
  memoryPersistence?: MemoryPersistence
  memoryStoreFactory?: (configDir: string) => MemoryStore
  taskPersistence?: SessionTaskPersistence
  taskStoreFactory?: () => SessionTaskStore
  analysisPersistence?: AnalysisPersistence
  analysisStoreFactory?: () => AnalysisStore
  shellHistoryPersistence?: ShellHistoryPersistence
  shellHistoryStoreFactory?: () => ShellHistoryStore
  attachmentsPersistence?: AttachmentPersistence
  remoteAttachmentsStorage?: ProtectedFileStorage
  todoPersistence?: TodoPersistence
  todoStoreFactory?: () => ProjectTodoStore
  schedulePersistence?: SchedulePersistence
  scheduleStoreFactory?: () => ScheduleStore
  referenceStorage?: ProtectedFileStorage
  libraryStorage?: ProtectedFileStorage
  uiPrefsStorage?: ProtectedFileStorage
  skillStorage?: ProtectedFileStorage
  terminalLogStorage?: ProtectedFileStorage
  auditLogStorage?: ProtectedFileStorage
  gitDraftsStorage?: ProtectedFileStorage
  /** 权威状态摘要（只含非敏感初始化信息）；用于启动决策与诊断。 */
  storageState?: ExperimentStorageStateSummary
}

export interface ExperimentStorageStateSummary {
  rootDir: string
  state: StorageStateReadResult['kind']
  stateMessage?: string
  projectIndexInitialized: boolean
  generation: number
  metadataReadState: PersistenceReadState['kind']
  dataSignals: ReturnType<typeof detectEncryptedData>
}

export interface ResolveEncryptedExperimentOptions {
  env?: NodeJS.ProcessEnv
  configDir: string
}

export interface CreateEncryptedExperimentStorageOptions {
  rootDir: string
  provider: FileKeyProvider
  now?: () => number
  /** 仅迁移事务传入的实例级写入归属上下文。 */
  writeContext?: TransactionWriteContext | null
}

export interface EncryptedExperimentStorageBundle {
  rootDir: string
  sessionsDir: string
  storage: EncryptedSessionLogStorage
  metaPersistence: ProjectSessionStorePersistence
  sessionLog: SessionLog
  projectStoreFactory: (configDir: string) => ProjectSessionStore
  memoryPersistence: MemoryPersistence
  memoryStoreFactory: (configDir: string) => MemoryStore
  taskPersistence: SessionTaskPersistence
  taskStoreFactory: () => SessionTaskStore
  analysisPersistence: AnalysisPersistence
  analysisStoreFactory: () => AnalysisStore
  shellHistoryPersistence: ShellHistoryPersistence
  shellHistoryStoreFactory: () => ShellHistoryStore
  attachmentsPersistence: AttachmentPersistence
  remoteAttachmentsStorage: ProtectedFileStorage
  todoPersistence: TodoPersistence
  todoStoreFactory: () => ProjectTodoStore
  schedulePersistence: SchedulePersistence
  scheduleStoreFactory: () => ScheduleStore
  referenceStorage: ProtectedFileStorage
  libraryStorage: ProtectedFileStorage
  uiPrefsStorage: ProtectedFileStorage
  skillStorage: ProtectedFileStorage
  terminalLogStorage: ProtectedFileStorage
  auditLogStorage: ProtectedFileStorage
  gitDraftsStorage: ProtectedFileStorage
  getStateSummary: () => ExperimentStorageStateSummary
}

function isInside(parent: string, child: string): boolean {
  const rel = resolve(child).slice(resolve(parent).length)
  return resolve(child) === resolve(parent) || (resolve(child).startsWith(resolve(parent)) && rel.startsWith(sep))
}

function canonical(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

const META_FILE = 'projects.json.enc'
const META_PURPOSE = 'session-meta'

function mapKeyError(error: KeyError): PersistenceReadState {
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

function createEncryptedServiceStorages(
  rootDir: string,
  provider: FileKeyProvider,
  now: () => number,
  writeContext?: TransactionWriteContext | null,
): {
  attachmentsPersistence: AttachmentPersistence
  remoteAttachmentsStorage: ProtectedFileStorage
  todoPersistence: TodoPersistence
  schedulePersistence: SchedulePersistence
  referenceStorage: ProtectedFileStorage
  libraryStorage: ProtectedFileStorage
  uiPrefsStorage: ProtectedFileStorage
  skillStorage: ProtectedFileStorage
  terminalLogStorage: ProtectedFileStorage
  auditLogStorage: ProtectedFileStorage
  gitDraftsStorage: ProtectedFileStorage
} {
  const make = (name: string, purpose: string): ProtectedFileStorage =>
    createEncryptedFileStorage({
      rootDir,
      dir: join(rootDir, name),
      provider,
      purpose,
      now,
      ...(writeContext ? { writeContext } : {}),
    })
  const todoStorage = make('todos', 'project-todos')
  const scheduleStorage = make('schedules', 'schedules')
  return {
    attachmentsPersistence: createAttachmentPersistence(make('attachments', 'attachments')),
    remoteAttachmentsStorage: make('remote-uploads', 'remote-attachments'),
    todoPersistence: createTodoPersistence(todoStorage),
    schedulePersistence: createSchedulePersistence(scheduleStorage),
    referenceStorage: make('references', 'session-references'),
    libraryStorage: make('library', 'library'),
    uiPrefsStorage: make('ui', 'ui-prefs'),
    skillStorage: make('skills', 'user-skills'),
    terminalLogStorage: make('logs-terminal', 'terminal-logs'),
    auditLogStorage: make('audit', 'audit-logs'),
    gitDraftsStorage: make('git-drafts', 'git-drafts'),
  }
}

function createBlockedServiceStorages(
  rootDir: string,
  reason: string,
  code: string,
): {
  attachmentsPersistence: AttachmentPersistence
  remoteAttachmentsStorage: ProtectedFileStorage
  todoPersistence: TodoPersistence
  schedulePersistence: SchedulePersistence
  referenceStorage: ProtectedFileStorage
  libraryStorage: ProtectedFileStorage
  uiPrefsStorage: ProtectedFileStorage
  skillStorage: ProtectedFileStorage
  terminalLogStorage: ProtectedFileStorage
  auditLogStorage: ProtectedFileStorage
  gitDraftsStorage: ProtectedFileStorage
} {
  const make = (name: string, purpose: string): ProtectedFileStorage =>
    createBlockedFileStorage(join(rootDir, name), reason, code, purpose)
  const attachmentsStorage = make('attachments', 'attachments')
  const todoStorage = make('todos', 'project-todos')
  const scheduleStorage = make('schedules', 'schedules')
  return {
    attachmentsPersistence: createBlockedAttachmentPersistence(attachmentsStorage),
    remoteAttachmentsStorage: make('remote-uploads', 'remote-attachments'),
    todoPersistence: createBlockedTodoPersistence(todoStorage),
    schedulePersistence: createBlockedSchedulePersistence(scheduleStorage),
    referenceStorage: make('references', 'session-references'),
    libraryStorage: make('library', 'library'),
    uiPrefsStorage: make('ui', 'ui-prefs'),
    skillStorage: make('skills', 'user-skills'),
    terminalLogStorage: make('logs-terminal', 'terminal-logs'),
    auditLogStorage: make('audit', 'audit-logs'),
    gitDraftsStorage: make('git-drafts', 'git-drafts'),
  }
}

/**
 * 组装隔离加密存储（元数据 + 会话日志）与权威初始化状态判定。
 * 单独导出便于测试注入可控的密钥提供器（例如模拟系统密钥暂时不可用）。
 */
export function createEncryptedExperimentStorage(
  options: CreateEncryptedExperimentStorageOptions,
): EncryptedExperimentStorageBundle {
  const rootDir = resolve(options.rootDir)
  const sessionsDir = join(rootDir, 'sessions')
  const writeContext = options.writeContext ?? null
  mkdirSync(join(rootDir, 'keys'), { recursive: true, mode: 0o700 })
  notifyWriteCommitted(join(rootDir, 'keys'), writeContext)
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })
  notifyWriteCommitted(sessionsDir, writeContext)
  const provider = options.provider
  const now = options.now ?? Date.now
  let projectStoreRef: ProjectSessionStore | null = null

  const storage = new EncryptedSessionLogStorage({
    rootDir: sessionsDir,
    provider,
    purpose: 'session-events',
    syncMode: 'each',
    knownSession: (sessionId) => projectStoreRef?.getSession(sessionId)?.logInitialized === true,
    ...(options.now ? { now: options.now } : {}),
    ...(writeContext ? { writeContext } : {}),
  })
  const metaStore = new EncryptedStore({
    dir: join(rootDir, 'meta'),
    provider,
    purpose: META_PURPOSE,
    writeContext,
  })

  const keyringAvailable = (): boolean => {
    try {
      return provider.describe().keyringAvailable
    } catch {
      // 密钥注册表/实例文件损坏：按不可用处理，不当作新安装。
      return false
    }
  }

  const readMetaState = (): PersistenceReadState => {
    let stateInfo = readStorageState(rootDir)
    if (stateInfo.kind === 'absent') {
      const signals = detectEncryptedData(rootDir)
      if (signals.any) {
        return {
          kind: 'unavailable',
          code: 'STORAGE_STATE_MISSING',
          message: '检测到已有加密数据但初始化状态缺失，拒绝按新安装处理',
          retryable: false,
          recoveryRequired: true,
        }
      }
      // 真正空白安装：写入唯一切始化状态（projectIndex.initialized=false）。
      try {
        const installationId = provider.peekInstanceId() ?? provider.instanceId
        createInitialStorageState({ rootDir, installationId, now, writeContext })
      } catch (error) {
        return {
          kind: 'unavailable',
          code: 'STORAGE_STATE_INIT_FAILED',
          message: `无法建立初始化状态：${error instanceof Error ? error.message : String(error)}`,
          retryable: true,
          recoveryRequired: false,
        }
      }
      stateInfo = readStorageState(rootDir)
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
    const state = stateInfo.state
    if (!keyringAvailable()) {
      return {
        kind: 'unavailable',
        code: 'KEY_UNAVAILABLE',
        message: '系统安全存储暂时不可用，无法读取加密项目元数据',
        retryable: true,
        recoveryRequired: false,
      }
    }
    const metaFile = join(rootDir, 'meta', META_FILE)
    if (!existsSync(metaFile)) {
      if (state.projectIndex.initialized) {
        return {
          kind: 'missing',
          message: '加密项目元数据文件缺失（存储已初始化），拒绝视为空项目',
        }
      }
      const signals = detectEncryptedData(rootDir)
      if (signals.sessionData || signals.generationMarkers || signals.backups || signals.memory) {
        return {
          kind: 'missing',
          message: '加密项目元数据缺失但存在其他业务数据，拒绝视为空项目',
        }
      }
      return { kind: 'fresh' }
    }
    try {
      const raw = metaStore.readFileOrNull(META_FILE)
      if (raw === null) {
        return state.projectIndex.initialized
          ? { kind: 'missing', message: '加密项目元数据文件缺失' }
          : { kind: 'fresh' }
      }
      return { kind: 'ok', text: raw.toString('utf8') }
    } catch (error) {
      if (error instanceof KeyError) return mapKeyError(error)
      if (error instanceof EnvelopeError) {
        return { kind: 'corrupt', message: `加密项目元数据校验失败（${error.code}）` }
      }
      if (error instanceof SyntaxError) {
        return { kind: 'corrupt', message: '加密项目元数据密文格式无效' }
      }
      return {
        kind: 'unavailable',
        code: 'STORE_READ_FAILED',
        message: `加密项目元数据读取失败：${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
        recoveryRequired: false,
      }
    }
  }

  const metaPersistence: ProjectSessionStorePersistence = {
    read: () => {
      const state = readMetaState()
      if (state.kind === 'ok') return state.text
      if (state.kind === 'fresh') return null
      throw new Error(state.kind === 'missing' ? (state.message ?? '项目元数据缺失') : (state.message ?? '项目元数据不可用'))
    },
    readState: readMetaState,
    write: (text: string) => {
      const stateInfo = readStorageState(rootDir)
      if (stateInfo.kind !== 'ok') {
        throw new Error('存储初始化状态不可用，拒绝写入加密项目元数据')
      }
      if (stateInfo.state.installationId !== provider.instanceId) {
        throw new Error('存储初始化状态与当前安装实例不匹配，拒绝写入')
      }
      // 先确认密钥可用（不可用时不会写文件，也不会把状态误标为已初始化）。
      provider.getOrCreateKey(META_PURPOSE, { create: true })
      if (!stateInfo.state.projectIndex.initialized) {
        markProjectIndexInitialized(
          rootDir,
          stateInfo.state.installationId,
          now,
          writeContext,
        )
      }
      metaStore.writeFile(META_FILE, Buffer.from(text, 'utf8'))
      try {
        bumpStorageGeneration(rootDir, now, writeContext)
      } catch {
        // generation 仅用于诊断，失败不覆盖已成功写入的业务元数据。
      }
    },
  }

  const getStateSummary = (): ExperimentStorageStateSummary => {
    const stateInfo = readStorageState(rootDir)
    const metaState = readMetaState()
    return {
      rootDir,
      state: stateInfo.kind,
      ...(stateInfo.kind === 'corrupt' || stateInfo.kind === 'unsupported'
        ? { stateMessage: stateInfo.message }
        : {}),
      projectIndexInitialized:
        stateInfo.kind === 'ok' ? stateInfo.state.projectIndex.initialized : false,
      generation: stateInfo.kind === 'ok' ? stateInfo.state.generation : 0,
      metadataReadState: metaState.kind,
      dataSignals: detectEncryptedData(rootDir),
    }
  }

  const memoryPersistence = createEncryptedMemoryPersistence({
    rootDir,
    provider,
    ...(options.now ? { now: options.now } : {}),
    ...(writeContext ? { writeContext } : {}),
  })
  const documentOptions = {
    rootDir,
    provider,
    ...(options.now ? { now: options.now } : {}),
    ...(writeContext ? { writeContext } : {}),
  }
  const taskPersistence = createEncryptedSessionTaskPersistence(documentOptions)
  const analysisPersistence = createEncryptedAnalysisPersistence(documentOptions)
  const shellHistoryPersistence = createEncryptedShellHistoryPersistence(documentOptions)
  const serviceStores = createEncryptedServiceStorages(rootDir, provider, now, writeContext)

  return {
    rootDir,
    sessionsDir,
    storage,
    metaPersistence,
    sessionLog: new SessionLog(sessionsDir, storage),
    projectStoreFactory: (configDir: string) => {
      const store = new ProjectSessionStore(join(configDir, 'projects.json'), {
        persistence: metaPersistence,
        sessionsDir,
        installationId: provider.instanceId,
      })
      projectStoreRef = store
      return store
    },
    memoryPersistence,
    memoryStoreFactory: (configDir: string) =>
      new MemoryStore(join(configDir, 'memory.json'), { persistence: memoryPersistence }),
    taskPersistence,
    taskStoreFactory: () =>
      new SessionTaskStore(join(rootDir, 'tasks'), { persistence: taskPersistence }),
    analysisPersistence,
    analysisStoreFactory: () =>
      new AnalysisStore(join(rootDir, 'analysis'), { persistence: analysisPersistence }),
    shellHistoryPersistence,
    shellHistoryStoreFactory: () =>
      new ShellHistoryStore(join(rootDir, 'shell'), { persistence: shellHistoryPersistence }),
    ...serviceStores,
    todoStoreFactory: () =>
      new ProjectTodoStore(join(rootDir, 'todos', 'todos.json'), sessionsDir, serviceStores.todoPersistence),
    scheduleStoreFactory: () =>
      new ScheduleStore(join(rootDir, 'schedules', 'schedules.json'), serviceStores.schedulePersistence),
    getStateSummary,
  }
}

function blockedSessionStorage(reason: string, code: string, retryable: boolean, rootDir: string): SessionLogStorage {
  const fail = (): never => {
    throw new SessionStorageError(code, retryable ? 'unavailable' : 'unavailable', reason, {
      retryable,
      recoveryRequired: !retryable,
    })
  }
  void rootDir
  return {
    readText: () => fail(),
    appendEvent: () => fail(),
    readThinking: () => fail(),
    writeThinking: () => fail(),
    dirFor: (sessionId: string) => join(rootDir, sessionId),
    readRecentTurns: () => fail(),
    readTurnsBefore: () => fail(),
    readTurnById: () => fail(),
    releaseSession: () => ({ released: false }),
  }
}

function blockedResolution(
  configDir: string,
  assessment: StartupAssessment,
): EncryptedExperimentResolution {
  const codeMap: Record<string, string> = {
    'encrypted-config-incomplete': 'ENCRYPTION_CONFIG_INCOMPLETE',
    'encrypted-key-unavailable': 'KEY_UNAVAILABLE',
    'encrypted-state-missing': 'STORAGE_STATE_MISSING',
    'encrypted-metadata-missing': 'STORE_METADATA_MISSING',
    'encrypted-metadata-corrupt': 'STORE_CORRUPT',
    'encrypted-format-unsupported': 'STORE_FORMAT_UNSUPPORTED',
    'encrypted-permission-denied': 'STORE_UNAVAILABLE',
    'encrypted-migration-incomplete': 'MIGRATION_INCOMPLETE',
    'encrypted-backup-pending': 'RESTORE_PENDING',
    'encrypted-session-log-missing': 'SESSION_LOG_MISSING',
    'encrypted-session-marker-error': 'SESSION_MARKER_CORRUPT',
    'storage-error': 'STORAGE_UNAVAILABLE',
  }
  const code = assessment.code ?? codeMap[assessment.decision] ?? 'STORAGE_UNAVAILABLE'
  const stateKind: PersistenceReadState = assessment.decision.includes('metadata-missing')
    ? { kind: 'missing', message: assessment.reason }
    : assessment.decision.includes('metadata-corrupt')
      ? { kind: 'corrupt', message: assessment.reason }
      : assessment.decision.includes('format-unsupported')
        ? { kind: 'unsupported', message: assessment.reason }
        : {
            kind: 'unavailable',
            code,
            message: assessment.reason,
            retryable: assessment.retryable,
            recoveryRequired: assessment.requiresRecovery,
          }
  const metaPersistence: ProjectSessionStorePersistence = {
    read: () => {
      if (stateKind.kind === 'missing') throw new Error(assessment.reason)
      throw new Error(assessment.reason)
    },
    readState: () => stateKind,
    write: () => {
      throw new Error(`${code}：${assessment.reason}`)
    },
  }
  const blockedStorage = blockedSessionStorage(
    assessment.reason,
    code,
    assessment.retryable,
    assessment.rootDir,
  )
  const blockedMemory = createBlockedMemoryPersistence(
    assessment.reason,
    code,
    assessment.retryable,
  )
  const taskPersistence = createBlockedSessionTaskPersistence(assessment.reason)
  const analysisPersistence = createBlockedAnalysisPersistence(assessment.reason)
  const shellHistoryPersistence = createBlockedShellHistoryPersistence(assessment.reason)
  const serviceStores = createBlockedServiceStorages(assessment.rootDir, assessment.reason, code)
  return {
    enabled: false,
    blocked: true,
    storageMode: 'blocked',
    startup: assessment,
    reason: assessment.reason,
    rootDir: assessment.rootDir,
    sessionsDir: join(assessment.rootDir, 'sessions'),
    metaPersistence,
    sessionLog: new SessionLog(join(assessment.rootDir, 'sessions'), blockedStorage),
    projectStoreFactory: () =>
      new ProjectSessionStore(join(configDir, 'projects.json'), {
        persistence: metaPersistence,
        sessionsDir: join(assessment.rootDir, 'sessions'),
      }),
    memoryPersistence: blockedMemory,
    memoryStoreFactory: (configDir: string) =>
      new MemoryStore(join(configDir, 'memory.json'), { persistence: blockedMemory }),
    taskPersistence,
    taskStoreFactory: () =>
      new SessionTaskStore(join(assessment.rootDir, 'tasks'), { persistence: taskPersistence }),
    analysisPersistence,
    analysisStoreFactory: () =>
      new AnalysisStore(join(assessment.rootDir, 'analysis'), { persistence: analysisPersistence }),
    shellHistoryPersistence,
    shellHistoryStoreFactory: () =>
      new ShellHistoryStore(join(assessment.rootDir, 'shell'), { persistence: shellHistoryPersistence }),
    ...serviceStores,
    todoStoreFactory: () =>
      new ProjectTodoStore(
        join(assessment.rootDir, 'todos', 'todos.json'),
        join(assessment.rootDir, 'sessions'),
        serviceStores.todoPersistence,
      ),
    scheduleStoreFactory: () =>
      new ScheduleStore(
        join(assessment.rootDir, 'schedules', 'schedules.json'),
        serviceStores.schedulePersistence,
      ),
  }
}

function configIssue(
  env: NodeJS.ProcessEnv,
  options: ResolveEncryptedExperimentOptions,
  canonicalConfig: string,
): { rootDir: string; issue: string | null } {
  const rootDir = resolve(join(canonicalConfig, 'encrypted-experiment'))
  if (!isInside(canonicalConfig, rootDir)) return { rootDir, issue: '实验加密目录越界' }
  const forbidden = [join(homedir(), '.nioma'), join(homedir(), '.nioma-dev')].map(canonical)
  if (forbidden.includes(canonicalConfig)) {
    return {
      rootDir,
      issue: '拒绝在正式/开发用户数据目录（~/.nioma 或 ~/.nioma-dev）启用实验加密',
    }
  }
  if (env.NIOMA_ENCRYPTION_EXPERIMENT !== '1') {
    return { rootDir, issue: 'experiment-flag-off' }
  }
  const isolatedHome = env.NIOMA_HOME
  if (!isolatedHome) {
    return { rootDir, issue: 'requires-isolated-NIOMA_HOME：拒绝在默认用户数据目录启用实验加密' }
  }
  const canonicalHome = canonical(isolatedHome)
  if (canonicalConfig !== canonicalHome) {
    return { rootDir, issue: 'configDir 与显式 NIOMA_HOME 不一致，拒绝启用实验加密' }
  }
  if (env.NIOMA_ENCRYPTION_EXPERIMENT_MODE !== 'isolated-test') {
    return { rootDir, issue: '仅支持 isolated-test 模式（真实系统密钥持久化尚未通过生产验证）' }
  }
  const rootKeyHex = env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
  if (!/^[0-9a-fA-F]{64}$/.test(rootKeyHex)) {
    return {
      rootDir,
      issue: 'isolated-test 模式需要 32 字节十六进制测试根密钥（不写入仓库，由测试运行生成）',
    }
  }
  void options
  return { rootDir, issue: null }
}

function rootPathUnsafe(rootDir: string, canonicalConfig: string): boolean {
  if (!existsSync(rootDir)) return false
  try {
    const st = lstatSync(rootDir)
    if (st.isSymbolicLink()) return true
    const real = realpathSync.native(rootDir)
    if (!isInside(canonicalConfig, real)) return true
    return false
  } catch {
    return true
  }
}

/** 探测明文安装是否存在（只读统计，不读内容）。 */
function hasPlaintextInstall(configDir: string): boolean {
  if (existsSync(join(configDir, 'projects.json'))) return true
  try {
    const dir = join(configDir, 'sessions')
    return readdirSync(dir).some((name) => !name.startsWith('.'))
  } catch {
    return false
  }
}

/**
 * 纯启动评估：不创建加密目录/密钥，仅在安全路径下读取非敏感状态。
 * 用于诊断与测试启动决策矩阵；真正启用见 resolveEncryptedStorageExperiment。
 */
export function assessEncryptedStorageStartup(
  options: ResolveEncryptedExperimentOptions,
): StartupAssessment {
  const env = options.env ?? process.env
  const canonicalConfig = canonical(options.configDir)
  const { rootDir, issue } = configIssue(env, options, canonicalConfig)
  const dataPresent = existsSync(rootDir)
    ? Object.values(detectEncryptedData(rootDir)).some(Boolean) ||
      readStorageState(rootDir).kind !== 'absent'
    : false
  if (issue && issue !== 'experiment-flag-off') {
    if (dataPresent) {
      return {
        decision: 'encrypted-config-incomplete',
        mode: 'blocked',
        writable: false,
        rootDir,
        reason: `检测到已初始化的加密数据，但实验配置不完整（${issue}）；拒绝静默回退明文`,
        requiresRecovery: true,
        retryable: false,
        encryptedDataPresent: true,
        code: 'ENCRYPTION_CONFIG_INCOMPLETE',
      }
    }
    return {
      decision: hasPlaintextInstall(canonicalConfig) ? 'plaintext-existing' : 'fresh-install',
      mode: 'plaintext',
      writable: true,
      rootDir,
      reason: issue === 'experiment-flag-off' ? '实验加密开关未开启' : issue,
      requiresRecovery: false,
      retryable: false,
      encryptedDataPresent: false,
    }
  }
  if (issue === 'experiment-flag-off') {
    if (dataPresent) {
      return {
        decision: 'encrypted-config-incomplete',
        mode: 'blocked',
        writable: false,
        rootDir,
        reason: '检测到已初始化的加密数据，但加密开关未开启；拒绝静默切回明文存储',
        requiresRecovery: true,
        retryable: false,
        encryptedDataPresent: true,
        code: 'ENCRYPTION_CONFIG_INCOMPLETE',
      }
    }
    return {
      decision: hasPlaintextInstall(canonicalConfig) ? 'plaintext-existing' : 'fresh-install',
      mode: 'plaintext',
      writable: true,
      rootDir,
      reason: '实验加密开关未开启，沿用现有明文路径',
      requiresRecovery: false,
      retryable: false,
      encryptedDataPresent: false,
    }
  }
  if (rootPathUnsafe(rootDir, canonicalConfig)) {
    return {
      decision: 'storage-error',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: '实验加密目录是软链接或越出隔离 home，拒绝启用',
      requiresRecovery: true,
      retryable: false,
      encryptedDataPresent: dataPresent,
      code: 'STORAGE_PATH_UNSAFE',
    }
  }
  const stateInfo = readStorageState(rootDir)
  if (dataPresent && stateInfo.kind === 'absent') {
    return {
      decision: 'encrypted-state-missing',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: '检测到已有加密数据但初始化状态缺失，拒绝按新安装处理',
      requiresRecovery: true,
      retryable: false,
      encryptedDataPresent: true,
      code: 'STORAGE_STATE_MISSING',
    }
  }
  if (stateInfo.kind === 'corrupt' || stateInfo.kind === 'unsupported') {
    return {
      decision:
        stateInfo.kind === 'unsupported' ? 'encrypted-format-unsupported' : 'encrypted-metadata-corrupt',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: stateInfo.message,
      requiresRecovery: true,
      retryable: false,
      encryptedDataPresent: true,
    }
  }
  if (hasIncompleteRestore(rootDir)) {
    return {
      decision: 'storage-error',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: '检测到未完成的加密存储恢复事务，拒绝将目标目录视为健康安装',
      requiresRecovery: true,
      retryable: false,
      encryptedDataPresent: dataPresent,
      code: 'RESTORE_INCOMPLETE',
    }
  }
  // 第二十六轮：配置完整但尚未迁移的明文安装不能静默创建空加密权威覆盖旧数据；
  // 保持明文模式运行，由「数据与安全」迁移服务显式完成迁移后再切换权威。
  if (
    stateInfo.kind === 'absent' &&
    !dataPresent &&
    hasPlaintextInstall(canonicalConfig)
  ) {
    return {
      decision: 'plaintext-existing',
      mode: 'plaintext',
      writable: true,
      rootDir,
      reason: '检测到未迁移的明文业务数据；请先在「数据与安全」中完成加密迁移',
      requiresRecovery: false,
      retryable: false,
      encryptedDataPresent: false,
    }
  }
  return {
    decision: 'encrypted-ready',
    mode: 'encrypted',
    writable: true,
    rootDir,
    reason: '实验加密配置完整',
    requiresRecovery: false,
    retryable: false,
    encryptedDataPresent: dataPresent,
  }
}

export function resolveEncryptedStorageExperiment(
  options: ResolveEncryptedExperimentOptions,
): EncryptedExperimentResolution {
  const env = options.env ?? process.env
  const canonicalConfig = canonical(options.configDir)
  const { rootDir, issue } = configIssue(env, options, canonicalConfig)
  const dataPresent = existsSync(rootDir)
    ? Object.values(detectEncryptedData(rootDir)).some(Boolean) ||
      readStorageState(rootDir).kind !== 'absent'
    : false
  if (issue) {
    if (!dataPresent) {
      return {
        enabled: false,
        reason: issue,
        storageMode: 'plaintext',
        startup: assessEncryptedStorageStartup(options),
      }
    }
    const assessment: StartupAssessment = {
      decision: 'encrypted-config-incomplete',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: `检测到已初始化的加密数据，但实验配置不完整（${issue}）；拒绝静默回退明文`,
      requiresRecovery: true,
      retryable: false,
      encryptedDataPresent: true,
      code: 'ENCRYPTION_CONFIG_INCOMPLETE',
    }
    return blockedResolution(canonicalConfig, assessment)
  }
  if (rootPathUnsafe(rootDir, canonicalConfig)) {
    return blockedResolution(canonicalConfig, {
      decision: 'storage-error',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: '实验加密目录是软链接或越出隔离 home，拒绝启用',
      requiresRecovery: true,
      retryable: false,
      encryptedDataPresent: dataPresent,
      code: 'STORAGE_PATH_UNSAFE',
    })
  }
  if (
    !dataPresent &&
    readStorageState(rootDir).kind === 'absent' &&
    hasPlaintextInstall(canonicalConfig)
  ) {
    return {
      enabled: false,
      reason: '检测到未迁移的明文业务数据；请先在「数据与安全」中完成加密迁移',
      storageMode: 'plaintext',
      startup: assessEncryptedStorageStartup(options),
    }
  }
  const rootKeyHex = env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
  const keyring = new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(rootKeyHex, 'hex'))
  const provider = new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring,
    namespace: 'experiment',
  })
  const bundle = createEncryptedExperimentStorage({ rootDir, provider })
  const summary = bundle.getStateSummary()
  const metaState = bundle.metaPersistence.readState?.() ?? { kind: 'fresh' as const }

  // 迁移未完成 / 待恢复的备份：明确阻塞普通读写，要求先完成恢复流程。
  let migrationIncomplete = false
  const migrationStatePath = join(rootDir, 'migration-state.json')
  if (existsSync(migrationStatePath)) {
    try {
      const parsed = JSON.parse(readFileSync(migrationStatePath, 'utf8')) as { state?: unknown }
      if (parsed.state !== 'completed') migrationIncomplete = true
    } catch {
      migrationIncomplete = true
    }
  }
  let restorePending = false
  try {
    restorePending = readdirSync(rootDir).some(
      (name) => name.startsWith('.restore-tmp-') || name.endsWith('.nioma-restore-lock'),
    )
  } catch {
    restorePending = false
  }

  let assessment: StartupAssessment
  if (migrationIncomplete) {
    assessment = {
      decision: 'encrypted-migration-incomplete',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: '检测到未完成的加密迁移状态；在恢复完成前禁止写入',
      requiresRecovery: true,
      retryable: false,
      encryptedDataPresent: true,
      code: 'MIGRATION_INCOMPLETE',
    }
  } else if (restorePending) {
    assessment = {
      decision: 'encrypted-backup-pending',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: '检测到中断的恢复暂存或恢复锁；在恢复完成前禁止写入',
      requiresRecovery: true,
      retryable: false,
      encryptedDataPresent: true,
      code: 'RESTORE_PENDING',
    }
  } else if (summary.state === 'absent' && dataPresent) {
    assessment = {
      decision: 'encrypted-state-missing',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: '检测到已有加密数据但初始化状态缺失，拒绝按新安装处理',
      requiresRecovery: true,
      retryable: false,
      encryptedDataPresent: true,
      code: 'STORAGE_STATE_MISSING',
    }
  } else if (metaState.kind === 'missing') {
    assessment = {
      decision: 'encrypted-metadata-missing',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: metaState.message ?? '加密项目元数据缺失',
      requiresRecovery: true,
      retryable: false,
      encryptedDataPresent: true,
      code: 'STORE_METADATA_MISSING',
    }
  } else if (metaState.kind === 'corrupt') {
    assessment = {
      decision: 'encrypted-metadata-corrupt',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: metaState.message ?? '加密项目元数据损坏',
      requiresRecovery: true,
      retryable: false,
      encryptedDataPresent: true,
      code: 'STORE_CORRUPT',
    }
  } else if (metaState.kind === 'unsupported') {
    assessment = {
      decision: 'encrypted-format-unsupported',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: metaState.message ?? '加密数据格式版本不支持',
      requiresRecovery: true,
      retryable: false,
      encryptedDataPresent: true,
      code: 'STORE_FORMAT_UNSUPPORTED',
    }
  } else if (metaState.kind === 'unavailable') {
    const keyRelated =
      metaState.code?.startsWith('KEY_') === true || metaState.code === 'STORAGE_STATE_INIT_FAILED'
    assessment = {
      decision: keyRelated ? 'encrypted-key-unavailable' : 'encrypted-permission-denied',
      mode: 'blocked',
      writable: false,
      rootDir,
      reason: metaState.message ?? '加密存储暂不可用',
      requiresRecovery: metaState.recoveryRequired === true,
      retryable: metaState.retryable === true,
      encryptedDataPresent: true,
      ...(metaState.code ? { code: metaState.code } : {}),
    }
  } else {
    assessment = {
      decision: 'encrypted-ready',
      mode: 'encrypted',
      writable: true,
      rootDir,
      reason: '实验加密配置完整',
      requiresRecovery: false,
      retryable: false,
      encryptedDataPresent: dataPresent,
    }
  }

  if (assessment.mode === 'blocked') {
    const blocked = blockedResolution(canonicalConfig, assessment)
    return {
      ...blocked,
      // 诊断与只读状态摘要可查看，但业务写入口全部走 blocked 适配器，
      // 不会与明文存储同时成为权威。
      rootDir,
      sessionsDir: bundle.sessionsDir,
      provider,
      storageState: summary,
      startup: assessment,
    }
  }

  if (metaState.kind === 'missing' || metaState.kind === 'corrupt') {
    console.warn(
      `[storage] 加密项目元数据处于只读异常状态：${metaState.kind}（state=${summary.state}）`,
    )
  }
  return {
    enabled: true,
    rootDir,
    sessionsDir: bundle.sessionsDir,
    storage: bundle.storage,
    provider,
    metaPersistence: bundle.metaPersistence,
    sessionLog: bundle.sessionLog,
    projectStoreFactory: bundle.projectStoreFactory,
    memoryPersistence: bundle.memoryPersistence,
    memoryStoreFactory: bundle.memoryStoreFactory,
    taskPersistence: bundle.taskPersistence,
    taskStoreFactory: bundle.taskStoreFactory,
    analysisPersistence: bundle.analysisPersistence,
    analysisStoreFactory: bundle.analysisStoreFactory,
    shellHistoryPersistence: bundle.shellHistoryPersistence,
    shellHistoryStoreFactory: bundle.shellHistoryStoreFactory,
    attachmentsPersistence: bundle.attachmentsPersistence,
    remoteAttachmentsStorage: bundle.remoteAttachmentsStorage,
    todoPersistence: bundle.todoPersistence,
    todoStoreFactory: bundle.todoStoreFactory,
    schedulePersistence: bundle.schedulePersistence,
    scheduleStoreFactory: bundle.scheduleStoreFactory,
    referenceStorage: bundle.referenceStorage,
    libraryStorage: bundle.libraryStorage,
    uiPrefsStorage: bundle.uiPrefsStorage,
    skillStorage: bundle.skillStorage,
    terminalLogStorage: bundle.terminalLogStorage,
    auditLogStorage: bundle.auditLogStorage,
    gitDraftsStorage: bundle.gitDraftsStorage,
    storageState: summary,
    storageMode: 'encrypted',
    startup: assessment,
  }
}

export interface ExperimentRuntimeContext {
  mode: 'plaintext' | 'encrypted' | 'blocked'
  reason?: string
  rootDir?: string
  provider?: FileKeyProvider
}

/**
 * 轻量运行时上下文：给文件备份等需要同一业务密钥提供器的模块使用，
 * 不创建会话日志/元数据存储实例，但使用完全一致的隔离与配置判定。
 */
export function resolveExperimentRuntimeContext(
  options: ResolveEncryptedExperimentOptions,
): ExperimentRuntimeContext {
  const env = options.env ?? process.env
  const canonicalConfig = canonical(options.configDir)
  const { rootDir, issue } = configIssue(env, options, canonicalConfig)
  const dataPresent = existsSync(rootDir)
    ? Object.values(detectEncryptedData(rootDir)).some(Boolean) ||
      readStorageState(rootDir).kind !== 'absent'
    : false
  if (issue) {
    if (dataPresent) {
      return {
        mode: 'blocked',
        rootDir,
        reason: `检测到已初始化的加密数据，但实验配置不完整（${issue}）；拒绝静默回退明文`,
      }
    }
    return { mode: 'plaintext', rootDir, ...(issue === 'experiment-flag-off' ? {} : { reason: issue }) }
  }
  if (rootPathUnsafe(rootDir, canonicalConfig)) {
    return { mode: 'blocked', rootDir, reason: '实验加密目录是软链接或越出隔离 home，拒绝启用' }
  }
  const stateInfo = readStorageState(rootDir)
  if (stateInfo.kind === 'corrupt' || stateInfo.kind === 'unsupported') {
    return { mode: 'blocked', rootDir, reason: stateInfo.message }
  }
  if (stateInfo.kind === 'absent' && dataPresent) {
    return {
      mode: 'blocked',
      rootDir,
      reason: '检测到已有加密数据但初始化状态缺失，拒绝按新安装处理',
    }
  }
  if (
    stateInfo.kind === 'absent' &&
    !dataPresent &&
    hasPlaintextInstall(canonicalConfig)
  ) {
    return {
      mode: 'plaintext',
      rootDir,
      reason: '检测到未迁移的明文业务数据；保持明文权威直到完成迁移',
    }
  }
  const rootKeyHex = env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
  const keyring = new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(rootKeyHex, 'hex'))
  const provider = new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring,
    namespace: 'experiment',
  })
  return { mode: 'encrypted', rootDir, provider }
}

export function getExperimentSessionLog(
  experiment: EncryptedExperimentResolution,
  fallbackSessionsDir: string,
): SessionLog {
  return experiment.sessionLog ?? new SessionLog(fallbackSessionsDir)
}
