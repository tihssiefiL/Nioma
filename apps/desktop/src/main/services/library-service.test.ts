import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AttachmentService } from './attachment-service'
import { LibraryService } from './library-service'
import { ProjectTodoStore } from './project-todo-store'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let tempDir: string | null = null

interface Fixture {
  service: LibraryService
  todos: ProjectTodoStore
  attachments: AttachmentService
  dir: string
  projectRoot: string
  assetsDir: string
}

function setup(): Fixture {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-library-'))
  const dir = tempDir
  const sessionsDir = join(dir, 'sessions')
  const projectRoot = join(dir, 'project')
  mkdirSync(join(projectRoot, 'src'), { recursive: true })
  writeFileSync(join(projectRoot, 'src/app.ts'), 'export const a = 1\n', 'utf8')
  writeFileSync(join(projectRoot, 'README.md'), '# demo\n', 'utf8')
  const todos = new ProjectTodoStore(join(dir, 'todos.json'), sessionsDir)
  const attachments = new AttachmentService(sessionsDir)
  const assetsDir = join(dir, 'library-assets')
  const service = new LibraryService({
    todos,
    attachments,
    projects: {
      getProject: (id: string) => (id === 'p1' ? { id: 'p1', root: projectRoot } : undefined),
    },
    templatesPath: join(dir, 'library-templates.json'),
    assetsDir,
  })
  return { service, todos, attachments, dir, projectRoot, assetsDir }
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('LibraryService', () => {
  it('saves a task with body, project refs and attachment copies, then round-trips', () => {
    const { service, attachments } = setup()
    const shot = attachments.createImage('s1', PNG_1X1.toString('base64'), 'shot.png', 'image/png')
    const body = `两千字需求第一行\n先改 @src/app.ts 再看 @「${shot.name}」\n再看一次 @「${shot.name}」`
    const saved = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      body,
      refs: [{ source: 'project', token: '@src/app.ts', path: 'src/app.ts', dir: false }],
      attachments: [{ token: `@「${shot.name}」`, sessionId: 's1', attachmentId: shot.id }],
    })
    expect(saved.title).toBe('两千字需求第一行')
    expect(saved.content.version).toBe(1)
    // 两处出现各自成 ref，区间准确
    const assetRefs = saved.content.refs.filter((ref) => ref.source === 'asset')
    expect(assetRefs).toHaveLength(2)
    for (const ref of assetRefs) {
      expect(saved.content.body.slice(ref.start, ref.end)).toBe(ref.token)
    }
    const projectRef = saved.content.refs.find((ref) => ref.source === 'project')
    expect(projectRef && 'path' in projectRef ? projectRef.path : '').toBe('src/app.ts')
    // 独立副本：删除来源附件不影响库内内容
    attachments.remove('s1', shot.id)
    const loaded = service.get({ kind: 'task', scope: 'project', projectId: 'p1', id: saved.id })
    expect(loaded.content.attachments).toHaveLength(1)
    expect(loaded.content.body).toBe(body)
  })

  it('keeps 2000 chars, five screenshots and three dirs byte-for-byte across reload', () => {
    const { service, attachments } = setup()
    const shots = [1, 2, 3, 4, 5].map((n) =>
      attachments.createImage('s1', PNG_1X1.toString('base64'), `shot-${n}.png`, 'image/png'),
    )
    const longBody = `${'需求正文'.repeat(500)}\n${shots
      .map((shot) => `@「${shot.name}」`)
      .join(' ')}\n@src  @README.md\n结尾`
    const saved = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      body: longBody,
      refs: [
        { source: 'project', token: '@src', path: 'src', dir: true },
        { source: 'project', token: '@README.md', path: 'README.md', dir: false },
      ],
      attachments: shots.map((shot) => ({
        token: `@「${shot.name}」`,
        sessionId: 's1',
        attachmentId: shot.id,
      })),
    })
    const reloaded = service.get({ kind: 'task', scope: 'project', projectId: 'p1', id: saved.id })
    expect(reloaded.content.body).toBe(longBody)
    expect(reloaded.content.attachments).toHaveLength(5)
    expect(reloaded.content.refs).toHaveLength(7)
  })

  it('detects revision conflicts and allows saving as copy', () => {
    const { service } = setup()
    const saved = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      body: '第一版',
    })
    const updated = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      id: saved.id,
      revision: saved.revision,
      body: '第二版',
    })
    expect(updated.revision).toBe(saved.revision + 1)
    expect(() =>
      service.save({
        kind: 'task',
        scope: 'project',
        projectId: 'p1',
        id: saved.id,
        revision: saved.revision,
        body: '基于旧版',
      }),
    ).toThrow(/LIBRARY_REVISION_CONFLICT/)
    const copy = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      id: saved.id,
      asCopy: true,
      body: '另存',
    })
    expect(copy.id).not.toBe(saved.id)
    expect(service.list({ scope: 'project', projectId: 'p1' })).toHaveLength(2)
  })

  it('rejects cross-project reads and writes', () => {
    const { service } = setup()
    const saved = service.save({ kind: 'task', scope: 'project', projectId: 'p1', body: 'A 项目任务' })
    expect(() => service.get({ kind: 'task', scope: 'project', projectId: 'p2', id: saved.id })).toThrow(
      /LIBRARY_ENTRY_NOT_FOUND/,
    )
    expect(() => service.setDone({ projectId: 'p2', id: saved.id, done: true })).toThrow(
      /LIBRARY_ENTRY_NOT_FOUND/,
    )
    // 任务不能放到全局范围
    expect(() => service.save({ kind: 'task', scope: 'global', body: 'x' })).toThrow(
      /LIBRARY_SCOPE_MISMATCH/,
    )
  })

  it('soft-deletes detailed tasks, restores them, and sweeps only orphan assets', () => {
    const { service, attachments, assetsDir, todos } = setup()
    const shot = attachments.createImage('s1', PNG_1X1.toString('base64'), 'a.png', 'image/png')
    const detailed = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      body: `含图 @「${shot.name}」`,
      attachments: [{ token: `@「${shot.name}」`, sessionId: 's1', attachmentId: shot.id }],
    })
    const assetId = detailed.content.attachments[0]!.id
    const assetFile = join(assetsDir, assetId)
    expect(existsSync(assetFile)).toBe(true)

    service.remove({ kind: 'task', scope: 'project', projectId: 'p1', id: detailed.id })
    expect(service.list({ scope: 'project', projectId: 'p1' })).toHaveLength(0)
    // 仍在回收站：资源不被清理
    expect(existsSync(assetFile)).toBe(true)
    service.restore({ projectId: 'p1', id: detailed.id })
    expect(service.list({ scope: 'project', projectId: 'p1' })).toHaveLength(1)

    // 普通纯文本待办仍是硬删除
    const plain = todos.add('p1', '普通待办')
    service.remove({ kind: 'task', scope: 'project', projectId: 'p1', id: plain.id })
    expect(todos.get('p1', plain.id)).toBeUndefined()

    // 未被任何条目引用的孤儿文件在 sweep 时清掉
    writeFileSync(join(assetsDir, 'orphan-asset-id-1234'), 'x')
    expect(service.sweepOrphans()).toBe(1)
    expect(existsSync(join(assetsDir, 'orphan-asset-id-1234'))).toBe(false)
    expect(existsSync(assetFile)).toBe(true)
  })

  it('converts session-generated refs into library asset copies', () => {
    const { service, attachments } = setup()
    const generatedRoot = attachments.generatedRoot('s1')
    writeFileSync(join(generatedRoot, 'report.md'), '# 报告\n内容\n', 'utf8')
    const saved = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      body: '看生成结果 @gen:report.md 谢谢',
      refs: [{ source: 'generated', token: '@gen:report.md', path: 'report.md', sessionId: 's1' }],
    })
    expect(saved.content.body).toBe('看生成结果 @「report.md」 谢谢')
    expect(saved.content.attachments).toHaveLength(1)
    expect(saved.content.attachments[0]?.source).toBe('generated')
    const ref = saved.content.refs[0]
    expect(ref?.source).toBe('asset')
    // 源会话的生成文件删掉，库内副本仍可读取
    rmSync(join(generatedRoot, 'report.md'))
    const preview = service.previewAsset({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      entryId: saved.id,
      assetId: saved.content.attachments[0]!.id,
    })
    expect(preview.text).toContain('# 报告')
  })

  it('keeps global templates free of project references, copying files when asked', () => {
    const { service } = setup()
    expect(() =>
      service.save({
        kind: 'template',
        scope: 'global',
        body: '看 @src/app.ts',
        refs: [{ source: 'project', token: '@src/app.ts', path: 'src/app.ts', dir: false }],
      }),
    ).toThrow(/LIBRARY_REF_INVALID/)

    const saved = service.save({
      kind: 'template',
      scope: 'global',
      body: '看 @「app.ts」',
      copyProjectFiles: [{ token: '@「app.ts」', projectId: 'p1', path: 'src/app.ts' }],
    })
    expect(saved.content.attachments).toHaveLength(1)
    expect(saved.content.attachments[0]?.source).toBe('project')
    expect(service.list({ scope: 'global', kind: 'template' })).toHaveLength(1)
    // 项目模板与全局模板互不可见
    expect(service.list({ scope: 'project', projectId: 'p1', kind: 'template' })).toHaveLength(0)
  })

  it('searches titles, body and attachment names', () => {
    const { service, attachments } = setup()
    const shot = attachments.createImage('s1', PNG_1X1.toString('base64'), '登录截图.png', 'image/png')
    service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      body: `登录页改造 @「${shot.name}」`,
      attachments: [{ token: `@「${shot.name}」`, sessionId: 's1', attachmentId: shot.id }],
    })
    service.save({ kind: 'template', scope: 'project', projectId: 'p1', title: '周报模板', body: '整理本周提交' })
    expect(service.list({ scope: 'project', projectId: 'p1', query: '截图' })).toHaveLength(1)
    expect(service.list({ scope: 'project', projectId: 'p1', query: '周报' })).toHaveLength(1)
    expect(service.list({ scope: 'project', projectId: 'p1', query: '不存在' })).toHaveLength(0)
  })

  it('sorts pinned entries first then manual rank', () => {
    const { service } = setup()
    const a = service.save({ kind: 'task', scope: 'project', projectId: 'p1', body: 'A' })
    const b = service.save({ kind: 'task', scope: 'project', projectId: 'p1', body: 'B' })
    const c = service.save({ kind: 'task', scope: 'project', projectId: 'p1', body: 'C' })
    service.reorder({ projectId: 'p1', ids: [c.id, a.id, b.id] })
    expect(service.list({ scope: 'project', projectId: 'p1' }).map((item) => item.title)).toEqual([
      'C',
      'A',
      'B',
    ])
    service.setPinned({ kind: 'task', scope: 'project', projectId: 'p1', id: b.id, pinned: true })
    expect(service.list({ scope: 'project', projectId: 'p1' })[0]?.title).toBe('B')
  })

  it('materializes a task into a target session and reports broken refs item by item', () => {
    const { service, attachments, projectRoot } = setup()
    const shot = attachments.createImage('s1', PNG_1X1.toString('base64'), '图.png', 'image/png')
    const saved = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      body: `改 @src/app.ts 和 @missing.ts 并看图 @「${shot.name}」`,
      refs: [
        { source: 'project', token: '@src/app.ts', path: 'src/app.ts', dir: false },
        { source: 'project', token: '@missing.ts', path: 'missing.ts', dir: false },
      ],
      attachments: [{ token: `@「${shot.name}」`, sessionId: 's1', attachmentId: shot.id }],
    })

    const ready = service.materialize({
      id: saved.id,
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      sessionId: 's2',
      targetMode: 'agent',
      targetProjectId: 'p1',
    })
    expect(ready.issues.map((issue) => issue.code)).toEqual(['MISSING'])
    const projectRef = ready.refs.find((ref) => ref.kind === 'project')
    expect(projectRef?.path).toBe('src/app.ts')
    const attachmentRef = ready.refs.find((ref) => ref.kind === 'attachment')
    expect(attachmentRef?.attachment?.id).not.toBe(shot.id)
    expect(attachments.list('s2').map((item) => item.name)).toContain('图.png')

    // 目标项目里目录类型变了 → TYPE_CHANGED
    const dirTask = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      body: '看 @目标',
      refs: [{ source: 'project', token: '@目标', path: 'target', dir: true }],
    })
    rmSync(join(projectRoot, 'target'), { recursive: true, force: true })
    writeFileSync(join(projectRoot, 'target'), 'now a file')
    const typeChanged = service.materialize({
      id: dirTask.id,
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      sessionId: 's2',
      targetMode: 'agent',
      targetProjectId: 'p1',
    })
    expect(typeChanged.issues[0]?.code).toBe('TYPE_CHANGED')

    // 用户确认移除失效项后继续：正文不再包含失效标记
    const missingRef = service
      .get({ kind: 'task', scope: 'project', projectId: 'p1', id: saved.id })
      .content.refs.find((ref) => ref.source === 'project' && 'path' in ref && ref.path === 'missing.ts')
    const removed = service.materialize({
      id: saved.id,
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      sessionId: 's2',
      targetMode: 'agent',
      targetProjectId: 'p1',
      removeRefs: missingRef ? [missingRef.id] : [],
    })
    expect(removed.issues).toHaveLength(0)
    expect(removed.text).not.toContain('@missing.ts')
  })

  it('denies project paths in chat mode and strips user-removed tokens', () => {
    const { service } = setup()
    const saved = service.save({
      kind: 'template',
      scope: 'project',
      projectId: 'p1',
      body: '看 @src/app.ts',
      refs: [{ source: 'project', token: '@src/app.ts', path: 'src/app.ts', dir: false }],
    })
    const ready = service.materialize({
      id: saved.id,
      kind: 'template',
      scope: 'project',
      projectId: 'p1',
      sessionId: 'chat-1',
      targetMode: 'chat',
    })
    expect(ready.issues[0]?.code).toBe('FORBIDDEN')
    expect(ready.issues[0]?.fixable).toBe('remove')
  })

  it('deduplicates concurrent task starts by request id and status', () => {
    const { service } = setup()
    const task = service.save({ kind: 'task', scope: 'project', projectId: 'p1', body: '执行我' })
    const run = service.startRun({ projectId: 'p1', taskId: task.id, requestId: 'req-1' })
    expect(run.status).toBe('starting')
    // 同一 requestId 幂等返回已有记录
    expect(service.startRun({ projectId: 'p1', taskId: task.id, requestId: 'req-1' }).id).toBe(run.id)
    // 不同 requestId 在启动中时拒绝
    expect(() =>
      service.startRun({ projectId: 'p1', taskId: task.id, requestId: 'req-2' }),
    ).toThrow(/LIBRARY_RUN_DUPLICATE/)
    const finished = service.finishRun({
      projectId: 'p1',
      taskId: task.id,
      runId: run.id,
      status: 'running',
      sessionId: 's2',
      turnId: 'turn-1',
    })
    expect(finished.sessionId).toBe('s2')
    // 失败后可显式重试，保留历次记录
    service.finishRun({ projectId: 'p1', taskId: task.id, runId: run.id, status: 'failed', error: 'BOOM' })
    const retry = service.startRun({ projectId: 'p1', taskId: task.id, requestId: 'req-3' })
    const entry = service.get({ kind: 'task', scope: 'project', projectId: 'p1', id: task.id })
    expect(entry.run?.requestId).toBe('req-3')
    const stored = service.list({ scope: 'project', projectId: 'p1' })[0]!
    expect(stored.run?.status).toBe('starting')
    expect(retry.status).toBe('starting')
  })

  it('exposes legacy plain todos as task entries without detail content', () => {
    const { service, todos } = setup()
    const item = todos.add('p1', '旧待办')
    const summary = service.list({ scope: 'project', projectId: 'p1' })[0]!
    expect(summary.title).toBe('旧待办')
    expect(summary.legacy).toBe(true)
    const entry = service.get({ kind: 'task', scope: 'project', projectId: 'p1', id: item.id })
    expect(entry.content.body).toBe('旧待办')
    expect(entry.content.refs).toEqual([])
  })

  it('preserves refs and attachments when editing only title/body, and drops removed assets', () => {
    const { service, attachments } = setup()
    const shot = attachments.createImage('s1', PNG_1X1.toString('base64'), '图.png', 'image/png')
    const saved = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      body: `改 @src/app.ts 看 @「${shot.name}」`,
      refs: [{ source: 'project', token: '@src/app.ts', path: 'src/app.ts', dir: false }],
      attachments: [{ token: `@「${shot.name}」`, sessionId: 's1', attachmentId: shot.id }],
    })
    const edited = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      id: saved.id,
      revision: saved.revision,
      title: '新标题',
      body: `只保留 @「${shot.name}」`,
      preserveContent: true,
    })
    expect(edited.title).toBe('新标题')
    expect(edited.content.refs).toHaveLength(1)
    expect(edited.content.refs[0]?.source).toBe('asset')
    expect(edited.content.body).toBe(`只保留 @「${shot.name}」`)

    const stripped = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      id: saved.id,
      revision: edited.revision,
      body: `去掉附件 @「${shot.name}」`,
      preserveContent: true,
      removeAssetIds: [saved.content.attachments[0]!.id],
    })
    expect(stripped.content.attachments).toHaveLength(0)
  })

  it('copies content between tasks and templates without later coupling', () => {
    const { service, attachments } = setup()
    const shot = attachments.createImage('s1', PNG_1X1.toString('base64'), '图.png', 'image/png')
    const task = service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      body: `任务正文 @「${shot.name}」`,
      attachments: [{ token: `@「${shot.name}」`, sessionId: 's1', attachmentId: shot.id }],
    })
    const template = service.save({
      kind: 'template',
      scope: 'project',
      projectId: 'p1',
      copyFromEntry: { kind: 'task', scope: 'project', projectId: 'p1', id: task.id },
    })
    expect(template.title).toBe(`任务正文 @「${shot.name}」`)
    expect(template.content.attachments[0]?.id).toBe(task.content.attachments[0]?.id)
    // 修改任务正文不影响模板
    service.save({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      id: task.id,
      revision: task.revision,
      body: '改过的任务',
      preserveContent: true,
    })
    const reloadedTemplate = service.get({
      kind: 'template',
      scope: 'project',
      projectId: 'p1',
      id: template.id,
    })
    expect(reloadedTemplate.content.body).toBe(`任务正文 @「${shot.name}」`)
    // 删除任务后模板仍引用同一资源，孤儿清理不会删它
    service.remove({ kind: 'task', scope: 'project', projectId: 'p1', id: task.id })
    expect(service.sweepOrphans()).toBe(0)
  })

  it('refuses to overwrite a corrupt templates file and pauses orphan sweep', () => {
    const temp = mkdtempSync(join(tmpdir(), 'nioma-library-corrupt-'))
    tempDir = temp
    const sessionsDir = join(temp, 'sessions')
    const templatesPath = join(temp, 'library-templates.json')
    const assetsDir = join(temp, 'library-assets')
    mkdirSync(assetsDir, { recursive: true })
    writeFileSync(join(assetsDir, 'orphan-asset-id-9999'), 'x')
    writeFileSync(templatesPath, '{ broken json', 'utf8')
    const todos = new ProjectTodoStore(join(temp, 'todos.json'), sessionsDir)
    const attachments = new AttachmentService(sessionsDir)
    const service = new LibraryService({ todos, attachments, templatesPath, assetsDir })

    expect(() =>
      service.save({ kind: 'template', scope: 'global', body: '新模板' }),
    ).toThrow(/LIBRARY_STORE_CORRUPT/)
    expect(readFileSync(templatesPath, 'utf8')).toBe('{ broken json')
    // 读取索引失败时暂停回收：孤儿文件不会被误删
    expect(service.sweepOrphans()).toBe(0)
    expect(existsSync(join(assetsDir, 'orphan-asset-id-9999'))).toBe(true)
  })

  it('does not downgrade a finished run when a late running write arrives', () => {
    const { service } = setup()
    const task = service.save({ kind: 'task', scope: 'project', projectId: 'p1', body: '执行我' })
    const run = service.startRun({ projectId: 'p1', taskId: task.id, requestId: 'req-race' })
    service.finishRun({ projectId: 'p1', taskId: task.id, runId: run.id, status: 'finished' })
    const late = service.finishRun({
      projectId: 'p1',
      taskId: task.id,
      runId: run.id,
      status: 'running',
    })
    expect(late.status).toBe('finished')
  })
})
