/**
 * 第二十五轮 P0：跨安装恢复后的真实工作区授权路径回归测试。
 *
 * 不使用手工传入空 grants 替代真实授权逻辑：安装 B 使用真实的
 * `ProjectSessionStore`、`projectGrants`、`workspaceGrants`、`resolveWorkspacePath`、
 * `listWorkspaceTree` 与 `RevertService` 验证默认不继承项目根/外部引用授权，
 * 并在当前安装明确重新绑定/逐项授权后才产生正常授权。
 */
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createEncryptedChangeBackupStore } from './change-backup'
import { RevertService } from '../services/revert-service'
import { hashContent } from '../services/granted-write-tools'
import { assertWriteGrant } from '../services/workspace'
import {
  addLinkedRoots,
  listWorkspaceTree,
  resolveWorkspacePath,
  workspaceGrants,
} from '../services/project-workspace'
import { projectGrants } from '../services/project-session-store'
import {
  assertWorkspaceActive,
  isWorkspacePending,
  remapWorkspacePath,
} from '../services/workspace-authorization'
import { FileService } from '../services/file-service'
import { ProjectWatcher } from '../services/project-watcher'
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
const PASSPHRASE = 'r25-workspace-auth-passphrase'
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

function makeRestoreTarget(prefix: string, rootKey: Buffer) {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring(ACCOUNT, rootKey)
  const provider = new FileKeyProvider({ dataDir: join(root, 'keys'), keyring, namespace: 'experiment' })
  return { home, root, keyring, provider }
}

