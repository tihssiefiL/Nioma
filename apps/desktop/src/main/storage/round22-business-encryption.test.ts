import { randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttachmentService, AttachmentStorageError } from '../services/attachment-service'
import { RemoteAttachmentStore } from '../services/remote/remote-attachments'
import { ProjectTodoStore, ProjectTodoStoreError } from '../services/project-todo-store'
import { ScheduleStore, ScheduleStoreError } from '../services/schedule-store'
import { Scheduler } from '../services/scheduler'
import { LibraryService } from '../services/library-service'
import { ReferenceService } from '../services/reference-service'
import { SkillStore } from '../services/skill-store'
import { UiPrefsStore } from '../services/ui-prefs-store'
import { GitDraftStore } from '../services/git-draft-store'
import { configureAuditLogStorage, appendAudit } from '../services/audit-log'
import {
  configureTerminalLogStorage,
  readTerminalLogs,
  terminalIssue,
} from '../services/terminal-log'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'
import { createBlockedFileStorage } from './protected-file-storage'
import { createBlockedAttachmentPersistence } from './attachment-encryption'
import {
  createBlockedSchedulePersistence,
  createBlockedTodoPersistence,
} from './service-persistence'

const roots: string[] = []
function tempDir(prefix = 'nioma-r22-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}
afterEach(() => {
  configureAuditLogStorage(null)
  configureTerminalLogStorage(null)
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const rootDir = tempDir('nioma-r22-root-')
  const workDir = tempDir('nioma-r22-work-')
  const keyring = new MockSystemKeyring('r22-acct', randomBytes(32))
  const provider = new FileKeyProvider({ dataDir: join(rootDir, 'keys'), keyring, namespace: 'r22' })
  const now = () => 1_700_000_000_000
  createInitialStorageState({ rootDir, installationId: provider.instanceId, now })
  const bundle = createEncryptedExperimentStorage({ rootDir, provider, now })
  return { rootDir, workDir, keyring, provider, now, bundle }
}

function scanMarkers(root: string, markers: string[]): string[] {
  const hits: string[] = []
  if (!existsSync(root)) return hits
  const walk = (dir: string): void => {
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) {
        const data = readFileSync(full)
        const text = data.toString('utf8')
        if (markers.some((m) => text.includes(m) || name.includes(m))) hits.push(full)
      }
    }
  }
  walk(root)
  return hits
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

describe('round22 attachment encryption', () => {
  it('encrypts metadata and all attachment kinds, supports range/stream/delete/copy and session restart', async () => {
    const { rootDir, workDir, bundle, keyring } = setup()
    const markers = [
      'R22_ATTACH_MD',
      'R22_ATTACH_PASTE',
      'R22_ATTACH_PNG',
      'R22_ATTACH_PDF',
      'R22_ATTACH_BIG',
      'R22_FILE_NAME',
    ]
    const mdPath = join(workDir, 'R22_FILE_NAME_note.md')
    writeFileSync(mdPath, `# 标题 R22_ATTACH_MD\n`)
    const pdfPath = join(workDir, 'doc.pdf')
    writeFileSync(pdfPath, Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('R22_ATTACH_PDF\n')]))
    const bigPath = join(workDir, 'big.bin')
    const big = Buffer.concat([
      Buffer.from('R22_ATTACH_BIG'),
      Buffer.alloc(700 * 1024, 3),
      Buffer.from('R22_ATTACH_BIG_TAIL'),
    ])
    writeFileSync(bigPath, big)
    const pngWithMarker = Buffer.concat([PNG_1X1, Buffer.from('R22_ATTACH_PNG')])
    const pngPath = join(workDir, 'pic.png')
    writeFileSync(pngPath, pngWithMarker)

    const service = new AttachmentService(join(rootDir, 'plain-sessions'), undefined, bundle.attachmentsPersistence)
    const imported = service.importPaths('s1', [mdPath, pdfPath, bigPath, pngPath])
    const pasted = service.createText('s1', `# 粘贴 Markdown R22_ATTACH_PASTE\n\n正文`)
    expect(imported).toHaveLength(4)
    expect(imported.map((i) => i.kind)).toEqual(['file', 'file', 'file', 'image'])
    expect(pasted.mimeType).toBe('text/markdown')

    const list = service.list('s1')
    expect(list.map((i) => i.name)).toContain('R22_FILE_NAME_note.md')
    const runtimeText = service.resolve('s1', [imported[0]!.id])[0]!
    expect(runtimeText.text).toContain('R22_ATTACH_MD')
    expect(runtimeText.path.startsWith(join('/__nioma_encrypted_attachments__', '/'))).toBe(true)
    const runtimeImage = service.resolve('s1', [imported[3]!.id])[0]!
    expect(runtimeImage.data).toBe(pngWithMarker.toString('base64'))

    const bigContent = service.readContent('s1', imported[2]!.id).data
    expect(bigContent.equals(big)).toBe(true)
    expect(service.readRange('s1', imported[2]!.id, 700 * 1024 - 4, 10).equals(big.subarray(700 * 1024 - 4, 700 * 1024 + 6))).toBe(true)
    const streamed: Buffer[] = []
    for await (const chunk of service.createReadStream('s1', imported[2]!.id)) streamed.push(Buffer.from(chunk))
    expect(Buffer.concat(streamed).equals(big)).toBe(true)
    expect(service.preview('s1', imported[3]!.id).media).toMatchObject({ kind: 'image', mimeType: 'image/png' })
    expect(() => service.fileFor('s1', imported[0]!.id)).toThrowError(/不提供明文物理路径|ATTACHMENT_PATH_UNAVAILABLE/)

    // 多附件、重复导入去重
    const again = service.importPaths('s1', [mdPath])
    expect(again[0]!.id).toBe(imported[0]!.id)
    expect(service.list('s1')).toHaveLength(5)

    // 删除附件（密文正文与索引条目一并移除）
    service.remove('s1', imported[1]!.id)
    expect(service.list('s1').map((i) => i.id)).not.toContain(imported[1]!.id)
    expect(scanMarkers(rootDir, markers)).toEqual([])
    expect(existsSync(join(rootDir, 'plain-sessions', 's1', 'uploads'))).toBe(false)
    expect(existsSync(join(rootDir, 'plain-sessions', 's1', 'attachments.json'))).toBe(false)

    // 会话分叉复制引用到的附件并重新加密（新会话上下文）
    service.copySessionAttachments('s1', 's2', new Set([imported[0]!.id, imported[3]!.id]))
    expect(service.list('s2').map((i) => i.id).sort()).toEqual([imported[0]!.id, imported[3]!.id].sort())
    expect(service.readContent('s2', imported[3]!.id).data.equals(pngWithMarker)).toBe(true)

    // 重启（新实例）后重新读取
    const restarted = new AttachmentService(
      join(rootDir, 'plain-sessions'),
      undefined,
      bundle.attachmentsPersistence,
    )
    expect(restarted.list('s1').map((i) => i.name)).toContain('R22_FILE_NAME_note.md')
    expect(restarted.readContent('s2', imported[0]!.id).data.toString()).toContain('R22_ATTACH_MD')

    // 密钥锁定：列表/读取/写入显式失败，不产生明文
    keyring.setMode('locked')
    expect(() => restarted.list('s1')).toThrow(AttachmentStorageError)
    expect(() => restarted.createText('s1', 'R22_ATTACH_LOCKED')).toThrow(AttachmentStorageError)
    expect(scanMarkers(rootDir, ['R22_ATTACH_LOCKED'])).toEqual([])
    keyring.setMode('available')
    expect(restarted.list('s1')).toHaveLength(4)

    // 明文残留扫描：全部附件正文/文件名均已加密
    expect(scanMarkers(rootDir, markers)).toEqual([])
    expect(scanMarkers(workDir, [])).toEqual([])
  })

  it('fails closed on corrupt metadata and blocked storage without overwriting', () => {
    const { rootDir, bundle } = setup()
    const service = new AttachmentService(
      join(rootDir, 'plain-sessions'),
      undefined,
      bundle.attachmentsPersistence,
    )
    const item = service.createText('s1', 'R22_ATTACH_CORRUPT_BASE')
    const metaPath = join(rootDir, 'attachments', 'meta', 's1.json')
    const envelope = JSON.parse(readFileSync(metaPath, 'utf8')) as { ct: string }
    const ct = Buffer.from(envelope.ct, 'base64')
    ct[0] = ct[0]! ^ 0xff
    envelope.ct = ct.toString('base64')
    writeFileSync(metaPath, JSON.stringify(envelope))
    const before = readFileSync(metaPath)
    expect(() => service.list('s1')).toThrow(AttachmentStorageError)
    expect(() => service.createText('s1', 'R22_ATTACH_CORRUPT_NEW')).toThrow(AttachmentStorageError)
    expect(readFileSync(metaPath).equals(before)).toBe(true)
    expect(scanMarkers(rootDir, ['R22_ATTACH_CORRUPT_NEW'])).toEqual([])

    const blockedRoot = tempDir('nioma-r22-blocked-')
    const blockedStorage = createBlockedFileStorage(join(blockedRoot, 'attachments'), 'blocked')
    const blockedService = new AttachmentService(
      join(blockedRoot, 'plain-sessions'),
      undefined,
      createBlockedAttachmentPersistence(blockedStorage),
    )
    expect(() => blockedService.list('s1')).toThrow(AttachmentStorageError)
    expect(() => blockedService.createText('s1', 'R22_ATTACH_BLOCKED')).toThrow(AttachmentStorageError)
    expect(scanMarkers(blockedRoot, ['R22_ATTACH_BLOCKED'])).toEqual([])
    void item
  })
})

