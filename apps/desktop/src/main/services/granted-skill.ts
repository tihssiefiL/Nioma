import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { SkillStore } from './skill-store'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')

/**
 * On-demand skill loader. The catalog (name + description) is injected into the
 * prompt context; when the model needs a skill it calls this tool with the name
 * to receive the full SKILL.md body. Usage is recorded for staleness tracking.
 *
 * Only discovered skills can be loaded (lookup by name), so there is no
 * arbitrary-path read here.
 */
export function createSkillTool(
  store: SkillStore,
  pi: PiModule,
  Type: TypeBoxModule,
): ToolDefinition {
  return pi.defineTool({
    name: 'skill',
    label: '加载技能',
    description:
      '按名称加载一个技能的完整说明。可用技能见上下文中的 <available-skills> 列表。' +
      '当任务匹配某个技能时，先调用本工具获取其详细步骤再执行。',
    promptSnippet: 'skill(name) — 加载专门技能的完整说明',
    parameters: Type.Object({
      name: Type.String({ description: '技能名称，必须与 available-skills 中的名称一致' }),
    }),
    async execute(_toolCallId, params) {
      const name = String(params.name ?? '').trim()
      const skill = store.load(name)

      if (!skill) {
        const available = store
          .list()
          .map((item) => item.name)
          .join(', ')
        return {
          content: [
            {
              type: 'text' as const,
              text: `未找到技能「${name}」。可用技能：${available || '（无）'}`,
            },
          ],
          details: { name, found: false },
          isError: true,
        }
      }

      store.recordUsage(skill.name)
      return {
        content: [
          {
            type: 'text' as const,
            text: `# 技能：${skill.name}\n\n${skill.body}`,
          },
        ],
        details: { name: skill.name, found: true },
      }
    },
  })
}