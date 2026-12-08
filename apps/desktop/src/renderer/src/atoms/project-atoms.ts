import { atom } from 'jotai'
import type { ProjectInfo } from '@nioma/protocol'

export const projectsAtom = atom<ProjectInfo[]>([])
export const activeProjectIdAtom = atom<string | null>(null)

/**
 * 重新拉取项目列表写入 `projectsAtom`。
 *
 * `projectsAtom` 没有推送通道，只在侧栏挂载时拉一次。凡是绕过它直接调
 * `window.nioma.projects.*` 的地方（导入、归档、移除）都必须走这里，
 * 否则侧栏会停在旧列表上，直到组件被卸载重挂才更新。
 *
 * 读取失败时清空而不是抛出：侧栏少几行项目，好过整块渲染炸掉。
 */
export const refreshProjectsAtom = atom(null, async (_get, set): Promise<ProjectInfo[]> => {
  try {
    const list = await window.nioma.projects.list()
    set(projectsAtom, list)
    return list
  } catch {
    set(projectsAtom, [])
    return []
  }
})

/**
 * 导入项目目录的唯一入口：原生选择框 → 落盘 → 刷新列表 → 选中新项目。
 *
 * 首次引导里必须用它，不能只调 `window.nioma.projects.add()`：引导界面
 * 出现时侧栏已经挂载过了（那时还没有项目，列表是空的），导入完如果不写原子，
 * 用户看到的仍是空列表，得切一次 chat 再切回 agent 让侧栏重新挂载才会出现。
 *
 * 用户在原生选择框里取消时返回 null，列表与选中项都不动。
 */
export const addProjectAtom = atom(null, async (_get, set): Promise<ProjectInfo | null> => {
  const project = await window.nioma.projects.add()
  if (!project) return null
  await set(refreshProjectsAtom)
  set(activeProjectIdAtom, project.id)
  return project
})