describe('round22 remote temporary upload encryption', () => {
  it('encrypts upload chunks immediately, transfers to encrypted attachments, and cleans temp on restart', () => {
    const { rootDir, workDir, bundle } = setup()
    const markers = ['R22_REMOTE_NAME', 'R22_REMOTE_BODY', 'R22_REMOTE_DRAFT', 'R22_REMOTE_SECOND']
    const attachmentService = new AttachmentService(
      join(rootDir, 'plain-sessions'),
      undefined,
      bundle.attachmentsPersistence,
    )
    const plainRemoteDir = join(workDir, 'remote-uploads')
    let clock = 1_000
    const store = new RemoteAttachmentStore({
      dir: plainRemoteDir,
      attachmentService,
      storage: bundle.remoteAttachmentsStorage,
      now: () => clock,
      chunkSize: 64 * 1024,
      uploadTtlMs: 10_000,
    })
    const target = { assertProject: () => {}, assertSession: () => {} }
    expect(existsSync(plainRemoteDir)).toBe(false)

    const content = Buffer.concat([
      Buffer.from('R22_REMOTE_BODY'),
      Buffer.alloc(150 * 1024, 5),
      Buffer.from('R22_REMOTE_BODY_TAIL'),
    ])
    const begin = store.begin(
      { id: 'd1', name: 'phone' },
      { name: 'R22_REMOTE_NAME.bin', size: content.length, projectId: 'p1', sessionId: 's1' },
      target,
    )
    // 分块写入期间磁盘只有密文
    let index = 0
    for (let off = 0; off < content.length; off += begin.chunkSize) {
      const slice = content.subarray(off, Math.min(content.length, off + begin.chunkSize))
      store.chunk('d1', { uploadId: begin.uploadId, index, data: slice.toString('base64') })
      index += 1
      expect(scanMarkers(rootDir, markers)).toEqual([])
    }
    const finished = store.finish('d1', { uploadId: begin.uploadId })
    expect(finished.attachment.name).toBe('R22_REMOTE_NAME.bin')
    expect(attachmentService.readContent('s1', finished.attachment.id).data.equals(content)).toBe(true)
    expect(store.pendingCount()).toBe(0)
    expect(scanMarkers(rootDir, markers)).toEqual([])

    // 草稿附件：完成后仍加密暂存，materialize 落入加密会话附件
    const draftContent = Buffer.from('R22_REMOTE_DRAFT')
    const draftBegin = store.begin(
      { id: 'd1', name: 'phone' },
      { name: 'draft.txt', size: draftContent.length, projectId: 'p1', draftId: 'draft-1' },
      target,
    )
    store.chunk('d1', {
      uploadId: draftBegin.uploadId,
      index: 0,
      data: draftContent.toString('base64'),
    })
    const draftFinish = store.finish('d1', { uploadId: draftBegin.uploadId })
    expect(store.draftCount()).toBe(1)
    const materialized = store.materialize('s3', [draftFinish.attachment.id])
    expect(attachmentService.readContent('s3', materialized[0]!).data.toString()).toBe('R22_REMOTE_DRAFT')
    expect(store.draftCount()).toBe(0)

    // 并发上传交错分块
    const a = Buffer.from('R22_REMOTE_SECOND_A'.repeat(4000))
    const b = Buffer.from('R22_REMOTE_SECOND_B'.repeat(4000))
    const ua = store.begin({ id: 'd2', name: 'p2' }, { name: 'a.bin', size: a.length, projectId: 'p1', sessionId: 's1' }, target)
    const ub = store.begin({ id: 'd2', name: 'p2' }, { name: 'b.bin', size: b.length, projectId: 'p1', sessionId: 's1' }, target)
    store.chunk('d2', { uploadId: ua.uploadId, index: 0, data: a.subarray(0, 65536).toString('base64') })
    store.chunk('d2', { uploadId: ub.uploadId, index: 0, data: b.subarray(0, 65536).toString('base64') })
    store.chunk('d2', { uploadId: ua.uploadId, index: 1, data: a.subarray(65536).toString('base64') })
    store.chunk('d2', { uploadId: ub.uploadId, index: 1, data: b.subarray(65536).toString('base64') })
    const fa = store.finish('d2', { uploadId: ua.uploadId })
    const fb = store.finish('d2', { uploadId: ub.uploadId })
    expect(attachmentService.readContent('s1', fa.attachment.id).data.equals(a)).toBe(true)
    expect(attachmentService.readContent('s1', fb.attachment.id).data.equals(b)).toBe(true)

    // 取消 / 超时清理
    const cancelled = store.begin(
      { id: 'd3', name: 'p3' },
      { name: 'c.bin', size: 10, projectId: 'p1', draftId: 'draft-3' },
      target,
    )
    expect(store.abort('d3', cancelled.uploadId).aborted).toBe(true)
    const expired = store.begin(
      { id: 'd4', name: 'p4' },
      { name: 'e.bin', size: 10, projectId: 'p1', draftId: 'draft-4' },
      target,
    )
    clock += 20_000
    store.prune()
    expect(store.pendingCount()).toBe(0)
    expect(existsSync(plainRemoteDir)).toBe(false)
    void expired

    // 进程重启：残留密文临时文件清空
    const mid = store.begin(
      { id: 'd5', name: 'p5' },
      { name: 'orphan.bin', size: 10, projectId: 'p1', draftId: 'draft-5' },
      target,
    )
    expect(store.pendingCount()).toBe(1)
    const restarted = new RemoteAttachmentStore({
      dir: plainRemoteDir,
      attachmentService,
      storage: bundle.remoteAttachmentsStorage,
    })
    expect(restarted.pendingCount()).toBe(0)
    expect(bundle.remoteAttachmentsStorage.list('uploads/')).toEqual([])
    void mid
    expect(scanMarkers(rootDir, markers)).toEqual([])
    store.dispose()
  })

  it('blocked storage rejects remote upload without creating plaintext temp files', () => {
    const root = tempDir('nioma-r22-remote-blocked-')
    const storage = createBlockedFileStorage(join(root, 'remote'), 'blocked')
    const attachmentService = new AttachmentService(
      join(root, 'sessions'),
      undefined,
      createBlockedAttachmentPersistence(createBlockedFileStorage(join(root, 'attachments'), 'blocked')),
    )
    const store = new RemoteAttachmentStore({ dir: join(root, 'plain-remote'), attachmentService, storage })
    expect(() =>
      store.begin(
        { id: 'd1', name: 'p' },
        { name: 'R22_REMOTE_BLOCKED', size: 4, projectId: 'p1', draftId: 'draft-1' },
        { assertProject: () => {}, assertSession: () => {} },
      ),
    ).toThrow()
    expect(existsSync(join(root, 'plain-remote'))).toBe(false)
    expect(scanMarkers(root, ['R22_REMOTE_BLOCKED'])).toEqual([])
  })
})

