import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { ProjectSessionStore, type ProjectSessionStorePersistence } from '../services/project-session-store'
import { SessionLog } from '../services/session-log'
import { EncryptedSessionLogStorage } from './prototype/encrypted-session-log-storage.ts'
import { EncryptedStore } from './prototype/encrypted-store.ts'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider.ts'

/**
 * 有限生产存储接入的实验性开关（第十八轮，默认关闭）。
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

export interface EncryptedExperimentResolution {
  enabled: boolean
  reason?: string
  rootDir?: string
  sessionsDir?: string
  storage?: EncryptedSessionLogStorage
  provider?: FileKeyProvider
  metaPersistence?: ProjectSessionStorePersistence
  sessionLog?: SessionLog
  projectStoreFactory?: (configDir: string) => ProjectSessionStore
}

export interface ResolveEncryptedExperimentOptions {
  env?: NodeJS.ProcessEnv
  configDir: string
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

export function resolveEncryptedStorageExperiment(
  options: ResolveEncryptedExperimentOptions,
): EncryptedExperimentResolution {
  const env = options.env ?? process.env
  if (env.NIOMA_ENCRYPTION_EXPERIMENT !== '1') {
    return { enabled: false, reason: 'experiment-flag-off' }
  }
  const isolatedHome = env.NIOMA_HOME
  if (!isolatedHome) {
    return {
      enabled: false,
      reason: 'requires-isolated-NIOMA_HOME：拒绝在默认用户数据目录启用实验加密',
    }
  }
  const canonicalConfig = canonical(options.configDir)
  const canonicalHome = canonical(isolatedHome)
  if (canonicalConfig !== canonicalHome) {
    return {
      enabled: false,
      reason: 'configDir 与显式 NIOMA_HOME 不一致，拒绝启用实验加密',
    }
  }
  const forbidden = [join(homedir(), '.nioma'), join(homedir(), '.nioma-dev')].map(canonical)
  if (forbidden.includes(canonicalConfig)) {
    return {
      enabled: false,
      reason: '拒绝在正式/开发用户数据目录（~/.nioma 或 ~/.nioma-dev）启用实验加密',
    }
  }
  if (env.NIOMA_ENCRYPTION_EXPERIMENT_MODE !== 'isolated-test') {
    return {
      enabled: false,
      reason: '仅支持 isolated-test 模式（真实系统密钥持久化尚未通过生产验证）',
    }
  }
  const rootKeyHex = env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
  if (!/^[0-9a-fA-F]{64}$/.test(rootKeyHex)) {
    return {
      enabled: false,
      reason: 'isolated-test 模式需要 32 字节十六进制测试根密钥（不写入仓库，由测试运行生成）',
    }
  }
  const rootDir = resolve(join(canonicalConfig, 'encrypted-experiment'))
  if (!isInside(canonicalConfig, rootDir)) {
    return { enabled: false, reason: '实验加密目录越界' }
  }
  mkdirSync(join(rootDir, 'keys'), { recursive: true, mode: 0o700 })
  const sessionsDir = join(rootDir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })
  const keyring = new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(rootKeyHex, 'hex'))
  const provider = new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring,
    namespace: 'experiment',
  })
  const storage = new EncryptedSessionLogStorage({
    rootDir: sessionsDir,
    provider,
    purpose: 'session-events',
    syncMode: 'each',
  })
  const metaStore = new EncryptedStore({
    dir: join(rootDir, 'meta'),
    provider,
    purpose: 'session-meta',
  })
  // 隔离实验启动时显式创建元数据用途密钥（测试钥匙串始终可用）。
  provider.getOrCreateKey('session-meta', { create: true })
  const metaPersistence: ProjectSessionStorePersistence = {
    read: () => {
      if (!existsSync(join(rootDir, 'meta'))) return null
      try {
        return metaStore.readFileOrNull('projects.json.enc')?.toString('utf8') ?? null
      } catch (error) {
        // 让 ProjectSessionStore 进入 corrupt/只读降级；绝不回退到明文副本。
        throw error
      }
    },
    write: (text: string) => {
      metaStore.writeFile('projects.json.enc', Buffer.from(text, 'utf8'))
    },
  }
  return {
    enabled: true,
    rootDir,
    sessionsDir,
    storage,
    provider,
    metaPersistence,
    sessionLog: new SessionLog(sessionsDir, storage),
    projectStoreFactory: (configDir: string) =>
      new ProjectSessionStore(join(configDir, 'projects.json'), {
        persistence: metaPersistence,
      }),
  }
}

export function getExperimentSessionLog(
  experiment: EncryptedExperimentResolution,
  fallbackSessionsDir: string,
): SessionLog {
  return experiment.sessionLog ?? new SessionLog(fallbackSessionsDir)
}
