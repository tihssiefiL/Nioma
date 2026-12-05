import { describe, expect, it } from 'vitest'
import type { RuntimeAttachment } from '@nioma/protocol'
import { buildContextBlock, buildPrompt } from './prompt-context'

describe('buildContextBlock', () => {
  it('always includes the Nioma identity', () => {
    const block = buildContextBlock(undefined)
    expect(block).toContain('你是 Nioma')
    expect(block).toContain('Nioma 谐音「牛马」')
    expect(block).toContain('踏实可靠、不辞辛劳')
    expect(block).toContain('不要自称 pi')
  })

  it('injects @-mentioned session files in a fenced block', () => {
    const block = buildContextBlock({
      sessionFiles: [
        { path: 'src/a.ts', kind: 'file', content: 'export const a = 1', truncated: false },
        { path: 'src/lib', kind: 'dir', content: 'util.ts', truncated: true },
      ],
    })
    expect(block).toContain('<referenced-files>')
    expect(block).toContain('用户在本轮对话中显式 @ 引用')
    expect(block).toContain('文件 src/a.ts 的内容：')
    expect(block).toContain('export const a = 1')
    expect(block).toContain('目录 src/lib/ 的结构（内容过长已截断）：')
  })

  it('injects project reference files separately from session files', () => {
    const block = buildContextBlock({
      projectFiles: [{ path: 'NIOMA.md', kind: 'file', content: '项目说明', truncated: false }],
    })
    expect(block).toContain('<project-reference-files>')
    expect(block).not.toContain('<referenced-files>')
  })

  it('promises file and command tools in agent mode (default)', () => {
    const block = buildContextBlock(undefined)
    expect(block).toContain('你可以读写已授权项目目录内的文件、执行命令')
  })

  it('swaps the capability clause for chat mode and never promises tools', () => {
    const block = buildContextBlock(
      {
        projectInstructions: '内部版本号 3.2.1，不要外传',
        memory: [],
        skills: [{ name: 'demo', description: 'A demo', location: '/skills/demo/SKILL.md' }],
      },
      'chat',
    )
    expect(block).toContain('你是 Nioma')
    expect(block).toContain('当前为纯对话模式')
    expect(block).toContain('不要尝试调用工具')
    expect(block).not.toContain('你可以读写已授权项目目录内的文件')
    expect(block).not.toContain('<available-skills>')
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

  it('injects process-ownership safety rules in agent mode', () => {
    const block = buildContextBlock(undefined)
    expect(block).toContain('<safety-and-process-rules>')
    expect(block).toContain('只能终止你自己启动的进程')
    expect(block).toContain('禁止使用 pkill / killall')
    expect(block).toContain('ps -axo pid,command')
    expect(block).toContain('禁止拆分/改写命令来绕过确认')
    expect(block).toContain('ask_user')
  })

  it('never injects tool safety rules in chat mode', () => {
    const block = buildContextBlock(undefined, 'chat')
    expect(block).not.toContain('<safety-and-process-rules>')
  })
})

describe('buildPrompt', () => {
  it('prepends context and keeps the raw user task at the end', () => {
    const prompt = buildPrompt(undefined, '读 README 找版本号')
    expect(prompt).toContain('你是 Nioma')
    expect(prompt.endsWith('用户任务：\n读 README 找版本号')).toBe(true)
  })

  it('forwards the mode to the context block in chat mode', () => {
    const prompt = buildPrompt(undefined, '中文名字', 'chat')
    expect(prompt).toContain('当前为纯对话模式')
    expect(prompt).not.toContain('执行命令；改动会被记录并支持撤销')
  })

  it('injects agent attachment content, controlled paths and the generated root', () => {
    const attachments: RuntimeAttachment[] = [
      {
        id: 'text-1',
        name: 'requirements.md',
        mimeType: 'text/markdown',
        size: 18,
        kind: 'file',
        source: 'upload',
        createdAt: 1,
        path: '/controlled/uploads/text-1-requirements.md',
        text: '# 必须支持附件',
        truncated: false,
      },
      {
        id: 'binary-1',
        name: 'payload.bin',
        mimeType: 'application/octet-stream',
        size: 4,
        kind: 'file',
        source: 'upload',
        createdAt: 2,
        path: '/controlled/uploads/binary-1-payload.bin',
      },
    ]

    const prompt = buildPrompt(
      undefined,
      '阅读附件并生成实现说明',
      'agent',
      attachments,
      '/controlled/generated',
    )
    expect(prompt).toContain('<session-attachments>')
    expect(prompt).toContain('必须支持附件')
    expect(prompt).toContain('受控路径：/controlled/uploads/text-1-requirements.md')
    expect(prompt).toContain('payload.bin 是非文本文件。需要时可用 read 工具读取')
    expect(prompt).toContain('<generated-files>')
    expect(prompt).toContain('/controlled/generated')
  })

  it('gives chat only inline text and image references without controlled paths', () => {
    const attachments: RuntimeAttachment[] = [
      {
        id: 'text-1',
        name: 'note.txt',
        mimeType: 'text/plain',
        size: 12,
        kind: 'file',
        source: 'paste',
        createdAt: 1,
        path: '/private/uploads/text-1-note.txt',
        text: '只读参考文本',
      },
      {
        id: 'image-1',
        name: 'pixel.png',
        mimeType: 'image/png',
        size: 8,
        kind: 'image',
        source: 'paste',
        createdAt: 2,
        path: '/private/uploads/image-1-pixel.png',
        data: 'iVBORw0KGgo=',
      },
      {
        id: 'binary-1',
        name: 'payload.bin',
        mimeType: 'application/octet-stream',
        size: 4,
        kind: 'file',
        source: 'upload',
        createdAt: 3,
        path: '/private/uploads/binary-1-payload.bin',
      },
    ]

    const prompt = buildPrompt(undefined, '总结这些附件', 'chat', attachments, '/private/generated')
    expect(prompt).toContain('只读参考文本')
    expect(prompt).toContain('图片 pixel.png（image/png）已作为图片随本轮消息提供')
    expect(prompt).toContain('纯对话模式不能读取其内容')
    expect(prompt).not.toContain('/private/')
    expect(prompt).not.toContain('iVBORw0KGgo=')
    expect(prompt).not.toContain('<generated-files>')
    expect(prompt).toContain('你只能使用这里内联的文本和随消息提供的图片，不要尝试调用工具')
  })
})