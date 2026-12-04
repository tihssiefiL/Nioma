import { ipcMain } from 'electron'
import { SKILL_IPC } from '@nioma/protocol'
import type { SkillInfo } from '@nioma/protocol'
import type { SkillStore } from '../services/skill-store'
import type { ProjectSessionStore } from '../services/project-session-store'

export function registerSkillIpc(store: SkillStore, projects: ProjectSessionStore): void {
  ipcMain.handle(SKILL_IPC.LIST, (): SkillInfo[] => {
    const roots = projects.listProjects().map((project) => project.root)
    return store.withProjects(roots).listInfo()
  })
}