import { describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  applyToolModelCopy,
  assertToolSchemaStructureUnchanged,
  TOOL_COPY_OVERRIDES,
} from './tool-model-copy'
import { buildRealToolSet } from '../../../../../scripts/lib/real-tools'

function rawTool(name: string, parameters: unknown, description: string): ToolDefinition {
  return { name, description, parameters } as ToolDefinition
}

describe('tool model copy', () => {
  it('只替换描述，不改变 required / 枚举 / 参数结构', () => {
    const before = rawTool(
      'page_act',
      {
        type: 'object',
        required: ['action'],
        properties: {
          action: { type: 'string', anyOf: [{ const: 'click' }, { const: 'scroll' }], description: '操作类型（旧）' },
          ref: { type: 'string', description: '旧引用说明' },
        },
      },
      '旧描述',
    )
    const after = applyToolModelCopy(before)
    expect(after.description).not.toBe(before.description)
    expect(assertToolSchemaStructureUnchanged(before, after)).toEqual([])
    expect((after.parameters as { required: string[] }).required).toEqual(['action'])
    const properties = (after.parameters as { properties: Record<string, { anyOf?: unknown[]; description: string }> }).properties
    expect(properties.action!.anyOf).toEqual([{ const: 'click' }, { const: 'scroll' }])
    expect(properties.action!.description).toBe('操作类型')
    // 原对象未被就地修改（可回退）
    expect(before.description).toBe('旧描述')
  })

  it('真实 41 个工具文案精简后保持全部工具名、必填参数与约束信息', () => {
    const set = buildRealToolSet()
    expect(set.tools).toHaveLength(41)
    const total = set.tools.reduce((sum, tool) => sum + tool.serializedJson.length, 0)
    // 第七轮基线 18334，精简后应显著下降但保留全部工具
    expect(total).toBeLessThan(17500)
    expect(total).toBeGreaterThan(16000)
    const edit = set.tools.find((tool) => tool.name === 'edit')!
    const editSchema = JSON.parse(edit.schemaJson) as {
      required: string[]
      properties: { edits: { items: { required: string[]; properties: Record<string, { description?: string }> } } }
    }
    expect(editSchema.required).toEqual(['path', 'edits'])
    expect(editSchema.properties.edits.items.required).toEqual(['oldText', 'newText'])
    expect(editSchema.properties.edits.items.properties.oldText?.description).toMatch(/unique/i)
    expect(edit.descriptionCharacters).toBeLessThan(220)
    const ask = set.tools.find((tool) => tool.name === 'ask_user')!
    expect(ask.serializedJson).toContain('危险操作授权')
    expect(ask.serializedJson).toContain('自动弹出授权确认')
    const propose = set.tools.find((tool) => tool.name === 'propose_plan')!
    expect(propose.serializedJson).toContain('write/edit 之前必须先调用')
    expect(propose.serializedJson).toContain('只读调查不需要')
    const pageOpen = set.tools.find((tool) => tool.name === 'page_open')!
    expect(pageOpen.serializedJson).toContain('需已授权')
    expect(pageOpen.serializedJson).toContain('localhost')
    expect(Object.keys(TOOL_COPY_OVERRIDES).length).toBeGreaterThan(20)
  })
})
