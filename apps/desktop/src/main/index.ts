import './bootstrap'
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { IPC } from '@nioma/protocol'
import type { RuntimeEvent } from '@nioma/protocol'
import { registerAgentIpc } from './ipc/agent'
import { registerProjectIpc } from './ipc/projects'
import { registerChannelIpc } from './ipc/channels'
import { AgentRuntimeClient } from './runtime/agent-runtime-client'
import { ChannelService } from './services/channel-service'
import { ProjectSessionStore } from './services/project-session-store'
import { SessionLog } from './services/session-log'
import { registerSessionIpc } from './ipc/session'
import { registerFileIpc } from './ipc/files'
import { registerMemoryIpc } from './ipc/memory'
import { registerSkillIpc } from './ipc/skill'
import { FileService } from './services/file-service'
import { MemoryStore } from './services/memory-store'
import { SkillStore } from './services/skill-store'
import { FileSecretStore } from './storage/file-secret-store'
import { webSearch } from './services/web-search'
import { cleanSpillDirs } from './services/tool-governance'
import { getConfigDir } from './config-paths'

const runtime = new AgentRuntimeClient()

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Nioma',
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    if (url === win.webContents.getURL()) return

    const devUrl = process.env.ELECTRON_RENDERER_URL
    if (devUrl && url.startsWith(devUrl)) return
    if (url.startsWith('file://')) return

    event.preventDefault()
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url)
    }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

app.whenReady().then(() => {
  // Housekeeping: drop spill directories older than 7 days.
  cleanSpillDirs(join(getConfigDir(), 'spill'))

  const channelService = new ChannelService(new FileSecretStore())
  const projectStore = new ProjectSessionStore()
  const sessionLog = new SessionLog()
  const fileService = new FileService()
  const memoryStore = new MemoryStore()
  const skillStore = new SkillStore()

  ipcMain.handle(IPC.PING, () => 'pong')
  ipcMain.handle(IPC.RUNTIME_STATE, () => runtime.getState())
  registerChannelIpc(channelService)
  const agentEvents: RuntimeEvent[] = []
  const runSessions = new Map<string, string>()
  runtime.onHostRequest(async (request) => {
    switch (request.method) {
      case 'webSearch':
        return webSearch(request.payload.query, request.payload.maxResults)
    }
  })
  runtime.onEvent((event) => {
    agentEvents.push(event)
    if (agentEvents.length > 1000) agentEvents.shift()

    if (event.type === 'run.started') {
      runSessions.set(event.runId, event.sessionId)
    }

    if (event.type === 'run.finished') {
      const sessionId = runSessions.get(event.runId) ?? 'default'
      runSessions.delete(event.runId)
      sessionLog.appendTurnEnd(sessionId, {
        id: event.runId,
        text: event.text ?? '',
        status: event.status === 'running' ? 'failed' : event.status,
        changes: event.changes ?? [],
        steps: event.steps ?? [],
      })
    }
  })
  registerAgentIpc(
    channelService,
    projectStore,
    runtime,
    () => agentEvents.splice(0),
    sessionLog,
    memoryStore,
    skillStore,
  )
  registerProjectIpc(projectStore)
  registerSessionIpc(sessionLog, projectStore, channelService)
  registerFileIpc(projectStore, fileService)
  registerMemoryIpc(memoryStore)
  registerSkillIpc(skillStore)

  createWindow()

  runtime.start().catch((error: unknown) => {
    console.error('[AgentRuntime] failed to start', error)
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  void runtime.stop()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
