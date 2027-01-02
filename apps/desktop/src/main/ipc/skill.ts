import { SKILL_IPC } from '@nioma/protocol'
import type {
  SkillDetail,
  SkillImportInstallInput,
  SkillImportPreview,
  SkillInfo,
  SkillMetaInput,
  SkillOpenResourceResult,
} from '@nioma/protocol'
import type { SkillStore } from '../services/skill-store'
import { installSkillImport, parseSkillImport } from '../services/skill-import'
import type { ProjectSessionStore } from '../services/project-session-store'
import { isWorkspacePending, workspaceRootOf } from '../services/workspace-authorization'
import type { CoreIpcRouter } from '../core/ipc-router'
import type { PlatformOpener } from '../core/platform'

export function registerSkillIpc(
  store: SkillStore,
  projects: ProjectSessionStore,
  router: CoreIpcRouter,
  opener: PlatformOpener,
): void {
  // 库管理页：用户 + 内置 + 所有项目的遗留技能（过渡期只读展示，供一键迁库）。
  router.handle(SKILL_IPC.LIST, (): SkillInfo[] => {
    // 待重新绑定的项目不扫描原工作区技能目录（不自动读取原工作区文件）。
    const roots = projects
      .listProjects()
      .filter((project) => !isWorkspacePending(project))
      .map((project) => workspaceRootOf(project))
    return store.withProjects(roots).listInfo()
  })

  router.handle(SKILL_IPC.IMPORT_PARSE, (_event, path: unknown): SkillImportPreview => {
    if (typeof path !== 'string' || !path) throw new Error('文件路径无效')
    return parseSkillImport(path, store)
  })

  router.handle(SKILL_IPC.IMPORT_INSTALL, (_event, input: unknown): SkillInfo => {
    const record = (input ?? {}) as Partial<SkillImportInstallInput>
    if (typeof record.path !== 'string' || !record.path) throw new Error('文件路径无效')
    if (record.projectIds !== undefined && !Array.isArray(record.projectIds)) {
      throw new Error('项目列表参数错误')
    }
    const info = installSkillImport(
      {
        path: record.path,
        ...(typeof record.global === 'boolean' ? { global: record.global } : {}),
        ...(record.conflict ? { conflict: record.conflict } : {}),
        ...(typeof record.newName === 'string' ? { newName: record.newName } : {}),
        ...(typeof record.category === 'string' ? { category: record.category } : {}),
        ...(Array.isArray(record.tags) ? { tags: record.tags.filter((t): t is string => typeof t === 'string') } : {}),
      },
      store,
    )

    // 安装时勾选的项目：追加引用（不复制实体）。
    for (const projectId of record.projectIds ?? []) {
      if (typeof projectId !== 'string' || !projectId) continue
      const project = projects.getProject(projectId)
      if (!project) continue
      const refs = new Set(project.skillRefs ?? [])
      refs.add(info.name)
      projects.setSkillRefs(projectId, [...refs])
    }

    return info
  })

  router.handle(SKILL_IPC.DETAIL, (_event, name: unknown): SkillDetail => {
    if (typeof name !== 'string' || !name) throw new Error('技能名称无效')
    return store.detail(name)
  })

  router.handle(SKILL_IPC.READ_RESOURCE, (_event, name: unknown, resource: unknown): string => {
    if (typeof name !== 'string' || !name) throw new Error('技能名称无效')
    if (typeof resource !== 'string' || !resource) throw new Error('资源路径无效')
    return store.loadResource(name, resource)
  })

  // 用系统默认程序打开资源：路径同样由宿主在技能目录内解析，渲染层不碰绝对路径。
  // 不抛错而返回结果：系统里没有能打开该类型的程序是常见情况，应当告知而不是报错。
  router.handle(
    SKILL_IPC.OPEN_RESOURCE,
    async (_event, name: unknown, resource: unknown): Promise<SkillOpenResourceResult> => {
      if (typeof name !== 'string' || !name) throw new Error('技能名称无效')
      if (typeof resource !== 'string' || !resource) throw new Error('资源路径无效')
      const absolute = store.resolveResourcePath(name, resource)
      const message = await opener.openPath(absolute)
      return { ok: message === '', message }
    },
  )

  router.handle(SKILL_IPC.SET_GLOBAL, (_event, name: unknown, global: unknown): void => {
    if (typeof name !== 'string' || !name) throw new Error('技能名称无效')
    if (typeof global !== 'boolean') throw new Error('启用状态参数错误')
    store.setGlobal(name, global)
  })

  router.handle(SKILL_IPC.SET_META, (_event, name: unknown, meta: unknown): SkillInfo => {
    if (typeof name !== 'string' || !name) throw new Error('技能名称无效')
    const record = (meta ?? {}) as Partial<SkillMetaInput>
    return store.setMeta(name, {
      ...(typeof record.category === 'string' ? { category: record.category } : {}),
      ...(Array.isArray(record.tags)
        ? { tags: record.tags.filter((tag): tag is string => typeof tag === 'string') }
        : {}),
    })
  })

  router.handle(SKILL_IPC.REMOVE, (_event, name: unknown): void => {
    if (typeof name !== 'string' || !name) throw new Error('技能名称无效')
    store.remove(name)
    // 清理引用与指定：删技能不留悬空名（运行时本就跳过，这里让 UI 也干净）。
    for (const project of projects.listProjects()) {
      if (project.skillRefs?.includes(name)) {
        projects.setSkillRefs(
          project.id,
          project.skillRefs.filter((item) => item !== name),
        )
      }
    }
    for (const session of projects.listAllSessions()) {
      if (session.skillPins?.includes(name)) {
        projects.updateSession(session.id, {
          skillPins: session.skillPins.filter((item) => item !== name),
        })
      }
    }
  })
}