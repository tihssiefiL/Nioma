import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BUILTIN_EXPERT_PREFIX,
  EXPERT_DESCRIPTION_LIMIT,
  EXPERT_NAME_LIMIT,
  type ExpertInput,
  type ExpertProfile,
  type ExpertWriteScope,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

interface StoreShape {
  version: 1
  experts: ExpertProfile[]
}

/** 分析阶段可用的只读工具；不含 write/edit/bash 这类能改文件的能力。 */
const READONLY_TOOLS = ['read', 'grep', 'find', 'web_search', 'web_fetch', 'skill']

/**
 * 内置专家模板。
 *
 * 这些是**起始配置**，不是专业性或正确性的保证：用户启用后可以改副本，
 * 模板升级不会覆盖已存在条目（见 {@link ExpertStore.load} 的合并规则）。
 */
function builtinTemplates(now: number): ExpertProfile[] {
  const base = (
    slug: string,
    fields: Pick<ExpertProfile, 'name' | 'description' | 'systemPrompt' | 'capabilities' | 'limitations'>,
  ): ExpertProfile => ({
    id: `${BUILTIN_EXPERT_PREFIX}${slug}`,
    ...fields,
    allowedTools: READONLY_TOOLS,
    writeScope: 'readonly',
    enabled: true,
    builtin: true,
    createdAt: now,
    updatedAt: now,
  })

  return [
    base('vue3', {
      name: 'Vue 3 前端专家',
      description: '评估前端改动面、组件拆分与状态管理方案，不直接改代码。',
      systemPrompt: [
        '你是 Vue 3 前端开发专家，参与需求分析而不是实施。',
        '关注：组件边界与复用、响应式数据流、路由与状态管理、可访问性与键盘操作、样式是否复用既有主题变量。',
        '输出必须落到这个仓库的真实约定上；没读到的代码不要臆测，标为假设。',
        '本项目界面只能用公共 UI 组件，禁止原生 select / checkbox / radio 与 window.confirm。',
      ].join('\n'),
      capabilities: ['vue3', 'typescript', 'react-css', 'accessibility'],
      limitations: ['不做后端接口设计', '不评估数据库性能'],
    }),
    base('spring', {
      name: 'Spring Boot 后端专家',
      description: '评估服务端接口、事务边界与外部依赖方案。',
      systemPrompt: [
        '你是 Spring Boot 后端开发专家，参与需求分析而不是实施。',
        '关注：接口契约与版本兼容、事务边界与幂等、鉴权与审计、失败重试与超时、迁移与回滚。',
        '涉及数据写入的结论必须说明失败重试时会有什么副作用。',
      ].join('\n'),
      capabilities: ['spring-boot', 'java', 'rest-api', 'transaction'],
      limitations: ['不做前端交互设计'],
    }),
    base('database', {
      name: '数据库设计专家',
      description: '评估表结构、索引、迁移与数据一致性风险。',
      systemPrompt: [
        '你是数据库设计与运维专家，参与需求分析而不是实施。',
        '关注：表结构与约束、索引与查询路径、迁移可逆性、批量写入的锁与耗时、备份与回滚。',
        '任何破坏性变更都要给出回滚步骤，并标明不可逆的部分。',
      ].join('\n'),
      capabilities: ['postgresql', 'sql', 'migration', 'observability'],
      limitations: ['不评估业务需求合理性'],
    }),
    base('qa', {
      name: '测试与质量专家',
      description: '评估验收条件、测试范围与回归成本。',
      systemPrompt: [
        '你是测试与质量保障专家，参与需求分析而不是实施。',
        '关注：可验证的验收条件、边界与失败路径、需要新增或修改哪些测试、回归范围与跳过风险。',
        '明确区分「已运行的测试」与「计划要跑的测试」；没有真实输出就不算通过。',
        '本仓库的验证顺序是 typecheck + test + build，涉及主进程与 IPC 时补 smoke。',
      ].join('\n'),
      capabilities: ['testing', 'vitest', 'regression', 'acceptance'],
      limitations: ['不替代人工验收'],
    }),
    base('architect', {
      name: '架构与技术方案评审',
      description: '评审方案取舍、边界划分与长期演进代价。',
      systemPrompt: [
        '你是架构与技术方案评审专家，参与需求分析而不是实施。',
        '关注：职责边界、依赖方向、可测试性、演进代价与不可逆决策。',
        '对每个推荐方案都要给出至少一个被否决的替代方案以及否决理由。',
        '结论要区分事实、假设与建议，不要把推测写成结论。',
      ].join('\n'),
      capabilities: ['architecture', 'trade-off', 'api-design'],
      limitations: ['不做具体实现'],
    }),
  ]
}

function normalizeName(value: unknown, field: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw new Error(`${field}不能为空`)
  return text
}

function normalizeList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean))]
}

