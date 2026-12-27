import { join } from 'node:path'
import { createEncryptedExperimentStorage } from '../../apps/desktop/src/main/storage/encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from '../../apps/desktop/src/main/storage/prototype/key-provider'

/**
 * 备份期间并发写入子进程（第二十三轮基准/一致性测试用）：
 * 持续写入任务计划与事件日志，用于验证导出期间源数据变化会被检测并记录影响。
 */
async function main(): Promise<void> {
  const [rootDir, rootKeyHex, sessionId, durationMsRaw] = process.argv.slice(2)
  if (!rootDir || !rootKeyHex || !sessionId) throw new Error('invalid writer arguments')
  const durationMs = Number(durationMsRaw ?? '2000')
  const keyring = new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(rootKeyHex, 'hex'))
  const provider = new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring,
    namespace: 'experiment',
  })
  const bundle = createEncryptedExperimentStorage({ rootDir, provider })
  const deadline = Date.now() + durationMs
  let writes = 0
  while (Date.now() < deadline) {
    try {
      bundle.taskPersistence.write(sessionId, {
        sessionId,
        items: [{ id: `w-${writes}`, text: `concurrent-write-${writes}`, done: false }],
        updatedAt: Date.now(),
      } as never)
      bundle.sessionLog.appendRawEvents(sessionId, [
        { type: 'concurrent/write', sessionId, at: Date.now(), seq: writes },
      ])
      writes += 1
    } catch {
      /* 源存储被锁/瞬时冲突时继续尝试 */
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  try {
    bundle.storage.close?.()
  } catch {
    /* ignore */
  }
  process.stdout.write(JSON.stringify({ writes }))
}

void main()