describe('round25 workspace authorization real business paths across reinstall', () => {
  it('drops project root and linkedRoots grants after restore, then requires explicit current-install rebind and per-link authorization', async () => {
    const installA = makeInstall('nioma-r25-auth-a-', randomBytes(32))
    const projectDir = tempDir('nioma-r25-project-')
    const readLinkDir = tempDir('nioma-r25-link-read-')
    const writeLinkDir = tempDir('nioma-r25-link-write-')
    const deniedLinkDir = tempDir('nioma-r25-link-deny-')
    writeFileSync(join(projectDir, 'app.txt'), 'original\n')
    writeFileSync(join(readLinkDir, 'ref-read.txt'), 'read-only-ref\n')
    writeFileSync(join(writeLinkDir, 'ref-write.txt'), 'write-ref\n')
    writeFileSync(join(deniedLinkDir, 'ref-deny.txt'), 'denied-ref\n')

    const storeA = installA.bundle.projectStoreFactory(installA.home)
    const project = storeA.createProject({ name: 'R25_AUTH_PROJECT', root: projectDir })
    const session = storeA.createSession({
      projectId: project.id,
      id: 'r25-auth-session',
      title: 'R25_AUTH',
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    // 用户显式添加的外部引用（一个只读、一个写授权、一个稍后拒绝）。
    const withRead = addLinkedRoots(project, [readLinkDir], 'read')
    storeA.setLinkedRoots(project.id, withRead)
    const withWrite = addLinkedRoots(
      storeA.getProject(project.id)!,
      [writeLinkDir],
      'write',
    )
    storeA.setLinkedRoots(project.id, withWrite)
    const withDenied = addLinkedRoots(storeA.getProject(project.id)!, [deniedLinkDir], 'read')
    storeA.setLinkedRoots(project.id, withDenied)
    const projectA = storeA.getProject(project.id)!
    const linkRead = projectA.linkedRoots!.find((l) => l.path === realpathSync(readLinkDir))!
    const linkWrite = projectA.linkedRoots!.find((l) => l.path === realpathSync(writeLinkDir))!
    const linkDenied = projectA.linkedRoots!.find((l) => l.path === realpathSync(deniedLinkDir))!
    expect(workspaceGrants(projectA).length).toBe(4)

    // 真实加密撤销备份与轮次改动记录（项目根内的文件修改）。
    const changeStoreA = createEncryptedChangeBackupStore({
      rootDir: installA.root,
      configDir: installA.home,
      provider: installA.provider,
    })
    const backupPath = changeStoreA.writeFile(
      join(installA.home, 'backups', 'run-1'),
      'app-turn1.bak',
      'original\n',
    )
    writeFileSync(join(projectDir, 'app.txt'), 'agent-modified\n')
    installA.bundle.sessionLog.appendTurnStart(session.id, 'turn-1', 'modify app.txt')
    installA.bundle.sessionLog.appendTurnEnd(session.id, {
      id: 'turn-1',
      text: 'done',
      status: 'done',
      changes: [
        {
          path: join(projectDir, 'app.txt'),
          added: 1,
          removed: 1,
          isNew: false,
          backupPath,
          beforeHash: hashContent('original\n'),
          afterHash: hashContent('agent-modified\n'),
        },
      ],
    })
    // 历史业务数据：任务、记忆等保留在内部存储。
    installA.bundle.taskPersistence.write(session.id, {
      sessionId: session.id,
      items: [{ id: 't1', text: 'history-task', done: false }],
      updatedAt: 1,
    } as never)
    const archive = join(tempDir('nioma-r25-archive-'), 'r25.niomabak')
    // 确保导出归档的文件哈希使用源内容。
    writeFileSync(join(projectDir, 'app.txt'), 'agent-modified\n')
    exportExperimentRecoveryArchive({
      rootDir: installA.root,
      provider: installA.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })

    // ---------------- 安装 B：全新密钥与安装身份 ----------------
    const targetB = makeRestoreTarget('nioma-r25-auth-b-', randomBytes(32))
    restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    })
    const installB = {
      ...targetB,
      bundle: createEncryptedExperimentStorage({
        rootDir: targetB.root,
        provider: targetB.provider,
        now,
      }),
    }
    const storeB = installB.bundle.projectStoreFactory(installB.home)
    const restored = storeB.getProject(project.id)!
    expect(restored.name).toBe('R25_AUTH_PROJECT')
    expect(isWorkspacePending(restored)).toBe(true)
    expect(restored.workspaceBinding?.originalRoot).toBe(projectDir)
    expect(restored.workspaceBinding?.boundRoot).toBeUndefined()
    expect(restored.linkedRoots?.every((link) => link.authorizationPending === true)).toBe(true)
    expect(storeB.listSessions(project.id).map((s) => s.id)).toEqual([session.id])

    // 真实授权生成逻辑：不是手工传空 grants。
    expect(projectGrants(restored)).toEqual([])
    expect(workspaceGrants(restored)).toEqual([])
    expect(() => assertWorkspaceActive(restored, '读取文件')).toThrow(/WORKSPACE_REAUTH_REQUIRED/)
    expect(() => resolveWorkspacePath(restored, 'app.txt', 'read')).toThrow(/WORKSPACE_REAUTH_REQUIRED/)
    expect(() => resolveWorkspacePath(restored, join(readLinkDir, 'ref-read.txt'), 'read')).toThrow(
      /WORKSPACE_REAUTH_REQUIRED/,
    )
    expect(() => listWorkspaceTree(restored, new FileService())).toThrow(/WORKSPACE_REAUTH_REQUIRED/)

    // 目录监听：待重新授权项目不建立对原工作区/外部引用的监听。
    const watcherEvents: unknown[] = []
    const watcher = new ProjectWatcher((notice) => watcherEvents.push(notice), 1, 0)
    // ProjectWatcher 内部同步不暴露 entries；用 sync 后对受保护目录写入并等待，
    // 只有授权项目才会触发通知。pending 项目写入不应产生通知。
    watcher.sync([restored])
    writeFileSync(join(projectDir, 'watch-probe.txt'), 'probe\n')
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(watcherEvents).toEqual([])
    watcher.dispose()
    rmSync(join(projectDir, 'watch-probe.txt'), { force: true })

    // 撤销路径同样不继承写授权：真实 RevertService + 真实 projectGrants。
    const changeStoreB = createEncryptedChangeBackupStore({
      rootDir: installB.root,
      configDir: installB.home,
      provider: installB.provider,
    })
    const revertService = new RevertService(installB.bundle.sessionLog, undefined, {
      backupStore: changeStoreB,
    })
    const restoredGrants = projectGrants(restored)
    expect(() =>
      revertService.preview(session.id, 'turn-1', join(projectDir, 'app.txt'), restoredGrants),
    ).toThrow(/PATH_OUTSIDE_GRANT/)
    expect(() =>
      revertService.revert(session.id, 'turn-1', join(projectDir, 'app.txt'), restoredGrants),
    ).toThrow(/PATH_OUTSIDE_GRANT/)
    expect(readFileSync(join(projectDir, 'app.txt'), 'utf8')).toBe('agent-modified\n')

    // 取消重新绑定（不调用 rebind）不影响历史数据查看；未知/不存在目录被拒绝。
    expect(() =>
      storeB.rebindWorkspace(project.id, { root: join(projectDir, 'not-exist'), mode: 'write' }),
    ).toThrow(/WORKSPACE_BINDING_INVALID/)
    expect(storeB.getProject(project.id)!.workspaceBinding?.status).toBe('requires-rebind')

    // 待授权状态不能单独授权外部引用（必须先重新绑定项目根）。
    expect(() => storeB.authorizeLinkedRoot(project.id, linkRead.id, 'read')).toThrow(
      /WORKSPACE_REAUTH_REQUIRED/,
    )

    // 即使原项目目录仍存在且同名同路径，也必须由用户在当前安装明确重新绑定。
    const rebound = storeB.rebindWorkspace(project.id, { root: projectDir, mode: 'write' })
    expect(rebound.workspaceBinding?.status).toBe('active')
    expect(rebound.workspaceBinding?.boundRoot).toBe(realpathSync(projectDir))
    const active = storeB.getProject(project.id)!
    const activeGrants = projectGrants(active)
    expect(activeGrants).toHaveLength(1)
    expect(activeGrants[0]).toMatchObject({ root: realpathSync(projectDir), mode: 'write', source: 'project' })
    // 项目根现在可以正常读取（真实 resolveWorkspacePath）。
    expect(resolveWorkspacePath(active, 'app.txt', 'read').absolute).toBe(join(realpathSync(projectDir), 'app.txt'))

    // linkedRoots 仍逐项待重新授权：不会因为路径同名或历史 mode=write 就恢复权限。
    expect(() => resolveWorkspacePath(active, join(writeLinkDir, 'ref-write.txt'), 'read')).toThrow(
      /WORKSPACE_REAUTH_REQUIRED/,
    )
    expect(() => resolveWorkspacePath(active, join(readLinkDir, 'ref-read.txt'), 'read')).toThrow(
      /WORKSPACE_REAUTH_REQUIRED/,
    )
    // 只读授权：只读可读、写入被拒绝。
    const authorizedRead = storeB.authorizeLinkedRoot(project.id, linkRead.id, 'read')
    expect(
      resolveWorkspacePath(authorizedRead, join(readLinkDir, 'ref-read.txt'), 'read').absolute,
    ).toBe(join(realpathSync(readLinkDir), 'ref-read.txt'))
    expect(() =>
      resolveWorkspacePath(authorizedRead, join(readLinkDir, 'ref-read.txt'), 'write'),
    ).toThrow(/只读/)
    // 明确授予写权限。
    const authorizedWrite = storeB.authorizeLinkedRoot(project.id, linkWrite.id, 'write')
    expect(
      resolveWorkspacePath(authorizedWrite, join(writeLinkDir, 'ref-write.txt'), 'write').absolute,
    ).toBe(join(realpathSync(writeLinkDir), 'ref-write.txt'))
    // 拒绝部分外部引用：保持不可用且不删除记录。
    const denied = storeB.denyRestoredLinkedRoot(project.id, linkDenied.id)
    const deniedLink = denied.linkedRoots!.find((l) => l.id === linkDenied.id)!
    expect(deniedLink.authorizationPending).toBe(true)
    expect(() => resolveWorkspacePath(denied, join(deniedLinkDir, 'ref-deny.txt'), 'read')).toThrow(
      /WORKSPACE_REAUTH_REQUIRED/,
    )
    expect(projectGrants(denied).map((g) => [g.root, g.mode])).toEqual([
      [realpathSync(projectDir), 'write'],
      [realpathSync(readLinkDir), 'read'],
      [realpathSync(writeLinkDir), 'write'],
    ])

    // 真实撤销：授权后可以预览并执行，项目根外未被授权路径仍拒绝。
    const grantsAfter = projectGrants(denied)
    const preview = revertService.preview(session.id, 'turn-1', join(projectDir, 'app.txt'), grantsAfter)
    expect(preview.files[0]?.status).toBe('clean')
    const reverted = revertService.revert(
      session.id,
      'turn-1',
      join(projectDir, 'app.txt'),
      grantsAfter,
    )
    expect(reverted.status).toBe('reverted')
    expect(readFileSync(join(projectDir, 'app.txt'), 'utf8')).toBe('original\n')
    expect(() =>
      assertWriteGrant(join(deniedLinkDir, 'ref-deny.txt'), grantsAfter),
    ).toThrow(/PATH_OUTSIDE_GRANT/)

    // 重启（重新构造 store 与 bundle）：绑定与逐项授权状态保持。
    const bundleB2 = createEncryptedExperimentStorage({
      rootDir: installB.root,
      provider: installB.provider,
      now,
    })
    const storeB2 = bundleB2.projectStoreFactory(installB.home)
    const afterRestart = storeB2.getProject(project.id)!
    expect(afterRestart.workspaceBinding?.status).toBe('active')
    expect(afterRestart.linkedRoots?.find((l) => l.id === linkRead.id)?.authorizationPending).toBeUndefined()
    expect(afterRestart.linkedRoots?.find((l) => l.id === linkDenied.id)?.authorizationPending).toBe(true)
    expect(projectGrants(afterRestart).map((g) => [g.root, g.mode])).toEqual([
      [realpathSync(projectDir), 'write'],
      [realpathSync(readLinkDir), 'read'],
      [realpathSync(writeLinkDir), 'write'],
    ])
  })

  it('supports read-only project rebind, new directory, symlink realpath, and multiple restored projects pointing to the same directory', () => {
    const installA = makeInstall('nioma-r25-rebind-a-', randomBytes(32))
    const dirOne = tempDir('nioma-r25-dir1-')
    const dirTwo = tempDir('nioma-r25-dir2-')
    writeFileSync(join(dirOne, 'one.txt'), 'one\n')
    writeFileSync(join(dirTwo, 'two.txt'), 'two\n')
    const storeA = installA.bundle.projectStoreFactory(installA.home)
    const p1 = storeA.createProject({ name: 'P1', root: dirOne })
    const p2 = storeA.createProject({ name: 'P2', root: dirTwo })
    // 第三个历史项目通过符号链接指向 dirOne 同一真实目录（A 安装内独立登记）。
    const aliasTwo = join(tempDir('nioma-r25-symlink-parent-'), 'alias-same')
    symlinkSync(dirOne, aliasTwo, 'dir')
    const p3 = storeA.createProject({ name: 'P3', root: aliasTwo })
    const archive = join(tempDir('nioma-r25-archive2-'), 'r25-2.niomabak')
    exportExperimentRecoveryArchive({
      rootDir: installA.root,
      provider: installA.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    const targetB = makeRestoreTarget('nioma-r25-rebind-b-', randomBytes(32))
    restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    })
    const installB = {
      ...targetB,
      bundle: createEncryptedExperimentStorage({
        rootDir: targetB.root,
        provider: targetB.provider,
        now,
      }),
    }
    const storeB = installB.bundle.projectStoreFactory(installB.home)
    expect(isWorkspacePending(storeB.getProject(p1.id)!)).toBe(true)
    expect(isWorkspacePending(storeB.getProject(p2.id)!)).toBe(true)
    expect(isWorkspacePending(storeB.getProject(p3.id)!)).toBe(true)

    // 用户为新目录只授予只读权限。
    const newDir = tempDir('nioma-r25-newdir-')
    writeFileSync(join(newDir, 'one.txt'), 'one-moved\n')
    const readOnly = storeB.rebindWorkspace(p1.id, { root: newDir, mode: 'read' })
    expect(readOnly.workspaceBinding?.rootMode).toBe('read')
    expect(projectGrants(readOnly)[0]).toMatchObject({ root: realpathSync(newDir), mode: 'read' })
    expect(resolveWorkspacePath(readOnly, 'one.txt', 'read').absolute).toBe(join(realpathSync(newDir), 'one.txt'))
    expect(() => resolveWorkspacePath(readOnly, 'one.txt', 'write')).toThrow(/只读/)
    expect(() => assertWriteGrant(join(newDir, 'one.txt'), projectGrants(readOnly))).toThrow(
      /GRANT_READ_ONLY/,
    )

    // 符号链接：绑定结果必须落在真实路径；路径字符串相等不是授权依据。
    const linkDir = join(tempDir('nioma-r25-symlink-parent-'), 'alias-one')
    symlinkSync(dirOne, linkDir, 'dir')
    const viaSymlink = storeB.rebindWorkspace(p2.id, { root: linkDir, mode: 'write' })
    expect(viaSymlink.workspaceBinding?.boundRoot).toBe(realpathSync(dirOne))
    expect(viaSymlink.root).toBe(realpathSync(dirOne))
    expect(projectGrants(viaSymlink)[0]?.root).toBe(realpathSync(dirOne))

    // 多个历史项目指向同一真实目录：各自独立重新绑定，未绑定的项目 3 不会因
    // 项目 2 已绑定同一目录就自动恢复授权。
    const storeB2 = installB.bundle.projectStoreFactory(installB.home)
    expect(isWorkspacePending(storeB2.getProject(p3.id)!)).toBe(true)
    expect(projectGrants(storeB2.getProject(p3.id)!)).toEqual([])
    const p3Same = storeB2.rebindWorkspace(p3.id, { root: dirOne, mode: 'write' })
    expect(projectGrants(p3Same)[0]).toMatchObject({ root: realpathSync(dirOne), mode: 'write' })

    // 多次恢复/重启后仍保持各自绑定状态。
    const bundleB2 = createEncryptedExperimentStorage({
      rootDir: installB.root,
      provider: installB.provider,
      now,
    })
    const reopened = bundleB2.projectStoreFactory(installB.home)
    expect(projectGrants(reopened.getProject(p1.id)!).map((g) => g.root)).toEqual([
      realpathSync(newDir),
    ])
    expect(projectGrants(reopened.getProject(p2.id)!).map((g) => g.root)).toEqual([
      realpathSync(dirOne),
    ])
    expect(projectGrants(reopened.getProject(p3.id)!).map((g) => g.root)).toEqual([
      realpathSync(dirOne),
    ])
    expect(existsSync(join(dirOne, 'one.txt'))).toBe(true)
    expect(existsSync(join(newDir, 'one.txt'))).toBe(true)
  })
  it('remaps recorded revert paths to the newly bound directory after the project moves', () => {
    const installA = makeInstall('nioma-r25-move-a-', randomBytes(32))
    const oldDir = tempDir('nioma-r25-move-old-')
    const newDir = tempDir('nioma-r25-move-new-')
    const oldFile = join(oldDir, 'moved.txt')
    const newFile = join(newDir, 'moved.txt')
    writeFileSync(oldFile, 'original-moved\n')
    writeFileSync(newFile, 'agent-moved\n')
    const storeA = installA.bundle.projectStoreFactory(installA.home)
    const project = storeA.createProject({ name: 'R25_MOVE', root: oldDir })
    const session = storeA.createSession({
      projectId: project.id,
      id: 'r25-move-session',
      title: 'R25_MOVE',
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    const changeStoreA = createEncryptedChangeBackupStore({
      rootDir: installA.root,
      configDir: installA.home,
      provider: installA.provider,
    })
    const backupPath = changeStoreA.writeFile(
      join(installA.home, 'backups', 'move-1'),
      'moved.bak',
      'original-moved\n',
    )
    // 安装 A 中 Agent 已把旧目录文件改为 agent 版本。
    writeFileSync(oldFile, 'agent-moved\n')
    installA.bundle.sessionLog.appendTurnStart(session.id, 'turn-move', 'modify moved.txt')
    installA.bundle.sessionLog.appendTurnEnd(session.id, {
      id: 'turn-move',
      text: 'done',
      status: 'done',
      changes: [
        {
          path: oldFile,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath,
          beforeHash: hashContent('original-moved\n'),
          afterHash: hashContent('agent-moved\n'),
        },
      ],
    })
    const archive = join(tempDir('nioma-r25-move-archive-'), 'move.niomabak')
    exportExperimentRecoveryArchive({
      rootDir: installA.root,
      provider: installA.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    const targetB = makeRestoreTarget('nioma-r25-move-b-', randomBytes(32))
    restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    })
    const bundleB = createEncryptedExperimentStorage({
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    })
    const storeB = bundleB.projectStoreFactory(targetB.home)
    const restored = storeB.getProject(project.id)!
    expect(isWorkspacePending(restored)).toBe(true)
    // 待重新授权时真实撤销路径（含项目移动映射）仍被拒绝。
    const changeStoreB = createEncryptedChangeBackupStore({
      rootDir: targetB.root,
      configDir: targetB.home,
      provider: targetB.provider,
    })
    const makeRevert = (): RevertService => {
      const service = new RevertService(bundleB.sessionLog, undefined, {
        backupStore: changeStoreB,
        resolveChangePath: (sessionId, change) => {
          const s = storeB.getSession(sessionId)
          const p = s?.mode === 'agent' ? storeB.getProject(s.projectId) : undefined
          if (!p) return change.path
          const original = p.workspaceBinding?.originalRoot
          const bound = p.workspaceBinding?.boundRoot ?? p.root
          return original ? remapWorkspacePath(change.path, original, bound) ?? change.path : change.path
        },
      })
      return service
    }
    expect(() => makeRevert().preview(session.id, 'turn-move', oldFile, projectGrants(restored))).toThrow(
      /PATH_OUTSIDE_GRANT/,
    )
    // 重新绑定到移动后的新目录，再撤销：只写新目录，旧目录不被触碰。
    storeB.rebindWorkspace(project.id, { root: newDir, mode: 'write' })
    const active = storeB.getProject(project.id)!
    const grants = projectGrants(active)
    const revertService = makeRevert()
    const preview = revertService.preview(session.id, 'turn-move', oldFile, grants)
    expect(preview.files[0]?.status).toBe('clean')
    expect(preview.files[0]?.currentText).toBe('agent-moved\n')
    expect(preview.files[0]?.targetText).toBe('original-moved\n')
    const reverted = revertService.revert(session.id, 'turn-move', oldFile, grants)
    expect(reverted.status).toBe('reverted')
    expect(readFileSync(newFile, 'utf8')).toBe('original-moved\n')
    expect(readFileSync(oldFile, 'utf8')).toBe('agent-moved\n')
    expect(reverted.changes[0]?.reverted).toBe(true)
  })

})
