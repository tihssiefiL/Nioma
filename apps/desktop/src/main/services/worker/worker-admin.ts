import type { ProjectSessionStore } from '../project-session-store'
import type { PluginManager } from '../plugins/plugin-manager'
import type { SkillStore } from '../skill-store'

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`WORKER_INVALID_INPUT: ${label}不能为空`)
  return value.trim()
}

/** 项目 / 插件 / 技能管理工具：复用现有服务，返回不含密钥的公开视图。 */
export class WorkerAdminTools {
  constructor(
    private readonly deps: {
      store: ProjectSessionStore
      skills: SkillStore
      plugins?: PluginManager
    },
  ) {}

  listPlugins() {
    const snapshot = this.deps.plugins?.list() ?? { plugins: [], errors: [] }
    return {
      plugins: snapshot.plugins.map((plugin) => ({
        id: plugin.manifest.id,
        name: plugin.manifest.name,
        version: plugin.activeVersion,
        description: plugin.manifest.description,
        source: plugin.source,
        status: plugin.status,
        enabled: plugin.enabled,
        permissions: plugin.manifest.permissions ?? {},
        missingConfig: plugin.missingConfig,
        ...(plugin.problem ? { problem: plugin.problem } : {}),
      })),
      errors: snapshot.errors,
    }
  }

  getPlugin(idInput: unknown) {
    if (!this.deps.plugins) throw new Error('WORKER_TOOL_DISABLED: 插件系统不可用')
    const id = text(idInput, '插件 id')
    const detail = this.deps.plugins.get(id)
    return {
      id: detail.info.manifest.id,
      name: detail.info.manifest.name,
      version: detail.info.activeVersion,
      description: detail.info.manifest.description,
      source: detail.info.source,
      status: detail.info.status,
      enabled: detail.info.enabled,
      permissions: detail.info.manifest.permissions ?? {},
      contributes: detail.info.manifest.contributes ?? {},
      configuration: detail.info.manifest.configuration ?? { properties: {} },
      missingConfig: detail.info.missingConfig,
      ...(detail.info.problem ? { problem: detail.info.problem } : {}),
      readme: detail.readme.slice(0, 8000),
    }
  }

  setPluginEnabled(idInput: unknown, enabled: boolean) {
    if (!this.deps.plugins) throw new Error('WORKER_TOOL_DISABLED: 插件系统不可用')
    const id = text(idInput, '插件 id')
    const snapshot = enabled ? this.deps.plugins.enable(id) : this.deps.plugins.disable(id)
    const plugin = snapshot.plugins.find((item) => item.manifest.id === id)
    return {
      id,
      enabled: plugin?.enabled ?? enabled,
      status: plugin?.status,
      permissions: plugin?.manifest.permissions ?? {},
    }
  }

  listPluginPermissions(idInput?: unknown) {
    const list = (this.deps.plugins?.list().plugins ?? []).filter(
      (plugin) => idInput === undefined || plugin.manifest.id === idInput,
    )
    return {
      plugins: list.map((plugin) => ({
        id: plugin.manifest.id,
        enabled: plugin.enabled,
        permissions: plugin.manifest.permissions ?? {},
        configurationFields: Object.entries(plugin.manifest.configuration?.properties ?? {}).map(
          ([key, field]) => ({
            key,
            type: field.type,
            title: field.title,
            required: field.required === true,
            secret: field.type === 'secret',
          }),
        ),
      })),
    }
  }

  listSkills() {
    return {
      skills: this.deps.skills.listInfo().map((skill) => ({
        name: skill.name,
        description: skill.description,
        source: skill.source,
        global: skill.global,
        ...(skill.category ? { category: skill.category } : {}),
        ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
      })),
    }
  }

  getSkill(nameInput: unknown) {
    const name = text(nameInput, '技能名')
    const detail = this.deps.skills.detail(name)
    return {
      name: detail.info.name,
      description: detail.info.description,
      source: detail.info.source,
      global: detail.info.global,
      content: detail.content.slice(0, 16000),
      resources: detail.resources,
    }
  }

  setSkillEnabled(nameInput: unknown, enabled: boolean) {
    const name = text(nameInput, '技能名')
    const detail = this.deps.skills.detail(name)
    if (detail.info.source === 'builtin' && false) {
      // 内置技能同样支持全局开关；保留分支防御未来只读来源。
    }
    this.deps.skills.setGlobal(name, enabled)
    return { name, global: enabled }
  }

  setSessionSkills(sessionId: string, skillsInput: unknown) {
    if (!Array.isArray(skillsInput) || skillsInput.some((item) => typeof item !== 'string')) {
      throw new Error('WORKER_INVALID_INPUT: skills 应为字符串数组')
    }
    const skills = [...new Set((skillsInput as string[]).map((item) => item.trim()).filter(Boolean))].slice(0, 30)
    const session = this.deps.store.getSession(sessionId)
    if (!session) throw new Error('WORKER_TASK_NOT_FOUND: 会话不存在')
    this.deps.store.updateSession(sessionId, { skillPins: skills })
    return { sessionId, skills }
  }
}
