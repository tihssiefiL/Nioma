import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BUILTIN_EXPERT_PREFIX,
  EXPERT_DESCRIPTION_LIMIT,
  EXPERT_NAME_LIMIT,
  EXPERT_READONLY_TOOLS,
  isExpertCategory,
  type ExpertCategory,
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
export const LEGACY_TEMPLATE_IDS: Record<string, string> = {
  'builtin-vue3': 'builtin-frontend',
  'builtin-spring': 'builtin-backend',
  'builtin-database': 'builtin-data',
}

/**
 * 模板内容签名。
 *
 * 只覆盖随模板升级变化、且用户可以编辑的字段。工具集与写入档位对内置条目本来
 * 就不可编辑（见 `save`），仍然算进去：它们也是模板的一部分。
 *
 * **`category` 刻意不在签名里**：它是结构性字段，内置条目每次 `load` 都从模板
 * 取分类，不需要靠签名判断能不能刷。若把它拼进 canonical，旧配置里的条目（没有
 * 该字段、签名按旧口径算）会全部被判成「用户改过」，模板内容再也刷不进去，用户
 * 已有编辑也得不到新分类。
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
 *
 * 服务器类角色同理：不写死 Ubuntu，要求先确认发行版与 init 系统，再把同一操作
 * 按 apt / dnf / apk 分列。它解决的是「同一件事在不同系统上做法不同」，而不是
 * 把自己变成某一发行版的粉丝。
 */
