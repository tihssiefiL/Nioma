import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import {
  ChangeCollector,
  createGrantedEditTool,
  createGrantedWriteTool,
  hashContent,
} from './granted-write-tools'
import type { WorkspaceGrant } from './workspace'

let tempDir: string | null = null

function grants(root: string): WorkspaceGrant[] {
  return [{ root, mode: 'write', source: 'project', grantedAt: Date.now() }]
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('ChangeCollector', () => {
  it('ignores untouched content and captures line changes with their diff', () => {
    const collector = new ChangeCollector()
    collector.track('/p/a.txt', 'one\ntwo\n', 'one\ntwo\n')
    collector.track('/p/b.txt', 'hello\n', 'hello\nworld\n')

    expect(collector.finalize()).toEqual([
      expect.objectContaining({
        path: '/p/b.txt',
        added: 1,
        removed: 0,
        diff: expect.stringContaining('+world'),
        isNew: false,
        backupPath: null,
      }),
    ])
  })

  it('keeps the original before text and net diff across multiple edits', () => {
    const collector = new ChangeCollector()
    collector.track('/p/c.txt', 'a\n', 'b\n')
    collector.track('/p/c.txt', 'b\n', 'c\n')

    // Net diff is from the original 'a' to final 'c'.
    const [change] = collector.finalize()
    expect(change).toMatchObject({ path: '/p/c.txt', added: 1, removed: 1, isNew: false })
    expect(change?.diff).toContain('-a')
    expect(change?.diff).toContain('+c')
    expect(change?.diff).not.toContain('+b\n')
  })

  it('counts a new file as fully added and includes its content', () => {
    const collector = new ChangeCollector()
    collector.track('/p/new.txt', null, 'x\ny\n')
    expect(collector.finalize()).toEqual([
      expect.objectContaining({
        path: '/p/new.txt',
        added: 2,
        removed: 0,
        diff: expect.stringContaining('+x\n+y'),
        isNew: true,
        backupPath: null,
      }),
    ])
  })

  it('reports only the files changed since the last delta', () => {
    const collector = new ChangeCollector()
    collector.track('/p/a.txt', null, 'one\n')
    // 写回同一份文本不算改动：既不进增量，也不进总账。
    collector.track('/p/same.txt', 'same\n', 'same\n')

    expect(collector.takeDelta()).toEqual([
      expect.objectContaining({
        path: '/p/a.txt',
        added: 1,
        removed: 0,
        diff: expect.stringContaining('+one'),
        isNew: true,
        backupPath: null,
      }),
    ])
    // 取走后不重复报；文件再次被写才重新出现，且带真实净变化。
    expect(collector.takeDelta()).toEqual([])
    collector.track('/p/a.txt', 'one\n', 'one\ntwo\n')
    const [again] = collector.takeDelta()
    // 增量同样从本次轮次的原始内容算：null → “one\ntwo\n” 是 2 行新增。
    expect(again).toMatchObject({ path: '/p/a.txt', added: 2, removed: 0, isNew: true })
    expect(again?.diff).toContain('+two')
    // 增量不影响总账：最终记录仍从原始内容算。
    expect(collector.finalize()).toHaveLength(1)
  })

  it('caps unusually large diffs without losing the line counts', () => {
    const collector = new ChangeCollector()
    collector.track('/p/large.txt', null, 'x\n'.repeat(200_000))
    const [change] = collector.finalize()
    expect(change?.added).toBe(200_000)
    expect(change?.diffTruncated).toBe(true)
    expect(change?.diff?.length).toBeLessThanOrEqual(256_000)
  })

  it('persists the original content to a backup dir on first write', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bak-'))
    const backupDir = join(tempDir!, 'backups')
    const collector = new ChangeCollector(backupDir)
    collector.track('/p/a.txt', 'original\n', 'changed\n')
    collector.track('/p/a.txt', 'changed\n', 'changed again\n')
    collector.track('/p/new.txt', null, 'fresh\n')

    const files = collector.finalize()
    const modified = files.find((f) => f.path === '/p/a.txt')
    const created = files.find((f) => f.path === '/p/new.txt')

    expect(modified?.isNew).toBe(false)
    expect(modified?.backupPath).toBeTruthy()
    expect(readFileSync(modified!.backupPath!, 'utf8')).toBe('original\n')
    // New files have no backup; revert deletes them.
    expect(created?.isNew).toBe(true)
    expect(created?.backupPath).toBeNull()
  })
})

