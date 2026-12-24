import { basename } from 'node:path'
import { BrowserWindow, dialog, ipcMain } from 'electron'
import {
  describeError,
  GRANT_IPC,
  type DirectoryGrantAnswer,
  type DirectoryGrantPickResult,
} from '@nioma/protocol'
import type { SessionDirGrantService } from '../services/session-dir-grants'
import { toReal } from '../services/workspace'

/** 原生选择器选过的目录：10 分钟内可作为授权答复的候选根。 */
const PICK_TTL_MS = 10 * 60_000

function assertSessionId(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('会话 ID 无效')
  return value
}

/**
 * 临时目录授权 IPC（P0-B1）。
 *
 * 渲染层只能：查看列表、撤销、打开原生选择器、答复一条**主进程已挂起**的请求。
 * 有效授权只由主进程在用户答复后创建（`SessionDirGrantService.respond`），
 * 且答复里的目录必须是已登记项目或刚通过原生选择器选过的目录——伪造的路径
 * 会被过滤掉，不会变成有效授权。
 */
export function registerGrantIpc(grants: SessionDirGrantService): void {
  const picked = new Map<string, number>()

  const rememberPicked = (root: string): void => {
    const now = Date.now()
    for (const [key, expiresAt] of picked) {
      if (expiresAt <= now) picked.delete(key)
    }
    picked.set(root, now + PICK_TTL_MS)
  }

  ipcMain.handle(GRANT_IPC.LIST, (_event, sessionId: unknown) => {
    return grants.list(assertSessionId(sessionId))
  })

  ipcMain.handle(GRANT_IPC.PENDING, (_event, sessionId: unknown) => {
    return grants.pendingFor(assertSessionId(sessionId))
  })

  // 授权前预览（B1.1）：按最新项目登记表给出每个候选目录的实际权限，不创建授权。
  ipcMain.handle(
    GRANT_IPC.PREVIEW,
    (_event, roots: unknown, mode: unknown, confirmUnregisteredGit: unknown) => {
      const list = Array.isArray(roots)
        ? roots.filter((item): item is string => typeof item === 'string')
        : []
      return grants.previewVerdicts({
        roots: list,
        mode: mode === 'write' ? 'write' : 'read',
        ...(confirmUnregisteredGit === true ? { confirmUnregisteredGit: true } : {}),
      })
    },
  )

  ipcMain.handle(GRANT_IPC.REVOKE, (_event, sessionId: unknown, id: unknown): boolean => {
    const sid = assertSessionId(sessionId)
    if (typeof id !== 'string' || !id) throw new Error('授权 ID 无效')
    return grants.revoke(sid, id)
  })

  ipcMain.handle(GRANT_IPC.PICK, async (): Promise<DirectoryGrantPickResult> => {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const result = window
      ? await dialog.showOpenDialog(window, {
          title: '选择要临时授权的目录',
          properties: ['openDirectory', 'multiSelections'],
        })
      : await dialog.showOpenDialog({
          title: '选择要临时授权的目录',
          properties: ['openDirectory', 'multiSelections'],
        })
    if (result.canceled) return { roots: [] }
    const roots: DirectoryGrantPickResult['roots'] = []
    for (const filePath of result.filePaths) {
      try {
        const real = toReal(filePath)
        rememberPicked(real)
        roots.push({ root: real, name: basename(real) || real })
      } catch {
        // 不可解析的路径直接跳过，不进入候选。
      }
    }
    return { roots }
  })

  ipcMain.handle(GRANT_IPC.RESPOND, (_event, id: unknown, answer: unknown): boolean => {
    if (typeof id !== 'string' || !id) throw new Error('授权请求 ID 无效')
    if (typeof answer !== 'object' || answer === null) {
      throw new Error(describeError('GRANT_INVALID', '答复格式无效'))
    }
    const raw = answer as Partial<DirectoryGrantAnswer>
    const decision = raw.decision
    if (decision !== 'approved' && decision !== 'denied' && decision !== 'cancelled') {
      throw new Error(describeError('GRANT_INVALID', '未知的答复'))
    }
    if (decision !== 'approved') {
      return grants.respond(id, { decision })
    }
    // 只接受「已登记项目」或「刚通过原生选择器选过」的目录：渲染层伪造的路径
    // 不会变成有效授权。
    const allowed = new Set<string>()
    for (const candidate of grants.candidates()) {
      try {
        allowed.add(toReal(candidate.root))
      } catch {
        // 忽略不可解析的候选
      }
    }
    const now = Date.now()
    for (const [root, expiresAt] of picked) {
      if (expiresAt > now) allowed.add(root)
    }
    const roots = Array.isArray(raw.roots)
      ? raw.roots.filter((item): item is string => typeof item === 'string')
      : []
    const accepted = roots
      .map((root) => {
        try {
          return toReal(root)
        } catch {
          return ''
        }
      })
      .filter((root) => root !== '' && allowed.has(root))
    if (accepted.length === 0) {
      return grants.respond(id, {
        decision: 'denied',
      })
    }
    const mode = raw.mode === 'write' ? 'write' : 'read'
    const scope = raw.scope === 'turn' ? 'turn' : 'session'
    const files = Array.isArray(raw.files)
      ? raw.files.filter((item): item is string => typeof item === 'string')
      : undefined
    return grants.respond(id, {
      decision: 'approved',
      roots: accepted,
      mode,
      scope,
      ...(files ? { files } : {}),
      // B1.1：未登记 Git 仓库的写权限必须由用户显式确认；这里只透传用户的
      // 明确勾选，裁决仍由 SessionDirGrantService 按最新项目登记表做出。
      ...(raw.confirmUnregisteredGit === true ? { confirmUnregisteredGit: true } : {}),
    })
  })
}