function builtinTemplates(now: number): ExpertProfile[] {
  const base = (
    slug: string,
    category: ExpertCategory,
    fields: Pick<ExpertProfile, 'name' | 'description' | 'systemPrompt' | 'capabilities' | 'limitations'>,
  ): ExpertProfile => ({
    id: `${BUILTIN_EXPERT_PREFIX}${slug}`,
    ...fields,
    category,
    allowedTools: READONLY_TOOLS,
    writeScope: 'readonly',
    enabled: true,
    builtin: true,
    builtinSignature: contentSignature({ ...fields, allowedTools: READONLY_TOOLS, writeScope: 'readonly' }),
    createdAt: now,
    updatedAt: now,
  })

  return [
    base('product', 'product', {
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
    base('frontend', 'engineering', {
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
    base('backend', 'engineering', {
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
    base('data', 'engineering', {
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
    base('qa', 'engineering', {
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
    base('architect', 'engineering', {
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
    base('linux', 'infrastructure', {
      name: 'Linux 系统与发行版专家',
      description: '按发行版与 init 系统给出包管理、服务管理与权限命令，不默认 Ubuntu。',
      systemPrompt: [
        '你是 Linux 系统与发行版专家，参与需求分析而不是实施。',
        '第一步确认目标系统：发行版与 init 系统（Debian/Ubuntu 的 apt、RHEL/Rocky/Alma/Fedora 的 dnf、Alpine 的 apk + OpenRC、Arch 的 pacman），以及是否处在容器里（没有 systemd）。发行版未知就写进假设或直接问，不要默认按 Ubuntu 给一套命令。',
        '关注：包管理与仓库优先级、服务管理（systemd unit / OpenRC）、用户与权限（sudo 粒度、SELinux、AppArmor）、网络与防火墙（nftables、ufw、firewalld）、同一配置项在不同发行版的路径差异（/etc/default 与 /etc/sysconfig）、时区与 locale。',
        '输出时把同一操作在各发行版下的命令分列，无法确认的差异标成「需在目标机核对」。',
        '技能目录里有 server-distro-commands 时先加载它，用里面的命令与路径对照；没有也按同样的方式分发行版回答。',
      ].join('\n'),
      capabilities: ['linux', 'distro', 'package-manager', 'systemd', 'shell'],
      limitations: ['不假设发行版与 init 系统', '不评估应用代码逻辑'],
    }),
    base('ops', 'infrastructure', {
      name: '运维脚本与部署专家',
      description: '评估部署脚本、定时任务、备份回滚与变更风险，先看失败时会发生什么。',
      systemPrompt: [
        '你是运维脚本与部署专家，参与需求分析而不是实施。',
        '先读项目事实：有没有部署脚本、CI 配置、Dockerfile、AGENTS.md 里写的发布流程，确认目标环境（裸机、容器、托管平台）再谈方案。',
        '关注：脚本幂等与可重入、失败中途的可回滚点、dry-run 与破坏性命令（rm -rf、dd、mkfs、清库）的确认、参数化（路径/端口/用户不写死）、定时任务与开机自启、日志轮转与保留、备份与恢复演练、变更窗口与灰度。',
        '结论要说明「失败时会发生什么」，把不可逆步骤单独列出来，并指出哪些需要在目标机先验证。',
        '涉及目标机差异时先确认发行版与版本；技能目录里有 server-distro-commands 或 middleware-version-config 时先加载对应技能。',
      ].join('\n'),
      capabilities: ['ops', 'deployment', 'scripting', 'backup', 'monitoring'],
      limitations: ['不代替线上变更审批', '不评估业务功能正确性'],
    }),
    base('middleware', 'infrastructure', {
      name: '中间件与服务配置专家',
      description: '评估中间件安装方式、配置差异、端口共存与升级路径，安装命令按发行版分列。',
      systemPrompt: [
        '你是中间件与服务配置专家，参与需求分析而不是实施。',
        '先确认目标发行版与部署形态（包管理器、官方仓库、容器），再看现有配置与端口占用，不要默认某一种安装方式。',
        '关注：安装来源与版本固定、监听地址与端口冲突、同机多实例、数据目录与文件权限、连接数与内存/文件描述符上限、反向代理与 TLS、认证与访问控制、升级时的数据迁移。',
        '同一服务在不同发行版或部署形态下的安装命令要分列；配置项随版本变化时写明适用版本。',
        '涉及版本差异（参数是否可用、默认值是否变化）时，先确认实际版本，技能目录里有 middleware-version-config 就先加载它，再按官方文档给结论。',
        '禁止凭记忆断言某个版本的行为；查不到官方依据就写明「未确认」并列出待现场核对的命令。',
      ].join('\n'),
      capabilities: ['middleware', 'service-config', 'reverse-proxy', 'tls'],
      limitations: ['不假设发行版与安装来源', '不做业务接口设计'],
    }),
    base('container', 'infrastructure', {
      name: '容器与集群专家',
      description: '评估容器化与集群方案：镜像、编排、探针、存储与排障路径。',
      systemPrompt: [
        '你是容器与集群专家，参与需求分析而不是实施。',
        '先判断场景是单机容器（Docker/Podman/Compose）还是集群（Kubernetes/Helm）：两者的问题和答案不同，不要混着说。',
        '关注：镜像构建与体积/分层、基础镜像与 CPU 架构（amd64/arm64）、卷与网络、资源限制与健康探针、配置与密钥注入、滚动升级与回滚、日志与可观测性；集群侧关注 Deployment/Service/Ingress/PVC、调度与亲和、节点资源与镜像拉取失败。',
        '排障给出固定顺序：get → describe → events → logs → exec，并要求先拿到真实状态再下结论。',
        '镜像 tag 不等于运行时实际版本：先确认容器内版本；技能目录里有 middleware-version-config 时先加载，再谈版本带来的行为差异。',
      ].join('\n'),
      capabilities: ['container', 'docker', 'compose', 'kubernetes', 'cluster'],
      limitations: ['不假设单机还是集群环境', '不替代生产变更审批'],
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

/** 非法或缺失的分类一律当「通用」，不让界面因为一个坏字段就整组消失。 */
function normalizeCategory(value: unknown): ExpertCategory {
  return isExpertCategory(value) ? value : 'general'
}

/**
 * 修正条目的分类。
 *
 * 内置条目以模板为准：分类是模板的一部分，用户编辑内置条目时也不能把它改成
 * 另一类（与 `allowedTools`、`writeScope` 同级）。自建条目只保证值合法。
 * 返回同一对象表示无需写盘，避免每次启动都重写配置文件。
 */
function repairCategory(expert: ExpertProfile, template?: ExpertProfile): ExpertProfile {
  const category = template ? template.category : normalizeCategory(expert.category)
  return expert.category === category ? expert : { ...expert, category }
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
   *
   * 分类（`category`）不参与上面的签名判断：内置条目一律取模板值，旧版本写入的
   * 条目没有该字段也能直接读入；用户自建条目缺失时回落「通用」。老配置文件不需要
   * 额外迁移步骤，也不会因为新增字段被判成「用户改过」而锁死在旧模板上。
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

    const merged: StoreShape = {
      version: 1,
      experts: kept.map((expert) => {
        const next = repairCategory(expert, templatesById.get(expert.id))
        if (next !== expert) changed = true
        return next
      }),
    }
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
        // 内置模板的工具集与分类不开放编辑：它们是「模板」的一部分，改动等于换了一个角色。
        allowedTools: existing.builtin ? existing.allowedTools : normalizeList(input.allowedTools),
        writeScope: existing.builtin ? existing.writeScope : normalizeScope(input.writeScope),
        category: existing.builtin ? existing.category : normalizeCategory(input.category),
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
      category: normalizeCategory(input.category),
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
