import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import { FileWriteCoordinator, createFileCoordination } from './file-coordination'
import { createGrantedReadTool } from './granted-tools'
import {
  ChangeCollector,
  createGrantedEditTool,
  createGrantedWriteTool,
  hashContent,
} from './granted-write-tools'
import { SessionLog } from './session-log'
import { RevertService } from './revert-service'
import type { WorkspaceGrant } from './workspace'

const dirs: string[] = []
function temp(prefix = 'nioma-sym-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      chmodSync(dir, 0o755)
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

function grant(root: string, mode: 'read' | 'write' = 'write'): WorkspaceGrant {
  return { root, mode, source: 'project', grantedAt: Date.now() }
}

type Callable = {
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<unknown>
}

function tools(root: string, opts: { coordination?: ReturnType<typeof createFileCoordination>; collector?: ChangeCollector; guard?: () => Promise<void> | void } = {}) {
  const coordination = opts.coordination ?? createFileCoordination('run-a')
  const collector = opts.collector ?? new ChangeCollector()
  const grants = [grant(root)]
  const guard = opts.guard
  const read = createGrantedReadTool(grants, pi, coordination.tracker) as unknown as Callable
  const write = createGrantedWriteTool(grants, collector, pi, guard, coordination) as unknown as Callable
  const edit = createGrantedEditTool(grants, collector, pi, guard, coordination) as unknown as Callable
  return { read, write, edit, collector, coordination }
}

function tempFiles(root: string): string[] {
  return readdirSync(root).filter((name) => name.includes('.nioma-') && name.endsWith('.tmp'))
}

describe('软链接写入安全（F13–F24）', () => {
  it('F13：通过项目内软链接正常 write，保留软链接并修改真实目标', async () => {
    const root = temp()
    const target = join(root, 'target.txt')
    const link = join(root, 'alias.txt')
    writeFileSync(target, 'old')
    symlinkSync('target.txt', link)
    const t = tools(root)
    await t.write.execute('w1', { path: link, content: 'new' })
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readlinkSync(link)).toBe('target.txt')
    expect(readFileSync(target, 'utf8')).toBe('new')
    expect(readFileSync(link, 'utf8')).toBe('new')
    expect(tempFiles(root)).toEqual([])
  })

  it('F14：通过项目内软链接正常 edit，保留软链接并修改真实目标', async () => {
    const root = temp()
    const target = join(root, 'target.txt')
    const link = join(root, 'alias.txt')
    writeFileSync(target, 'hello old\n')
    symlinkSync('target.txt', link)
    const t = tools(root)
    await t.edit.execute('e1', { path: link, edits: [{ oldText: 'old', newText: 'new' }] })
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readlinkSync(link)).toBe('target.txt')
    expect(readFileSync(target, 'utf8')).toBe('hello new\n')
    expect(readFileSync(link, 'utf8')).toBe('hello new\n')
  })

  it('F15：相对软链接（含 ../ 语义）成功写入且链接语义不变', async () => {
    const root = temp()
    mkdirSync(join(root, 'nested'))
    const target = join(root, 'target.txt')
    const link = join(root, 'nested', 'rel.txt')
    writeFileSync(target, 'old')
    symlinkSync('../target.txt', link)
    const t = tools(root)
    await t.write.execute('w1', { path: link, content: 'new' })
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readlinkSync(link)).toBe(join('..', 'target.txt'))
    expect(readFileSync(target, 'utf8')).toBe('new')
  })

  it('F16：多级软链接成功写入并修改最终真实目标', async () => {
    const root = temp()
    const target = join(root, 'target.txt')
    const link1 = join(root, 'link1.txt')
    const link2 = join(root, 'link2.txt')
    writeFileSync(target, 'old')
    symlinkSync(target, link1)
    symlinkSync('link1.txt', link2)
    const t = tools(root)
    await t.write.execute('w1', { path: link2, content: 'new' })
    expect(lstatSync(link2).isSymbolicLink()).toBe(true)
    expect(lstatSync(link1).isSymbolicLink()).toBe(true)
    expect(readlinkSync(link2)).toBe('link1.txt')
    expect(readlinkSync(link1)).toBe(target)
    expect(readFileSync(target, 'utf8')).toBe('new')
    expect(readFileSync(link2, 'utf8')).toBe('new')
  })

  it('F16b：绝对软链接与目录软链接成功写入并保留链接语义', async () => {
    const root = temp()
    const realDir = join(root, 'real-dir')
    mkdirSync(realDir)
    const target = join(realDir, 'inside.txt')
    writeFileSync(target, 'old')
    const absLink = join(root, 'abs.txt')
    symlinkSync(target, absLink)
    const dirLink = join(root, 'dir-link')
    symlinkSync(realDir, dirLink)
    const t = tools(root)
    await t.write.execute('w1', { path: absLink, content: 'abs-new' })
    expect(lstatSync(absLink).isSymbolicLink()).toBe(true)
    expect(readlinkSync(absLink)).toBe(target)
    expect(readFileSync(target, 'utf8')).toBe('abs-new')
    await t.write.execute('w2', { path: join(dirLink, 'inside.txt'), content: 'dir-new' })
    expect(lstatSync(dirLink).isSymbolicLink()).toBe(true)
    expect(readlinkSync(dirLink)).toBe(realDir)
    expect(readFileSync(target, 'utf8')).toBe('dir-new')
    expect(readFileSync(join(dirLink, 'inside.txt'), 'utf8')).toBe('dir-new')
    const records = t.collector.finalize()
    expect(records).toHaveLength(1)
    expect(records[0]?.targetPath).toBe(realpathSync(target))
    expect(records[0]?.afterHash).toBe(hashContent('dir-new'))
  })

  it('F17：软链接指向未授权项目外文件时拒绝写入，目标保持不变', async () => {
    const root = temp()
    const outside = temp('nioma-outside-')
    const outsideFile = join(outside, 'secret.txt')
    writeFileSync(outsideFile, 'outside')
    const link = join(root, 'escape.txt')
    symlinkSync(outsideFile, link)
    const t = tools(root)
    await expect(t.write.execute('w1', { path: link, content: 'hacked' })).rejects.toThrow(/PATH_OUTSIDE_GRANT|GRANT/)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readFileSync(outsideFile, 'utf8')).toBe('outside')
    expect(tempFiles(root)).toEqual([])
  })

  it('F18：悬空软链接拒绝写入，不创建目标也不替换链接', async () => {
    const root = temp()
    const link = join(root, 'dangling.txt')
    symlinkSync(join(root, 'missing.txt'), link)
    const t = tools(root)
    await expect(t.write.execute('w1', { path: link, content: 'new' })).rejects.toThrow(
      /FILE_WRITE_TARGET_UNSAFE|软链接/,
    )
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(() => statSync(join(root, 'missing.txt'))).toThrow()
  })

  it('F19：循环软链接拒绝写入，链接保持原样', async () => {
    const root = temp()
    const a = join(root, 'a.txt')
    const b = join(root, 'b.txt')
    symlinkSync('b.txt', a)
    symlinkSync('a.txt', b)
    const t = tools(root)
    await expect(t.write.execute('w1', { path: a, content: 'new' })).rejects.toThrow(
      /FILE_WRITE_TARGET_UNSAFE|循环/,
    )
    expect(lstatSync(a).isSymbolicLink()).toBe(true)
    expect(lstatSync(b).isSymbolicLink()).toBe(true)
  })

  it('F20：真实路径与软链接并发写入使用同一协调键，后写者冲突且不静默覆盖', async () => {
    const root = temp()
    const target = join(root, 'target.txt')
    const link = join(root, 'alias.txt')
    writeFileSync(target, 'base\n')
    symlinkSync('target.txt', link)
    const coordinator = new FileWriteCoordinator()
    const a = tools(root, { coordination: createFileCoordination('run-a', coordinator) })
    const b = tools(root, { coordination: createFileCoordination('run-b', coordinator) })
    await a.read.execute('r1', { path: link })
    await b.read.execute('r2', { path: target })
    await a.write.execute('w1', { path: link, content: 'from-link\n' })
    await expect(b.write.execute('w2', { path: target, content: 'from-real\n' })).rejects.toThrow(
      /FILE_WRITE_CONFLICT/,
    )
    expect(readFileSync(target, 'utf8')).toBe('from-link\n')
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
  })

  it('F21：软链接在读取后切换目标，写入被拒绝且新目标不被覆盖', async () => {
    const root = temp()
    const target1 = join(root, 'target1.txt')
    const target2 = join(root, 'target2.txt')
    const link = join(root, 'alias.txt')
    writeFileSync(target1, 'one')
    writeFileSync(target2, 'two')
    symlinkSync('target1.txt', link)
    const coordinator = new FileWriteCoordinator()
    const t = tools(root, { coordination: createFileCoordination('run-a', coordinator) })
    await t.read.execute('r1', { path: link })
    unlinkSync(link)
    symlinkSync('target2.txt', link)
    await expect(t.write.execute('w1', { path: link, content: 'overwrite' })).rejects.toThrow(
      /FILE_WRITE_CONFLICT/,
    )
    expect(readFileSync(target2, 'utf8')).toBe('two')
    expect(readFileSync(target1, 'utf8')).toBe('one')
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
  })

  it('F22：软链接写入失败后文件与链接完整、无临时文件残留、锁释放', async () => {
    const root = temp()
    const target = join(root, 'target.txt')
    const link = join(root, 'alias.txt')
    writeFileSync(target, 'old')
    symlinkSync('target.txt', link)
    const coordinator = new FileWriteCoordinator()
    const failing = tools(root, {
      coordination: createFileCoordination('run-a', coordinator),
      guard: () => {
        throw new Error('guard rejected')
      },
    })
    await expect(failing.write.execute('w1', { path: link, content: 'new' })).rejects.toThrow(/guard/)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe('old')
    expect(tempFiles(root)).toEqual([])
    expect(coordinator.activeLockCount()).toBe(0)
  })

  it('F23：软链接修改后的变更记录指向真实目标，撤销保留链接并恢复内容', async () => {
    const root = temp()
    const target = join(root, 'target.txt')
    const link = join(root, 'alias.txt')
    writeFileSync(target, 'original\n')
    symlinkSync('target.txt', link)
    const collector = new ChangeCollector()
    const t = tools(root, { collector })
    await t.edit.execute('e1', { path: link, edits: [{ oldText: 'original', newText: 'changed' }] })
    const [change] = collector.finalize()
    expect(change?.path).toBe(link)
    expect(change?.targetPath).toBe(realpathSync(target))
    expect(change?.afterHash).toBe(hashContent('changed\n'))

    const sessions = temp('nioma-sess-')
    const backups = temp('nioma-backups-')
    const collector2 = new ChangeCollector(backups)
    const t2 = tools(root, { collector: collector2, coordination: createFileCoordination('run-rev') })
    await t2.edit.execute('e2', { path: link, edits: [{ oldText: 'changed', newText: 'changed-2' }] })
    const [recorded] = collector2.finalize()
    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'edit')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: recorded ? [recorded] : [],
    })
    const service = new RevertService(log)
    const result = service.revert('default', 't1', link, [grant(root)])
    expect(result.status).toBe('reverted')
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readlinkSync(link)).toBe('target.txt')
    expect(readFileSync(target, 'utf8')).toBe('changed\n')
  })

  it('F24：普通文件原子写入与权限保持回归', async () => {
    const root = temp()
    const file = join(root, 'plain.txt')
    writeFileSync(file, 'old')
    chmodSync(file, 0o640)
    const originalMode = statSync(file).mode & 0o777
    const t = tools(root)
    await t.write.execute('w1', { path: file, content: 'new' })
    expect(readFileSync(file, 'utf8')).toBe('new')
    expect(statSync(file).mode & 0o777).toBe(originalMode)
    expect(tempFiles(root)).toEqual([])
  })
})
