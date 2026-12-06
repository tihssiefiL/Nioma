import type { ProjectInfo } from '@nioma/protocol'

/**
 * 侧栏项目分组：手动归档的项目收进折叠的「归档」组。
 *
 * 项目没有自动归档规则（不像会话有 30 天阈值），所以这里只看 `archived`
 * 显式标记；缺省和 `false` 都算最近列表。
 */
export function splitProjects(projects: ProjectInfo[]): {
  recent: ProjectInfo[]
  archived: ProjectInfo[]
} {
  return {
    recent: projects.filter((project) => project.archived !== true),
    archived: projects.filter((project) => project.archived === true),
  }
}

/**
 * Agent 会话必须绑定项目，所以要有一个「默认项目」：优先最近列表里的第一个，
 * 只有在项目全被归档时才回落到归档组里的第一个。
 */
export function pickActiveProject(projects: ProjectInfo[]): ProjectInfo | undefined {
  return projects.find((project) => project.archived !== true) ?? projects[0]
}
