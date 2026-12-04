import { describe, expect, it } from 'vitest'
import { buildContextBlock, buildPrompt } from './prompt-context'

describe('buildContextBlock', () => {
  it('always includes the Nioma identity', () => {
    const block = buildContextBlock(undefined)
    expect(block).toContain('你是 Nioma')
    expect(block).toContain('不要自称 pi')
  })

  it('injects project instructions, memory and skill catalog', () => {
    const block = buildContextBlock({
      projectInstructions: '内部版本号 3.2.1，不要外传',
      memory: [
        {
          id: 'm1',
          text: '称呼牛马',
          source: 'user',
          confidence: 1,
          createdAt: 1,
          updatedAt: 1,
          version: 1,
        },
      ],
      skills: [{ name: 'demo', description: 'A demo', location: '/skills/demo/SKILL.md' }],
    })

    expect(block).toContain('<project-instructions>')
    expect(block).toContain('内部版本号 3.2.1')
    expect(block).toContain('<memory>')
    expect(block).toContain('- 称呼牛马')
    expect(block).toContain('<available-skills>')
    expect(block).toContain('- demo: A demo')
  })

  it('omits empty sections', () => {
    const block = buildContextBlock({ projectInstructions: '  ', memory: [], skills: [] })
    expect(block).not.toContain('<project-instructions>')
    expect(block).not.toContain('<memory>')
    expect(block).not.toContain('<available-skills>')
  })
})

describe('buildPrompt', () => {
  it('prepends context and keeps the raw user task at the end', () => {
    const prompt = buildPrompt(undefined, '读 README 找版本号')
    expect(prompt).toContain('你是 Nioma')
    expect(prompt.endsWith('用户任务：\n读 README 找版本号')).toBe(true)
  })
})