import { describe, expect, it } from 'vitest'
import type { RuntimeAttachment } from '@nioma/protocol'
import { buildContextBlock, buildSystemPreamble, buildTurnContext, buildTurnPrompt } from './prompt-context'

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

  it('ignores legacy project reference files', () => {
    const legacy = {
      sessionFiles: [],
      projectFiles: [{ path: 'NIOMA.md', kind: 'file', content: '项目说明', truncated: false }],
    }
    const block = buildContextBlock(legacy)
    expect(block).not.toContain('NIOMA.md')
    expect(block).not.toContain('<project-reference-files>')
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
        skills: [{ name: 'demo', description: 'A demo', location: '/skills/demo/SKILL.md', source: 'user' }],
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
      skills: [{ name: 'demo', description: 'A demo', location: '/skills/demo/SKILL.md', source: 'user' }],
    })

    expect(block).toContain('<project-instructions>')
    expect(block).toContain('内部版本号 3.2.1')
    expect(block).toContain('<memory>')
    expect(block).toContain('- [全局] 称呼牛马')
    expect(block).toContain('<available-skills>')
    expect(block).toContain('- demo: A demo')
  })

  it('groups pinned skills first with a prefer-user-choice hint', () => {
    const block = buildContextBlock({
      skills: [
        { name: 'pinned-one', description: 'p', location: '/x/SKILL.md', source: 'user', pinned: true },
        { name: 'auto-one', description: 'a', location: '/y/SKILL.md', source: 'user' },
      ],
    })
    expect(block).toContain('用户已指定技能（多个技能匹配时优先采用）')
    expect(block).toContain('其他可用技能')
    const pinnedAt = block.indexOf('- pinned-one:')
    const autoAt = block.indexOf('- auto-one:')
    expect(pinnedAt).toBeGreaterThan(-1)
    expect(pinnedAt).toBeLessThan(autoAt)
  })

  it('keeps the single-group format when nothing is pinned', () => {
    const block = buildContextBlock({
      skills: [{ name: 'demo', description: 'A demo', location: '/x/SKILL.md', source: 'user' }],
    })
    expect(block).not.toContain('用户已指定技能')
    expect(block).not.toContain('其他可用技能')
  })

  it('omits empty sections', () => {
    const block = buildContextBlock({ projectInstructions: '  ', memory: [], skills: [] })
    expect(block).not.toContain('<project-instructions>')
    expect(block).not.toContain('<memory>')
    expect(block).not.toContain('<available-skills>')
    expect(block).not.toContain('<todos>')
  })

  it('injects the project checklist with open items first', () => {
    const block = buildContextBlock({
      todos: [
        { id: 't1', text: '先跑测试', done: false, createdAt: 1, updatedAt: 1 },
        { id: 't2', text: '再写文档', done: true, createdAt: 2, updatedAt: 2 },
      ],
    })

    expect(block).toContain('<todos>')
    expect(block).toContain('未完成 1 条 / 共 2 条：')
    expect(block).toContain('- [ ] 先跑测试')
    expect(block).toContain('- [x] 再写文档')
  })

  it('tells agent mode to treat memory and todo tools as the source of truth', () => {
    const block = buildSystemPreamble(undefined, 'agent')
    expect(block).toContain('<state-tools>')
    expect(block).toContain('memory_list')
    expect(block).toContain('todo_list')
    expect(block).toContain('必须先调用对应的 list 工具再回答')
    expect(block).toContain('不要把它们写进项目目录的 md 文件冒充')
  })

  it('never injects state-tool rules in chat mode (no tools registered)', () => {
    expect(buildSystemPreamble(undefined, 'chat')).not.toContain('<state-tools>')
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

describe('buildTurnPrompt', () => {
  it('keeps the raw user task at the end and stays free of static framing', () => {
    const prompt = buildTurnPrompt(undefined, '读 README 找版本号')
    // The identity/capability/safety blocks live in the system prompt now:
    // repeating them per turn would bloat the kept transcript.
    expect(prompt).not.toContain('你是 Nioma')
    expect(prompt).not.toContain('<safety-and-process-rules>')
    expect(prompt).toBe('用户任务：\n读 README 找版本号')
  })

  it('still carries this turn only context when it exists', () => {
    const prompt = buildTurnPrompt(
      {
        sessionFiles: [{ path: 'src/a.ts', kind: 'file', content: 'export const a = 1', truncated: false }],
        projectInstructions: '内部版本号 3.2.1',
      },
      '读一下 src/a.ts',
    )
    expect(prompt).toContain('<referenced-files>')
    expect(prompt).toContain('export const a = 1')
    expect(prompt).not.toContain('<project-instructions>')
    expect(prompt.endsWith('用户任务：\n读一下 src/a.ts')).toBe(true)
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

    const prompt = buildTurnPrompt(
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

    const prompt = buildTurnPrompt(undefined, '总结这些附件', 'chat', attachments, '/private/generated')
    expect(prompt).toContain('只读参考文本')
    expect(prompt).toContain('图片 pixel.png（image/png）已作为图片随本轮消息提供')
    expect(prompt).toContain('纯对话模式不能读取其内容')
    expect(prompt).not.toContain('/private/')
    expect(prompt).not.toContain('iVBORw0KGgo=')
    expect(prompt).not.toContain('<generated-files>')
    expect(prompt).toContain('你只能使用这里内联的文本和随消息提供的图片，不要尝试调用工具')
  })

  it('declares session references as read-only paths without inlining content', () => {
    const prompt = buildTurnPrompt(
      {
        referencePaths: [
          { path: '/Users/me/design-assets', kind: 'dir', name: 'design-assets' },
          { path: '/Users/me/big-model.bin', kind: 'file', name: 'big-model.bin' },
        ],
      },
      '看看引用的目录里有什么',
    )

    expect(prompt).toContain('<reference-paths>')
    expect(prompt).toContain('- 目录 /Users/me/design-assets/（可列目录、可读其中文件，不可写入）')
    expect(prompt).toContain('- 文件 /Users/me/big-model.bin（不可写入）')
    expect(prompt).toContain('不要先复制进项目目录')
    // 引用只声明路径，内容由工具按需读取。
    expect(prompt).not.toContain('<session-attachments>')
  })

  it('omits the reference section in chat mode (no tools to read them)', () => {
    const prompt = buildTurnPrompt(
      { referencePaths: [{ path: '/Users/me/assets', kind: 'dir', name: 'assets' }] },
      '总结一下',
      'chat',
    )

    expect(prompt).not.toContain('<reference-paths>')
    expect(prompt).not.toContain('/Users/me/assets')
  })

  it('adds no empty section when there are no references', () => {
    const prompt = buildTurnPrompt({ referencePaths: [] }, '你好')
    expect(prompt).not.toContain('<reference-paths>')
    expect(prompt).toBe('用户任务：\n你好')
  })
})
describe('buildSystemPreamble / buildTurnContext split', () => {
  it('keeps identity, safety, memory and skills in the preamble', () => {
    const preamble = buildSystemPreamble({
      projectInstructions: '内部版本号 3.2.1',
      memory: [
        { id: 'm1', text: '称呼牛马', source: 'user', confidence: 1, createdAt: 1, updatedAt: 1, version: 1 },
      ],
      skills: [{ name: 'demo', description: 'A demo', location: '/skills/demo/SKILL.md', source: 'user' }],
    })
    expect(preamble).toContain('你是 Nioma')
    expect(preamble).toContain('<safety-and-process-rules>')
    expect(preamble).toContain('内部版本号 3.2.1')
    expect(preamble).toContain('- [全局] 称呼牛马')
    expect(preamble).toContain('- demo: A demo')
  })

  it('keeps per-turn references out of the preamble and inside the turn', () => {
    const context = {
      projectInstructions: '项目规则',
      sessionFiles: [{ path: 'src/b.ts', kind: 'file' as const, content: 'b', truncated: false }],
    }
    expect(buildSystemPreamble(context)).not.toContain('<referenced-files>')
    expect(buildTurnContext(context)).toContain('<referenced-files>')
    expect(buildTurnContext(context)).not.toContain('项目规则')
  })

  it('joins both halves in buildContextBlock', () => {
    const block = buildContextBlock(undefined, 'chat')
    expect(block).toContain('你是 Nioma')
    expect(block).toContain('当前为纯对话模式')
    expect(block).not.toContain('<safety-and-process-rules>')
  })

  it('injects a role section ahead of project context when a role prompt is given', () => {
    const preamble = buildSystemPreamble(
      { projectInstructions: '项目规则' },
      'agent',
      false,
      '你是 Vue 3 前端专家，只评审不修改代码。',
    )
    expect(preamble).toContain('<role>')
    expect(preamble).toContain('只评审不修改代码')
    // 角色要框住项目上下文，而不是被它浸没：必须排在项目约定之前。
    expect(preamble.indexOf('<role>')).toBeLessThan(preamble.indexOf('项目规则'))
  })

  it('adds no role section when the role prompt is absent or blank', () => {
    expect(buildSystemPreamble(undefined, 'agent')).not.toContain('<role>')
    expect(buildSystemPreamble(undefined, 'agent', false, '   ')).not.toContain('<role>')
  })

  // `#专家` 单轮引用：建议必须写成「仅供参考」，并明确实施仍由主 Agent 负责，
  // 否则模型会代入专家口吻、拒绝动手。
  it('injects advisor advice without handing the role over（放在本轮上下文以保持系统提示前缀稳定）', () => {
    const context = {
      projectInstructions: '项目规则',
      advisorAdvice: { expertName: '前端与交互专家', advice: '先确认列表有没有虚拟滚动' },
    }
    const block = buildContextBlock(context, 'agent')
    expect(block).toContain('advisor-advice')
    expect(block).toContain('前端与交互专家')
    expect(block).toContain('先确认列表有没有虚拟滚动')
    expect(block).toContain('你仍是负责实施的 Agent')
    // 每轮都可能变化的顾问建议不进入系统提示，避免破坏缓存前缀。
    expect(buildSystemPreamble(context, 'agent')).not.toContain('advisor-advice')
  })

  it('omits the advisor block when there is no advice', () => {
    expect(buildSystemPreamble({ projectInstructions: 'x' }, 'agent')).not.toContain(
      'advisor-advice',
    )
  })

  // 插件配置注入：生效插件的非敏感配置（含默认值）渲染为 <plugin-config>，
  // 让插件技能与快捷指令按用户当前配置执行。
  it('renders active plugin config values as a plugin-config block in agent mode', () => {
    const preamble = buildSystemPreamble(
      {
        pluginConfigs: [
          {
            pluginId: 'com.nioma.weekly-report',
            pluginName: '周报助手',
            entries: [
              { key: 'days', title: '统计天数', value: 7 },
              { key: 'language', title: '输出语言', value: '中文' },
              { key: 'verbose', title: '详细输出', value: false },
            ],
          },
        ],
      },
      'agent',
    )
    expect(preamble).toContain('<plugin-config>')
    expect(preamble).toContain(
      '- 周报助手（com.nioma.weekly-report）：统计天数 = 7；输出语言 = 中文；详细输出 = 否',
    )
  })

  it('omits the plugin-config block in chat mode and when there are no plugin configs', () => {
    const configs = [
      { pluginId: 'p', pluginName: 'P', entries: [{ key: 'k', title: 'K', value: 'v' }] },
    ]
    expect(buildSystemPreamble({ pluginConfigs: configs }, 'chat')).not.toContain(
      '<plugin-config>',
    )
    expect(buildSystemPreamble({}, 'agent')).not.toContain('<plugin-config>')
  })
})
