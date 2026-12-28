/**
 * 第十七轮 P1：编辑工具可靠性专项（T1–T20，真实临时文件）。
 *
 * 覆盖 read / write / edit 协作、路径解析、编码/换行保留、冲突保护、
 * 部分编辑、只读/外部授权、用户停止与写入竞争。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import {
  FileWriteCoordinator,
  coordinationKey,
  createFileCoordination,
} from './file-coordination'
import { createGrantedReadTool } from './granted-tools'
import {
  ChangeCollector,
  createGrantedEditTool,
  createGrantedWriteTool,
} from './granted-write-tools'
import { createToolGuard } from './tool-governance'
import type { WorkspaceGrant } from './workspace'

const dirs: string[] = []
function temp(prefix = 'nioma-r17-edit-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function grant(root: string, mode: 'read' | 'write' = 'write'): WorkspaceGrant {
  return { root, mode, source: 'project', grantedAt: 0 }
}

type Result = { content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean }
type Callable = {
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: { cwd: string },
  ) => Promise<Result>
}

function textOf(result: Result): string {
  return (result.content ?? []).map((part) => (part.type === 'text' ? part.text ?? '' : '')).join('')
}

function tools(root: string, options: { mode?: 'read' | 'write'; coordinationRun?: string; coordinator?: FileWriteCoordinator; guarded?: boolean } = {}) {
  const mode = options.mode ?? 'write'
  const grants = [grant(root, mode)]
  const coordinator = options.coordinator ?? new FileWriteCoordinator()
  const coordination = createFileCoordination(options.coordinationRun ?? 'run-1', coordinator)
  const collector = new ChangeCollector()
  const readRaw = createGrantedReadTool([grant(root, 'read')], pi, coordination.tracker) as unknown as Callable
  const writeRaw = createGrantedWriteTool(grants, collector, pi, undefined, coordination) as unknown as Callable
  const editRaw = createGrantedEditTool(grants, collector, pi, undefined, coordination) as unknown as Callable
  const guard = createToolGuard()
  const wrap = (tool: Callable): Callable =>
    options.guarded === false ? tool : (guard(tool as never) as unknown as Callable)
  return {
    read: wrap(readRaw),
    write: wrap(writeRaw),
    edit: wrap(editRaw),
    readRaw,
    writeRaw,
    editRaw,
    collector,
    coordination,
    coordinator,
  }
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected failure')
}

describe('T1–T20 文件工具可靠性（真实临时文件）', () => {
  it('T1 文件不存在：read/edit 失败且不创建文件，write 可新建', async () => {
    const root = temp()
    const t = tools(root)
    const missing = join(root, 'missing.txt')
    const readError = await failure(t.read.execute('r', { path: missing }, undefined, undefined, { cwd: root }))
    expect(readError).toMatch(/不存在|not found|ENOENT/i)
    const editError = await failure(
      t.edit.execute('e', { path: missing, edits: [{ oldText: 'a', newText: 'b' }] }, undefined, undefined, { cwd: root }),
    )
    expect(editError).toMatch(/不存在|not found|ENOENT|EDIT_TARGET_NOT_FOUND/i)
    expect(existsSync(missing)).toBe(false)
    const written = await t.write.execute('w', { path: missing, content: 'new\n' }, undefined, undefined, { cwd: root })
    expect(written.isError).toBeFalsy()
    expect(readFileSync(missing, 'utf8')).toBe('new\n')
  })

  it('T2 相对路径与绝对路径：基于任务 cwd 解析，结果一致', async () => {
    const root = temp()
    const t = tools(root)
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src', 'a.txt'), 'hello\n')
    const rel = textOf(await t.read.execute('r1', { path: 'src/a.txt' }, undefined, undefined, { cwd: root }))
    const abs = textOf(await t.read.execute('r2', { path: join(root, 'src/a.txt') }, undefined, undefined, { cwd: root }))
    expect(rel).toContain('hello')
    expect(abs).toContain('hello')
    await t.edit.execute('e', { path: 'src/a.txt', edits: [{ oldText: 'hello', newText: 'hi' }] }, undefined, undefined, { cwd: root })
    expect(readFileSync(join(root, 'src/a.txt'), 'utf8')).toBe('hi\n')
  })

  it('T3 中文文件名：read/edit/write 正常', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, '中文文件.txt')
    writeFileSync(file, '第一行\n')
    await t.edit.execute('e', { path: '中文文件.txt', edits: [{ oldText: '第一行', newText: '修改后' }] }, undefined, undefined, { cwd: root })
    expect(readFileSync(file, 'utf8')).toBe('修改后\n')
    expect(textOf(await t.read.execute('r', { path: '中文文件.txt' }, undefined, undefined, { cwd: root }))).toContain('修改后')
  })

  it('T4 文件名包含空格：正常读写编辑', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, 'my file name.txt')
    writeFileSync(file, 'old\n')
    await t.edit.execute('e', { path: 'my file name.txt', edits: [{ oldText: 'old', newText: 'new' }] }, undefined, undefined, { cwd: root })
    expect(readFileSync(file, 'utf8')).toBe('new\n')
  })

  it('T5 UTF-8 BOM：透明匹配并保留 BOM', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, 'bom.txt')
    writeFileSync(file, '\uFEFFhello\n')
    await t.edit.execute('e', { path: file, edits: [{ oldText: 'hello', newText: 'hi' }] }, undefined, undefined, { cwd: root })
    expect(readFileSync(file, 'utf8')).toBe('\uFEFFhi\n')
  })

  it('T6 CRLF 与 LF：按 LF 匹配并保留原 CRLF 换行语义', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, 'crlf.txt')
    writeFileSync(file, 'a\r\nb\r\n')
    await t.edit.execute('e', { path: file, edits: [{ oldText: 'a\nb', newText: 'A\nB' }] }, undefined, undefined, { cwd: root })
    expect(readFileSync(file, 'utf8')).toBe('A\r\nB\r\n')
    const lf = join(root, 'lf.txt')
    writeFileSync(lf, 'a\nb\n')
    await t.edit.execute('e2', { path: lf, edits: [{ oldText: 'a\nb', newText: 'A\nB' }] }, undefined, undefined, { cwd: root })
    expect(readFileSync(lf, 'utf8')).toBe('A\nB\n')
  })

  it('T7 空文件：read 返回空、空 oldText 编辑被拒、write 可写内容', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, 'empty.txt')
    writeFileSync(file, '')
    const read = await t.read.execute('r', { path: file }, undefined, undefined, { cwd: root })
    expect(textOf(read)).not.toContain('Error')
    const error = await failure(
      t.edit.execute('e', { path: file, edits: [{ oldText: '', newText: 'x' }] }, undefined, undefined, { cwd: root }),
    )
    expect(error).toMatch(/INVALID_ARGUMENT|oldText|参数/i)
    expect(readFileSync(file, 'utf8')).toBe('')
    await t.write.execute('w', { path: file, content: 'filled\n' }, undefined, undefined, { cwd: root })
    expect(readFileSync(file, 'utf8')).toBe('filled\n')
  })

  it('T8 多个相同文本片段：重复目标被拒，补充上下文后精确修改一处', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, 'dup.txt')
    writeFileSync(file, 'same\nother\nsame\n')
    const ambiguous = await failure(
      t.edit.execute('e1', { path: file, edits: [{ oldText: 'same', newText: 'changed' }] }, undefined, undefined, { cwd: root }),
    )
    expect(ambiguous).toContain('EDIT_TARGET_AMBIGUOUS')
    expect(ambiguous).toContain('read')
    expect(readFileSync(file, 'utf8')).toBe('same\nother\nsame\n')
    await t.edit.execute(
      'e2',
      { path: file, edits: [{ oldText: 'other\nsame', newText: 'other\nchanged' }] },
      undefined,
      undefined,
      { cwd: root },
    )
    expect(readFileSync(file, 'utf8')).toBe('same\nother\nchanged\n')
  })

  it('T9 原文件在读取后发生变化：旧内容覆盖被拒，基于最新内容编辑可恢复', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, 'stale.txt')
    writeFileSync(file, 'v1\n')
    await t.read.execute('r', { path: file }, undefined, undefined, { cwd: root })
    // 外部修改
    writeFileSync(file, 'v1\nuser-edit\n')
    const conflict = await failure(
      t.write.execute('w', { path: file, content: 'v1\nagent-overwrite\n' }, undefined, undefined, { cwd: root }),
    )
    expect(conflict).toContain('FILE_WRITE_CONFLICT')
    expect(conflict).toContain('重新读取')
    expect(readFileSync(file, 'utf8')).toBe('v1\nuser-edit\n')

    const staleEdit = await failure(
      t.edit.execute('e1', { path: file, edits: [{ oldText: 'old-line', newText: 'x' }] }, undefined, undefined, { cwd: root }),
    )
    expect(staleEdit).toMatch(/EDIT_TARGET_NOT_FOUND/)
    await t.read.execute('r2', { path: file }, undefined, undefined, { cwd: root })
    await t.edit.execute(
      'e2',
      { path: file, edits: [{ oldText: 'v1\nuser-edit\n', newText: 'v1\nuser-edit\nagent-line\n' }] },
      undefined,
      undefined,
      { cwd: root },
    )
    expect(readFileSync(file, 'utf8')).toBe('v1\nuser-edit\nagent-line\n')
  })

  it('T10 编辑目标已被其他 Agent 修改：不静默覆盖，提示重新读取', async () => {
    const root = temp()
    const file = join(root, 'shared.txt')
    writeFileSync(file, 'alpha\nbeta\n')
    const coordinator = new FileWriteCoordinator()
    const a = tools(root, { coordinationRun: 'run-a', coordinator })
    const b = tools(root, { coordinationRun: 'run-b', coordinator })
    await a.read.execute('ra', { path: file }, undefined, undefined, { cwd: root })
    await b.read.execute('rb', { path: file }, undefined, undefined, { cwd: root })
    await a.edit.execute('ea', { path: file, edits: [{ oldText: 'alpha', newText: 'A' }] }, undefined, undefined, { cwd: root })
    const conflict = await failure(
      b.edit.execute('eb', { path: file, edits: [{ oldText: 'alpha', newText: 'B' }] }, undefined, undefined, { cwd: root }),
    )
    expect(conflict).toMatch(/EDIT_TARGET_NOT_FOUND/)
    expect(readFileSync(file, 'utf8')).toBe('A\nbeta\n')
    // B 的整文件覆盖（基于旧版本）同样被拒
    const writeConflict = await failure(
      b.write.execute('wb', { path: file, content: 'B\nbeta\n' }, undefined, undefined, { cwd: root }),
    )
    expect(writeConflict).toContain('FILE_WRITE_CONFLICT')
    expect(readFileSync(file, 'utf8')).toBe('A\nbeta\n')
  })

  it('T11 一次任务修改多个文件：各自成功并进入改动总账', async () => {
    const root = temp()
    const t = tools(root)
    const f1 = join(root, 'a.txt')
    const f2 = join(root, 'b.txt')
    writeFileSync(f1, 'a1\n')
    writeFileSync(f2, 'b1\n')
    await t.edit.execute('e1', { path: f1, edits: [{ oldText: 'a1', newText: 'a2' }] }, undefined, undefined, { cwd: root })
    await t.edit.execute('e2', { path: f2, edits: [{ oldText: 'b1', newText: 'b2' }] }, undefined, undefined, { cwd: root })
    expect(readFileSync(f1, 'utf8')).toBe('a2\n')
    expect(readFileSync(f2, 'utf8')).toBe('b2\n')
    expect(new Set(t.collector.finalize().map((c) => c.path))).toEqual(new Set([f1, f2]))
  })

  it('T12 文件部分编辑成功：同一调用中一条编辑失败时文件保持不变', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, 'partial.txt')
    writeFileSync(file, 'one\ntwo\n')
    const error = await failure(
      t.edit.execute(
        'e',
        {
          path: file,
          edits: [
            { oldText: 'one', newText: 'ONE' },
            { oldText: 'missing', newText: 'X' },
          ],
        },
        undefined,
        undefined,
        { cwd: root },
      ),
    )
    expect(error).toMatch(/EDIT_TARGET_NOT_FOUND/)
    expect(readFileSync(file, 'utf8')).toBe('one\ntwo\n')
    expect(t.collector.finalize()).toHaveLength(0)
  })

  it('T13 编辑失败后重新读取恢复：失败不污染文件，重试成功', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, 'recover.txt')
    writeFileSync(file, 'actual content\n')
    const first = await failure(
      t.edit.execute('e1', { path: file, edits: [{ oldText: 'assumed content', newText: 'fixed' }] }, undefined, undefined, { cwd: root }),
    )
    expect(first).toContain('EDIT_TARGET_NOT_FOUND')
    expect(first).toContain('[恢复建议]')
    expect(first).toContain('需刷新=是')
    const latest = textOf(await t.read.execute('r', { path: file }, undefined, undefined, { cwd: root }))
    expect(latest).toContain('actual content')
    await t.edit.execute(
      'e2',
      { path: file, edits: [{ oldText: 'actual content', newText: 'fixed content' }] },
      undefined,
      undefined,
      { cwd: root },
    )
    expect(readFileSync(file, 'utf8')).toBe('fixed content\n')
  })

  it('T14 原文已被修改为目标内容：明确失败且不破坏文件，提示可能已生效', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, 'already.txt')
    writeFileSync(file, 'v2\n')
    const error = await failure(
      t.edit.execute('e', { path: file, edits: [{ oldText: 'v1', newText: 'v2' }] }, undefined, undefined, { cwd: root }),
    )
    expect(error).toContain('EDIT_TARGET_NOT_FOUND')
    expect(error).toMatch(/目标内容.*已经生效/)
    expect(readFileSync(file, 'utf8')).toBe('v2\n')
  })

  it('T15 新建文件后继续编辑：write 后 edit 正常', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, 'created.txt')
    await t.write.execute('w', { path: file, content: 'draft\n' }, undefined, undefined, { cwd: root })
    await t.edit.execute('e', { path: file, edits: [{ oldText: 'draft', newText: 'final' }] }, undefined, undefined, { cwd: root })
    expect(readFileSync(file, 'utf8')).toBe('final\n')
  })

  it('T16 删除内容（newText 为空字符串）：目标行被移除', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, 'delete.txt')
    writeFileSync(file, 'keep\ndelete me\nstay\n')
    await t.edit.execute(
      'e',
      { path: file, edits: [{ oldText: 'delete me\n', newText: '' }] },
      undefined,
      undefined,
      { cwd: root },
    )
    expect(readFileSync(file, 'utf8')).toBe('keep\nstay\n')
  })

  it('T17 大文件分段读取：offset/limit 读取指定区段', async () => {
    const root = temp()
    const t = tools(root)
    const file = join(root, 'large.txt')
    const lines = Array.from({ length: 500 }, (_, i) => `line-${i + 1}`)
    writeFileSync(file, `${lines.join('\n')}\n`)
    const chunk = textOf(
      await t.read.execute('r', { path: file, offset: 250, limit: 5 }, undefined, undefined, { cwd: root }),
    )
    expect(chunk).toContain('line-250')
    expect(chunk).toContain('line-254')
    expect(chunk).not.toContain('line-1 ')
    expect(chunk).not.toContain('line-499')
  })

  it('T18 只读项目：写/编辑被拒且文件保持只读内容', async () => {
    const root = temp()
    const t = tools(root, { mode: 'read' })
    const file = join(root, 'readonly.txt')
    writeFileSync(file, 'original\n')
    const writeError = await failure(
      t.write.execute('w', { path: file, content: 'hacked\n' }, undefined, undefined, { cwd: root }),
    )
    expect(writeError).toMatch(/GRANT_READ_ONLY|READ_ONLY|PATH_OUTSIDE_GRANT|授权|只读/i)
    const editError = await failure(
      t.edit.execute('e', { path: file, edits: [{ oldText: 'original', newText: 'hacked' }] }, undefined, undefined, { cwd: root }),
    )
    expect(editError).toMatch(/GRANT_READ_ONLY|READ_ONLY|PATH_OUTSIDE_GRANT|授权|只读/i)
    expect(readFileSync(file, 'utf8')).toBe('original\n')
  })

  it('T19 外部授权目录：授权根内可读写，根外路径被拒', async () => {
    const root = temp('nioma-r17-ext-')
    const outside = temp('nioma-r17-out-')
    const t = tools(root)
    const inside = join(root, 'allowed.txt')
    await t.write.execute('w', { path: inside, content: 'ok\n' }, undefined, undefined, { cwd: root })
    expect(readFileSync(inside, 'utf8')).toBe('ok\n')
    const outsideFile = join(outside, 'secret.txt')
    writeFileSync(outsideFile, 'secret\n')
    const readError = await failure(
      t.read.execute('r', { path: outsideFile }, undefined, undefined, { cwd: root }),
    )
    expect(readError).toMatch(/PATH_OUTSIDE_GRANT|授权|越界/i)
    const writeError = await failure(
      t.write.execute('w', { path: outsideFile, content: 'x' }, undefined, undefined, { cwd: root }),
    )
    expect(writeError).toMatch(/PATH_OUTSIDE_GRANT|授权|越界/i)
    expect(readFileSync(outsideFile, 'utf8')).toBe('secret\n')
  })

  it('T20 用户停止与文件写入竞争：排队期间取消不写入，未中止请求保持完整文件', async () => {
    const root = temp()
    const file = join(root, 'race.txt')
    writeFileSync(file, 'base\n')
    const t = tools(root)
    const lockKey = coordinationKey(file)
    let release!: () => void
    const held = t.coordinator.withFileLock([lockKey], undefined, () => new Promise<void>((resolve) => {
      release = resolve
    }))
    await Promise.resolve()
    const controller = new AbortController()
    const pending = t.write.execute('w', { path: file, content: 'new\n' }, controller.signal, undefined, { cwd: root })
    setTimeout(() => controller.abort(), 10)
    const aborted = await failure(pending)
    expect(aborted).toMatch(/abort|cancel|取消/i)
    expect(readFileSync(file, 'utf8')).toBe('base\n')
    release()
    await held
    // 停止后不再残留锁，后续正常写入成功且内容完整。
    await t.write.execute('w2', { path: file, content: 'final\n' }, undefined, undefined, { cwd: root })
    expect(readFileSync(file, 'utf8')).toBe('final\n')
    expect(t.coordination.coordinator.activeLockCount()).toBe(0)
  })
})
