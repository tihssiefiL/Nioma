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
 * Agent 会话必须绑定项目，所以要有一个「默认项目」。
 *
 * 优先**最近有活动的**未归档项目（`updatedAt` 由主进程在会话每次更新时推进，
 * 见 ProjectSessionStore.updateSession），而不是列表里第一个：项目多了以后，
 * “最早导入的那个”几乎总不是用户想继续的那个。列表顺序本身不变，只是默认
 * 选中项按活动挑，侧栏不会因聊天而重新排序。
 *
 * 没有任何活动差异（同一毫秒、或旧数据没存时间）时保持列表顺序，选中项不会
 * 在两次启动之间无意义地跳动。项目全被归档时才回落到归档组里的第一个。
 */
export function pickActiveProject(projects: ProjectInfo[]): ProjectInfo | undefined {
  const recent = projects.filter((project) => project.archived !== true)
  if (recent.length === 0) return projects[0]
  return recent.reduce((best, project) =>
    (project.updatedAt ?? 0) > (best.updatedAt ?? 0) ? project : best,
  )
}