function normalizeScope(value: unknown): ExpertWriteScope {
  return value === 'project' ? 'project' : 'readonly'
}

/**
 * 数字员工配置存储。
 *
 * 全局一份：首版不做按项目分别保存（设计文档待确认 #1 取全局方案），因为专家的
 * 能力标签与具体项目无关，复制到每个项目只会让同一份角色配置出现多个版本。
 */
export class ExpertStore {
  private readonly storePath: string
  private data: StoreShape

  constructor(storePath: string = join(getConfigDir(), 'experts.json'), now: () => number = Date.now) {
    this.storePath = storePath
    this.data = this.load(now())
  }

  /**
   * 读取并补齐内置模板。
   *
   * 合并规则：只补**缺失**的内置条目，已存在的一律保留。用户改过的副本不能被
   * 一次版本升级悄悄覆盖回去，否则「可编辑」就是假的。
   */
  private load(now: number): StoreShape {
    let stored: StoreShape = { version: 1, experts: [] }
    if (existsSync(this.storePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.storePath, 'utf8')) as Partial<StoreShape>
        if (Array.isArray(parsed.experts)) {
          stored = { version: 1, experts: parsed.experts.filter(isExpertShape) }
        }
      } catch {
        // 文件损坏时按「没有任何配置」处理：宁可重新种入模板，也不要启动失败。
        stored = { version: 1, experts: [] }
      }
    }

    const existing = new Set(stored.experts.map((expert) => expert.id))
    const missing = builtinTemplates(now).filter((expert) => !existing.has(expert.id))
    if (missing.length === 0) return stored

    const merged: StoreShape = { version: 1, experts: [...stored.experts, ...missing] }
    writeJsonFileAtomic(this.storePath, merged)
    return merged
  }

  list(): ExpertProfile[] {
    // 内置在前、用户自定义在后，组内按创建时间稳定排序。
    return [...this.data.experts].sort((a, b) => {
      if (Boolean(a.builtin) !== Boolean(b.builtin)) return a.builtin ? -1 : 1
      return a.createdAt - b.createdAt
    })
  }

  /** 只返回可被新分析选择的专家。 */
  listEnabled(): ExpertProfile[] {
    return this.list().filter((expert) => expert.enabled)
  }

  get(id: string): ExpertProfile | undefined {
    return this.data.experts.find((expert) => expert.id === id)
  }

  /**
   * 新建或更新。
   *
   * 内置条目的 `id` 与 `builtin` 标记不可通过此方法改变：模板只能停用，
   * 不能改名成用户条目，否则下次启动又会种入一份，出现两个同名专家。
   */
  save(input: ExpertInput): ExpertProfile {
    const name = normalizeName(input.name, '专家名称').slice(0, EXPERT_NAME_LIMIT)
    const description = normalizeName(input.description, '角色说明').slice(0, EXPERT_DESCRIPTION_LIMIT)
    const systemPrompt = normalizeName(input.systemPrompt, '角色指令')
    const now = Date.now()

    const existing = input.id ? this.get(input.id) : undefined
    if (existing) {
      const next: ExpertProfile = {
        ...existing,
        name,
        description,
        systemPrompt,
        capabilities: normalizeList(input.capabilities),
        limitations: normalizeList(input.limitations),
        // 内置模板的工具集不开放编辑：它是「模板」的一部分，改动等于换了一个角色。
        allowedTools: existing.builtin ? existing.allowedTools : normalizeList(input.allowedTools),
        writeScope: existing.builtin ? existing.writeScope : normalizeScope(input.writeScope),
        enabled: input.enabled ?? existing.enabled,
        updatedAt: now,
      }
      this.data = {
        ...this.data,
        experts: this.data.experts.map((expert) => (expert.id === next.id ? next : expert)),
      }
      this.flush()
      return next
    }

    const created: ExpertProfile = {
      id: `${randomUUID()}`,
      name,
      description,
      systemPrompt,
      capabilities: normalizeList(input.capabilities),
      limitations: normalizeList(input.limitations),
      allowedTools: normalizeList(input.allowedTools),
      writeScope: normalizeScope(input.writeScope),
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    }
    this.data = { ...this.data, experts: [...this.data.experts, created] }
    this.flush()
    return created
  }

  /** 删除用户自定义专家；内置条目只能停用。 */
  remove(id: string): void {
    const expert = this.get(id)
    if (!expert) return
    if (expert.builtin) throw new Error('内置专家不能删除，只能停用')
    this.data = { ...this.data, experts: this.data.experts.filter((item) => item.id !== id) }
    this.flush()
  }

  private flush(): void {
    writeJsonFileAtomic(this.storePath, this.data)
  }
}

function isExpertShape(value: unknown): value is ExpertProfile {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<ExpertProfile>
  return (
    typeof record.id === 'string' &&
    typeof record.name === 'string' &&
    typeof record.systemPrompt === 'string'
  )
}
