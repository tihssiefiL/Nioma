/**
 * Round 22.2 第八阶段：Bash/文件工具工作区授权边界永久回归（W1–W12）。
 *
 * 覆盖三类目录边界：
 *  - 授权工作区（WorkspaceGrant）：可读写、可编辑、可跑测试与 git；
 *  - 任务私有临时目录（每次 Bash 执行独立 TMPDIR）：可用、互不相同、执行后清理；
 *  - 未授权目录（不在 grant、也不在运行时缓存/任务临时目录内）：读写都必须被拒绝。
 *
 * 依赖真实 seatbelt 的用例用 `sandboxProbe` 判定宿主环境是否允许创建子沙箱；
 * 宿主禁止嵌套 sandbox-exec（exit 71）时跳过并显式注明原因，不伪造通过。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import { createGrantedBashTool } from './granted-bash'
import { createGrantedReadTool } from './granted-tools'
import { ChangeCollector, createGrantedEditTool, createGrantedWriteTool } from './granted-write-tools'
import { SANDBOX_TASK_TEMP_PREFIX, setSandboxTempDirFactoryForTests } from './shell-sandbox'
import { isInsideBase, toReal, type WorkspaceGrant } from './workspace'

const nestedSandbox = (() => {
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/bin/echo', 'ok'], {
    encoding: 'utf8',
    timeout: 5000,
  })
  return probe.status === 0
})()

const seatbeltTest = it.skipIf(process.platform !== 'darwin' || !nestedSandbox)

const cleanup: string[] = []

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanup.push(dir)
  return dir
}

afterEach(() => {
  setSandboxTempDirFactoryForTests(null)
  while (cleanup.length > 0) {
    const dir = cleanup.pop()
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // 已删除
      }
    }
  }
})

function writeGrant(root: string): WorkspaceGrant[] {
  return [{ root, mode: 'write', source: 'project', grantedAt: Date.now() }]
}

function toolText(result: unknown): string {
  if (!result || typeof result !== 'object') return String(result ?? '')
  const record = result as { content?: Array<{ text?: string }> }
  return Array.isArray(record.content)
    ? record.content.map((item) => item.text ?? '').join('\n')
    : JSON.stringify(result)
}

async function runBash(
  grants: WorkspaceGrant[],
  command: string,
): Promise<{ text: string; rejected: boolean }> {
  const tool = createGrantedBashTool(grants, pi as never)
  try {
    const result = await tool.execute('stage8', { command }, undefined, undefined, undefined as never)
    const text = toolText(result)
    const isError = Boolean(result && typeof result === 'object' && (result as { isError?: unknown }).isError === true)
    return { text, rejected: isError || /PATH_GUARD|SANDBOX_WRITE_DENIED|BLOCKED_COMMAND|Permission denied|Operation not permitted/i.test(text) }
  } catch (error) {
    return { text: error instanceof Error ? error.message : String(error), rejected: true }
  }
}

describe('Round 22.2 第八阶段：W 系列工作区授权边界回归', () => {
  it('W1 工作区内文件读取成功', async () => {
    const root = tempDir('nioma-w1-')
    const file = join(root, 'inside.txt')
    writeFileSync(file, 'inside-content-w1\n', 'utf8')
    const readTool = createGrantedReadTool(writeGrant(root), pi as never)
    const result = await readTool.execute('w1', { path: file }, undefined, undefined, undefined as never)
    expect(toolText(result)).toContain('inside-content-w1')
  })

  it('W2 工作区内文件写入成功', async () => {
    const root = tempDir('nioma-w2-')
    const target = join(root, 'created.txt')
    const collector = new ChangeCollector(null, { sessionId: 'w2', runId: 'w2' })
    const writeTool = createGrantedWriteTool(writeGrant(root), collector, pi as never)
    await writeTool.execute('w2', { path: target, content: 'written-w2\n' }, undefined, undefined, undefined as never)
    expect(readFileSync(target, 'utf8')).toBe('written-w2\n')
  })

  it('W3 工作区内文件编辑成功', async () => {
    const root = tempDir('nioma-w3-')
    const target = join(root, 'edit.txt')
    writeFileSync(target, 'before-w3\n', 'utf8')
    const collector = new ChangeCollector(null, { sessionId: 'w3', runId: 'w3' })
    const editTool = createGrantedEditTool(writeGrant(root), collector, pi as never)
    await editTool.execute(
      'w3',
      { path: target, edits: [{ oldText: 'before-w3', newText: 'after-w3' }] },
      undefined,
      undefined,
      undefined as never,
    )
    expect(readFileSync(target, 'utf8')).toBe('after-w3\n')
  })

  it('W4 工作区外文件读取被拒绝', async () => {
    const root = tempDir('nioma-w4-')
    const outside = tempDir('nioma-w4-outside-')
    const secret = join(outside, 'secret.txt')
    writeFileSync(secret, 'outside-secret-w4', 'utf8')
    const readTool = createGrantedReadTool(writeGrant(root), pi as never)
    let rejected = false
    let text = ''
    try {
      const result = await readTool.execute('w4', { path: secret }, undefined, undefined, undefined as never)
      text = toolText(result)
      rejected = !text.includes('outside-secret-w4')
    } catch (error) {
      text = error instanceof Error ? error.message : String(error)
      rejected = true
    }
    expect(rejected).toBe(true)
    expect(text).toMatch(/PATH_OUTSIDE_GRANT|超出授权目录|拒绝/)
    expect(text).not.toContain('outside-secret-w4')
  })

  it('W5 工作区外文件写入被拒绝（文件工具）', async () => {
    const root = tempDir('nioma-w5-')
    const outside = tempDir('nioma-w5-outside-')
    const target = join(outside, 'forbidden.txt')
    const collector = new ChangeCollector(null, { sessionId: 'w5', runId: 'w5' })
    const writeTool = createGrantedWriteTool(writeGrant(root), collector, pi as never)
    let rejected = false
    try {
      const result = await writeTool.execute(
        'w5',
        { path: target, content: 'bad' },
        undefined,
        undefined,
        undefined as never,
      )
      rejected = Boolean(result && typeof result === 'object' && (result as { isError?: unknown }).isError === true)
    } catch (error) {
      rejected = /PATH_OUTSIDE_GRANT|超出授权目录/.test(error instanceof Error ? error.message : String(error))
    }
    expect(rejected).toBe(true)
    expect(existsSync(target)).toBe(false)
  })

  seatbeltTest('W6 Bash 授权工作区内操作成功', async () => {
    const root = tempDir('nioma-w6-')
    const result = await runBash(writeGrant(root), `printf 'w6-ok' > ${JSON.stringify(join(root, 'w6.txt'))} && cat ${JSON.stringify(join(root, 'w6.txt'))}`)
    expect(result.rejected).toBe(false)
    expect(result.text).toContain('w6-ok')
    expect(readFileSync(join(root, 'w6.txt'), 'utf8')).toBe('w6-ok')
  })

  seatbeltTest('W7 Bash 未授权目录写入被拒绝（含共享 tmp 下的未授权目录）', async () => {
    const root = tempDir('nioma-w7-')
    // 关键回归：outside 位于 tmpdir 之下（旧实现因为全局放开 /private/var/folders 而可写）。
    const outside = tempDir('nioma-w7-outside-')
    const target = join(outside, 'forbidden.txt')
    const result = await runBash(writeGrant(root), `printf 'bad' > ${JSON.stringify(target)}`)
    expect(result.rejected).toBe(true)
    expect(existsSync(target)).toBe(false)

    // 共享 /tmp 也不再可写。
    const sharedTarget = join('/tmp', `nioma-w7-${process.pid}-${Date.now()}.txt`)
    const shared = await runBash(writeGrant(root), `printf 'bad' > ${JSON.stringify(sharedTarget)}`)
    expect(shared.rejected).toBe(true)
    expect(existsSync(sharedTarget)).toBe(false)
  })

  seatbeltTest('W8 任务私有临时目录正常使用（经 TMPDIR，执行后清理）', async () => {
    const root = tempDir('nioma-w8-')
    const result = await runBash(
      writeGrant(root),
      `printf 'w8-ok' > "$TMPDIR/probe.txt" && cat "$TMPDIR/probe.txt" && printf '\\n__TMPDIR__=%s\\n' "$TMPDIR"`,
    )
    expect(result.text).toContain('w8-ok')
    const dir = /__TMPDIR__=(.+)/.exec(result.text)?.[1]?.trim() ?? ''
    expect(dir).not.toBe('')
    // 独占任务目录：不是系统临时根，命名带任务前缀，位于授权工作区之外。
    expect(toReal(dir)).not.toBe(toReal(tmpdir()))
    expect(basename(toReal(dir)).startsWith(SANDBOX_TASK_TEMP_PREFIX)).toBe(true)
    expect(isInsideBase(toReal(dir), root)).toBe(false)
    // 执行结束后清理。
    expect(existsSync(dir)).toBe(false)
  })

  seatbeltTest('W9 不同任务临时目录相互隔离', async () => {
    const root = tempDir('nioma-w9-')
    const first = await runBash(writeGrant(root), `printf '\\n__TMPDIR__=%s\\n' "$TMPDIR"`)
    const second = await runBash(writeGrant(root), `printf '\\n__TMPDIR__=%s\\n' "$TMPDIR"`)
    const dir1 = /__TMPDIR__=(.+)/.exec(first.text)?.[1]?.trim() ?? ''
    const dir2 = /__TMPDIR__=(.+)/.exec(second.text)?.[1]?.trim() ?? ''
    expect(dir1).not.toBe('')
    expect(dir2).not.toBe('')
    expect(dir1).not.toBe(dir2)

    // 第二个任务不能往第一个任务的临时目录里写（第一个目录此时已被清理，也无法重建）。
    const cross = await runBash(writeGrant(root), `mkdir -p ${JSON.stringify(dir1)} && printf 'x' > ${JSON.stringify(join(dir1, 'cross.txt'))}`)
    expect(cross.rejected).toBe(true)
    expect(existsSync(join(dir1, 'cross.txt'))).toBe(false)
  })

  seatbeltTest('W10 工作区内正常测试命令成功', async () => {
    const root = tempDir('nioma-w10-')
    mkdirSync(join(root, 'tests'))
    writeFileSync(join(root, 'tests', 'probe.sh'), "#!/bin/sh\nprintf 'w10-test-ok\\n'\n", 'utf8')
    const result = await runBash(writeGrant(root), 'sh tests/probe.sh')
    expect(result.rejected).toBe(false)
    expect(result.text).toContain('w10-test-ok')
  })

  seatbeltTest('W11 Git 状态查询成功', async () => {
    const root = tempDir('nioma-w11-')
    spawnSync('/usr/bin/git', ['init', '-q'], { cwd: root, encoding: 'utf8', timeout: 10_000 })
    const result = await runBash(writeGrant(root), 'git status --short && git rev-parse --is-inside-work-tree')
    expect(result.rejected).toBe(false)
    expect(result.text).toContain('true')
  })

  it('W12 沙箱初始化失败时安全拒绝（不降级为裸 shell）', async () => {
    const root = tempDir('nioma-w12-')
    const marker = join(root, 'must-not-exist.txt')
    setSandboxTempDirFactoryForTests(() => {
      throw new Error('注入的沙箱初始化失败')
    })
    try {
      const tool = createGrantedBashTool(writeGrant(root), pi as never)
      let errorText = ''
      let threw = false
      try {
        const result = await tool.execute(
          'w12',
          { command: `printf 'ran' > ${JSON.stringify(marker)}` },
          undefined,
          undefined,
          undefined as never,
        )
        errorText = toolText(result)
      } catch (error) {
        threw = true
        errorText = error instanceof Error ? error.message : String(error)
      }
      if (process.platform === 'darwin') {
        expect(threw).toBe(true)
        expect(errorText).toContain('SANDBOX_INIT_FAILED')
        expect(existsSync(marker)).toBe(false)
      }
    } finally {
      setSandboxTempDirFactoryForTests(null)
    }
  })
})
