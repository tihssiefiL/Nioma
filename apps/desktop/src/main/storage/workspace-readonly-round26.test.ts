/**
 * 第二十六轮 P0：只读工作区授权一致性永久回归。
 *
 * 不使用手工构造的 grants 数组：完整走
 * 临时项目 → 生成有效加密备份 → 恢复到独立安装 → 真实 rebindWorkspace(read)
 * → 从真实 ProjectSessionStore 读取项目 → 真实 IPC/服务执行正常业务操作。
 * 覆盖文件导入（FILE/IMPORT、IMPORT_DIR、IMPORT_PATHS）、Git 主项目根写操作、
 * 插件复制，并在用户重新授予 write 后验证正常功能恢复。
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { FILE_IPC, GIT_IPC, PLUGIN_IPC } from '@nioma/protocol'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
} from './experiment-recovery'
import { projectGrants } from '../services/project-session-store'
import {
  assertWorkspaceWritable,
  assertWorkspaceReadable,
  canReadWorkspace,
  canWriteWorkspace,
  workspaceAuthorization,
} from '../services/workspace-authorization'
import { resolveWorkspacePath, listWorkspaceTree } from '../services/project-workspace'
import { FileService } from '../services/file-service'
import { GitService } from '../services/git-service'
import { registerFileIpc } from '../ipc/files'
import { createMemoryIpcRouter } from '../core/ipc-router'
import { registerGitIpc } from '../ipc/git'
import { registerPluginIpc } from '../ipc/plugin'

const { handle, dialog } = vi.hoisted(() => ({
  handle: vi.fn(),
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  },
}))
vi.mock('electron', () => ({
  ipcMain: { handle, on: vi.fn() },
  dialog,
  shell: { openPath: vi.fn(async () => '') },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => tmpdir(), getVersion: () => '1.0.0', isPackaged: false },
}))

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  handle.mockClear()
  dialog.showOpenDialog.mockReset()
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

const now = () => 1_700_000_000_000
const PASSPHRASE = 'r26-readonly-passphrase'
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function handler(channel: string): (...args: any[]) => any {
  const call = handle.mock.calls.find(([name]) => name === channel)
  if (!call) throw new Error(`no handler registered for ${channel}`)
  return call[1] as (...args: unknown[]) => unknown
}

function pluginArchive(): Uint8Array {
  return zipSync({
    'plugin.json': strToU8(
      JSON.stringify({
        schemaVersion: 1,
        id: 'com.nioma.demo',
        name: '演示插件',
        version: '1.0.0',
        description: '只读回归用插件',
        contributes: { skills: ['skills/demo'] },
      }),
    ),
    'skills/demo/SKILL.md': strToU8('# demo\n'),
  })
}

describe('round26 read-only workspace authorization consistency', () => {
  it('rejects file import, git writes and plugin clone on a restored read-only workspace, then recovers after write re-authorization', async () => {
    // ---------------- 安装 A：真实项目 + 有效加密备份 ----------------
    const installA = makeInstall('nioma-r26-ro-a-', randomBytes(32))
    const projectDir = tempDir('nioma-r26-ro-project-')
    const extraDir = tempDir('nioma-r26-ro-importsrc-')
    const importedSource = join(extraDir, 'import-me.txt')
    const folderSource = join(extraDir, 'folder-src')
    mkdirSync(folderSource)
    writeFileSync(importedSource, 'imported-from-disk\n')
    writeFileSync(join(folderSource, 'inside.txt'), 'inside-folder\n')
    writeFileSync(join(projectDir, 'app.txt'), 'original\n')

    // 真实 Git 仓库（供只读查询与写操作恢复验证）。
    execFileSync('git', ['init', '-q', projectDir])
    execFileSync('git', ['config', 'user.email', 'round26@example.invalid'], { cwd: projectDir })
    execFileSync('git', ['config', 'user.name', 'Round26'], { cwd: projectDir })
    execFileSync('git', ['add', '.'], { cwd: projectDir })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: projectDir })

    const storeA = installA.bundle.projectStoreFactory(installA.home)
    const project = storeA.createProject({ name: 'R26_READONLY', root: projectDir })
    storeA.createSession({
      projectId: project.id,
      id: 'r26-ro-session',
      title: 'R26_RO',
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    installA.bundle.sessionLog.appendTurnStart('r26-ro-session', 'turn-1', 'hello')
    installA.bundle.sessionLog.appendTurnEnd('r26-ro-session', {
      id: 'turn-1',
      text: 'world',
      status: 'done',
      changes: [],
    })

    const archive = join(tempDir('nioma-r26-ro-archive-'), 'r26-readonly.niomabak')
    exportExperimentRecoveryArchive({
      rootDir: installA.root,
      provider: installA.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })

    // ---------------- 安装 B：恢复到独立安装，真实 rebind 为只读 ----------------
    const targetB = makeRestoreTarget('nioma-r26-ro-b-', randomBytes(32))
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
    // 恢复后默认仍待重新绑定（先验证统一授权票）。
    const restored = storeB.getProject(project.id)!
    expect(workspaceAuthorization(restored)).toMatchObject({
      pending: true,
      bound: false,
      readable: false,
      writable: false,
    })
    expect(projectGrants(restored)).toEqual([])

    // 真实用户操作：选择原目录并授予只读。
    storeB.rebindWorkspace(project.id, { useOriginal: true, mode: 'read' })
    const store = installB.bundle.projectStoreFactory(installB.home)
    const readOnly = store.getProject(project.id)!
    expect(readOnly.workspaceBinding?.status).toBe('active')
    expect(readOnly.workspaceBinding?.rootMode).toBe('read')
    expect(workspaceAuthorization(readOnly)).toMatchObject({
      bound: true,
      pending: false,
      readable: true,
      writable: false,
      rootMode: 'read',
    })
    expect(canReadWorkspace(readOnly)).toBe(true)
    expect(canWriteWorkspace(readOnly)).toBe(false)
    expect(() => assertWorkspaceWritable(readOnly, '写入')).toThrow(/WORKSPACE_READ_ONLY/)
    expect(() => assertWorkspaceReadable(readOnly, '读取')).not.toThrow()
    expect(projectGrants(readOnly).map((g) => g.mode)).toEqual(['read'])
    // 统一路径解析：读允许、写明确报只读错误。
    expect(listWorkspaceTree(readOnly, new FileService()).length).toBeGreaterThan(0)
    expect(() => resolveWorkspacePath(readOnly, 'new.txt', 'write')).toThrow(/WORKSPACE_READ_ONLY/)

    // 注册真实 IPC（mock electron 捕获 handler）。
    const files = new FileService()
    const git = new GitService()
    const fileRouter = createMemoryIpcRouter()
    registerFileIpc(store, files, fileRouter, {
      showOpenDialog: (options) => dialog.showOpenDialog(options),
      showSaveDialog: (options) => dialog.showSaveDialog(options),
    }, {
      openPath: async () => '',
      showItemInFolder: () => undefined,
      openExternal: async () => undefined,
      trashItem: async () => undefined,
    })
    const fileHandler = (channel: string) => (...args: unknown[]) =>
      fileRouter.invoke(channel, ...args.slice(1))
    const gitRouter = createMemoryIpcRouter()
    registerGitIpc(
      store,
      git,
      { reviewStaged: vi.fn(), planSplit: vi.fn(), suggest: vi.fn(), suggestMerge: vi.fn() } as never,
      { get: () => ({}) as never, set: (p: unknown) => p as never } as never,
      vi.fn(),
      vi.fn(),
      gitRouter,
      {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
        showSaveDialog: async () => ({ canceled: true }),
      },
    )
    const gitHandler = (channel: string) => (...args: unknown[]) =>
      gitRouter.invoke(channel, ...args.slice(1))
    const pluginManager = {
      exportArchive: () => ({ fileName: 'demo.nioma-plugin', data: pluginArchive() }),
      list: () => ({ plugins: [] }),
    }
    const pluginRouter = createMemoryIpcRouter()
    registerPluginIpc(
      pluginManager as never,
      pluginRouter,
      {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
        showSaveDialog: async () => ({ canceled: true }),
      },
      '/tmp',
      { listProjects: () => store.listProjects() },
    )
    const pluginHandler = (channel: string) => (...args: unknown[]) =>
      pluginRouter.invoke(channel, ...args.slice(1))

    const importPaths = fileHandler(FILE_IPC.IMPORT_PATHS)
    const importFile = fileHandler(FILE_IPC.IMPORT)
    const importDir = fileHandler(FILE_IPC.IMPORT_DIR)
    const fileCreate = fileHandler(FILE_IPC.CREATE)
    const gitStatus = gitHandler(GIT_IPC.STATUS)
    const gitStageAll = gitHandler(GIT_IPC.STAGE_ALL)
    const gitCommit = gitHandler(GIT_IPC.COMMIT)
    const gitCheckout = gitHandler(GIT_IPC.CHECKOUT)
    const pluginClone = pluginHandler(PLUGIN_IPC.CLONE)

    // ---- 只读：全部写入口被主进程拒绝，未产生任何磁盘变更 ----
    expect(() => importPaths(null, project.id, [importedSource])).toThrow(/WORKSPACE_READ_ONLY/)
    expect(() => fileCreate(null, project.id, 'created.txt')).toThrow(/WORKSPACE_READ_ONLY/)
    expect(existsSync(join(projectDir, 'import-me.txt'))).toBe(false)
    expect(existsSync(join(projectDir, 'created.txt'))).toBe(false)

    dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [importedSource] })
    await expect(importFile(null, project.id)).rejects.toThrow(/WORKSPACE_READ_ONLY/)
    dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [folderSource] })
    await expect(importDir(null, project.id)).rejects.toThrow(/WORKSPACE_READ_ONLY/)
    // 只读项目在弹选择框之前就被拒绝，不给用户“选完才失败”的假入口。
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()

    // Git：只读查询可用（且 GIT_OPTIONAL_LOCKS=0 不刷新索引）；写操作被阻断。
    const status = (await gitStatus(null, project.id)) as { repo: { isRepo: boolean } }
    expect(status.repo.isRepo).toBe(true)
    expect(() => gitStageAll(null, project.id)).toThrow(/WORKSPACE_READ_ONLY/)
    expect(() =>
      gitCommit(null, project.id, { message: 'should fail', paths: [] }),
    ).toThrow(/WORKSPACE_READ_ONLY/)
    expect(() => gitCheckout(null, project.id, { create: 'other' })).toThrow(/WORKSPACE_READ_ONLY/)

    // 插件复制到项目被拒绝（在导出/写入前）。
    expect(() => pluginClone(null, { id: 'com.nioma.demo', projectId: project.id })).toThrow(
      /WORKSPACE_READ_ONLY/,
    )
    expect(existsSync(join(projectDir, 'plugins'))).toBe(false)

    // 手工构造的 grants 也绕不过统一判定：写授权才是唯一入口。
    expect(() =>
      resolveWorkspacePath(store.getProject(project.id)!, 'another.txt', 'write'),
    ).toThrow(/WORKSPACE_READ_ONLY/)

    // ---- 用户明确重新授予写权限：保存到 store，重新读取项目状态 ----
    store.rebindWorkspace(project.id, { useOriginal: true, mode: 'write' })
    const writable = store.getProject(project.id)!
    expect(writable.workspaceBinding?.rootMode).toBe('write')
    expect(canWriteWorkspace(writable)).toBe(true)
    expect(projectGrants(writable).map((g) => g.mode)).toEqual(['write'])

    // 正常业务恢复：文件创建/拖放导入/文件夹导入/Git 暂存提交/插件复制均成功。
    files.create(resolveWorkspacePath(writable, '.', 'write').root, 'created.txt')
    expect(existsSync(join(projectDir, 'created.txt'))).toBe(true)

    const imported = (await importPaths(null, project.id, [importedSource])) as string[]
    expect(imported.length).toBeGreaterThan(0)
    expect(existsSync(join(projectDir, 'import-me.txt'))).toBe(true)

    dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [folderSource] })
    const importedDir = (await importDir(null, project.id)) as string[]
    expect(importedDir.length).toBeGreaterThan(0)
    expect(existsSync(join(projectDir, 'folder-src', 'inside.txt'))).toBe(true)

    await gitStageAll(null, project.id)
    const commit = (await gitCommit(null, project.id, {
      message: 'round26 read-only recovery',
      paths: [],
    })) as { ok: boolean }
    expect(commit.ok).toBe(true)
    const logOut = execFileSync('git', ['log', '--oneline', '-1'], { cwd: projectDir, encoding: 'utf8' })
    expect(logOut).toContain('round26 read-only recovery')
    await expect(gitCheckout(null, project.id, { create: 'other' })).resolves.toMatchObject({
      ok: true,
    })

    const cloned = pluginClone(null, { id: 'com.nioma.demo', projectId: project.id }) as { id: string; relativePath: string }
    expect(cloned.id).toBe('local.demo')
    expect(existsSync(join(projectDir, cloned.relativePath, 'plugin.json'))).toBe(true)
    expect(readFileSync(join(projectDir, cloned.relativePath, 'plugin.json'), 'utf8')).toContain(
      'local.demo',
    )
  })
})
