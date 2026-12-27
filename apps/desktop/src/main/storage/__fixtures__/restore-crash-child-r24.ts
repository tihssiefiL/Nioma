import { join } from 'node:path'
import { restoreExperimentRecoveryArchive } from '../experiment-recovery'
import { FileKeyProvider, MockSystemKeyring } from '../prototype/key-provider'

/**
 * 第二十四轮独立子进程崩溃测试：在指定事务阶段直接 process.exit（真实进程
 * 强制终止，不执行任何 try/catch/finally 清理）。
 */
async function main(): Promise<void> {
  const [archiveFile, passphrase, rootDir, crashStep, rootKeyHex] = process.argv.slice(2)
  if (!archiveFile || !passphrase || !rootDir || !crashStep || !rootKeyHex) {
    throw new Error('invalid crash child arguments')
  }
  const provider = new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring: new MockSystemKeyring('r24-crash-account', Buffer.from(rootKeyHex, 'hex')),
    namespace: 'experiment',
  })
  restoreExperimentRecoveryArchive({
    archiveFile,
    passphrase,
    rootDir,
    provider,
    now: () => 1_700_000_000_000,
    hooks: {
      onStep(step) {
        if (step === crashStep) process.exit(86)
      },
    },
  })
  process.exit(0)
}

void main()
