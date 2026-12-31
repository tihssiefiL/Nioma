import { setFixtureMode } from '../../test-permissions'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  realpathSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionLog } from '../../services/session-log'
import { RevertService } from '../../services/revert-service'
import { hashContent } from '../../services/granted-write-tools'
import { recoverWriteJournals } from '../../services/write-recovery'
import type { WorkspaceGrant } from '../../services/workspace'
import { ChangeCollector } from '../../services/granted-write-tools'
import {
  createEncryptedChangeBackupStore,
  resolveChangeBackupStore,
  type ChangeBackupStore,
} from '../change-backup'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'
import { resolveEncryptedStorageExperiment } from '../encrypted-experiment'

/**
 * F1–F15：文件变更备份与撤销在隔离加密模式下的真实业务验证（第十九轮 P1）。
 * 使用真实 ChangeCollector / RevertService / SessionLog / write-recovery。
 */

const tempDirs: string[] = []
const chmodRestores: Array<() => void> = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-rev-enc-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const restore of chmodRestores.splice(0).reverse()) {
    try {
      restore()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function envFor(home: string, key: string): NodeJS.ProcessEnv {
  return {
    NIOMA_ENCRYPTION_EXPERIMENT: '1',
    NIOMA_HOME: home,
    NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
    NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: key,
  }
}

function grants(root: string): WorkspaceGrant[] {
  return [{ root, mode: 'write', source: 'project', grantedAt: Date.now() }]
}

interface Fx {
  home: string
  project: string
  key: string
  rootDir: string
  store: ChangeBackupStore
  log: SessionLog
  revert: RevertService
  write: (
    sessionId: string,
    turnId: string,
    runId: string,
    target: string,
    after: string,
    options?: { targetPath?: string },
  ) => ReturnType<ChangeCollector['finalize']>
  writeMulti: (
    sessionId: string,
    runId: string,
    steps: Array<{ path: string; after: string; targetPath?: string }>,
  ) => ReturnType<ChangeCollector['finalize']>
}

function fx(): Fx {
  const home = tempDir()
  const project = join(home, 'project')
  mkdirSync(project, { recursive: true })
  const key = randomBytes(32).toString('hex')
  const rootDir = join(home, 'encrypted-experiment')
  // 先把初始化状态准备好（实验启动路径会建立 state）。
  const started = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
  started?.storage?.close()
  const store = resolveChangeBackupStore({ env: envFor(home, key), configDir: home })
  const log = new SessionLog(join(home, 'sessions'))
  const revert = new RevertService(log, undefined, { backupStore: store })

  const writeMulti: Fx['writeMulti'] = (sessionId, runId, steps) => {
    const collector = new ChangeCollector(
      join(home, 'backups', runId),
      { sessionId, runId },
      { backupStore: store },
    )
    for (const step of steps) {
      const before = existsSync(step.path) ? readFileSync(step.path, 'utf8') : null
      collector.prepareWrite(step.path, before, step.after, {
        ...(step.targetPath ? { targetPath: step.targetPath } : {}),
      })
      writeFileSync(step.targetPath ?? step.path, step.after, 'utf8')
      collector.commitWrite(step.path)
    }
    return collector.finalize()
  }
  const write: Fx['write'] = (sessionId, turnId, runId, target, after, options) =>
    writeMulti(sessionId, runId, [{ path: target, after, ...options }])

  return { home, project, key, rootDir, store, log, revert, write, writeMulti }
}

function recordTurn(
  log: SessionLog,
  sessionId: string,
  turnId: string,
  changes: ReturnType<ChangeCollector['finalize']>,
): void {
  log.appendTurnStart(sessionId, turnId, '编辑文件')
  log.appendTurnEnd(sessionId, {
    id: turnId,
    text: '完成',
    status: 'done',
    changes,
  })
}

describe('F1–F6 加密备份下的真实撤销语义', () => {
  it('F1 创建新文件后撤销：文件被删除，备份为密文且无明文残留', () => {
    const f = fx()
    const target = join(f.project, 'new.ts')
    const marker = 'F1_SECRET_SOURCE_MARKER'
    const changes = f.write('s1', 't1', 'run-1', target, `export const x = '${marker}'\n`)
    recordTurn(f.log, 's1', 't1', changes)
    expect(readFileSync(target, 'utf8')).toContain(marker)
    expect(changes[0]!.afterBackupPath).toBeTruthy()
    expect(readFileSync(changes[0]!.afterBackupPath!, 'utf8')).not.toContain(marker)
    expect(existsSync(join(f.home, 'backups'))).toBe(false)
    const result = f.revert.revert('s1', 't1', target, grants(f.project))
    expect(result.status).toBe('reverted')
    expect(existsSync(target)).toBe(false)
  })

  it('F2 修改已有文件后撤销：字节内容与权限保持不变', () => {
    const f = fx()
    const target = join(f.project, 'app.ts')
    writeFileSync(target, 'const before = 1\n', 'utf8')
    setFixtureMode(target, 0o755)
    const originalMode = statMode(target)
    const changes = f.write('s1', 't1', 'run-2', target, 'const after = 2\n')
    recordTurn(f.log, 's1', 't1', changes)
    expect(readFileSync(target, 'utf8')).toBe('const after = 2\n')
    f.revert.revert('s1', 't1', target, grants(f.project))
    expect(readFileSync(target, 'utf8')).toBe('const before = 1\n')
    expect(statMode(target)).toBe(originalMode)
  })

  it('F3 连续修改与多次撤销：按轮次回退到中间版本与初始版本', () => {
    const f = fx()
    const target = join(f.project, 'chain.ts')
    writeFileSync(target, 'v0\n', 'utf8')
    recordTurn(f.log, 's1', 't1', f.write('s1', 't1', 'run-a', target, 'v1\n'))
    recordTurn(f.log, 's1', 't2', f.write('s1', 't2', 'run-b', target, 'v2\n'))
    expect(readFileSync(target, 'utf8')).toBe('v2\n')
    f.revert.revert('s1', 't2', target, grants(f.project))
    expect(readFileSync(target, 'utf8')).toBe('v1\n')
    f.revert.revert('s1', 't1', target, grants(f.project))
    expect(readFileSync(target, 'utf8')).toBe('v0\n')
  })

  it('F4 大型代码文件：加密备份与撤销字节一致', () => {
    const f = fx()
    const target = join(f.project, 'big.ts')
    // 大型真实代码文件（约 300KB），只改动中间一小段（避免病理 diff 全量替换）。
    const lines = Array.from({ length: 12000 }, (_, i) => `export const line${i} = ${i}`)
    const before = `${lines.join('\n')}\n`
    lines[6000] = 'export const line6000 = "changed"'
    const after = `${lines.join('\n')}\n`
    writeFileSync(target, before, 'utf8')
    const changes = f.write('s1', 't1', 'run-big', target, after)
    recordTurn(f.log, 's1', 't1', changes)
    expect(hashContent(readFileSync(target))).toBe(hashContent(after))
    f.revert.revert('s1', 't1', target, grants(f.project))
    expect(hashContent(readFileSync(target))).toBe(hashContent(before))
  })

  it('F5 中文与特殊字符路径：写入、备份与撤销正常', () => {
    const f = fx()
    const dir = join(f.project, '中文 目录 (v1)')
    mkdirSync(dir, { recursive: true })
    const target = join(dir, '文件 名@#.txt')
    writeFileSync(target, '原始内容\n', 'utf8')
    const changes = f.write('s1', 't1', 'run-cn', target, '修改后的内容\n')
    recordTurn(f.log, 's1', 't1', changes)
    expect(readFileSync(target, 'utf8')).toBe('修改后的内容\n')
    f.revert.revert('s1', 't1', target, grants(f.project))
    expect(readFileSync(target, 'utf8')).toBe('原始内容\n')
  })

  it('F6 软链接写入与撤销：链接保持软链接，真实目标内容恢复', () => {
    const f = fx()
    const real = join(realpathSync(f.project), 'real.txt')
    const link = join(f.project, 'link.txt')
    writeFileSync(real, 'real-before\n', 'utf8')
    symlinkSync(real, link)
    const changes = f.write('s1', 't1', 'run-link', link, 'real-after\n', {
      targetPath: real,
    })
    recordTurn(f.log, 's1', 't1', changes)
    expect(readFileSync(real, 'utf8')).toBe('real-after\n')
    f.revert.revert('s1', 't1', link, grants(f.project))
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readlinkSync(link)).toBe(real)
    expect(readFileSync(real, 'utf8')).toBe('real-before\n')
  })
})

describe('F7–F11 备份失败、密钥/文件异常与外部修改保护', () => {
  it('F7 备份写入失败：编辑前抛错，目标文件保持原样（不会被覆盖）', () => {
    const f = fx()
    const target = join(f.project, 'safe.ts')
    writeFileSync(target, 'original\n', 'utf8')
    const backupRoot = join(f.rootDir, 'change-backups')
    mkdirSync(backupRoot, { recursive: true })
    setFixtureMode(backupRoot, 0o500)
    chmodRestores.push(() => setFixtureMode(backupRoot, 0o700))
    const collector = new ChangeCollector(
      join(f.home, 'backups', 'run-fail'),
      { sessionId: 's1', runId: 'run-fail' },
      { backupStore: f.store },
    )
    expect(() => collector.prepareWrite(target, 'original\n', 'changed\n')).toThrowError(/备份/)
    expect(readFileSync(target, 'utf8')).toBe('original\n')
    setFixtureMode(backupRoot, 0o700)
  })

  it('F8 密钥不可用：撤销进入明确不可恢复状态，目标不被覆盖', () => {
    const home = tempDir()
    const project = join(home, 'proj')
    mkdirSync(project, { recursive: true })
    const rootDir = join(home, 'encrypted-experiment')
    const keyring = new MockSystemKeyring('rev-acct', randomBytes(32))
    const provider = new FileKeyProvider({ dataDir: join(home, 'keys'), keyring, namespace: 'rev' })
    provider.getOrCreateKey('change-backups', { create: true })
    const store = createEncryptedChangeBackupStore({ rootDir, configDir: home, provider })
    const log = new SessionLog(join(home, 'sessions'))
    const target = join(project, 'locked.ts')
    writeFileSync(target, 'before\n', 'utf8')
    const collector = new ChangeCollector(
      join(home, 'backups', 'run-key'),
      { sessionId: 's1', runId: 'run-key' },
      { backupStore: store },
    )
    collector.prepareWrite(target, 'before\n', 'after\n')
    writeFileSync(target, 'after\n', 'utf8')
    collector.commitWrite(target)
    recordTurn(log, 's1', 't1', collector.finalize())

    keyring.setMode('locked')
    try {
      const service = new RevertService(log, undefined, { backupStore: store })
      const preview = service.preview('s1', 't1', target, grants(project))
      expect(preview.files[0]!.status).toBe('conflict')
      expect(preview.files[0]!.reason).toBe('backup-unavailable')
      expect(preview.files[0]!.targetText).toBeNull()
      expect(() => service.revert('s1', 't1', target, grants(project))).toThrowError(
        /无法解开|无法撤销/,
      )
      expect(readFileSync(target, 'utf8')).toBe('after\n')
    } finally {
      keyring.setMode('available')
    }
  })

  it('F9 备份损坏：明确不可恢复，不用空内容替代', () => {
    const f = fx()
    const target = join(f.project, 'corrupt.ts')
    writeFileSync(target, 'before\n', 'utf8')
    const changes = f.write('s1', 't1', 'run-corrupt', target, 'after\n')
    recordTurn(f.log, 's1', 't1', changes)
    const backupPath = changes[0]!.backupPath!
    writeFileSync(backupPath, 'corrupted-envelope', 'utf8')
    const plan = f.revert.preview('s1', 't1', target, grants(f.project)).files[0]!
    expect(plan.status).toBe('conflict')
    expect(plan.reason).toBe('backup-unavailable')
    expect(() => f.revert.revert('s1', 't1', target, grants(f.project))).toThrowError(/无法撤销/)
    expect(readFileSync(target, 'utf8')).toBe('after\n')
  })

  it('F10 备份缺失：明确 backup-missing，恢复备份后重试可成功（F15 恢复流程重试）', () => {
    const f = fx()
    const target = join(f.project, 'missing.ts')
    writeFileSync(target, 'before\n', 'utf8')
    const changes = f.write('s1', 't1', 'run-missing', target, 'after\n')
    recordTurn(f.log, 's1', 't1', changes)
    const backupPath = changes[0]!.backupPath!
    const original = readFileSync(backupPath)
    rmSync(backupPath)
    const plan = f.revert.preview('s1', 't1', target, grants(f.project)).files[0]!
    expect(plan.reason).toBe('backup-missing')
    expect(() => f.revert.revert('s1', 't1', target, grants(f.project))).toThrowError(/备份缺失/)
    expect(readFileSync(target, 'utf8')).toBe('after\n')
    // F15：恢复备份文件后再次恢复成功
    writeFileSync(backupPath, original)
    const result = f.revert.revert('s1', 't1', target, grants(f.project))
    expect(result.status).toBe('reverted')
    expect(readFileSync(target, 'utf8')).toBe('before\n')
  })

  it('F11 文件更新后又发生外部修改：不无条件覆盖，abort 返回冲突与真实 diff', () => {
    const f = fx()
    const target = join(f.project, 'external.ts')
    writeFileSync(target, 'base\n', 'utf8')
    const changes = f.write('s1', 't1', 'run-ext', target, 'agent\n')
    recordTurn(f.log, 's1', 't1', changes)
    writeFileSync(target, 'external edit\n', 'utf8')
    const plan = f.revert.preview('s1', 't1', target, grants(f.project)).files[0]!
    expect(plan.status).toBe('conflict')
    expect(plan.reason).toBe('modified')
    expect(plan.currentText).toBe('external edit\n')
    expect(plan.targetText).toBe('base\n')
    expect(plan.diff).toContain('external edit')
    expect(plan.diff).toContain('base')
    const result = f.revert.revert('s1', 't1', target, grants(f.project))
    expect(result.status).toBe('conflict')
    expect(readFileSync(target, 'utf8')).toBe('external edit\n')
  })
})

describe('F12–F14 重启恢复、多 Agent 与崩溃对账', () => {
  it('F12 应用重启后撤销：重新解析加密备份存储仍可撤销并生成加密快照', () => {
    const f = fx()
    const target = join(f.project, 'restart.ts')
    writeFileSync(target, 'before\n', 'utf8')
    const changes = f.write('s1', 't1', 'run-restart', target, 'after\n')
    recordTurn(f.log, 's1', 't1', changes)
    // 模拟应用重启：新建 store / log / service，仅共享 home 与 key。
    const store2 = resolveChangeBackupStore({ env: envFor(f.home, f.key), configDir: f.home })
    const log2 = new SessionLog(join(f.home, 'sessions'))
    const revert2 = new RevertService(log2, undefined, { backupStore: store2 })
    const result = revert2.revert('s1', 't1', target, grants(f.project))
    expect(result.status).toBe('reverted')
    expect(readFileSync(target, 'utf8')).toBe('before\n')
    expect(result.snapshotPath).toBeTruthy()
    expect(readFileSync(result.snapshotPath!, 'utf8')).not.toContain('after')
    expect(result.snapshotPath!.endsWith('.enc')).toBe(true)
  })

  it('F13 多 Agent 操作与撤销：各自轮次独立撤销且互不覆盖历史', () => {
    const f = fx()
    const target = join(f.project, 'multi.ts')
    writeFileSync(target, 'v0\n', 'utf8')
    recordTurn(f.log, 'agent-a', 'ta1', f.write('agent-a', 'ta1', 'run-a', target, 'a1\n'))
    recordTurn(f.log, 'agent-b', 'tb1', f.write('agent-b', 'tb1', 'run-b', target, 'b1\n'))
    expect(readFileSync(target, 'utf8')).toBe('b1\n')
    f.revert.revert('agent-b', 'tb1', target, grants(f.project))
    expect(readFileSync(target, 'utf8')).toBe('a1\n')
    f.revert.revert('agent-a', 'ta1', target, grants(f.project))
    expect(readFileSync(target, 'utf8')).toBe('v0\n')
  })

  it('F14 写入成功但运行意外终止：重启对账可从加密日志恢复改动记录', () => {
    const home = tempDir()
    const project = join(home, 'proj')
    mkdirSync(project, { recursive: true })
    const key = randomBytes(32).toString('hex')
    const env = envFor(home, key)
    const started = resolveEncryptedStorageExperiment({ env, configDir: home })
    expect(started.enabled).toBe(true)
    const store1 = resolveChangeBackupStore({ env, configDir: home })
    const sessionId = 'sess-crash'
    const turnId = 'turn-crash'
    const target = join(project, 'crash.ts')
    writeFileSync(target, 'before\n', 'utf8')
    const projectStore = started.projectStoreFactory!(home)
    const p = projectStore.createProject({ name: '崩溃项目', root: project })
    projectStore.createSession({
      projectId: p.id,
      id: sessionId,
      title: '崩溃会话',
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    started.sessionLog!.appendTurnStart(sessionId, turnId, '改文件')
    const collector = new ChangeCollector(
      join(home, 'backups', turnId),
      { sessionId, runId: turnId },
      { backupStore: store1 },
    )
    collector.prepareWrite(target, 'before\n', 'after crash\n')
    writeFileSync(target, 'after crash\n', 'utf8')
    collector.commitWrite(target)
    // 进程在 turn/end 前退出：关闭存储，重新打开（新 store/provider）。
    started.sessionLog!.closeStorage()
    started.storage!.close()

    const reopened = resolveEncryptedStorageExperiment({ env, configDir: home })
    const store2 = resolveChangeBackupStore({ env, configDir: home })
    const recovered = recoverWriteJournals(
      join(home, 'backups'),
      reopened.sessionLog!,
      store2,
    )
    expect(recovered).toBe(1)
    const turn = reopened.sessionLog!.getTurn(sessionId, turnId)
    expect(turn?.changes).toHaveLength(1)
    const change = turn!.changes[0]!
    expect(change.afterHash).toBe(hashContent('after crash\n'))
    const backup = store2.readText(change.backupPath!)
    expect(backup.state).toBe('ok')
    if (backup.state === 'ok') expect(backup.text).toBe('before\n')
    // 幂等：再次对账不重复追加
    expect(recoverWriteJournals(join(home, 'backups'), reopened.sessionLog!, store2)).toBe(0)
    reopened.storage!.close()
  })
})

function statMode(path: string): number {
  const { statSync } = require('node:fs') as typeof import('node:fs')
  return statSync(path).mode & 0o777
}
