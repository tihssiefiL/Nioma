import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { describeError, type SkillMeta, type SkillSource } from '@nioma/protocol'
import {
  parseSkillMarkdown,
  SKILL_RESOURCE_MAX_BYTES,
  validateResourcePath,
} from './skill-store'

/**
 * 读取技能目录内的伴随资源（文本、限大小、realpath containment）。
 *
 * 技能库里的技能由 `SkillStore.loadResource` 解析；插件技能不在技能库里，
 * 宿主按运行计划注入的 `SkillMeta.location` 直接指向插件目录内的 SKILL.md，
 * 这里以同一个判据在它所在目录内读取相对资源。
 */
export function readSkillDirectoryResource(location: string, resource: string): string {
  if (!validateResourcePath(resource)) {
    throw new Error(describeError('SKILL_RESOURCE_INVALID', resource))
  }
  const dir = dirname(location)
  let realDir: string
  let realTarget: string
  try {
    realDir = realpathSync(dir)
    realTarget = realpathSync(join(dir, resource))
  } catch {
    throw new Error(describeError('SKILL_RESOURCE_NOT_FOUND', resource))
  }
  if (!realTarget.startsWith(realDir + sep)) {
    throw new Error(describeError('SKILL_RESOURCE_INVALID', '路径越出技能目录'))
  }
  let size: number
  try {
    const stat = statSync(realTarget)
    if (!stat.isFile()) throw new Error('not a file')
    size = stat.size
  } catch {
    throw new Error(describeError('SKILL_RESOURCE_NOT_FOUND', resource))
  }
  if (size > SKILL_RESOURCE_MAX_BYTES) {
    throw new Error(describeError('SKILL_RESOURCE_TOO_LARGE', `${size} 字节`))
  }
  let text: string
  try {
    text = readFileSync(realTarget, 'utf8')
  } catch {
    throw new Error(describeError('SKILL_RESOURCE_NOT_FOUND', resource))
  }
  if (text.includes('\u0000')) {
    throw new Error(describeError('SKILL_RESOURCE_INVALID', '不是文本文件'))
  }
  return text
}

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')

/**
 * On-demand skill loader. The host resolves the session catalog (global
 * enabled ∪ project refs ∪ session pins) and passes it in; the model only
 * ever supplies a name, and the tool reads the body from the host-provided
 * location. No arbitrary-path read, no disk discovery in the runtime.
 * Usage is recorded by source+name for staleness tracking.
 *
 * `resource` 可选参数读技能目录内的伴随文件：宿主经 `readResource` 在目录内
 * 解析（containment + 仅文本 + 大小上限），不开放任意文件访问；资源读取不计使用次数。
 */
export function createSkillTool(
  catalog: SkillMeta[],
  recordUsage: (source: SkillSource, name: string) => void,
  pi: PiModule,
  Type: TypeBoxModule,
  readResource?: (name: string, resource: string) => string,
): ToolDefinition {
  return pi.defineTool({
    name: 'skill',
    label: '加载技能',
    description:
      '按名称加载一个技能的完整说明。可用技能见上下文中的 <available-skills> 列表。' +
      '当任务匹配某个技能时，先调用本工具获取其详细步骤再执行；' +
      '多个技能匹配时优先采用用户指定的技能。' +
      '技能加载结果若列出可用资源，可用 skill(name, resource) 读取技能目录内的资源文件。',
    promptSnippet: 'skill(name, resource?) — 加载技能说明或其目录内资源文件',
    parameters: Type.Object({
      name: Type.String({ description: '技能名称，必须与 available-skills 中的名称一致' }),
      resource: Type.Optional(
        Type.String({
          description: '可选：技能目录内资源文件的相对路径，见技能加载结果的可用资源清单',
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const name = String(params.name ?? '').trim()
      const resource = typeof params.resource === 'string' ? params.resource.trim() : ''
      const meta = catalog.find((item) => item.name === name)

      if (!meta) {
        const available = catalog.map((item) => item.name).join(', ')
        return {
          content: [
            {
              type: 'text' as const,
              text: `未找到技能「${name}」。可用技能：${available || '（无）'}`,
            },
          ],
          details: { name, resource, found: false },
          isError: true,
        }
      }

      if (resource) {
        if (!readResource) {
          return {
            content: [
              { type: 'text' as const, text: '宿主未启用技能资源读取。' },
            ],
            details: { name, resource, found: false },
            isError: true,
          }
        }
        try {
          const text = readResource(name, resource)
          return {
            content: [
              {
                type: 'text' as const,
                text: `# 技能资源：${name}/${resource}\n\n${text}`,
              },
            ],
            details: { name, resource, found: true },
          }
        } catch (cause) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `资源「${resource}」读取失败：${cause instanceof Error ? cause.message : '未知错误'}`,
              },
            ],
            details: { name, resource, found: false },
            isError: true,
          }
        }
      }

      try {
        const parsed = parseSkillMarkdown(readFileSync(meta.location, 'utf8'), meta.location)
        if (!parsed) {
          return {
            content: [
              { type: 'text' as const, text: `技能「${name}」文件已损坏或格式不合法。` },
            ],
            details: { name, resource, found: false },
            isError: true,
          }
        }
        recordUsage(meta.source, name)
        const resourceHint =
          meta.resources && meta.resources.length > 0
            ? `\n\n## 可用资源（${meta.resources.length}）\n${meta.resources
                .map((item) => `- ${item}`)
                .join('\n')}\n用 skill(name, resource) 读取。`
            : ''
        return {
          content: [
            {
              type: 'text' as const,
              text: `# 技能：${name}\n\n${parsed.body}${resourceHint}`,
            },
          ],
          details: { name, resource, found: true },
        }
      } catch {
        return {
          content: [
            { type: 'text' as const, text: `技能「${name}」文件读取失败，可能已被删除。` },
          ],
          details: { name, resource, found: false },
          isError: true,
        }
      }
    },
  })
}