import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DiskService } from './disk-service'
import type { ProjectRecord, SessionRecord } from './project-session-store'

let root: string
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('groups session files, skips links and only trashes unchanged eligible files once', async () => {
  root = mkdtempSync(join(tmpdir(), 'nioma-disk-'))
  const session = { id: 's', projectId: 'p', status: 'idle', title: '会话' } as SessionRecord
  const move = vi.fn(async (_path: string) => {})
  const service = new DiskService(root, {
    listProjects: () => [{ id: 'p', name: '项目' } as ProjectRecord],
    listAllSessions: () => [session],
  }, move)
  const generated = join(root, 'sessions/s/generated')
  const spill = join(root, 'spill/run')
  for (const dir of [generated, spill]) mkdirSync(dir, {recursive:true})
  for (const name of ['a', 'b', 'c']) writeFileSync(join(generated, name), 'abc')
  writeFileSync(join(root, 'sessions/s/events.jsonl'), 'test')
  symlinkSync(root, join(generated, 'link'))
  for (const name of ['old.txt', 'new.txt']) writeFileSync(join(spill, name), 'cache')
  utimesSync(join(spill, 'old.txt'), 1, 1)
  const report = await service.scan()
  expect(report.skipped).toBe(1)
  expect(report.groups[0]).toMatchObject({project:'项目', title:'会话'})
  const files = report.groups.flatMap(g => g.files)
  const token = (path: string) => files.find(f => f.path === path)?.trashId
  expect(files).toHaveLength(6)
  expect(token('events.jsonl')).toBeUndefined()
  const log = files.find(f => f.path === 'events.jsonl')!
  expect(await service.resolveFile(log.fileId)).toBe(join(root, 'sessions/s/events.jsonl'))
  expect(await service.resolveFile(log.path)).toBeUndefined()
  expect((await service.trash([log.fileId])).moved).toBe(0)
  expect(token('spill/run/new.txt')).toBeUndefined()
  expect((await service.trash(['../events.jsonl'])).moved).toBe(0)
  const path = join(generated, 'a')
  const id = token('generated/a')
  expect(await service.resolveFile(id)).toBe(path)
  utimesSync(path, new Date(), new Date(Date.now() + 1000))
  expect(await service.resolveFile(id)).toBe(path)
  writeFileSync(path, 'changed')
  expect(await service.resolveFile(id)).toBe(path)
  const first = await service.trash([token('generated/a'), token('generated/b')])
  expect(first.moved).toBe(1)
  const logPath = join(root, 'sessions/s/events.jsonl')
  renameSync(logPath, logPath + '.old')
  writeFileSync(logPath, 'test')
  expect(await service.resolveFile(log.fileId)).toBeUndefined()
  session.status = 'running'
  const second = await service.trash([token('generated/c'), token('spill/run/old.txt')])
  expect(second.moved).toBe(1)
  await service.undo(first.undoId)
  await service.undo(second.undoId)
  expect((await service.trash([token('generated/b')])).moved).toBe(0)
  expect(move.mock.calls.flat()).toEqual([join(generated, 'b'), join(spill, 'old.txt')])
})

it('restores a batch after rescan without replacing a new file or reusing an undo id', async () => {
  root = mkdtempSync(join(tmpdir(), 'nioma-disk-'))
  const dir = join(root, 'spill/run')
  mkdirSync(dir, { recursive: true })
  for (const name of ['a.txt', 'b.txt']) {
    writeFileSync(join(dir, name), 'original')
    utimesSync(join(dir, name), 1, 1)
  }
  const service = new DiskService(root, {
    listProjects: () => [], listAllSessions: () => [],
  }, async path => renameSync(path, path + '.trashed'))
  const report = await service.scan()
  const result = await service.trash(report.groups[0]!.files.map(file => file.trashId))
  expect(result).toMatchObject({ moved: 2, bytes: 16 })
  await service.scan()
  writeFileSync(join(dir, 'b.txt'), 'new')
  expect(await service.undo('bogus')).toBe(0)
  expect(await service.undo(result.undoId)).toBe(1)
  expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('original')
  expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('new')
  expect(await service.undo(result.undoId)).toBe(0)
})

it('keeps the candidate list fresh across consecutive trash batches', async () => {
  root = mkdtempSync(join(tmpdir(), 'nioma-disk-'))
  const dir = join(root, 'spill/run')
  mkdirSync(dir, { recursive: true })
  for (const name of ['a.txt', 'b.txt', 'c.txt']) {
    writeFileSync(join(dir, name), 'original')
    utimesSync(join(dir, name), 1, 1)
  }
  const service = new DiskService(root, {
    listProjects: () => [], listAllSessions: () => [],
  }, async path => renameSync(path, path + '.trashed'))
  const report = await service.scan()
  const ids = (name: string) => report.groups[0]!.files.find(f => f.path.endsWith('/' + name))!.trashId
  const first = await service.trash([ids('a.txt')])
  expect(first.moved).toBe(1)
  // 列表在移除 a 后仍能继续清理 b，且两次撤回互不影响。
  const second = await service.trash([ids('b.txt'), ids('a.txt')])
  expect(second.moved).toBe(1)
  // 重扫后 a、b 消失，剩余候选仍然可清理。
  const next = await service.scan()
  const paths = next.groups[0]!.files.map(f => f.path)
  expect(paths.some(p => p.endsWith('a.txt'))).toBe(false)
  expect(paths.some(p => p.endsWith('b.txt'))).toBe(false)
  const third = await service.trash([ids('c.txt')])
  expect(third.moved).toBe(0)
  expect(await service.undo(first.undoId)).toBe(1)
  expect(await service.undo(second.undoId)).toBe(1)
  for (const name of ['a.txt', 'b.txt']) {
    expect(readFileSync(join(dir, name), 'utf8')).toBe('original')
    expect(readFileSync(join(dir, name) + '.trashed', 'utf8')).toBe('original')
  }
})

it('expires undo after five seconds and keeps the latest scan usable', async () => {
  root = mkdtempSync(join(tmpdir(), 'nioma-disk-'))
  const path = join(root, 'spill/run/a.txt')
  mkdirSync(join(root, 'spill/run'), { recursive: true })
  writeFileSync(path, 'old')
  utimesSync(path, 1, 1)
  const service = new DiskService(root, {
    listProjects: () => [], listAllSessions: () => [],
  }, async file => renameSync(file, file + '.trashed'))
  const [, latest] = await Promise.all([service.scan(), service.scan()])
  const id = latest.groups[0]!.files[0]!.fileId
  expect(await service.resolveFile(id)).toBe(path)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const result = await service.trash([id])
    expect(result.moved).toBe(1)
    await vi.advanceTimersByTimeAsync(5001)
    expect(await service.undo(result.undoId)).toBe(0)
    expect(readFileSync(path + '.trashed', 'utf8')).toBe('old')
  } finally {
    vi.useRealTimers()
  }
})
