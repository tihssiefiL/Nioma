import { join } from 'node:path'
import { EncryptedSessionLogStorage } from '../../storage/prototype/encrypted-session-log-storage.ts'
import { FileKeyProvider, MockSystemKeyring } from '../../storage/prototype/key-provider.ts'
import type { InitRequest } from './messages'
import type { SessionSourceReader } from './engine'

/**
 * 搜索 worker 侧的加密会话来源（第十九轮，仅 isolated-test 实验模式）。
 *
 * 最小权限：
 * - 只传递非敏感路径（rootDir），不通过消息传递任何密钥；
 * - isolated-test 根密钥来自进程环境变量（与实验解析器一致，从不写日志）；
 * - worker 只读打开加密日志，短生命周期只读句柄，不取写锁、不落明文副本；
 * - 密钥不可用/日志缺失/损坏/格式不支持时抛带明确 code 的错误，引擎保留旧索引。
 */
export function createSearchSourceFromInit(
  init: Pick<InitRequest, 'sessionSource'>,
): SessionSourceReader | undefined {
  if (!init.sessionSource) return undefined
  if (init.sessionSource.kind !== 'encrypted-append') {
    throw new Error('UNSUPPORTED_SESSION_SOURCE：不支持的会话来源类型')
  }
  const rootKeyHex = process.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
  if (!/^[0-9a-fA-F]{64}$/.test(rootKeyHex)) {
    const error = new Error('KEY_UNAVAILABLE：搜索 worker 无法访问隔离测试根密钥')
    ;(error as Error & { code?: string }).code = 'KEY_UNAVAILABLE'
    throw error
  }
  const rootDir = init.sessionSource.rootDir
  const keyring = new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(rootKeyHex, 'hex'))
  const provider = new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring,
    namespace: 'experiment',
  })
  const storage = new EncryptedSessionLogStorage({
    rootDir: join(rootDir, 'sessions'),
    provider,
    purpose: 'session-events',
    syncMode: 'each',
  })
  return storage.createSearchSessionSource()
}
