import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLUGIN_FILE_EXTENSION, PLUGIN_IPC } from '@nioma/protocol'
import type {
  PluginCloneInput,
  PluginCloneResult,
  PluginConfigInput,
  PluginConfigState,
  PluginDetail,
  PluginDiscoveredSource,
  PluginExportResult,
  PluginImportPreview,
  PluginInstallInput,
  PluginSnapshot,
} from '@nioma/protocol'
import type { PluginManager } from '../services/plugins/plugin-manager'
import { discoverProjectPlugins, type DiscoverProject } from '../services/plugins/discover'
import { clonePluginArchiveToProject } from '../services/plugins/clone'
import {
  assertWorkspaceWritable,
  isWorkspacePending,
  workspaceRootOf,
} from '../services/workspace-authorization'
import type { CoreIpcHandler, CoreIpcRouter } from '../core/ipc-router'
import type { PlatformDialogs } from '../core/platform'

export interface PluginIpcOptions {
  /** 可发现的插件项目列表（扫描各项目 plugins/ 下的插件目录）；缺省不发现。 */
  listProjects?: () => DiscoverProject[]
}

function assertId(value: unknown, message: string): string {
  if (typeof value !== 'string' || !value) throw new Error(message)
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function registerPluginIpc(
  manager: PluginManager,
  router: CoreIpcRouter,
  dialogs: PlatformDialogs,
  documentsDir: string,
  options: PluginIpcOptions = {},
): void {
  const handle = (channel: string, handler: (...args: any[]) => unknown): void => {
    router.handle(channel, handler as CoreIpcHandler)
  }
  handle(PLUGIN_IPC.LIST, (): PluginSnapshot => manager.list())

  handle(PLUGIN_IPC.GET, (_event, id: unknown): PluginDetail => {
    return manager.get(assertId(id, '插件 ID 无效'))
  })

  handle(PLUGIN_IPC.PREVIEW_IMPORT, (_event, path: unknown): PluginImportPreview => {
    if (typeof path !== 'string' || !path) throw new Error('插件路径无效')
    return manager.previewImport(path)
  })

  handle(PLUGIN_IPC.INSTALL, (_event, input: unknown): PluginSnapshot => {
    if (!isRecord(input)) throw new Error('安装参数无效')
    if (typeof input.path !== 'string' || !input.path) throw new Error('插件路径无效')
    const enable = input.enable
    if (enable !== undefined && typeof enable !== 'boolean') throw new Error('启用状态参数错误')
    let projectIds: string[] | undefined
    if (input.projectIds !== undefined) {
      if (
        !Array.isArray(input.projectIds) ||
        input.projectIds.some((item) => typeof item !== 'string')
      ) {
        throw new Error('项目列表参数错误')
      }
      projectIds = input.projectIds as string[]
    }
    const payload: PluginInstallInput = {
      path: input.path,
      ...(enable !== undefined ? { enable } : {}),
      ...(projectIds !== undefined ? { projectIds } : {}),
    }
    return manager.install(payload)
  })

  // 导出走系统保存对话框：主进程生成内容，取消则不写盘。
  handle(PLUGIN_IPC.EXPORT, async (_event, id: unknown): Promise<PluginExportResult> => {
    const pluginId = assertId(id, '插件 ID 无效')
    const { fileName, data } = manager.exportArchive(pluginId)
    const { canceled, filePath } = await dialogs.showSaveDialog({
      title: '导出插件',
      defaultPath: join(documentsDir, fileName),
      filters: [
        {
          name: 'Nioma 插件',
          extensions: [PLUGIN_FILE_EXTENSION.replace(/^\./, '')],
        },
      ],
    })
    if (canceled || !filePath) return { saved: false }
    writeFileSync(filePath, data)
    return { saved: true, path: filePath }
  })

  handle(PLUGIN_IPC.UNINSTALL, (_event, id: unknown): PluginSnapshot => {
    return manager.uninstall(assertId(id, '插件 ID 无效'))
  })

  handle(PLUGIN_IPC.ENABLE, (_event, id: unknown): PluginSnapshot => {
    return manager.enable(assertId(id, '插件 ID 无效'))
  })

  handle(PLUGIN_IPC.DISABLE, (_event, id: unknown): PluginSnapshot => {
    return manager.disable(assertId(id, '插件 ID 无效'))
  })

  handle(
    PLUGIN_IPC.SET_PROJECT_ENABLED,
    (_event, projectId: unknown, pluginId: unknown, enabled: unknown): PluginSnapshot => {
      if (typeof projectId !== 'string' || !projectId.trim()) throw new Error('项目 ID 无效')
      if (typeof pluginId !== 'string' || !pluginId.trim()) throw new Error('插件 ID 无效')
      if (enabled !== null && typeof enabled !== 'boolean') {
        throw new Error('项目启用状态参数错误')
      }
      return manager.setProjectEnabled(projectId, pluginId, enabled)
    },
  )

  handle(PLUGIN_IPC.GET_CONFIG, (_event, id: unknown): PluginConfigState => {
    return manager.getConfig(assertId(id, '插件 ID 无效'))
  })

  handle(
    PLUGIN_IPC.UPDATE_CONFIG,
    (_event, id: unknown, input: unknown): PluginConfigState => {
      const pluginId = assertId(id, '插件 ID 无效')
      if (!isRecord(input)) throw new Error('配置参数无效')
      const payload: PluginConfigInput = {}

      if (input.values !== undefined) {
        if (!isRecord(input.values)) throw new Error('配置值参数错误')
        const values: Record<string, string | number | boolean> = {}
        for (const [key, value] of Object.entries(input.values)) {
          if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
            values[key] = value
          } else {
            throw new Error('配置值参数错误')
          }
        }
        payload.values = values
      }
      if (input.secrets !== undefined) {
        if (!isRecord(input.secrets)) throw new Error('敏感配置参数错误')
        const secrets: Record<string, string> = {}
        for (const [key, value] of Object.entries(input.secrets)) {
          if (typeof value !== 'string') throw new Error('敏感配置参数错误')
          secrets[key] = value
        }
        payload.secrets = secrets
      }
      if (input.clearSecrets !== undefined) {
        if (
          !Array.isArray(input.clearSecrets) ||
          input.clearSecrets.some((item) => typeof item !== 'string')
        ) {
          throw new Error('清除敏感配置参数错误')
        }
        payload.clearSecrets = input.clearSecrets as string[]
      }
      return manager.updateConfig(pluginId, payload)
    },
  )

  // 「导入本地目录」：只选目录，不建任何东西；取消返回 null。
  handle(PLUGIN_IPC.PICK_DIRECTORY, async (): Promise<string | null> => {
    const result = await dialogs.showOpenDialog({ properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0]) return null
    return result.filePaths[0]
  })

  // 项目里发现的插件目录（Agent 用插件创建器生成到 plugins/<slug>/）：只读发现，
  // 导入仍走 previewImport → 用户确认。
  handle(PLUGIN_IPC.DISCOVER, (): PluginDiscoveredSource[] => {
    const projects = (options.listProjects?.() ?? []).filter((project) => !isWorkspacePending(project))
    return discoverProjectPlugins(
      projects.map((project) => ({ ...project, root: workspaceRootOf(project) })),
    )
  })

  // 复制为自定义插件：把白名单导出内容写到项目 plugins/<dir>/ 作为本地副本，
  // 之后可在对话里修改，再回插件中心「导入」。
  handle(PLUGIN_IPC.CLONE, (_event, input: unknown): PluginCloneResult => {
    if (!isRecord(input)) throw new Error('复制参数无效')
    if (typeof input.id !== 'string' || !input.id) throw new Error('插件 ID 无效')
    if (typeof input.projectId !== 'string' || !input.projectId) throw new Error('项目 ID 无效')
    const project = options.listProjects?.().find((item) => item.id === input.projectId)
    if (!project) throw new Error('项目不存在，请刷新项目列表')
    // 复制插件会写入项目 plugins/ 目录：必须取得项目根写授权（只读项目拒绝）。
    assertWorkspaceWritable(project as never, '复制插件到项目')
    const payload: PluginCloneInput = { id: input.id, projectId: project.id }
    const { data } = manager.exportArchive(payload.id)
    const takenIds = manager.list().plugins.map((item) => item.manifest.id)
    return clonePluginArchiveToProject({
      archive: data,
      sourceId: payload.id,
      projectId: project.id,
      projectRoot: workspaceRootOf(project as never),
      takenIds,
    })
  })
}
