import './bootstrap'
import { join } from 'node:path'
import { app, BrowserWindow, globalShortcut, ipcMain, nativeTheme, shell } from 'electron'
import { IPC } from '@nioma/protocol'
import type { RuntimeEvent, ShortcutState } from '@nioma/protocol'
import { installAppMenu } from './app-menu'
import { registerAgentIpc } from './ipc/agent'
import { registerAttachmentIpc } from './ipc/attachments'
import { registerProjectIpc } from './ipc/projects'
import { registerChannelIpc } from './ipc/channels'
import { AgentRuntimeClient } from './runtime/agent-runtime-client'
import { ChannelService } from './services/channel-service'
import { ProjectSessionStore } from './services/project-session-store'
import { SessionLog } from './services/session-log'
import { registerSessionIpc } from './ipc/session'
import { SessionTodoStore } from './services/session-todo-store'
import { registerFileIpc } from './ipc/files'
import { registerMemoryIpc } from './ipc/memory'
import { registerSkillIpc } from './ipc/skill'
import { applyNativeTheme, registerUiIpc, resolveTheme } from './ipc/ui'
import { registerClipboardIpc } from './ipc/clipboard'
import { FileService } from './services/file-service'
import { MemoryStore } from './services/memory-store'
import { SkillStore } from './services/skill-store'
import { UiPrefsStore } from './services/ui-prefs-store'
import { FileSecretStore } from './storage/file-secret-store'
import { webSearch } from './services/web-search'
import { cleanSpillDirs, SPILL_MAX_AGE_MS } from './services/tool-governance'
import { cleanProcessRegistries } from './services/process-registry'
import { InteractionBroker } from './services/interaction-broker'
import { AttachmentService } from './services/attachment-service'
import { getConfigDir } from './config-paths'

const runtime = new AgentRuntimeClient()

/** System-wide summon hotkey: works even when Nioma is hidden or unfocused. */
const SUMMON_ACCELERATOR = 'Alt+Space'
let mainWindow: BrowserWindow | null = null
let summonRegistered = false

function summonWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function windowBackgroundColor(): string {
  return resolveTheme() === 'dark' ? '#0f1115' : '#f5f6f8'
}

/** Links from chat markdown open in the system browser / mail client. */
function isExternalUrl(url: string): boolean {
  return url.startsWith('https://') || url.startsWith('http://') || url.startsWith('mailto:')
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Nioma',
    // macOS chrome lives inside the app: no native title bar; the traffic
    // lights park in the sidebar's drag strip (see .titlebar-drag).
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 16 } }
      : {}),
    backgroundColor: windowBackgroundColor(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) {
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
    if (isExternalUrl(url)) {
      void shell.openExternal(url)
    }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  return win
}

app.whenReady().then(() => {
  // Menu bar identity first: the menu must exist before any window gets
  // focus, otherwise the default "Electron" menu flashes for a frame.
  installAppMenu()

  // Housekeeping: drop spill directories and process ledgers older than 7 days.
  cleanSpillDirs(join(getConfigDir(), 'spill'))
  cleanProcessRegistries(join(getConfigDir(), 'processes'), SPILL_MAX_AGE_MS)

  const channelService = new ChannelService(new FileSecretStore())
  const projectStore = new ProjectSessionStore()
  const sessionLog = new SessionLog()
  const fileService = new FileService()
  const memoryStore = new MemoryStore()
  const skillStore = new SkillStore()
  const uiPrefs = new UiPrefsStore()
  const todoStore = new SessionTodoStore()
  const attachmentService = new AttachmentService()

  // Theme must be applied before the window exists so the first paint and
  // native dialogs match; preload also bootstraps data-theme synchronously.
  applyNativeTheme(uiPrefs.get().theme)
  registerUiIpc(uiPrefs)
  registerClipboardIpc()

  ipcMain.handle(IPC.PING, () => 'pong')
  ipcMain.handle(IPC.RUNTIME_STATE, () => runtime.getState())
  ipcMain.handle(
    IPC.SHORTCUT_STATE,
    (): ShortcutState => ({ accelerator: SUMMON_ACCELERATOR, registered: summonRegistered }),
  )
  registerChannelIpc(channelService)
  const agentEvents: RuntimeEvent[] = []
  const runSessions = new Map<string, string>()
  const interactions = new InteractionBroker({
    emit: (event) => {
      agentEvents.push(event)
      if (agentEvents.length > 1000) agentEvents.shift()
    },
  })
  runtime.onHostRequest(async (request) => {
    switch (request.method) {
      case 'webSearch':
        return webSearch(request.payload.query, request.payload.maxResults)
      case 'approval':
      case 'askUser':
        return interactions.handleHostRequest(request)
    }
  })
  runtime.onEvent((event) => {
    agentEvents.push(event)
    if (agentEvents.length > 1000) agentEvents.shift()

    if (event.type === 'run.started') {
      runSessions.set(event.runId, event.sessionId)
    }

    if (event.type === 'run.finished') {
      // Nothing may keep waiting on a dialog after its run ended.
      interactions.cancelRun(event.runId)
      const sessionId = runSessions.get(event.runId)
      runSessions.delete(event.runId)
      // Unknown runs have no session to attribute. 'default' is deletable
      // now, so dropping the turn-end beats writing into a phantom log.
      if (sessionId) {
        sessionLog.appendTurnEnd(sessionId, {
          id: event.runId,
          text: event.text ?? '',
          status: event.status === 'running' ? 'failed' : event.status,
          changes: event.changes ?? [],
          steps: event.steps ?? [],
          usage: event.usage,
        })
      }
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
    fileService,
    interactions,
    attachmentService,
  )
  registerProjectIpc(projectStore)
  registerAttachmentIpc(attachmentService, projectStore)
  registerSessionIpc(
    sessionLog,
    projectStore,
    channelService,
    todoStore,
    interactions,
    attachmentService,
  )
  registerFileIpc(projectStore, fileService)
  registerMemoryIpc(memoryStore)
  registerSkillIpc(skillStore, projectStore)

  mainWindow = createWindow()
  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(windowBackgroundColor())
    }
  })
  summonRegistered = globalShortcut.register(SUMMON_ACCELERATOR, summonWindow)
  if (!summonRegistered) {
    console.warn(`[Shortcut] failed to register ${SUMMON_ACCELERATOR} (already taken?)`)
  }

  runtime.start().catch((error: unknown) => {
    console.error('[AgentRuntime] failed to start', error)
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
  })
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
})

app.on('before-quit', () => {
  void runtime.stop()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
