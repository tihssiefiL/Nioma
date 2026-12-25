import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import { createGrantedGrepTool } from './granted-tools'
import { PATH_OUTSIDE_GRANT, type WorkspaceGrant } from './workspace'

const roots: string[] = []

function makeProject(tag: string): string {
  const root = mkdtempSync(join(tmpdir(), `nioma-grep-${tag}-`))
  roots.push(root)
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, '中文 目录'), { recursive: true })
  writeFileSync(join(root, 'src', 'calc.js'), 'export function multiply(a, b) {\n  return a * b\n}\n')
  writeFileSync(join(root, '中文 目录', '说明 文件.md'), '这里有 multiply 的说明\n')
  writeFileSync(join(root, 'root.js'), '// multiply at root\n')
  return root
}

function grant(root: string, mode: 'read' | 'write' = 'read'): WorkspaceGrant {
  return { root, mode, source: 'project', grantedAt: Date.now() }
}

type Tool = ReturnType<typeof createGrantedGrepTool>

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content ?? []
  return content.map((item) => item.text ?? '').join('\n')
}

async function runGrep(tool: Tool, args: Record<string, unknown>, cwd: string): Promise<string> {
  const result = await tool.execute('call-1', args as never, undefined, undefined, { cwd } as never)
  return textOf(result)
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('granted grep — 相对路径按当前会话 cwd（项目根）解析', () => {
  it('默认路径（不传 path）在项目根目录搜索', async () => {
    const root = makeProject('default')
    const tool = createGrantedGrepTool([grant(root)], pi)
    const text = await runGrep(tool, { pattern: 'multiply' }, root)
    expect(text).toContain('calc.js')
    expect(text).toContain('root.js')
  })

  it('相对目录 src 正常搜索（不再报 PATH_OUTSIDE_GRANT）', async () => {
    const root = makeProject('srcdir')
    const tool = createGrantedGrepTool([grant(root)], pi)
    const text = await runGrep(tool, { pattern: 'multiply', path: 'src' }, root)
    expect(text).toContain('calc.js')
    expect(text).not.toContain('root.js')
  })

  it('相对文件路径 src/calc.js 正常搜索', async () => {
    const root = makeProject('file')
    const tool = createGrantedGrepTool([grant(root)], pi)
    const text = await runGrep(tool, { pattern: 'multiply', path: 'src/calc.js' }, root)
    expect(text).toContain('calc.js')
    expect(text).toContain('multiply')
  })

  it('包含中文和空格的相对目录正常搜索', async () => {
    const root = makeProject('cjk')
    const tool = createGrantedGrepTool([grant(root)], pi)
    const text = await runGrep(tool, { pattern: 'multiply', path: '中文 目录' }, root)
    expect(text).toContain('说明 文件.md')
  })

  it('带 ./ 前缀的合法项目内相对路径正常搜索', async () => {
    const root = makeProject('dotslash')
    const tool = createGrantedGrepTool([grant(root)], pi)
    const text = await runGrep(tool, { pattern: 'multiply', path: './src' }, root)
    expect(text).toContain('calc.js')
  })

  it('越界相对路径（../）被拒绝为 PATH_OUTSIDE_GRANT', async () => {
    const root = makeProject('escape')
    const tool = createGrantedGrepTool([grant(root)], pi)
    await expect(runGrep(tool, { pattern: 'x', path: '../' }, root)).rejects.toThrow(PATH_OUTSIDE_GRANT)
  })

  it('相对路径经过符号链接指向授权范围外时被拒绝', async () => {
    const root = makeProject('symlink')
    const outside = mkdtempSync(join(tmpdir(), 'nioma-grep-outside-'))
    roots.push(outside)
    writeFileSync(join(outside, 'secret.txt'), 'multiply outside\n')
    symlinkSync(outside, join(root, 'link'))

    const tool = createGrantedGrepTool([grant(root)], pi)
    await expect(runGrep(tool, { pattern: 'multiply', path: 'link' }, root)).rejects.toThrow(
      PATH_OUTSIDE_GRANT,
    )
  })

  it('绝对路径仍然执行既有授权检查（越界绝对路径被拒绝）', async () => {
    const root = makeProject('abs')
    const outside = mkdtempSync(join(tmpdir(), 'nioma-grep-abs-outside-'))
    roots.push(outside)
    const tool = createGrantedGrepTool([grant(root)], pi)
    await expect(runGrep(tool, { pattern: 'x', path: outside }, root)).rejects.toThrow(PATH_OUTSIDE_GRANT)
  })

  it('两个不同项目同时调用 grep：相对路径各按自己的 cwd 解析，互不混淆', async () => {
    const rootA = makeProject('proj-a')
    const rootB = makeProject('proj-b')
    writeFileSync(join(rootA, 'only-a.js'), '// 项目A专属标记\n')
    writeFileSync(join(rootB, 'only-b.js'), '// 项目B专属标记\n')
    const toolA = createGrantedGrepTool([grant(rootA)], pi)
    const toolB = createGrantedGrepTool([grant(rootB)], pi)

    const [textA, textB] = await Promise.all([
      runGrep(toolA, { pattern: '专属标记', path: '.' }, rootA),
      runGrep(toolB, { pattern: '专属标记', path: '.' }, rootB),
    ])
    expect(textA).toContain('only-a.js')
    expect(textA).not.toContain('only-b.js')
    expect(textB).toContain('only-b.js')
    expect(textB).not.toContain('only-a.js')
  })

  it('只读授权下 grep 相对路径可用（grep 本身不需要写授权）', async () => {
    const root = makeProject('readonly')
    const tool = createGrantedGrepTool([grant(root, 'read')], pi)
    const text = await runGrep(tool, { pattern: 'multiply', path: 'src' }, root)
    expect(text).toContain('calc.js')
  })

  it('ctx 缺失 cwd 时退到授权根（不使用进程 cwd）', async () => {
    const root = makeProject('fallback')
    const tool = createGrantedGrepTool([grant(root)], pi)
    const text = await runGrep(tool, { pattern: 'multiply', path: 'src' }, '')
    expect(text).toContain('calc.js')
  })
})
