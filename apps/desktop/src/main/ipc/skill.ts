import { ipcMain } from 'electron'
import { SKILL_IPC } from '@nioma/protocol'
import type { SkillInfo } from '@nioma/protocol'
import type { SkillStore } from '../services/skill-store'

export function registerSkillIpc(store: SkillStore): void {
  ipcMain.handle(SKILL_IPC.LIST, (): SkillInfo[] => store.listInfo())
}