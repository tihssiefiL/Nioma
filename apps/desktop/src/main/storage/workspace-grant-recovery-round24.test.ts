/**
 * 第二十四轮：文件撤销记录与 WorkspaceGrant 跨安装恢复验收（组件/服务级）。
 *
 * 覆盖：安装 A 在临时工作区创建/修改文件并生成真实加密撤销备份 → 导出 →
 * 全新安装 B 恢复 → 默认不继承授权且不能写入原工作区 → 正常授权后预览/冲突检测/
 * 撤销/重启后状态保持；同时验证跨安装 backupPath 重定位。
 * 真实 Electron UI 撤销流程见 round24 文档（独立 Electron UI 验收仍标 PARTIAL）。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createEncryptedChangeBackupStore } from './change-backup'
import { RevertService } from '../services/revert-service'
import { hashContent } from '../services/granted-write-tools'
import { assertWriteGrant, checkGrantAccess, type WorkspaceGrant } from '../services/workspace'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
} from './experiment-recovery'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})
const now = () => 1_700_000_000_000
const PASSPHRASE = 'r24-undo-passphrase'
const ACCOUNT = 'nioma-encryption-experiment'

function makeInstall(prefix: string, rootKey: Buffer) {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring(ACCOUNT, rootKey)
  const provider = new FileKeyProvider({ dataDir: join(root, 'keys'), keyring, namespace: 'experiment' })
  createInitialStorageState({ rootDir: root, installationId: provider.instanceId, now })
  const bundle = createEncryptedExperimentStorage({ rootDir: root, provider, now })
  return { home, root, keyring, provider, bundle }
}

describe('round24 workspace grant and encrypted file undo after cross-install restore', () => {
  it('requires re-grant, previews conflicts, reverts allowed changes, and preserves reverted state after restart', () => {
    const rootKeyA = randomBytes(32)
    const installA = makeInstall('nioma-r24-undo-a-', rootKeyA)
    const project = tempDir('nioma-r24-undo-workspace-')
    const aPath = join(project, 'a.txt')
    const bPath = join(project, 'b.txt')
    const newPath = join(project, 'created-by-agent.txt')
    const cPath = join(project, 'c.txt')
    writeFileSync(aPath, 'original-v1\n')
    writeFileSync(bPath, 'b-original\n')
    writeFileSync(cPath, 'c-original\n')

    const store = installA.bundle.projectStoreFactory(installA.home)
    const projectRec = store.createProject({ name: 'R24_UNDO_PROJECT', root: project })
    const session = store.createSession({
      projectId: projectRec.id,
      id: 'r24-undo-session',
      title: 'R24_UNDO',
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    const subSession = store.createSession({
      projectId: projectRec.id,
      id: 'r24-undo-subagent',
      title: 'R24_UNDO_SUB',
      channelId: '',
      modelId: '',
      mode: 'agent',
    })

    const changeStoreA = createEncryptedChangeBackupStore({
      rootDir: installA.root,
      configDir: installA.home,
      provider: installA.provider,
    })
    const backupDirA = join(installA.home, 'backups', 'run-1')
    // 文件 a：两次修改（v1 -> v2 -> v3）
    const aBackup1 = changeStoreA.writeFile(backupDirA, 'a-turn1.bak', 'original-v1\n')
    writeFileSync(aPath, 'agent-v2\n')
    const aBackup2 = changeStoreA.writeFile(backupDirA, 'a-turn2.bak', 'agent-v2\n')
    writeFileSync(aPath, 'agent-v3\n')
    // 文件 b：子 Agent 修改
    const bBackup = changeStoreA.writeFile(backupDirA, 'b-sub.bak', 'b-original\n')
    writeFileSync(bPath, 'b-agent-sub\n')
    // 新文件
    writeFileSync(newPath, 'new-file-content\n')
    // 额外未撤销修改（用于验证原工作区消失时的安全行为）
    const cBackup = changeStoreA.writeFile(backupDirA, 'c-turn2.bak', 'c-original\n')
    writeFileSync(cPath, 'c-agent-v2\n')

    installA.bundle.sessionLog.appendTurnStart(session.id, 'turn-1', 'modify a')
    installA.bundle.sessionLog.appendTurnEnd(session.id, {
      id: 'turn-1',
      text: 'done',
      status: 'done',
      changes: [
        {
          path: aPath,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath: aBackup1,
          beforeHash: hashContent('original-v1\n'),
          afterHash: hashContent('agent-v2\n'),
        },
      ],
    })
    installA.bundle.sessionLog.appendTurnStart(session.id, 'turn-2', 'modify a again + create')
    installA.bundle.sessionLog.appendTurnEnd(session.id, {
      id: 'turn-2',
      text: 'done',
      status: 'done',
      changes: [
        {
          path: aPath,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath: aBackup2,
          beforeHash: hashContent('agent-v2\n'),
          afterHash: hashContent('agent-v3\n'),
        },
        {
          path: newPath,
          added: 1,
          removed: 0,
          isNew: true,
          backupPath: null,
          afterHash: hashContent('new-file-content\n'),
        },
        {
          path: cPath,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath: cBackup,
          beforeHash: hashContent('c-original\n'),
          afterHash: hashContent('c-agent-v2\n'),
        },
      ],
    })
    installA.bundle.sessionLog.appendTurnStart(subSession.id, 'sub-turn-1', 'subagent edit b')
    installA.bundle.sessionLog.appendTurnEnd(subSession.id, {
      id: 'sub-turn-1',
      text: 'done',
      status: 'done',
      changes: [
        {
          path: bPath,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath: bBackup,
          beforeHash: hashContent('b-original\n'),
          afterHash: hashContent('b-agent-sub\n'),
        },
      ],
    })

    // 导出并关闭 A
    const archive = join(tempDir('nioma-r24-undo-archive-'), 'undo.niomabak')
    exportExperimentRecoveryArchive({
      rootDir: installA.root,
      provider: installA.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    try {
      installA.bundle.storage.close?.()
    } catch {
      /* ignore */
    }

    // 全新安装 B 恢复
    const rootKeyB = randomBytes(32)
    const homeB = tempDir('nioma-r24-undo-b-')
    const rootB = join(homeB, 'encrypted-experiment')
    const keyringB = new MockSystemKeyring(ACCOUNT, rootKeyB)
    const providerB = new FileKeyProvider({ dataDir: join(rootB, 'keys'), keyring: keyringB, namespace: 'experiment' })
    restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: rootB,
      provider: providerB,
      now,
    })
    const bundleB = createEncryptedExperimentStorage({ rootDir: rootB, provider: providerB, now })
    const changeStoreB = createEncryptedChangeBackupStore({
      rootDir: rootB,
      configDir: homeB,
      provider: providerB,
    })
    const revertB = new RevertService(bundleB.sessionLog, undefined, { backupStore: changeStoreB })

    // 默认不继承授权：B 恢复后的会话记录可用，但 grants 为空时不能写入原工作区
    const previewNoGrant = checkGrantAccess(aPath, [])
    expect(previewNoGrant.ok).toBe(false)
    const aBefore = readFileSync(aPath, 'utf8')
    expect(() => revertB.revert(session.id, 'turn-2', aPath, [])).toThrow()
    expect(readFileSync(aPath, 'utf8')).toBe(aBefore)

    // 正常授权流程：显式重新授予原临时工作区写权限
    const grantsB: WorkspaceGrant[] = [
      { root: project, mode: 'write', source: 'user-picked', grantedAt: Date.now() },
    ]
    expect(() => assertWriteGrant(aPath, grantsB)).not.toThrow()
    expect(checkGrantAccess(aPath, grantsB).ok).toBe(true)

    // 撤销预览：备份路径跨安装重定位成功，且识别当前内容状态
    const preview = revertB.preview(session.id, 'turn-2', aPath, grantsB).files[0]!
    expect(preview.status).toBe('clean')
    expect(preview.targetText).toBe('agent-v2\n')
    expect(preview.currentText).toBe('agent-v3\n')

    // 内容冲突检测：用户后续修改文件后，预览应报告 conflict 且默认不覆盖
    writeFileSync(aPath, 'user-manual-edit\n')
    const conflictPreview = revertB.preview(session.id, 'turn-2', aPath, grantsB).files[0]!
    expect(conflictPreview.status).toBe('conflict')
    expect(conflictPreview.reason).toBe('modified')
    const aborted = revertB.revert(session.id, 'turn-2', aPath, grantsB)
    expect(aborted.status).toBe('conflict')
    expect(readFileSync(aPath, 'utf8')).toBe('user-manual-edit\n')

    // 明确选择覆盖后执行允许的撤销，并保留冲突快照
    const forced = revertB.revert(session.id, 'turn-2', aPath, grantsB, { strategy: 'overwrite' })
    expect(forced.status).toBe('reverted')
    expect(readFileSync(aPath, 'utf8')).toBe('agent-v2\n')
    expect(forced.snapshotPath && existsSync(forced.snapshotPath)).toBe(true)

    // 新增文件撤销 = 删除；子 Agent 修改的 b 也可撤销
    const newPreview = revertB.preview(session.id, 'turn-2', newPath, grantsB).files[0]!
    expect(newPreview.action).toBe('delete')
    expect(revertB.revert(session.id, 'turn-2', newPath, grantsB).status).toBe('reverted')
    expect(existsSync(newPath)).toBe(false)
    const subRevert = revertB.revert(subSession.id, 'sub-turn-1', bPath, grantsB)
    expect(subRevert.status).toBe('reverted')
    expect(readFileSync(bPath, 'utf8')).toBe('b-original\n')

    // 再撤销第一次修改：恢复到最初内容
    expect(revertB.revert(session.id, 'turn-1', aPath, grantsB).status).toBe('reverted')
    expect(readFileSync(aPath, 'utf8')).toBe('original-v1\n')

    // 重启（重新打开 B 加密存储）后撤销记录状态保持；重复撤销被拒绝
    try {
      bundleB.storage.close?.()
    } catch {
      /* ignore */
    }
    const bundleB2 = createEncryptedExperimentStorage({ rootDir: rootB, provider: providerB, now })
    const revertB2 = new RevertService(bundleB2.sessionLog, undefined, { backupStore: changeStoreB })
    const turnsAfterRestart = bundleB2.sessionLog.readTurns(session.id)
    const revertedChange = turnsAfterRestart
      .find((turn) => turn.id === 'turn-1')
      ?.changes.find((change) => change.path === aPath)
    expect(revertedChange?.reverted).toBe(true)
    expect(() => revertB2.revert(session.id, 'turn-1', aPath, grantsB)).toThrow(/已经撤销|已撤销/)
    bundleB2.storage.close?.()

    // 工作区位置变化/原目录不存在：不会在未授权的新位置自动写入
    const movedProject = join(tempDir('nioma-r24-undo-moved-'), 'workspace-moved')
    mkdirSync(movedProject, { recursive: true })
    const movedGrants: WorkspaceGrant[] = [
      { root: movedProject, mode: 'write', source: 'user-picked', grantedAt: Date.now() },
    ]
    // 原路径仍在时撤销需原路径授权；若原目录消失，撤销明确失败且不抛静默成功
    rmSync(project, { recursive: true, force: true })
    // 原工作区目录不存在：预览明确失败（conflict/missing），不会创建或写入原路径
    const previewMissing = revertB2.preview(session.id, 'turn-2', cPath, grantsB).files[0]!
    expect(previewMissing.status).toBe('conflict')
    expect(previewMissing.reason).toBe('missing')
    expect(existsSync(cPath)).toBe(false)
    // 工作区位置改变后仅授权新目录：旧绝对路径不在新授权内，明确拒绝
    const previewMoved = (() => {
      try {
        return revertB2.preview(session.id, 'turn-2', aPath, movedGrants).files[0]!
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), status: 'error' }
      }
    })()
    expect('error' in previewMoved || previewMoved.status !== 'clean').toBe(true)
    expect(existsSync(aPath)).toBe(false)
  })
})
