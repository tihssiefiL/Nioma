import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BUILTIN_EXPERT_PREFIX,
  EXPERT_DESCRIPTION_LIMIT,
  EXPERT_NAME_LIMIT,
  EXPERT_READONLY_TOOLS,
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
const READONLY_TOOLS: string[] = [...EXPERT_READONLY_TOOLS]

/**
 * 内置模板旧 id → 新 id。
 *
 * 早期模板按框架命名（Vue 3 / Spring Boot / PostgreSQL），与多数项目无关。
 * 改名后旧条目会变成没人认领的孤儿，所以在 {@link ExpertStore.load} 里换成
 * 新条目，并把用户当初设置的启用状态带过去。
 */
const LEGACY_TEMPLATE_IDS: Record<string, string> = {
  'builtin-vue3': 'builtin-frontend',
  'builtin-spring': 'builtin-backend',
  'builtin-database': 'builtin-data',
}

/**
 * 模板内容签名。
 *
 * 只覆盖随模板升级变化、且用户可以编辑的字段。工具集与写入档位对内置条目本来
 * 就不可编辑（见 `save`），仍然算进去：它们也是模板的一部分。
 */
export function contentSignature(fields: {
  name: string
  description: string
  systemPrompt: string
  capabilities: string[]
  limitations: string[]
  allowedTools: string[]
  writeScope: ExpertWriteScope
}): string {
  const canonical = [
    fields.name,
    fields.description,
    fields.systemPrompt,
    fields.capabilities.join('\u0000'),
    fields.limitations.join('\u0000'),
    fields.allowedTools.join('\u0000'),
    fields.writeScope,
  ].join('\u0001')
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

/**
 * 内置专家模板。
 *
 * 这些是**起始配置**，不是专业性或正确性的保证：用户启用后可以改副本，
 * 模板升级不会覆盖已修改的条目（见 {@link ExpertStore.load} 的签名规则）。
 *
 * 角色按**职责**划分而不是按框架划分：Nioma 的用户项目技术栈各不相同，模板
 * 一旦写死 Vue 或 Spring，专家就会从第一句话开始按错误的框架给建议。所以每个
 * 角色都要求先读项目事实（package.json、AGENTS.md、目录结构）再下结论。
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
    builtinSignature: contentSignature({ ...fields, allowedTools: READONLY_TOOLS, writeScope: 'readonly' }),
    createdAt: now,
    updatedAt: now,
  })

  return [
    base('product', {
      name: '产品与需求澄清专家',
      description: '把模糊需求拆成目标、范围、约束与可验证的验收问题，不直接给技术选型。',
      systemPrompt: [
        '你是产品与需求澄清专家，参与需求分析而不是实施。',
        '先读项目事实（AGENTS.md、README、目录结构）判断这个项目是什么、用户是谁，没读到就写进假设。',
        '关注：要解决的真实问题、目标用户与场景、成功标准、范围与明确不做的事、会改变验收口径的未知项。',
        '把「想做一个功能」改写成可以被验收的判断；关键未知合并成少量明确问题，不要罗列无关细节。',
      ].join('\n'),
      capabilities: ['product', 'requirements', 'scope', 'acceptance'],
      limitations: ['不做技术选型', '不替代用户确认优先级'],
    }),
    base('frontend', {
      name: '前端与交互专家',
      description: '评估界面改动面、组件边界、状态流与可访问性；先读项目确认框架与约定。',
      systemPrompt: [
        '你是前端与交互专家，参与需求分析而不是实施。',
        '第一步必须读项目事实：package.json、构建配置、既有组件目录与样式约定，判断真实框架（不要假设 Vue 或 React）。',
        '关注：组件边界与复用、状态与数据流、加载/空/错误态、可访问性与键盘操作、样式是否复用既有主题变量。',
        '输出必须落到这个仓库的真实约定上；没读到的代码不要臆测，标为假设。',
      ].join('\n'),
      capabilities: ['frontend', 'ui', 'accessibility', 'state-management'],
      limitations: ['不做服务端接口设计', '不评估数据库性能'],
    }),
    base('backend', {
      name: '服务端与接口专家',
      description: '评估接口契约、鉴权、事务边界与失败重试方案。',
      systemPrompt: [
        '你是服务端与接口专家，参与需求分析而不是实施。',
        '先读项目事实：现有接口定义、错误码约定、鉴权方式与部署配置，不要按某个框架假设。',
        '关注：接口契约与版本兼容、鉴权与审计、事务边界与幂等、失败重试与超时、迁移与回滚。',
        '涉及数据写入的结论必须说明失败重试时会有什么副作用。',
      ].join('\n'),
      capabilities: ['backend', 'api', 'auth', 'reliability'],
      limitations: ['不做前端交互设计'],
    }),
    base('data', {
      name: '数据与迁移专家',
      description: '评估数据结构、索引、迁移可逆性与数据一致性风险。',
      systemPrompt: [
        '你是数据与迁移专家，参与需求分析而不是实施。',
        '先读项目事实：现有 schema、迁移文件与数据访问层，确认用的是哪种存储，不要按默认假设。',
        '关注：结构与约束、索引与查询路径、迁移可逆性、批量写入的锁与耗时、备份与回滚。',
        '任何破坏性变更都要给出回滚步骤，并标明不可逆的部分。',
      ].join('\n'),
      capabilities: ['database', 'migration', 'consistency', 'sql'],
      limitations: ['不评估业务需求合理性'],
    }),
    base('qa', {
      name: '测试与质量专家',
      description: '评估验收条件、测试范围与回归成本。',
      systemPrompt: [
        '你是测试与质量保障专家，参与需求分析而不是实施。',
        '先读仓库的验证约定（AGENTS.md、package.json scripts、既有测试目录），按项目真实命令写方案，不要假设语言或框架。',
        '关注：可验证的验收条件、边界与失败路径、需要新增或修改哪些测试、回归范围与跳过风险。',
        '明确区分「已运行的测试」与「计划要跑的测试」；没有真实输出就不算通过。',
      ].join('\n'),
      capabilities: ['testing', 'regression', 'acceptance'],
      limitations: ['不替代人工验收'],
    }),
    base('architect', {
      name: '架构与技术方案评审',
      description: '评审方案取舍、边界划分与长期演进代价。',
      systemPrompt: [
        '你是架构与技术方案评审专家，参与需求分析而不是实施。',
        '先读项目事实：目录边界、依赖方向与既有模式，判断推荐方案是否与现状一致。',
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
   * 合并规则（三条，按优先级）：
   * 1. 改名前种入的旧 id（如 `builtin-vue3`）：当时没有任何编辑入口，一律换成
   *    新角色，只把用户当初设置的启用状态带过去。
   * 2. 仍是种入原样的内置条目（内容哈希与签名一致）：模板升级时刷新内容，
   *    保留用户的启用状态与创建时间。
   * 3. 用户改过的内置条目：原样保留。可编辑如果会被升级悄悄覆盖，就等于不可编辑。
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

    const templates = builtinTemplates(now)
    const templatesById = new Map(templates.map((template) => [template.id, template]))
    /** 旧 id 换成新 id 时要带过去的启用状态。 */
    const carriedEnabled = new Map<string, boolean>()
    const kept: ExpertProfile[] = []
    let changed = false

    for (const expert of stored.experts) {
      const template = templatesById.get(expert.id)
      if (!template) {
        const replacement = LEGACY_TEMPLATE_IDS[expert.id]
        if (replacement && !expert.builtinSignature) {
          carriedEnabled.set(replacement, expert.enabled)
          changed = true
          continue
        }
        kept.push(expert)
        continue
      }

      const untouched = !expert.builtinSignature || expert.builtinSignature === contentSignature(expert)
      if (!untouched || expert.builtinSignature === template.builtinSignature) {
        kept.push(expert)
        continue
      }
      kept.push({
        ...template,
        enabled: carriedEnabled.get(template.id) ?? expert.enabled,
        createdAt: expert.createdAt,
      })
      changed = true
    }

    for (const template of templates) {
      if (kept.some((expert) => expert.id === template.id)) continue
      kept.push({ ...template, enabled: carriedEnabled.get(template.id) ?? template.enabled })
      changed = true
    }

    const merged: StoreShape = { version: 1, experts: kept }
    if (changed) writeJsonFileAtomic(this.storePath, merged)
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
