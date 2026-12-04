import { describe, expect, it } from 'vitest'
import { inferMemories } from './memory-infer'

describe('inferMemories', () => {
  it('captures explicit 记住 statements without the prefix', () => {
    expect(inferMemories('记住：这个项目用 pnpm 管理依赖', [])).toEqual([
      '这个项目用 pnpm 管理依赖',
    ])
    expect(inferMemories('记住 发布前必须跑全量门禁', [])).toEqual(['发布前必须跑全量门禁'])
  })

  it('captures future/always rules as the full sentence', () => {
    expect(inferMemories('以后都用 bun 跑测试', [])).toEqual(['以后都用 bun 跑测试'])
    expect(inferMemories('始终使用中文回复', [])).toEqual(['始终使用中文回复'])
  })

  it('captures tool preferences and 我的X是Y facts', () => {
    expect(inferMemories('我用 macOS 开发', [])).toEqual(['我用 macOS 开发'])
    expect(inferMemories('我的内部版本号偏好是 3.2.1', [])).toEqual([
      '我的内部版本号偏好是 3.2.1',
    ])
  })

  it('captures English remember / use / prefer / my-X-is statements', () => {
    expect(inferMemories('remember: always run typecheck before commit', [])).toEqual([
      'always run typecheck before commit',
    ])
    expect(inferMemories('I use OrbStack for docker', [])).toEqual(['I use OrbStack for docker'])
    expect(inferMemories('my editor is neovim', [])).toEqual(['my editor is neovim'])
  })

  it('never infers from questions', () => {
    expect(inferMemories('你是谁？我的内部版本号偏好是多少？', [])).toEqual([])
    expect(inferMemories('我用什么跑测试？', [])).toEqual([])
    expect(inferMemories('以后都用 bun 吗', [])).toEqual([])
  })

  it('rejects task chatter like 我的意思是/我的需求是', () => {
    expect(inferMemories('我的意思是这个方案不行', [])).toEqual([])
    expect(inferMemories('我的需求是加一个按钮', [])).toEqual([])
  })

  it('ignores ordinary task text', () => {
    expect(inferMemories('帮我写一个排序函数', [])).toEqual([])
    expect(inferMemories('读取 README.md 然后总结', [])).toEqual([])
    expect(inferMemories('', [])).toEqual([])
  })

  it('deduplicates against existing memory (normalized) and within a message', () => {
    const existing = ['这个项目用 pnpm 管理依赖。']
    expect(inferMemories('记住：这个项目用 pnpm 管理依赖', existing)).toEqual([])
    expect(inferMemories('记住：A 规则\n记住：A 规则', [])).toEqual(['A 规则'])
  })

  it('caps at two candidates per message', () => {
    const input = '记住：甲规则要遵守\n记住：乙规则要遵守\n记住：丙规则要遵守'
    expect(inferMemories(input, [])).toEqual(['甲规则要遵守', '乙规则要遵守'])
  })

  it('skips overlong and too-short candidates', () => {
    expect(inferMemories(`记住：${'长'.repeat(121)}`, [])).toEqual([])
    expect(inferMemories('我用它', [])).toEqual([])
  })

  it('scans multi-line messages line by line', () => {
    const input = '帮我改个 bug。\n记住：这个项目用 pnpm 管理依赖\n顺便看下日志。'
    expect(inferMemories(input, [])).toEqual(['这个项目用 pnpm 管理依赖'])
  })
})