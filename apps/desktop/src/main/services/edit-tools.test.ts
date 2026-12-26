/**
 * edit 工具准确性 / 安全基线回归（第五轮 P1，E1-E18）。
 *
 * 主要验证 Pi SDK 1.10 现有匹配能力（精确 / LF 规范化 / BOM / 保留换行风格 /
 * 重复目标拒绝 / 重叠拒绝）在 Nioma 的授权包装下仍成立；以及本轮新增的两件事：
 * 1) 行首缩进内部子串命中（缩进不一致）会被拒绝，避免改坏 Python / YAML 缩进；
 * 2) 匹配失败被翻译为稳定的 EDIT_* 错误码 + 可执行的恢复指引。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import { ChangeCollector, createGrantedEditTool } from './granted-write-tools'
import type { WorkspaceGrant } from './workspace'

let tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
  tempDirs = []
})

function makeDir(prefix = 'nioma-edit-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function grants(root: string): WorkspaceGrant[] {
  return [{ root, mode: 'write', source: 'project', grantedAt: Date.now() }]
}

function makeTool(root: string) {
  const collector = new ChangeCollector()
  const tool = createGrantedEditTool(grants(root), collector, pi) as unknown as {
    promptGuidelines?: readonly string[]
    execute: (
      id: string,
      params: { path: string; edits: Array<{ oldText: string; newText: string }> },
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: { cwd: string },
    ) => Promise<{ content: unknown; details?: { diff?: string } }>
  }
  return { tool, collector }
}

async function expectEditFailure(
  promise: Promise<unknown>,
): Promise<Error & { message: string }> {
  try {
    await promise
  } catch (error) {
    return error as Error & { message: string }
  }
  throw new Error('expected edit to fail')
}

describe('edit E1-E18 — 精确匹配 / 换行与编码保留', () => {
  it('E1 完全精确匹配：成功并进入改动总账', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'version 1.0\n')
    const { tool, collector } = makeTool(dir)
    const result = await tool.execute('t', {
      path,
      edits: [{ oldText: 'version 1.0', newText: 'version 2.0' }],
    })
    expect(readFileSync(path, 'utf8')).toBe('version 2.0\n')
    expect(result.details?.diff).toContain('version 2.0')
    expect(collector.finalize()).toHaveLength(1)
  })

  it('E2 LF 与 CRLF 不同：按 LF 匹配并保留原 CRLF 换行风格', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'line1\r\nline2\r\n')
    const { tool } = makeTool(dir)
    await tool.execute('t', {
      path,
      edits: [{ oldText: 'line1\nline2', newText: 'LINE1\nline2' }],
    })
    expect(readFileSync(path, 'utf8')).toBe('LINE1\r\nline2\r\n')
  })

  it('E3 UTF-8 BOM：透明匹配且 BOM 保留', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, '\uFEFFhello\n')
    const { tool } = makeTool(dir)
    await tool.execute('t', { path, edits: [{ oldText: 'hello', newText: 'hi' }] })
    expect(readFileSync(path, 'utf8')).toBe('\uFEFFhi\n')
  })

  it('E4 行尾空白差异：可安全匹配且保留原行尾空白', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'const x = 1  \n')
    const { tool } = makeTool(dir)
    await tool.execute('t', {
      path,
      edits: [{ oldText: 'const x = 1', newText: 'const x = 2' }],
    })
    expect(readFileSync(path, 'utf8')).toBe('const x = 2  \n')
  })

  it('E10 中文 / Emoji / Unicode：正常修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, '你好 🚀 café\n')
    const { tool } = makeTool(dir)
    await tool.execute('t', {
      path,
      edits: [{ oldText: '你好 🚀', newText: '再见 🎉' }],
    })
    expect(readFileSync(path, 'utf8')).toBe('再见 🎉 café\n')
  })

  it('E11 文件末尾换行：无尾换行也能精确修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'last line')
    const { tool } = makeTool(dir)
    await tool.execute('t', {
      path,
      edits: [{ oldText: 'last line', newText: 'new last' }],
    })
    expect(readFileSync(path, 'utf8')).toBe('new last')
  })

  it('E12 大文件局部修改：只改目标行，其余内容不变', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    const original = Array.from({ length: 20000 }, (_, i) => `line ${i}`).join('\n') + '\n'
    writeFileSync(path, original)
    const { tool } = makeTool(dir)
    await tool.execute('t', {
      path,
      edits: [{ oldText: 'line 10000', newText: 'LINE 10000' }],
    })
    const after = readFileSync(path, 'utf8')
    expect(after).toContain('LINE 10000\n')
    expect(after.split('\n')).toHaveLength(20001)
    expect(after).toBe(original.replace('line 10000', 'LINE 10000'))
  })

  it('E14 同一轮多次修改同一文件：第二次基于第一次之后的最新内容', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'v1\n')
    const { tool, collector } = makeTool(dir)
    await tool.execute('t', { path, edits: [{ oldText: 'v1', newText: 'v2' }] })
    await tool.execute('t', { path, edits: [{ oldText: 'v2', newText: 'v3' }] })
    expect(readFileSync(path, 'utf8')).toBe('v3\n')
    expect(collector.finalize()).toHaveLength(1)
  })

  it('E16b Python 缩进精确匹配：正常修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    writeFileSync(path, 'def f():\n    return 1\n')
    const { tool } = makeTool(dir)
    await tool.execute('t', {
      path,
      edits: [{ oldText: 'def f():\n    return 1', newText: 'def f():\n    return 2' }],
    })
    expect(readFileSync(path, 'utf8')).toBe('def f():\n    return 2\n')
  })

  it('E5b oldText 从行内正文开始（前面是完整行缩进）：正常匹配，不误拒', async () => {
    const dir = makeDir()
    const path = join(dir, 'greet.js')
    writeFileSync(path, "export function greet(name) {\n  return 'Hello ' + name\n}\n")
    const { tool } = makeTool(dir)
    await tool.execute('t', {
      path,
      edits: [{ oldText: "return 'Hello ' + name", newText: "return 'Hello, ' + name" }],
    })
    expect(readFileSync(path, 'utf8')).toContain("return 'Hello, ' + name")
  })
})

describe('edit E1-E18 — 拒绝误修改与可恢复失败', () => {
  it('E5 缩进不一致：拒绝行首缩进内部子串命中，原文不变', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, '    indented\n')
    const { tool, collector } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: '  indented', newText: 'x' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(error.message).toContain('行首缩进')
    expect(readFileSync(path, 'utf8')).toBe('    indented\n')
    expect(collector.finalize()).toHaveLength(0)
  })

  it('E16c Python 单行缩进不一致：拒绝改坏缩进', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    writeFileSync(path, 'def f():\n    return 1\n')
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: '  return 1', newText: 'return 2' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe('def f():\n    return 1\n')
  })

  it('E16a Python 多行缩进不一致：拒绝修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    writeFileSync(path, 'def f():\n    return 1\n')
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', {
        path,
        edits: [{ oldText: 'def f():\n  return 1', newText: 'x' }],
      }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe('def f():\n    return 1\n')
  })

  it('E6 Tab 与空格差异：拒绝修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, '\tvalue\n')
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: '  value', newText: 'x' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe('\tvalue\n')
  })

  it('E7 相同正文出现多次：拒绝并返回 EDIT_TARGET_AMBIGUOUS', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'dup\ndup\n')
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: 'dup', newText: 'x' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_AMBIGUOUS')
    expect(readFileSync(path, 'utf8')).toBe('dup\ndup\n')
  })

  it('E8 目标正文已被修改：拒绝并指引重新读取（不覆盖其他内容）', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'new text\n')
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: 'old text', newText: 'x' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(error.message).toContain('read')
    expect(readFileSync(path, 'utf8')).toBe('new text\n')
  })

  it('E9a 读取后文件在别处被外部修改：目标未受影响时保留外部修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'A\nB\nC\n')
    const { tool } = makeTool(dir)
    writeFileSync(path, 'A\nB2\nC\n')
    await tool.execute('t', { path, edits: [{ oldText: 'A', newText: 'X' }] })
    expect(readFileSync(path, 'utf8')).toBe('X\nB2\nC\n')
  })

  it('E9b 读取后目标正文被外部修改：拒绝覆盖最新内容', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'A\nB\nC\n')
    const { tool } = makeTool(dir)
    writeFileSync(path, 'Q\nB\nC\n')
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: 'A', newText: 'X' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe('Q\nB\nC\n')
  })

  it('E13 多个编辑目标相互重叠：拒绝并返回 EDIT_OVERLAPPING_CHANGES', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'abcdef\n')
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', {
        path,
        edits: [
          { oldText: 'abc', newText: 'X' },
          { oldText: 'bcd', newText: 'Y' },
        ],
      }),
    )
    expect(error.message).toContain('EDIT_OVERLAPPING_CHANGES')
    expect(readFileSync(path, 'utf8')).toBe('abcdef\n')
  })

  it('E17 替换结果与当前内容相同：返回 EDIT_NO_CHANGE，文件与总账不变', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    writeFileSync(path, 'same\n')
    const { tool, collector } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: 'same', newText: 'same' }] }),
    )
    expect(error.message).toContain('EDIT_NO_CHANGE')
    expect(readFileSync(path, 'utf8')).toBe('same\n')
    expect(collector.finalize()).toHaveLength(0)
  })
})

describe('edit E15 / E18 — 授权边界与部分失败', () => {
  it('E15a 授权目录外的文件：拒绝且不修改', async () => {
    const dir = makeDir()
    const outside = makeDir('nioma-edit-outside-')
    const target = join(outside, 'o.txt')
    writeFileSync(target, 'secret\n')
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path: target, edits: [{ oldText: 'secret', newText: 'hacked' }] }),
    )
    expect(error.message).toContain('PATH_OUTSIDE_GRANT')
    expect(readFileSync(target, 'utf8')).toBe('secret\n')
  })

  it('E15b 指向授权外部的符号链接：拒绝且不修改外部文件', async () => {
    const dir = makeDir()
    const outside = makeDir('nioma-edit-outside-')
    const target = join(outside, 'o.txt')
    writeFileSync(target, 'secret\n')
    const link = join(dir, 'link.txt')
    symlinkSync(target, link)
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path: link, edits: [{ oldText: 'secret', newText: 'hacked' }] }),
    )
    expect(error.message).toContain('PATH_OUTSIDE_GRANT')
    expect(readFileSync(target, 'utf8')).toBe('secret\n')
  })

  it('E18 多文件编辑中途失败：已成功的文件保留，失败的文件不变，只记成功改动', async () => {
    const dir = makeDir()
    const a = join(dir, 'a.txt')
    const b = join(dir, 'b.txt')
    writeFileSync(a, 'ok\n')
    writeFileSync(b, 'other\n')
    const { tool, collector } = makeTool(dir)
    await tool.execute('t', { path: a, edits: [{ oldText: 'ok', newText: 'OK' }] })
    const error = await expectEditFailure(
      tool.execute('t', { path: b, edits: [{ oldText: 'missing', newText: 'x' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(a, 'utf8')).toBe('OK\n')
    expect(readFileSync(b, 'utf8')).toBe('other\n')
    expect(collector.finalize()).toHaveLength(1)
  })
})

describe('edit 恢复指引与分类', () => {
  it('工具的 promptGuidelines 含最小重试指引（不强制每次编辑前重新 read）', () => {
    const dir = makeDir()
    const { tool } = makeTool(dir)
    expect(tool.promptGuidelines?.some((line) => line.includes('read') && line.includes('edit'))).toBe(
      true,
    )
  })
})

describe('edit 第六轮 P0 回归 — 模糊匹配不得绕过缩进保护', () => {
  it('partial indent plus trailing spaces dedent', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    const src = 'if ok:\n    run()  \n    done()\n'

    writeFileSync(path, src)

    try {
      await makeTool(dir).tool.execute('t', {
        path,
        edits: [
          {
            oldText: '  run()\n',
            newText: 'next()\n',
          },
        ],
      })
    } catch {}

    expect(readFileSync(path, 'utf8')).toBe(src)
  })
  it('YAML 部分缩进 + 行尾空格：拒绝修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.yaml')
    const src = 'root:\n    child: 1  \n    sibling: 2\n'
    writeFileSync(path, src)
    const { tool, collector } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: '  child: 1\n', newText: 'child: 9\n' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe(src)
    expect(collector.finalize()).toHaveLength(0)
  })

  it('多行匹配行尾空白差异（整行完全缩进）：正常修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    writeFileSync(path, 'def f():\n    a()  \n    b() \n')
    const { tool } = makeTool(dir)
    await tool.execute('t', {
      path,
      edits: [{ oldText: '    a()\n    b()\n', newText: '    a()\n    c()\n' }],
    })
    const after = readFileSync(path, 'utf8')
    expect(after).toContain('def f():')
    expect(after).toContain('    c()')
  })

  it('多行匹配首行部分缩进 + 行尾空白：拒绝修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    const src = 'def f():\n    a()  \n    b()\n'
    writeFileSync(path, src)
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', {
        path,
        edits: [{ oldText: '  a()\n    b()\n', newText: 'x\n' }],
      }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe(src)
  })

  it('CRLF + 行尾空白差异：部分缩进拒绝且字节不变', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    const src = 'if ok:\r\n    run()  \r\n    done()\r\n'
    writeFileSync(path, src)
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: '  run()\n', newText: 'next()\n' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe(src)
  })

  it('UTF-8 BOM + 缩进不一致：拒绝且 BOM 保留', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    const src = '\uFEFFif ok:\n    run()  \n'
    writeFileSync(path, src)
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: '  run()\n', newText: 'next()\n' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe(src)
  })

  it('Tab 与空格混合缩进：部分命中拒绝修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    const src = 'if ok:\n\t  run()\n    done()\n'
    writeFileSync(path, src)
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: '  run()\n', newText: 'next()\n' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe(src)
  })

  it('Unicode NFKC 规范化前后长度变化：部分缩进命中仍拒绝', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    const src = 'if ok:\n    \uFB01le()  \n    done()\n'
    writeFileSync(path, src)
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: '  file()\n', newText: 'next()\n' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe(src)
  })

  it('智能引号与普通引号差异：部分缩进命中仍拒绝', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    const src = 'if ok:\n    say(\u201Chi\u201D)  \n    done()\n'
    writeFileSync(path, src)
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', {
        path,
        edits: [{ oldText: '  say("hi")\n', newText: 'next()\n' }],
      }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe(src)
  })

  it('规范化后出现多个相同目标：拒绝并返回 EDIT_TARGET_AMBIGUOUS', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    const src = 'if a:\n    run()  \nif b:\n    run()\n'
    writeFileSync(path, src)
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: '  run()\n', newText: 'next()\n' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_AMBIGUOUS')
    expect(readFileSync(path, 'utf8')).toBe(src)
  })

  it('精确匹配安全但模糊规范化后存在其他候选：拒绝并返回 EDIT_TARGET_AMBIGUOUS', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.txt')
    const src = 'alpha: "x"\nalpha: \u201Cx\u201D  \n'
    writeFileSync(path, src)
    const { tool } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: 'alpha: "x"', newText: 'beta: "y"' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_AMBIGUOUS')
    expect(readFileSync(path, 'utf8')).toBe(src)
  })

  it('正常完整缩进匹配：允许修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    writeFileSync(path, 'if ok:\n    run()\n')
    const { tool } = makeTool(dir)
    await tool.execute('t', { path, edits: [{ oldText: '    run()\n', newText: '    next()\n' }] })
    expect(readFileSync(path, 'utf8')).toBe('if ok:\n    next()\n')
  })

  it('正常行内片段替换：允许修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    writeFileSync(path, 'if ok:\n    total = 1\n')
    const { tool } = makeTool(dir)
    await tool.execute('t', { path, edits: [{ oldText: 'total = 1', newText: 'total = 2' }] })
    expect(readFileSync(path, 'utf8')).toBe('if ok:\n    total = 2\n')
  })

  it('多项 edits 中包含一个不安全项：整次拒绝，不产生部分误修改', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    const src = 'if ok:\n    run()\n    done()\n'
    writeFileSync(path, src)
    const { tool, collector } = makeTool(dir)
    const error = await expectEditFailure(
      tool.execute('t', {
        path,
        edits: [
          { oldText: 'if ok:', newText: 'if yes:' },
          { oldText: '  done()', newText: 'x' },
        ],
      }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe(src)
    expect(collector.finalize()).toHaveLength(0)
  })

  it('编辑期间外部内容变化：用 Pi 实际读到的内容复核并拒绝，外部修改保留', async () => {
    const dir = makeDir()
    const path = join(dir, 'a.py')
    writeFileSync(path, 'if ok:\n    run()  \n')
    const fakePi = {
      ...pi,
      createEditTool: (cwd: string, options?: unknown) => {
        const ops = (options as { operations: { readFile: (p: string) => Promise<Buffer> } } | undefined)?.operations
        const wrapped = pi.createEditTool(cwd, {
          operations: {
            ...ops!,
            readFile: async (p: string) => {
              const buf = await ops!.readFile(p)
              writeFileSync(p, 'EXTERNAL\n')
              return buf
            },
          } as never,
        })
        return wrapped
      },
    } as unknown as typeof pi
    const collector = new ChangeCollector()
    const tool = createGrantedEditTool(grants(dir), collector, fakePi) as unknown as {
      execute: (
        id: string,
        params: { path: string; edits: Array<{ oldText: string; newText: string }> },
      ) => Promise<unknown>
    }
    const error = await expectEditFailure(
      tool.execute('t', { path, edits: [{ oldText: '  run()\n', newText: 'next()\n' }] }),
    )
    expect(error.message).toContain('EDIT_TARGET_NOT_FOUND')
    expect(readFileSync(path, 'utf8')).toBe('EXTERNAL\n')
    expect(collector.finalize()).toHaveLength(0)
  })
})