describe('round22 todos, schedules, library, references, skills, ui and git drafts', () => {
  it('encrypts project todos/task library and avoids plaintext overwrite/migration', () => {
    const { rootDir, workDir, bundle, keyring } = setup()
    const marker = 'R22_TODO_SECRET'
    const store = new ProjectTodoStore(
      join(rootDir, 'unused-todos.json'),
      join(rootDir, 'unused-sessions'),
      bundle.todoPersistence,
    )
    const content = { version: 1 as const, body: `${marker} 详情正文`, refs: [], attachments: [], slots: [] as [] }
    const task = store.save('p1', {
      title: `${marker} 标题`,
      content,
      pinned: true,
    })
    store.setDone('p1', task.id, true)
    store.setPinned('p1', task.id, false)
    store.setRanks('p1', [task.id])
    store.setRun('p1', task.id, {
      id: 'run-1',
      requestId: 'req-1',
      taskId: task.id,
      entryRevision: 1,
      status: 'finished',
      createdAt: 1,
      updatedAt: 2,
    })
    const a = store.add('p1', `${marker} 普通待办`)
    const b = store.add('p2', `${marker} 另一项目`)
    expect(store.list('p1').map((i) => i.id)).toContain(task.id)
    expect(store.list('p2').map((i) => i.id)).toEqual([b.id])
    store.remove('p1', a.id)
    expect(store.list('p1').map((i) => i.id)).not.toContain(a.id)
    store.remove('p1', task.id)
    expect(store.listDeleted('p1').map((i) => i.id)).toContain(task.id)
    store.restore('p1', task.id)
    expect(store.get('p1', task.id)?.done).toBe(true)

    // 历史迁移在加密模式下不读取/回写明文旧文件
    const legacyDir = join(workDir, 'legacy-sessions', 'legacy-s')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, 'todo.json'), JSON.stringify({ items: [{ id: 'x', text: marker, done: false }] }))
    const legacyStore = new ProjectTodoStore(
      join(rootDir, 'unused-todos.json'),
      join(workDir, 'legacy-sessions'),
      bundle.todoPersistence,
    )
    expect(legacyStore.migrateSession('legacy-s', 'p1')).toBe(0)
    expect(readFileSync(join(legacyDir, 'todo.json'), 'utf8')).toContain(marker)

    // 扫描 store/session 未接触的路径：都是密文
    expect(scanMarkers(rootDir, [marker])).toEqual([])
    expect(scanMarkers(join(workDir, 'legacy-sessions'), [])).toEqual([])

    const restarted = new ProjectTodoStore(
      join(rootDir, 'unused-todos.json'),
      join(rootDir, 'unused-sessions'),
      bundle.todoPersistence,
    )
    expect(restarted.get('p1', task.id)?.title).toContain(marker)

    // 密钥锁定：构造不抛，业务入口显式失败
    keyring.setMode('locked')
    const locked = new ProjectTodoStore(
      join(rootDir, 'unused-todos.json'),
      join(rootDir, 'unused-sessions'),
      bundle.todoPersistence,
    )
    expect(() => locked.list('p1')).toThrow(ProjectTodoStoreError)
    expect(() => locked.add('p1', 'R22_TODO_LOCKED_WRITE')).toThrow(ProjectTodoStoreError)
    keyring.setMode('available')
    expect(restarted.list('p1').length).toBeGreaterThan(0)

    // 密文损坏：不返回空列表、不覆盖
    const todosPath = join(rootDir, 'todos', 'todos.json')
    const env = JSON.parse(readFileSync(todosPath, 'utf8')) as { ct: string }
    env.ct = Buffer.from('AAAA', 'base64').toString('base64')
    writeFileSync(todosPath, JSON.stringify(env))
    const before = readFileSync(todosPath)
    const corrupt = new ProjectTodoStore(
      join(rootDir, 'unused-todos.json'),
      join(rootDir, 'unused-sessions'),
      bundle.todoPersistence,
    )
    expect(() => corrupt.list('p1')).toThrow(ProjectTodoStoreError)
    expect(() => corrupt.add('p1', 'R22_TODO_CORRUPT_WRITE')).toThrow(ProjectTodoStoreError)
    expect(readFileSync(todosPath).equals(before)).toBe(true)

    // blocked 模式拒绝读写
    const blockedRoot = tempDir('nioma-r22-todo-blocked-')
    const blockedStorage = createBlockedFileStorage(join(blockedRoot, 'todos'), 'blocked')
    const blocked = new ProjectTodoStore(
      join(blockedRoot, 'todos.json'),
      join(blockedRoot, 'sessions'),
      createBlockedTodoPersistence(blockedStorage),
    )
    expect(() => blocked.list('p1')).toThrow(ProjectTodoStoreError)
    expect(() => blocked.add('p1', 'R22_TODO_BLOCKED')).toThrow(ProjectTodoStoreError)
  })

  it('encrypts schedules/history and prevents missed side-effect tasks after recovery', async () => {
    const { rootDir, bundle, keyring } = setup()
    const marker = 'R22_SCHEDULE_PROMPT'
    const store = new ScheduleStore(join(rootDir, 'unused-schedules.json'), bundle.schedulePersistence)
    const created = store.create(
      {
        title: 'R22 定时任务',
        projectId: 'p1',
        prompt: `${marker} 执行检查`,
        kind: 'interval',
        intervalMinutes: 5,
      },
      1_700_000_000_000,
    )
    store.update(created.id, { title: 'R22 更新标题', prompt: `${marker} 更新` })
    store.pushRun(created.id, { startedAt: 10, status: 'running' })
    store.settleRun('missing', 'done')
    expect(store.list()[0]?.history[0]?.status).toBe('running')
    store.advance(created.id, 1, undefined, 1_700_000_100_000)
    expect(scanMarkers(rootDir, [marker])).toEqual([])

    const restarted = new ScheduleStore(join(rootDir, 'unused-schedules.json'), bundle.schedulePersistence)
    expect(restarted.list()[0]?.prompt).toContain(marker)

    // 密钥锁定：列表/写入显式失败
    keyring.setMode('locked')
    const locked = new ScheduleStore(join(rootDir, 'unused-schedules.json'), bundle.schedulePersistence)
    expect(() => locked.list()).toThrow(ScheduleStoreError)
    expect(() => locked.create({ title: 'x', projectId: 'p1', prompt: 'R22_SCHEDULE_LOCKED', kind: 'interval', intervalMinutes: 5 })).toThrow(ScheduleStoreError)
    keyring.setMode('available')
    expect(restarted.list().length).toBe(1)

    // 调度器：存储不可用期间不执行；恢复后先把错过触发记为 skipped，不补跑有副作用任务
    const run = vi.fn(async () => ({ sessionId: 'sess', runId: 'run' }))
    const schedulerNow = { value: 1_700_000_200_000 }
    const scheduler = new Scheduler({
      store: restarted,
      run,
      isBusy: () => false,
      now: () => schedulerNow.value,
    })
    // 将 nextRunAt 设为过去
    restarted.advance(created.id, schedulerNow.value - 10_000, undefined, schedulerNow.value - 20_000)
    keyring.setMode('locked')
    scheduler.start()
    await scheduler.tick()
    expect(run).not.toHaveBeenCalled()
    keyring.setMode('available')
    // 需要新 store 实例（旧实例 load 失败状态保留）：调度器恢复后会跳过错过触发
    scheduler.stop()
    const usable = new ScheduleStore(join(rootDir, 'unused-schedules.json'), bundle.schedulePersistence)
    const ran = vi.fn(async () => ({ sessionId: 'sess', runId: 'run' }))
    const scheduler2 = new Scheduler({
      store: usable,
      run: ran,
      isBusy: () => false,
      now: () => schedulerNow.value,
    })
    // 先让调度器遇到一次不可用状态，再解锁恢复
    const failingStore = {
      ...usable,
      list: (() => {
        let fail = true
        return () => {
          if (fail) {
            fail = false
            throw new ScheduleStoreError('KEY_UNAVAILABLE', 'locked')
          }
          return usable.list()
        }
      })(),
      get: usable.get.bind(usable),
      advance: usable.advance.bind(usable),
      pushRun: usable.pushRun.bind(usable),
      settleRun: usable.settleRun.bind(usable),
    } as unknown as ScheduleStore
    const scheduler3 = new Scheduler({
      store: failingStore,
      run: ran,
      isBusy: () => false,
      now: () => schedulerNow.value,
    })
    await scheduler3.tick() // 第一次 list 失败 -> unavailableSeen
    await scheduler3.tick() // 恢复：sweep 错过触发并推 skipped，不执行 run
    expect(ran).not.toHaveBeenCalled()
    const history = usable.list()[0]?.history ?? []
    expect(history.some((item) => item.status === 'skipped' && /错过触发/.test(item.note ?? ''))).toBe(true)
    scheduler2.stop()
    void scheduler2

    // 损坏密文：不按空列表覆盖
    const schedulePath = join(rootDir, 'schedules', 'schedules.json')
    const env = JSON.parse(readFileSync(schedulePath, 'utf8')) as { ct: string }
    env.ct = Buffer.from('BBBB', 'base64').toString('base64')
    writeFileSync(schedulePath, JSON.stringify(env))
    const before = readFileSync(schedulePath)
    const corrupt = new ScheduleStore(join(rootDir, 'unused-schedules.json'), bundle.schedulePersistence)
    expect(() => corrupt.list()).toThrow(ScheduleStoreError)
    expect(() => corrupt.create({ title: 'x', projectId: 'p1', prompt: 'R22_SCHEDULE_CORRUPT', kind: 'interval', intervalMinutes: 5 })).toThrow(ScheduleStoreError)
    expect(readFileSync(schedulePath).equals(before)).toBe(true)

    // blocked
    const blockedRoot = tempDir('nioma-r22-sched-blocked-')
    const blocked = new ScheduleStore(
      join(blockedRoot, 'schedules.json'),
      createBlockedSchedulePersistence(createBlockedFileStorage(join(blockedRoot, 'schedules'), 'blocked')),
    )
    expect(() => blocked.list()).toThrow(ScheduleStoreError)
  })

  it('encrypts library templates/assets, references, user skills, ui/git drafts, terminal and audit logs', async () => {
    const { rootDir, workDir, bundle, keyring } = setup()
    const markers = [
      'R22_LIBRARY_BODY',
      'R22_LIBRARY_ASSET',
      'R22_REFERENCE_PATH',
      'R22_SKILL_BODY',
      'R22_SKILL_RESOURCE',
      'R22_SKILL_USAGE',
      'R22_UI_DRAFT',
      'R22_GIT_DRAFT',
      'R22_TERMINAL_LOG',
      'R22_AUDIT_LOG',
    ]
    const todoStore = new ProjectTodoStore(
      join(rootDir, 'unused-todos.json'),
      join(rootDir, 'unused-sessions'),
      bundle.todoPersistence,
    )
    const attachments = new AttachmentService(
      join(rootDir, 'plain-sessions'),
      undefined,
      bundle.attachmentsPersistence,
    )
    const library = new LibraryService({
      todos: todoStore,
      attachments,
      projects: { getProject: (id) => (id === 'p1' ? { id: 'p1', root: workDir } : undefined) },
      storage: bundle.libraryStorage,
    })
    const image = attachments.createImage(
      's1',
      Buffer.concat([PNG_1X1, Buffer.from('R22_LIBRARY_ASSET')]).toString('base64'),
      'asset.png',
      'image/png',
    )
    const saved = library.save({
      kind: 'template',
      scope: 'project',
      projectId: 'p1',
      title: 'R22 模板',
      body: `正文 R22_LIBRARY_BODY @「${image.name}」`,
      attachments: [{ token: `@「${image.name}」`, sessionId: 's1', attachmentId: image.id }],
    })
    expect(library.list({ kind: 'template', scope: 'project', projectId: 'p1' }).some((i) => i.id === saved.id)).toBe(true)
    const asset = library.get({ kind: 'template', scope: 'project', projectId: 'p1', id: saved.id }).content.attachments[0]!
    expect(library.previewAsset({ kind: 'template', scope: 'project', projectId: 'p1', entryId: saved.id, assetId: asset.id }).asset.id).toBe(asset.id)
    const libraryRestarted = new LibraryService({
      todos: new ProjectTodoStore(
        join(rootDir, 'unused-todos.json'),
        join(rootDir, 'unused-sessions'),
        bundle.todoPersistence,
      ),
      attachments,
      projects: { getProject: (id) => (id === 'p1' ? { id: 'p1', root: workDir } : undefined) },
      storage: bundle.libraryStorage,
    })
    expect(libraryRestarted.list({ kind: 'template', scope: 'project', projectId: 'p1' })).toHaveLength(1)

    // 引用（外部路径为受控只读引用，元数据加密）
    const refDir = mkdirSync(join(workDir, 'R22_REFERENCE_PATH_dir'), { recursive: true })
    void refDir
    const refFile = join(workDir, 'R22_REFERENCE_PATH_file.txt')
    writeFileSync(refFile, 'ref content')
    const refs = new ReferenceService(join(rootDir, 'plain-sessions'), undefined, bundle.referenceStorage)
    const added = refs.addPaths('s1', [refFile])
    expect(added).toHaveLength(1)
    const refsRestarted = new ReferenceService(join(rootDir, 'plain-sessions'), undefined, bundle.referenceStorage)
    expect(refsRestarted.list('s1').map((r) => r.path).some((p) => p.endsWith('R22_REFERENCE_PATH_file.txt'))).toBe(true)
    expect(refsRestarted.tree).toBeTruthy()

    // 用户技能（内部管理数据加密；内置只读目录保持明文）
    const builtinDir = join(workDir, 'builtin-skills')
    mkdirSync(join(builtinDir, 'builtin-skill'), { recursive: true })
    writeFileSync(
      join(builtinDir, 'builtin-skill', 'SKILL.md'),
      '---\nname: builtin-skill\ndescription: 内置\n---\n内置正文\n',
    )
    const skills = new SkillStore({ builtinDir, storage: bundle.skillStorage })
    const installed = skills.installUserSkill(
      'enc-skill',
      `---\nname: enc-skill\ndescription: ${'R22_SKILL_BODY'}\n---\n${'R22_SKILL_BODY'} 正文\n`,
      { global: true },
      [{ path: 'notes/secret.txt', data: Buffer.from('R22_SKILL_RESOURCE') }],
    )
    expect(installed.name).toBe('enc-skill')
    skills.recordUsage('user', 'enc-skill')
    const detail = skills.detail('enc-skill')
    expect(detail.content).toContain('R22_SKILL_BODY')
    expect(detail.resources.map((r) => r.path)).toContain('notes/secret.txt')
    expect(skills.loadResource('enc-skill', 'notes/secret.txt')).toBe('R22_SKILL_RESOURCE')
    expect(skills.load('enc-skill')?.body).toContain('R22_SKILL_BODY')
    expect(skills.listInfo().find((i) => i.name === 'enc-skill')?.usage?.count).toBe(1)
    const skillsRestarted = new SkillStore({ builtinDir, storage: bundle.skillStorage })
    expect(skillsRestarted.loadResource('enc-skill', 'notes/secret.txt')).toBe('R22_SKILL_RESOURCE')
    expect(skills.detail('builtin-skill').content).toContain('内置正文')

    // UI 偏好/草稿加密 + 旧明文 ui.json 仅导入一次
    const uiPath = join(workDir, 'ui.json')
    writeFileSync(uiPath, JSON.stringify({ theme: 'light', composerDrafts: { k1: 'R22_UI_DRAFT' } }))
    const ui = new UiPrefsStore(uiPath, bundle.uiPrefsStorage)
    expect(ui.get().composerDrafts?.k1).toBe('R22_UI_DRAFT')
    expect(existsSync(uiPath)).toBe(false)
    ui.setComposerDraft('new:general', 'R22_UI_DRAFT_NEW')
    const uiRestarted = new UiPrefsStore(uiPath, bundle.uiPrefsStorage)
    expect(uiRestarted.get().composerDrafts?.['new:general']).toBe('R22_UI_DRAFT_NEW')

    // Git 草稿迁移到主进程受控存储
    const gitDrafts = new GitDraftStore(join(workDir, 'git-drafts.json'), bundle.gitDraftsStorage)
    gitDrafts.set('p1', { message: 'R22_GIT_DRAFT', stageAll: true, amend: false })
    expect(new GitDraftStore(join(workDir, 'git-drafts.json'), bundle.gitDraftsStorage).all().p1?.message).toBe('R22_GIT_DRAFT')

    // 终端日志 + 审计日志加密落盘
    configureTerminalLogStorage(bundle.terminalLogStorage)
    configureAuditLogStorage(bundle.auditLogStorage)
    terminalIssue({ source: 'bash', sessionId: 'R22_TERMINAL_LOG', runId: 'run-1', code: 'NONZERO_EXIT', exitCode: 1 })
    appendAudit({
      ts: Date.now(),
      sessionId: 'R22_AUDIT_LOG_SESSION',
      runId: 'run-1',
      tool: 'bash',
      command: 'echo R22_AUDIT_LOG',
      cwd: workDir,
      verdict: 'allow',
      decision: 'approved-once',
    })
    const snapshot = await readTerminalLogs()
    expect(snapshot.entries.length).toBe(1)
    expect(snapshot.entries[0]?.code).toBe('NONZERO_EXIT')

    expect(scanMarkers(rootDir, markers)).toEqual([])

    // 密钥锁定/损坏/blocked：关键读取不返回空后覆盖
    keyring.setMode('locked')
    expect(() => libraryRestarted.list({ kind: 'template', scope: 'project', projectId: 'p1' })).toThrow()
    expect(() => refsRestarted.list('s1')).toThrow()
    expect(() => new SkillStore({ builtinDir, storage: bundle.skillStorage }).list()).toThrow()
    expect(() => new UiPrefsStore(uiPath, bundle.uiPrefsStorage).set({ theme: 'dark' })).toThrow()
    keyring.setMode('available')
    expect(refsRestarted.list('s1').length).toBeGreaterThan(0)

    // 篡改加密模板文件：不返回空也不覆盖
    const templatesPath = join(rootDir, 'library', 'templates.json')
    const tplEnv = JSON.parse(readFileSync(templatesPath, 'utf8')) as { ct: string }
    tplEnv.ct = Buffer.from('CCCC', 'base64').toString('base64')
    writeFileSync(templatesPath, JSON.stringify(tplEnv))
    const tplBefore = readFileSync(templatesPath)
    expect(() => libraryRestarted.list({ kind: 'template', scope: 'project', projectId: 'p1' })).toThrow()
    expect(() =>
      libraryRestarted.save({
        kind: 'template',
        scope: 'project',
        projectId: 'p1',
        title: 'x',
        body: 'R22_LIBRARY_CORRUPT_WRITE',
      }),
    ).toThrow()
    expect(readFileSync(templatesPath).equals(tplBefore)).toBe(true)

    // blocked 模式普通存储拒绝读写
    const blockedStorage = createBlockedFileStorage(join(rootDir, 'blocked-general'), 'blocked')
    const blockedRefs = new ReferenceService(join(rootDir, 'plain'), undefined, blockedStorage)
    expect(() => blockedRefs.list('s1')).toThrow()
    expect(() => new UiPrefsStore(join(workDir, 'blocked-ui.json'), blockedStorage).set({ theme: 'dark' })).toThrow()
  })
})
describe('round22 runtime context spill encryption', () => {
  it('writes oversized tool output through protected storage without plaintext spill', async () => {
    const { rootDir, bundle } = setup()
    const storage = bundle.referenceStorage
    const marker = 'R22_SPILL_SECRET_OUTPUT'
    const { withSpill } = await import('../services/tool-governance')
    const tool = {
      name: 'read',
      description: 'fake',
      parameters: {},
      execute: async () => ({ content: [{ type: 'text', text: marker.repeat(1000) }] }),
    }
    let spilledPath = ''
    const wrapped = withSpill(tool as never, join(rootDir, 'spill', 'run-1'), (path, text) => {
      spilledPath = path
      storage.writeText(`spill/${basename(path)}`, text)
    })
    const result = await (wrapped.execute as any)('call-1', {}, undefined, undefined, {})
    expect(spilledPath).toContain('call-1.txt')
    expect(JSON.stringify(result)).toContain('完整内容已落盘')
    expect(storage.readText('spill/call-1.txt')).toBe(marker.repeat(1000))
    expect(scanMarkers(rootDir, [marker])).toEqual([])
  })
})