describe('granted write/edit tools', () => {
  it('write tool creates a file with change tracking', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-w-'))
    const collector = new ChangeCollector()
    const tool = createGrantedWriteTool(grants(tempDir!), collector, pi)

    const g = tool as unknown as {
      execute: (
        id: string,
        params: { path: string; content: string },
      ) => Promise<{ content: unknown }>
    }
    await g.execute('t1', {
      path: join(tempDir!, 'out.txt'),
      content: 'hello\n',
    })

    expect(readFileSync(join(tempDir!, 'out.txt'), 'utf8')).toBe('hello\n')
    expect(collector.finalize()).toEqual([
      expect.objectContaining({
        path: join(tempDir!, 'out.txt'),
        added: 1,
        removed: 0,
        diff: expect.stringContaining('+hello'),
        isNew: true,
        backupPath: null,
        afterHash: hashContent('hello\n'),
      }),
    ])
  })

  it('write tool rejects paths outside write grants', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-w-'))
    const collector = new ChangeCollector()
    const tool = createGrantedWriteTool(
      [{ root: tempDir!, mode: 'read', source: 'project', grantedAt: Date.now() }],
      collector,
      pi,
    )

    const g = tool as unknown as {
      execute: (
        id: string,
        params: { path: string; content: string },
      ) => Promise<{ content: unknown }>
    }

    await expect(
      g.execute('t1', { path: join(tempDir!, 'x.txt'), content: 'nope' }),
    ).rejects.toThrow()

    // writeFileSync outside grants must never run: file must not exist
    expect(() => readFileSync(join(tempDir!, 'x.txt'))).toThrow()
  })

  it('edit tool rewrites a file after an exact match', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-w-'))
    const path = join(tempDir!, 'note.md')
    writeFileSync(path, 'version 1.0\n')
    const collector = new ChangeCollector()
    const tool = createGrantedEditTool(grants(tempDir!), collector, pi)

    const g = tool as unknown as {
      execute: (
        id: string,
        params: { path: string; edits: Array<{ oldText: string; newText: string }> },
      ) => Promise<{ content: unknown; details?: { diff?: string } }>
    }
    const result = await g.execute('t1', {
      path,
      edits: [{ oldText: 'version 1.0', newText: 'version 2.0' }],
    })

    expect(readFileSync(path, 'utf8')).toBe('version 2.0\n')
    expect(result.details?.diff).toBeTruthy()
    expect(collector.finalize()).toEqual([
      expect.objectContaining({
        path,
        added: 1,
        removed: 1,
        diff: expect.stringContaining('+version 2.0'),
        isNew: false,
        backupPath: null,
      }),
    ])
  })

  it('leaves the target untouched when the backup cannot be written', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-w-'))
    const target = join(tempDir!, 'out.txt')
    writeFileSync(target, 'old\n')
    // 用普通文件占用备份目录的位置，让备份阶段直接 EEXIST。
    const blockedBackupDir = join(tempDir!, 'not-a-dir')
    writeFileSync(blockedBackupDir, 'occupied')
    const collector = new ChangeCollector(blockedBackupDir)
    const tool = createGrantedWriteTool(grants(tempDir!), collector, pi)
    const g = tool as unknown as {
      execute: (id: string, params: { path: string; content: string }) => Promise<unknown>
    }

    await expect(g.execute('t1', { path: target, content: 'new\n' })).rejects.toThrow()

    expect(readFileSync(target, 'utf8')).toBe('old\n')
    expect(collector.finalize()).toHaveLength(0)
  })

  it('写入前复核拒绝时目标不被修改，并通过操作类型与路径', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-w-'))
    const target = join(tempDir!, 'guarded.txt')
    writeFileSync(target, 'old\n')
    const collector = new ChangeCollector()
    const calls: Array<{ paths: readonly string[]; operation: string }> = []
    const guard = (paths: readonly string[], operation: string): void => {
      calls.push({ paths, operation })
      // 只有目标文件本身受保护；父目录的 mkdir 允许通过。
      if (paths.some((path) => path === target)) {
        throw new Error('PROJECT_PROTECTED: 目标受已登记项目保护')
      }
    }
    const write = createGrantedWriteTool(grants(tempDir!), collector, pi, guard) as unknown as {
      execute: (id: string, params: { path: string; content: string }) => Promise<unknown>
    }
    const edit = createGrantedEditTool(grants(tempDir!), collector, pi, guard) as unknown as {
      execute: (
        id: string,
        params: { path: string; edits: Array<{ oldText: string; newText: string }> },
      ) => Promise<unknown>
    }

    await expect(write.execute('t1', { path: target, content: 'new\n' })).rejects.toThrow(
      /PROJECT_PROTECTED/,
    )
    await expect(
      edit.execute('t2', {
        path: target,
        edits: [{ oldText: 'old', newText: 'new' }],
      }),
    ).rejects.toThrow(/PROJECT_PROTECTED/)

    // 落盘前就拦住了：内容不变、总账为空。
    expect(readFileSync(target, 'utf8')).toBe('old\n')
    expect(collector.finalize()).toHaveLength(0)
    expect(calls).toEqual(
      expect.arrayContaining([
        // Pi 的写工具会先确保父目录存在（mkdir 也过写入前复核），再写文件。
        { paths: [tempDir!], operation: 'create' },
        { paths: [target], operation: 'write' },
        { paths: [target], operation: 'edit' },
      ]),
    )
  })
})
