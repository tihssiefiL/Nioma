import { backgroundTest } from './bootstrap'
import { hangLogEnabled, startHangLog, tracePhase } from './services/hang-log'
import { PiManager } from './services/pi-manager'
import { augmentShellPath } from './services/shell-path'
import { registerPiSdk } from './ipc/pi-sdk'
import { startExperimentalRustCore } from './rust-core/experiment'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, nativeImage, nativeTheme, net, Notification, screen, shell, webContents } from 'electron'
import { AGENT_IPC, AGENT_PUSH, IPC, deriveTurnError, describeError, pickChannelModel, providerRequiresKey, resolveTaskResult, summarizeTaskPlan, toRemoteRunError, toRemoteTaskResult } from '@nioma/protocol'
import {
  ANALYSIS_PUSH,
  DEFAULT_SHORTCUTS,
  DEFAULT_UI_SCALE,
  FILE_PUSH,
  formatAccelerator,
  GRANT_PUSH,
  LIBRARY_PUSH,
  MEMORY_PUSH,
  PROJECT_PUSH,
  SESSION_PUSH,
  PAGE_IPC,
  PAGE_NAV_IPC,
  PAGE_PICK_IPC,
  SHELL_IPC,
  SHELL_PUSH,
  TERMINAL_IPC,
  UI_IPC,
  UI_SCALE_STEP,
  WORKER_PUSH,
  resolveShortcuts,
  sessionScopeOf,
} from '@nioma/protocol'
import type {
  HostRequest,
  MemoryItem,
  PickedElement,
  PageViewLayout,
  PageViewState,
  RuntimeEvent,
  ShellHistory,
  ShortcutState,
  WorkerAccessSnapshot,
} from '@nioma/protocol'
import { installAppMenu } from './app-menu'
import { registerAgentIpc } from './ipc/agent'
import { registerGrantIpc } from './ipc/grants'
import { registerHandoffIpc } from './ipc/handoff'
import { registerAttachmentIpc } from './ipc/attachments'
import { registerReferenceIpc } from './ipc/references'
import { registerProjectIpc } from './ipc/projects'
import { broadcastDataSecurityEvent, registerDataSecurityIpc } from './ipc/data-security'
import { DataSecurityService } from './services/data-security-service'
import {
  backupTaskTestModeEnabled,
  broadcastBackupTaskEvent,
  createBackupTaskTestManager,
  registerBackupTaskTestIpc,
} from './ipc/backup-task'
import { registerExecutionRecordIpc } from './ipc/execution-records'
import { createElectronBackupTaskSpawner } from './storage/backup-task-electron'
import { ExecutionRecordService } from './services/execution-record-service'
import { registerStoreRecoveryIpc } from './ipc/store-recovery'
import { registerChannelIpc } from './ipc/channels'
import { registerCredentialIpc } from './ipc/credentials'
import { AgentRuntimeClient } from './runtime/agent-runtime-client'
import { TerminalRuntimeClient } from './runtime/terminal-runtime-client'
import { ChannelService } from './services/channel-service'
import { ProjectSessionStore } from './services/project-session-store'
import { removeSessionWithChildren } from './services/session-removal'
import { SessionLog } from './services/session-log'
import { recoverWriteJournals } from './services/write-recovery'
import { registerSessionIpc } from './ipc/session'
import { registerLibraryIpc } from './ipc/library'
import { registerScheduleIpc, broadcastSchedules } from './ipc/schedule'
import { broadcastWorkerChanged, registerWorkerIpc } from './ipc/worker'
import { broadcastRemoteChanged, registerRemoteIpc } from './ipc/remote'
import { RemoteConfigStore } from './services/remote/remote-config-store'
import { RemoteRequestStore } from './services/remote/remote-request-store'
import { RemoteInteractionStore } from './services/remote/remote-interaction-store'
import { RemoteIdentityStore } from './services/remote/remote-identity'
import { RemoteService } from './services/remote/remote-service'
import { TurnQueueService } from './services/turn-queue'
import { sessionSendBlockReason } from './services/session-dispatch-guard'
import { canAutoRecover } from './services/turn-recovery'
import { searchSessionsWithIndex } from './services/session-search'
import { SearchIndexService, searchIndexBatchLimitsFromEnv } from './services/search-index-service'
import { StartupTaskQueue } from './services/startup-queue'
import { createElectronIpcRouter } from './ipc/electron-router'
import { createElectronClipboard, createElectronDialogs, createElectronOpener } from './ipc/electron-platform'
import { createElectronAgentTransport } from './ipc/electron-agent-transport'
import { createNodeAgentTransport } from './runtime/node-agent-transport'
import { ipcMetrics } from './services/ipc-metrics'
import { getRendererStats } from './services/renderer-stats'
import { createImageOptimizer, type NativeImageAdapter } from './services/image-optimizer'
import { registerSearchIndexIpc } from './ipc/search-index'
import { buildRemoteSearchResult } from './services/remote/remote-search'
import { hydrateLastRuns } from './services/remote/last-run'
import { remoteSessionVisibility, remoteToolsLockedReason } from './services/remote/remote-session-scope'
import { toRemoteConversationSteps } from './services/remote/remote-steps'
import { currentToolsOf, setGeneralTools } from './services/session-tools'
import { setSessionModel } from './services/session-model'
import { RemoteAttachmentStore } from './services/remote/remote-attachments'
import { bindIrohEndpoint, IrohNetwork } from './services/remote/iroh-network'
import { WorkerConfigStore } from './services/worker/worker-config-store'
import { WorkerTaskStore } from './services/worker/worker-task-store'
import { WorkerAuth } from './services/worker/worker-auth'
import { WorkerService } from './services/worker/worker-service'
import { WorkerMcpServer } from './services/worker/worker-mcp-server'
import { WorkerEventStore } from './services/worker/worker-events'
import { WorkerAuditLog } from './services/worker/worker-audit'
import { createWorkerInteractionPolicy } from './services/worker/worker-policy'
import { startStartupProfile } from './services/startup-profile'
import { startResourceMonitor } from './services/resource-monitor'
import { registerDiagnosticsIpc } from './ipc/diagnostics'
import { registerUpdateIpc } from './ipc/update'
import { collectDiagnostics } from './services/diagnostics'
import { ScheduleStore } from './services/schedule-store'
import { Scheduler } from './services/scheduler'
import { startScheduledRun } from './services/schedule-runner'
import { ProjectTodoStore } from './services/project-todo-store'
import { LibraryService } from './services/library-service'
import { SessionTaskStore } from './services/session-task-store'
import { DelegationService } from './services/delegation-service'
import { buildDelegationBatchSummary, summarizeUsage } from './services/delegation-batch'
import { delegateAgentsHostResult } from './services/host-delegation'
import { AnalysisService } from './services/analysis-service'
import { AnalysisStore } from './services/analysis-store'
import { ShellHistoryStore } from './services/shell-history-store'
import { ExpertStore } from './services/expert-store'
import { registerFileIpc } from './ipc/files'
import { registerGitIpc } from './ipc/git'
import { registerMemoryIpc } from './ipc/memory'
import { registerSkillIpc } from './ipc/skill'
import { registerAnalysisIpc } from './ipc/analysis'
import { registerMcpIpc } from './ipc/mcp'
import { McpStore } from './services/mcp-store'
import { applyNativeTheme, currentUiScale, registerUiIpc, resolveTheme, setUiScale, stepUiScale } from './ipc/electron-ui'
import { registerClipboardIpc } from './ipc/clipboard'
import { registerTerminalIpc } from './ipc/electron-terminal'
import { registerServicesIpc } from './ipc/services'
import { ServiceScanner, readSessionRegistries } from './services/service-registry'
import { TerminalService } from './services/terminal-service'
import { TerminalCloseCoordinator } from './services/terminal-close-coordinator'
import { FileService } from './services/file-service'
import { GitPrefsStore } from './services/git-prefs-store'
import { GitDraftStore } from './services/git-draft-store'
import { GitService } from './services/git-service'
import { GitMessageService } from './services/git-message'
import { UsageService } from './services/usage-service'
import { registerDiskIpc } from './ipc/disk'
import { registerUsageIpc } from './ipc/usage'
import { ProjectWatcher } from './services/project-watcher'
import { isWorkspacePending } from './services/workspace-authorization'
import { MemoryStore } from './services/memory-store'
import { MemoryTurnScopes } from './services/memory-turn-policy'
import { buildRuntimeCrashEvents, dispatchRuntimeCrashEvents } from './services/runtime-crash'
import { RunFinishedSettlement, type RunFinishedEvent } from './services/run-settlement'
import { RunProgressTracker } from './services/run-progress'
import { createMemoryHostHandler } from './services/memory-host'
import { createTaskHostHandler } from './services/task-host'
import { viewerOfSession } from './services/memory-scope'
import { SkillStore } from './services/skill-store'
import { UiPrefsStore } from './services/ui-prefs-store'
import { AnalysisBudgetStore } from './services/analysis-budget-store'
import { resolveWindowPosition } from './services/window-placement'
import { applyWindowState, readWindowState } from './services/window-state'
import { CredentialStore } from './storage/credential-store'
import {
  electronSafeStorage,
  initializeElectronSafeStorage,
} from './storage/electron-safe-storage'
import { webSearch } from './ipc/electron-web-search'
import { PageSessionService } from './ipc/electron-page-session'
import { installPageProtocol, registerPageScheme } from './ipc/electron-page-protocol'
import { resolveBuiltinPluginsDir, resolveBuiltinSkillsDir } from './services/builtin-skills-path'
import { PluginManager } from './services/plugins/plugin-manager'
import { registerPluginIpc } from './ipc/plugin'
import { cleanSpillDirs, SPILL_MAX_AGE_MS } from './services/tool-governance'
import { cleanProcessRegistries } from './services/process-registry'
import { InteractionBroker } from './services/interaction-broker'
import { SessionDirGrantService } from './services/session-dir-grants'
import { ProjectHandoffStore } from './services/project-handoff-store'
import { isInsideBase } from './services/workspace'
import { runDependencyScan } from './services/dependency-scan-host'
import { runSystemOperation } from './services/system-operation'
import { RunSnapshotStore } from './services/run-snapshot'
import { AttachmentService } from './services/attachment-service'
import { appendAudit, configureAuditLogStorage } from './services/audit-log'
import { configureTerminalLogStorage, terminalIssue } from './services/terminal-log'
import { ReferenceService } from './services/reference-service'
import { registerMediaProtocol, registerMediaScheme, type MediaResolver } from './media-protocol'
import { resolveWorkspacePath } from './services/project-workspace'
import { mediaKindFromMime, mediaKindFromPath, type UsageSource } from '@nioma/protocol'
import { getConfigDir } from './config-paths'
import { resolveEncryptedStorageExperiment } from './storage/encrypted-experiment'
import { createRuntimeEventSpoolCipher } from './storage/runtime-spool-encryption'
import { resolveChangeBackupStore } from './storage/change-backup'
import { requestSerializedSingleInstanceLock } from './single-instance'
import { RuntimeEventQueue } from './services/runtime-event-queue'

/**
 * 单实例保护（P1，第三轮）：按数据目录隔离。
 *
 * Electron 的 `requestSingleInstanceLock()` 以 userData 目录为作用域，而
 * bootstrap 已把 userData 按业务数据目录映射为独立路径，所以：
 * - 同一数据目录（开发/正式/NIOMA_HOME 隔离目录）只允许一个主应用实例；
 * - 开发态与正式态、不同隔离测试目录可以同时运行；
 * - utilityProcess / 数据库 worker / Agent 子进程不走这里，不受影响；
 * - 锁由 Electron/Chromium 维持，进程崩溃后自动释放，不靠锁文件存在性判断存活。
 *
 * 必须在 whenReady 之前取得；第二实例在此直接退出，不初始化任何可写服务，
 * 不执行凭据迁移、密钥生成或数据库写入。
 */
// 显式隔离测试逃生门：部分受限 CI/沙箱禁止 Chromium 创建单实例 socket 目录，
// 仅在未打包且显式设置 NIOMA_E2E_SKIP_SINGLE_INSTANCE=1 时跳过锁，不影响正式安装。
const skipSingleInstanceLock =
  !app.isPackaged && process.env.NIOMA_E2E_SKIP_SINGLE_INSTANCE === '1'
const gotSingleInstanceLock =
  skipSingleInstanceLock || requestSerializedSingleInstanceLock(app, app.getPath('userData'))
if (!gotSingleInstanceLock) app.quit()

/**
 * H2：桌面 Agent 传输开关。默认 utilityProcess（Electron）；设置
 * NIOMA_AGENT_TRANSPORT=node 时改用 child_process.fork 独立 Node 运行时
 * （可用 NIOMA_AGENT_NODE_BINARY 指定 Node 二进制，缺省复用 Electron 二进制 + ELECTRON_RUN_AS_NODE）。
 */
const agentTransportMode = process.env.NIOMA_AGENT_TRANSPORT === 'node' ? 'node' : 'electron'
const runtime = new AgentRuntimeClient({
  transport: agentTransportMode === 'node'
    ? createNodeAgentTransport(process.env, {
        ...(process.env.NIOMA_AGENT_NODE_BINARY ? { execPath: process.env.NIOMA_AGENT_NODE_BINARY } : {}),
      })
    : createElectronAgentTransport(),
  entry: join(__dirname, 'agent-runtime.js'),
  args: [
    ...(process.env.NIOMA_DEV === '1' && !app.isPackaged ? ['--nioma-inspect-prompts'] : []),
    ...(hangLogEnabled() ? ['--nioma-hang-log'] : []),
  ],
})
/** 终端宿主：按需启动，空闲 30 秒由 TerminalService 回收。 */
const terminalRuntime = new TerminalRuntimeClient()
/** 页面能力后端：顶层持有，退出钩子与宿主分发共用同一实例。 */
const pageService = new PageSessionService()
/** 终端关闭协调器：whenReady 后创建，关窗/退出/重载/移除项目共用。 */
let terminalCoordinator: TerminalCloseCoordinator | null = null
/** 终端输入区是否持有焦点：持有时摘掉菜单加速键，把按键交还给终端。 */
let terminalFocused = false
/** 退出协调已放行 / 收尾已完成：放行后关窗不再二次协调。 */
let quitApproved = false
let quitCleanupDone = false

/** 截图写入会话生成目录；返回相对路径（生成文件面板按它展示）。 */
function savePageScreenshot(
  attachments: AttachmentService,
  sessionId: string,
  png: Buffer,
): string {
  const fileName = `page-screenshot-${Date.now()}.png`
  const target = attachments.generatedFilePath(sessionId, fileName)
  writeFileSync(target, png)
  return fileName
}

/** Fan out a main → renderer push to every open window. */
function pushToRenderers(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

// 必须在 app ready 之前声明自定义协议为标准/安全协议，否则 <video> 会拒绝加载。
registerMediaScheme()
// 本地页面加载协议（page_open path）：同样是 ready 前注册的标准协议。
registerPageScheme()

let mainWindow: BrowserWindow | null = null
/** whenReady 初始化是否已走到创建主窗口：未到时第二实例的唤醒请求先记下。 */
let mainWindowInitialized = false
let pendingWindowWake = false
/**
 * 系统级唤起热键：当前真正注册成功的那一组，null 表示没注册上。
 * 键值本身来自偏好（`shortcuts.summon`），这里只记“实际生效的是什么”。
 */
let registeredSummon: string | null = null
/** 偏好存储；菜单栏的缩放动作没有 IPC 事件可拿，只能从这里读。 */
let uiPrefs: UiPrefsStore | null = null

function summonWindow(): void {
  if (backgroundTest) return
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (!mainWindowInitialized) {
      pendingWindowWake = true
      return
    }
    mainWindow = createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  // 隐藏窗口（hide / 后台驻留）也需要显示后再聚焦。
  mainWindow.show()
  mainWindow.focus()
}

if (gotSingleInstanceLock) {
  // 重复启动：唤醒已有实例的窗口（最小化先 restore，隐藏则 show）。
  app.on('second-instance', () => {
    summonWindow()
  })
}

/** 偏好里生效的唤起热键；偏好还没就绪时回落到出厂键。 */
function summonAccelerator(): string {
  return uiPrefs ? resolveShortcuts(uiPrefs.get().shortcuts).summon : DEFAULT_SHORTCUTS.summon
}

/**
 * 切换全局唤起热键。
 *
 * 先注册新的、成功后再注销旧的：新组合被别的应用占用时旧键仍然可用，
 * 调用方拿到 false 就不落盘——用户不会掉进“设置改了、按了没反应”的状态。
 */
function switchSummon(accelerator: string): boolean {
  if (registeredSummon === accelerator) return true
  const registered = globalShortcut.register(accelerator, summonWindow)
  if (!registered) return false
  if (registeredSummon) globalShortcut.unregister(registeredSummon)
  registeredSummon = accelerator
  return true
}

/** 放手全局热键：录制快捷键时用，避免想录的组合被系统先吃掉。 */
function releaseSummon(): void {
  if (!registeredSummon) return
  globalShortcut.unregister(registeredSummon)
  registeredSummon = null
}

function windowBackgroundColor(): string {
  return resolveTheme() === 'dark' ? '#0f1115' : '#f5f6f8'
}

/** Links from chat markdown open in the system browser / mail client. */
function isExternalUrl(url: string): boolean {
  return url.startsWith('https://') || url.startsWith('http://') || url.startsWith('mailto:')
}

let markResource: ReturnType<typeof startResourceMonitor> | undefined
function createWindow(): BrowserWindow {
  // 上次的窗口尺寸与位置在创建时就恢复，而不是等渲染层挂载后再 resize——
  // 那样会先按出厂尺寸画一帧再跳一次。位置先过一道可见性判断：拔掉外接屏之后
  // 记住的坐标可能落在任何显示器之外，那就不要它，让系统居中。
  const storedBounds = uiPrefs?.get().windowBounds
  const storedState = uiPrefs?.get().windowState
  const storedPosition =
    storedBounds?.x !== undefined && storedBounds?.y !== undefined
      ? resolveWindowPosition(
          {
            x: storedBounds.x,
            y: storedBounds.y,
            width: storedBounds.width,
            height: storedBounds.height,
          },
          screen.getAllDisplays().map((display) => display.workArea),
        )
      : null
  const win = new BrowserWindow({
    ...(backgroundTest ? { show: false, focusable: false } : {}),
    width: storedBounds?.width ?? 1200,
    height: storedBounds?.height ?? 800,
    ...(storedPosition ?? {}),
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
      ...(backgroundTest ? { backgroundThrottling: false } : {}),
      preload: join(__dirname, '../preload/index.js'),
      additionalArguments: process.env.NIOMA_DEV === '1' && !app.isPackaged ? ['--nioma-inspect-prompts'] : [],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  win.on('unresponsive', () => {
    tracePhase('window.unresponsive')
    markResource?.('window.unresponsive')
  })
  win.on('responsive', () => {
    tracePhase('window.responsive')
    markResource?.('window.responsive')
  })
  win.webContents.on('render-process-gone', (_, details) => {
    markResource?.('renderer.gone')
    tracePhase('renderer.gone.' + details.reason, undefined, { exitCode: details.exitCode })
  })

  // 侧栏的 HTML 预览用同一套 `nioma-page://`：主窗口的会话也要装 handler，
  // 否则 iframe 里的相对 CSS/JS 全是 404。installPageProtocol 自带去重。
  installPageProtocol(win.webContents.session)
  // 预览的是不受信的项目内容：子框架一律拒绝权限请求（相机、麦克风、剪贴板、
  // 通知、外链打开），主框架保持装 handler 前的放行行为。
  win.webContents.session.setPermissionRequestHandler(
    (_contents, _permission, callback, details) => {
      callback(details.isMainFrame)
    },
  )

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  // 最大化/全屏是尺寸之外的一层状态，同样在首帧之前还原：双击标题栏（macOS 的
  // Zoom）或进过 native fullscreen 之后关窗，重开应该直接回到那个状态。
  applyWindowState(win, storedState)
  if (storedState === 'fullscreen') {
    // macOS 在窗口还没真正上屏时可能吞掉 setFullScreen；上屏后再确认一次。
    // 此时已在全屏就不动它，不会把一次过渡打成两次。
    win.once('ready-to-show', () => {
      if (!win.isDestroyed() && !win.isFullScreen()) win.setFullScreen(true)
    })
  }

  // 缩放先设好再加载页面：首帧就是用户选的尺寸，不会先按 100% 画一帧。
  // 导航后 Chromium 偶尔会把缩放收回 100%，dom-ready 时再对一次（同值不产生跳动）。
  const applyStoredScale = (): void => {
    if (uiPrefs) win.webContents.setZoomFactor(currentUiScale(uiPrefs) / 100)
  }
  applyStoredScale()
  win.webContents.on('dom-ready', applyStoredScale)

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

  // 窗口尺寸、位置与最大化/全屏记忆：resize/move/缩放/进退全屏都会触发，防抖
  // 500ms 落盘；close 时兜底存一次，崩溃也不至于丢掉最后一次调整。尺寸与位置用
  // getNormalBounds 而不是 getBounds：最大化/全屏时拿到的是还原后的正常尺寸与
  // 位置，不会把放大后的尺寸存成下次启动的窗口大小（放大状态另存 windowState）。
  // 存不上（脏尺寸被校验拒掉）不算致命，跳过。
  let saveBoundsTimer: NodeJS.Timeout | null = null
  // 关窗开始后不再接受状态写入：macOS 退出全屏时还会补发 leave-full-screen，
  // 那一下会把刚存下的 fullscreen 抹成 normal。
  let closing = false
  const saveWindowState = (): void => {
    if (!uiPrefs || win.isDestroyed()) return
    try {
      const { width, height, x, y } = win.getNormalBounds()
      uiPrefs.set({
        windowBounds: { width, height, x, y },
        windowState: readWindowState(win),
      })
    } catch {
      /* 尺寸落盘失败不影响窗口生命周期 */
    }
  }
  const scheduleSaveState = (): void => {
    if (closing) return
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
    saveBoundsTimer = setTimeout(saveWindowState, 500)
  }
  win.on('resize', scheduleSaveState)
  win.on('move', scheduleSaveState)
  win.on('maximize', scheduleSaveState)
  win.on('unmaximize', scheduleSaveState)
  win.on('enter-full-screen', scheduleSaveState)
  win.on('leave-full-screen', scheduleSaveState)
  win.on('close', () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
    // 先存当前状态（此刻 isFullScreen 还是 true），再挂牌停止后续写入。
    saveWindowState()
    closing = true
  })

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  // 关窗协调：有需要确认的终端任务时先弹定向确认，取消则不关窗。
  // allowClose 是这次关窗流程的局部放行标记：关窗后重开的新窗口不会继承。
  let allowClose = false
  win.on('close', (event) => {
    if (allowClose || quitApproved) return
    const coordinator = terminalCoordinator
    if (!coordinator) return
    event.preventDefault()
    void coordinator
      .request({ operation: 'close-window' })
      .then((outcome) => {
        if (!outcome.approved) return
        allowClose = true
        if (!win.isDestroyed()) win.close()
      })
      .catch(() => undefined)
  })

  return win
}

app.whenReady().then(async () => {
  // 第二实例（未取得按数据目录隔离的单实例锁）不进入初始化：
  // 不创建 CredentialStore / 数据库 / 后台服务，不执行任何数据写入。
  if (!gotSingleInstanceLock) return
  // D1：默认记录启动 0–60s 阶段时间线（固定阶段名 + 纯数字）；关闭设 NIOMA_STARTUP_PROFILE=off。
  const profile = process.env.NIOMA_STARTUP_PROFILE !== 'off' ? startStartupProfile() : undefined
  if (profile) Object.assign(globalThis, { __niomaStartupPoints: profile.points })
  // R1：Rust Core 原型仅在显式实验开关下启动（NIOMA_RUST_CORE=1）；默认桌面行为不变。
  // 启动失败只记录日志，不阻断桌面初始化，也不改变现有 IPC 路由与降级路径。
  void startExperimentalRustCore()
  const coreRouter = createElectronIpcRouter()
  const platformOpener = createElectronOpener()
  const platformClipboard = createElectronClipboard()
  const platformDialogs = createElectronDialogs()
  // 从 Finder 启动时主进程 PATH 只有系统目录：先并入登录 Shell 的真实 PATH 与
  // 用户级工具目录（~/.cargo/bin、/opt/homebrew/bin 等），否则环境检测与 Agent
  // bash 工具会把已安装的 rust/cargo 判成缺失。探测失败静默降级，不阻塞启动。
  await augmentShellPath()
  const piManager = new PiManager()
  await piManager.boot()
  profile?.mark('pi.boot')
  // Electron 45 safeStorage：在主进程启动阶段异步初始化并缓存可用性/后端，
  // 后续同步探测只读取缓存，绝不再调用已弃用的同步 safeStorage API。
  await initializeElectronSafeStorage()
  profile?.mark('safeStorage')
  // M9 第十八轮：有限加密存储实验接入，默认关闭。只有显式隔离测试环境才启用；
  // 普通用户/正式安装仍使用既有明文项目存储与会话日志，不迁移任何现有数据。
  // 先于界面偏好解析：隔离实验模式下 ui.json（含草稿）也走统一加密存储。
  const configDir = getConfigDir()
  const encryptionExperiment = resolveEncryptedStorageExperiment({ env: process.env, configDir })
  const encryptedStorageMode =
    encryptionExperiment.storageMode ?? (encryptionExperiment.enabled ? 'encrypted' : 'plaintext')
  if (encryptedStorageMode === 'encrypted') {
    console.info('[storage] 隔离测试加密存储已启用（isolated-test，仅限独立 NIOMA_HOME）')
  } else if (encryptedStorageMode === 'blocked') {
    // 只记录非敏感状态摘要；不回退明文、不自动创建空权威数据。
    console.warn(
      `[storage] 加密存储启动门禁阻止写入：${encryptionExperiment.startup?.decision ?? 'blocked'}（${encryptionExperiment.startup?.code ?? 'UNKNOWN'}）`,
    )
  } else if (process.env.NIOMA_ENCRYPTION_EXPERIMENT === '1') {
    console.warn(`[storage] 加密存储实验未启用：${encryptionExperiment.reason ?? 'unknown'}`)
  }
  // O7：发送前对过大的静态图片做尺寸压缩（GIF/失败/反而更大时自动回退原图）。
  const inlineImageOptimizer = createImageOptimizer(nativeImage as unknown as NativeImageAdapter, {
    disabled: process.env.NIOMA_IMAGE_INLINE_OPTIMIZE === 'off',
  })
  const useEncryptedStorage = encryptedStorageMode !== 'plaintext'
  profile?.mark('storage')
  if (useEncryptedStorage) {
    configureAuditLogStorage(encryptionExperiment.auditLogStorage ?? null)
    configureTerminalLogStorage(encryptionExperiment.terminalLogStorage ?? null)
  } else {
    configureAuditLogStorage(null)
    configureTerminalLogStorage(null)
    startHangLog(__dirname, 'main', app.getVersion())
  }
  try {
    markResource = startResourceMonitor(join(__dirname, 'resource-worker.js'),
      useEncryptedStorage ? undefined : join(configDir, 'logs'), () => runtime.getChildPid(), () => terminalRuntime.getChildPid(), {
        version: app.getVersion(),
        documentsDir: app.getPath('documents'),
        getAppMetrics: () => app.getAppMetrics(),
        showSaveDialog: (options) => dialog.showSaveDialog(options),
        router: coreRouter,
      })
  } catch { console.warn('[resources] monitor unavailable') }
  const uiPrefsStore = new UiPrefsStore(
    join(configDir, 'ui.json'),
    useEncryptedStorage ? encryptionExperiment.uiPrefsStorage : undefined,
  )
  uiPrefs = uiPrefsStore

  /**
   * 菜单必须在任何窗口获得焦点之前存在：macOS 上不给菜单会先闪一帧默认的
   * "Electron" 菜单；Windows/Linux 上不装菜单则整份快捷键失效，而且系统的
   * 默认菜单会把 Ctrl+W 直接当成“关窗口”（进而退出整个进程）。
   *
   * 菜单同时是快捷键的唯一注册点：加速键取自偏好里的覆盖表，
   * 改绑后重建一份就能立刻生效（见 registerUiIpc 的 onShortcutsChanged）。
   * 命令由渲染层执行，主进程不认识预览标签/侧栏/输入焦点这些状态。
   */
  // 设置页录制快捷键期间置真：那一份菜单不挂加速键（见 app-menu.ts）。
  let recordingShortcuts = false

  /** 菜单「重新加载」/「强制重新加载」：先协调终端关闭，放行后再刷新。 */
  const requestReload = async (ignoreCache: boolean): Promise<void> => {
    const coordinator = terminalCoordinator
    if (coordinator) {
      const outcome = await coordinator.request({ operation: 'reload' })
      if (!outcome.approved) return
    }
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : BrowserWindow.getAllWindows()[0]
    if (!win || win.isDestroyed()) return
    if (ignoreCache) win.webContents.reloadIgnoringCache()
    else win.webContents.reload()
  }

  const rebuildMenu = (): void => {
    installAppMenu({
      zoomIn: () => {
        stepUiScale(uiPrefsStore, UI_SCALE_STEP)
      },
      zoomOut: () => {
        stepUiScale(uiPrefsStore, -UI_SCALE_STEP)
      },
      zoomReset: () => {
        setUiScale(uiPrefsStore, DEFAULT_UI_SCALE)
      },
      reload: () => {
        void requestReload(false)
      },
      forceReload: () => {
        void requestReload(true)
      },
      shortcuts: resolveShortcuts(uiPrefsStore.get().shortcuts),
      onCommand: (id) => pushToRenderers(UI_IPC.COMMAND, id),
      suspendAccelerators: recordingShortcuts || terminalFocused,
    })
  }
  rebuildMenu()

  const secretStore = new CredentialStore({ protection: electronSafeStorage })
  // 异步解包/首次生成凭据密钥并预热缓存；后续同步读写复用已解开的密钥。
  await secretStore.initialize()
  profile?.mark('credentials')
  const channelService = new ChannelService(secretStore)
  const projectStore =
    useEncryptedStorage && encryptionExperiment.projectStoreFactory
      ? encryptionExperiment.projectStoreFactory(configDir)
      : new ProjectSessionStore()
  const sessionLog =
    useEncryptedStorage && encryptionExperiment.sessionLog
      ? encryptionExperiment.sessionLog
      : new SessionLog()
  profile?.mark('projects')
  // 执行记录：正式用户可用的本地持久化时间线；开发态默认保留完整调试采集。
  const executionRecordService = new ExecutionRecordService({
    protection: electronSafeStorage,
    devMode: process.env.NIOMA_DEV === '1' && !app.isPackaged,
    projectIdOf: (sessionId) => projectStore.getSession(sessionId)?.projectId,
    sessionExists: (sessionId) => Boolean(projectStore.getSession(sessionId)),
    onPolicyChanged: (policy) => {
      void runtime.setExecutionPolicy(policy).catch(() => undefined)
    },
  })
  runtime.setExecutionRecordPolicyProvider(() => executionRecordService.capturePolicy())
  runtime.onExecutionRecord((message) => executionRecordService.ingest(message.delta))
  profile?.mark('records.begin')
  void executionRecordService.init().then(
    () => profile?.mark('records.end'),
    () => profile?.mark('records.error'),
  )
  registerExecutionRecordIpc(executionRecordService, projectStore, coreRouter, platformDialogs, app.getPath('documents'))
  // P1 可重建搜索索引（派生缓存）：系统保护就绪后启动，任何失败静默回退
  // 既有扫描与账本聚合，不阻塞启动。主进程只发消息，不碰数据库驱动。
  const deferSearchIndex = process.env.NIOMA_SEARCH_INDEX_DEFER !== 'off'
  const searchIndexBatchLimits = searchIndexBatchLimitsFromEnv(process.env)
  const indexService = new SearchIndexService({
    protection: electronSafeStorage,
    sessionIds: () => projectStore.listAllSessions().map((session) => session.id),
    startOnDemand: deferSearchIndex,
    ...(searchIndexBatchLimits ? { batchLimits: searchIndexBatchLimits } : {}),
    ...(encryptedStorageMode === 'encrypted' && encryptionExperiment.rootDir
      ? {
          sessionSource: {
            kind: 'encrypted-append' as const,
            rootDir: encryptionExperiment.rootDir,
          },
        }
      : {}),
  })
  // 所有经 SessionLog.append 落盘的事件（含回退/恢复/交互）都让索引失效（服务内防抖）。
  sessionLog.onAppend((sessionId) => indexService.touch(sessionId))
  if (encryptedStorageMode === 'encrypted') {
    // 加密会话首条事件成功落盘后，把存在性证据记入会话元数据（只读状态安全忽略）。
    sessionLog.onAppend((sessionId) => {
      try {
        if (projectStore.getSession(sessionId)?.logInitialized !== true) {
          projectStore.markSessionLogInitialized(sessionId)
        }
      } catch {
        /* 元数据写入失败不影响已落盘日志；标记文件与注册表仍提供存在性证据 */
      }
    })
  }
  // 密钥/系统保护就绪才启动（并拉一次成员同步）：保护不可用期间搜索/用量走原路径。
  // 首次启动、重试解锁（secretStore.subscribe 状态变为 available）都走这里；重复调用幂等。
  const syncIndex = (allowStart = false): void => {
    // 启动门禁 blocked 时禁用派生索引；加密模式使用 worker 的加密会话来源
    // （只读打开加密日志，不读取明文目录，不落明文副本）。
    if (encryptedStorageMode === 'blocked') return
    if (!secretStore.getStatus().available) return
    // 先登记成员（不启动 worker）；默认延后索引启动，只在首次搜索/用量查询时按需拉起，
    // 避免启动窗口内加载 SQLite 模块与全量重建。NIOMA_SEARCH_INDEX_DEFER=off 回退原行为。
    indexService.sync()
    if (!deferSearchIndex || allowStart) indexService.start()
  }
  syncIndex()
  profile?.mark('index.dispatch')
  secretStore.subscribe((status) => {
    if (status.available) syncIndex(true)
  })
  // 用量账本：run.finished 记账 + 老会话回填，供设置页统计查询。放在这里
  // 以便 git 辅助调用等更早创建的服务也能注入记账回调。
  const usageService = new UsageService({
    store: projectStore,
    channels: channelService,
    log: sessionLog,
    searchIndex: indexService,
  })
  // 异常退出后把已成功写入磁盘、但没赶在 turn/end 记下的改动补回轮次。
  const changeBackupStore = resolveChangeBackupStore({ env: process.env, configDir })
  recoverWriteJournals(join(getConfigDir(), 'backups'), sessionLog, changeBackupStore)
  profile?.mark('journals')
  const scheduleStore =
    useEncryptedStorage && encryptionExperiment.scheduleStoreFactory
      ? encryptionExperiment.scheduleStoreFactory()
      : new ScheduleStore()
  const workerConfigStore = new WorkerConfigStore()
  const workerTaskStore = new WorkerTaskStore()
  projectStore.restoreWorkerActivity(workerTaskStore.list())
  const workerAuth = new WorkerAuth(secretStore)
  let workerService: WorkerService | undefined
  let workerMcpServer: WorkerMcpServer | undefined
  const remoteConfigStore = new RemoteConfigStore()
  const remoteRequestStore = new RemoteRequestStore()
  const remoteInteractionStore = new RemoteInteractionStore()
  const remoteIdentityStore = new RemoteIdentityStore()
  // iroh 网络：端点身份（iroh-identity.json）与状态放在配置目录的 remote/ 下。
  const mobileNetwork = new IrohNetwork(bindIrohEndpoint, join(getConfigDir(), 'remote'), () => broadcastRemoteChanged(coreRouter))
  let remoteService: RemoteService | undefined
  let turnQueue: TurnQueueService | undefined
  const fileService = new FileService()
  // Git 面板：服务只碰项目根，偏好独立落在 git.json，提交信息生成复用已有渠道。
  const gitPrefs = new GitPrefsStore()
  const gitDraftStore = new GitDraftStore(
    join(configDir, 'git-drafts.json'),
    useEncryptedStorage ? encryptionExperiment.gitDraftsStorage : undefined,
  )
  const gitService = new GitService()
  const gitMessages = new GitMessageService(gitService, channelService, fetch, (entry) =>
    usageService.record(entry),
  )
  const memoryStore =
    useEncryptedStorage && encryptionExperiment.memoryStoreFactory
      ? encryptionExperiment.memoryStoreFactory(configDir)
      : new MemoryStore()
  // 运行级记忆写入上限（第四轮 P0，第五轮 P0 收紧）：主进程内存表，按 runId 绑定本轮
  // 用户限定的最大写入范围；模型工具（含子 Agent）不能越过，轮次结束 / 取消 / 停止 /
  // 运行时崩溃 / 会话删除即清理。查询返回显式状态：显式 runId 失效绝不放宽。
  const memoryTurnScopes = new MemoryTurnScopes()
  // 内置技能随应用分发：打包后在 resources/skills，开发时在仓库 resources/skills。
  // 目录只读；首批内置内容 P2 定，机制先就位。
  const builtinSkillsDir = resolveBuiltinSkillsDir(app.getAppPath(), app.isPackaged, process.resourcesPath)
  const skillStore = new SkillStore({
    builtinDir: builtinSkillsDir,
    ...(useEncryptedStorage && encryptionExperiment.skillStorage
      ? { storage: encryptionExperiment.skillStorage }
      : {}),
  })
  // 内置插件同样随应用分发（resources/plugins，只读）；用户导入的插件与配置
  // 落在 ~/.nioma/plugins，凭据走系统保护的 CredentialStore。
  const builtinPluginsDir = resolveBuiltinPluginsDir(app.getAppPath(), app.isPackaged, process.resourcesPath)
  const pluginManager = new PluginManager({
    builtinDir: builtinPluginsDir,
    secrets: secretStore,
    appVersion: app.getVersion(),
  })
  const todoStore =
    useEncryptedStorage && encryptionExperiment.todoStoreFactory
      ? encryptionExperiment.todoStoreFactory()
      : new ProjectTodoStore()
  // 会话任务进度：跟会话目录走，删会话就一起没了；与项目待办刻意分开。
  // 隔离加密模式下走统一加密持久化（不产生明文 tasks.json），blocked 模式显式失败。
  const taskStore =
    useEncryptedStorage && encryptionExperiment.taskStoreFactory
      ? encryptionExperiment.taskStoreFactory()
      : new SessionTaskStore()
  const attachmentService =
    useEncryptedStorage && encryptionExperiment.attachmentsPersistence
      ? new AttachmentService(
          join(configDir, 'sessions'),
          new FileService(),
          encryptionExperiment.attachmentsPersistence,
          inlineImageOptimizer,
        )
      : new AttachmentService(
          join(configDir, 'sessions'),
          new FileService(),
          undefined,
          inlineImageOptimizer,
        )
  // 任务库与提示词模板：任务落在 todoStore 的扩展字段上，模板与独立资源各落一份。
  const libraryService = new LibraryService({
    todos: todoStore,
    attachments: attachmentService,
    projects: projectStore,
    ...(useEncryptedStorage && encryptionExperiment.libraryStorage
      ? { storage: encryptionExperiment.libraryStorage }
      : {}),
  })
  // 远程附件分块上传的临时存储：启动时清空残留临时文件，与桌面附件库共用同一套校验。
  const remoteAttachmentStore = new RemoteAttachmentStore({
    dir: join(getConfigDir(), 'remote-uploads'),
    attachmentService,
    ...(useEncryptedStorage && encryptionExperiment.remoteAttachmentsStorage
      ? { storage: encryptionExperiment.remoteAttachmentsStorage }
      : {}),
  })
  // 页面截图落盘：与生成文件同一目录、同一预览/删除链路。
  // pageService 是模块级实例，attachmentService 在 ready 后才建，所以后置注入。
  pageService.setScreenshotSaver((sessionId, png) =>
    savePageScreenshot(attachmentService, sessionId, png),
  )
  const referenceService =
    useEncryptedStorage && encryptionExperiment.referenceStorage
      ? new ReferenceService(join(configDir, 'sessions'), new FileService(), encryptionExperiment.referenceStorage)
      : new ReferenceService()
  const mcpStore = new McpStore()
  // 子会话派发：子会话是真实会话（自己的记录与 transcript），主会话只拿摘要。
  const delegation = new DelegationService({
    store: projectStore,
    sessionLog,
    runtime,
    channels: channelService,
    memory: memoryStore,
    skills: skillStore,
    plugins: pluginManager,
    todos: todoStore,
    tasks: taskStore,
    attachments: attachmentService,
    // 子 Agent 继承父 run 的记忆写入上限（收窄，不放宽）。只继承有效的父上限；
    // 父 run 无效 / 过期时不登记 → 子 run 的写入被保守拒绝，绝不因此放宽。
    onChildRunStarted: (info) => {
      const parent = memoryTurnScopes.resolve(info.parentSessionId, info.parentRunId)
      if (parent.status === 'valid') {
        memoryTurnScopes.register(info.childSessionId, info.childRunId, parent.ceiling)
      }
    },
  })

  // 需求分析：专家与协调者都是真实子会话，派发复用上面的 delegation；
  // 阶段、版本与审批由主进程判定，模型调不到审批入口。
  const expertStore = new ExpertStore()
  // 宿主预算独立成文件：它是执行上限，不是界面偏好，派发前由主进程读取。
  const analysisBudgetStore = new AnalysisBudgetStore()
  const analysisService = new AnalysisService({
    store: projectStore,
    analysis:
      useEncryptedStorage && encryptionExperiment.analysisStoreFactory
        ? encryptionExperiment.analysisStoreFactory()
        : new AnalysisStore(),
    experts: expertStore,
    delegation,
    channels: channelService,
    onChanged: (push) => pushToRenderers(ANALYSIS_PUSH.CHANGED, push),
    budget: () => analysisBudgetStore.get(),
  })

  // Memory and todo tools are scoped by the running session: an agent session
  // writes into its project bucket, unbound memory stays in the session. The model
  // never chooses a scope, so it cannot write into the wrong project.
  const sessionScope = (sessionId: string): string | undefined => {
    const session = projectStore.getSession(sessionId)
    return session?.mode === 'agent' ? session.projectId || undefined : undefined
  }

  const handleMemoryTool = createMemoryHostHandler({
    memory: memoryStore,
    session: (sessionId) => projectStore.getSession(sessionId),
    notify: (id) => pushToRenderers(MEMORY_PUSH.CHANGED, { id }),
    resolveRun: (sessionId, runId) => memoryTurnScopes.resolve(sessionId, runId),
  })

  const handleTodoTool = (
    request: Extract<
      HostRequest,
      { method: 'todoList' | 'todoAdd' | 'todoToggle' | 'todoRemove' }
    >,
  ): unknown => {
    const { sessionId } = request.payload
    const scope = sessionScope(sessionId)
    const changed = (): void => pushToRenderers(SESSION_PUSH.TODOS_CHANGED, { sessionId })

    switch (request.method) {
      case 'todoList':
        // Drain a pre-existing per-session list before answering.
        todoStore.migrateSession(sessionId, scope)
        // 工具只看摘要：正文与资源只留给库面板，避免把长文本塞进模型上下文。
        return {
          items: todoStore.list(scope).map((item) => ({
            id: item.id,
            text: item.text,
            done: item.done,
            ...(item.projectId ? { projectId: item.projectId } : {}),
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
          })),
        }
      case 'todoAdd': {
        const text = request.payload.text.trim()
        if (!text) throw new Error('待办内容不能为空')
        const item = todoStore.add(scope, text)
        changed()
        return { item }
      }
      case 'todoToggle': {
        const item = todoStore.toggle(scope, request.payload.id)
        changed()
        return { item }
      }
      case 'todoRemove': {
        todoStore.remove(scope, request.payload.id)
        changed()
        return { removed: true }
      }
    }
  }

  const handleTaskTool = createTaskHostHandler({
    projectStore,
    taskStore,
    // 推聚合值而不是整张表：chip 只需要 N/M 和当前步骤，展开时再拉全量。
    notify: (sessionId) => {
      pushToRenderers(SESSION_PUSH.TASK_PROGRESS, taskStore.progress(sessionId))
      remoteService?.conversationChanged(sessionId)
    },
  })

  // 项目目录在磁盘上变了就推给渲染层：文件管理器里删掉的文件必须从目录树里消失。
  const projectWatcher = new ProjectWatcher((notice) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(FILE_PUSH.CHANGED, notice)
    }
  })
  app.on('will-quit', () => projectWatcher.dispose())

  // Theme must be applied before the window exists so the first paint and
  // native dialogs match; preload also bootstraps data-theme synchronously.
  applyNativeTheme(uiPrefsStore.get().theme)
  registerUiIpc(uiPrefsStore, {
    onShortcutsChanged: rebuildMenu,
    onRecordingChanged: (recording) => {
      if (recordingShortcuts === recording) return
      recordingShortcuts = recording
      // 录制期间也放掉全局热键：否则想录回默认的 ⌥Space 时会被系统先抢走。
      if (recording) releaseSummon()
      else if (!switchSummon(summonAccelerator())) {
        console.warn('[Shortcut] failed to restore the summon hotkey after recording')
      }
      rebuildMenu()
    },
    beforeShortcutsChange: (shortcuts) => {
      const wanted = resolveShortcuts(shortcuts).summon
      if (registeredSummon === wanted) return
      if (!switchSummon(wanted)) {
        throw new Error(
          `${formatAccelerator(wanted, process.platform)} 已被系统或其他应用占用，换一组键`,
        )
      }
    },
  })
  registerClipboardIpc(coreRouter, platformClipboard)

  ipcMain.handle(IPC.PING, () => 'pong')
  ipcMain.handle(IPC.RUNTIME_STATE, () => runtime.getState())
  ipcMain.handle(IPC.SHORTCUT_STATE, (): ShortcutState => {
    const accelerator = summonAccelerator()
    return { accelerator, registered: registeredSummon === accelerator }
  })
  ipcMain.handle(IPC.TASK_NOTIFICATION, async (event, status: unknown, preview: unknown) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      return { ok: false, message: '通知窗口不可用' }
    }
    if (!Notification.isSupported()) return { ok: false, message: '当前系统不支持通知' }
    const bodies: Record<string, string> = {
      done: '任务已完成',
      waiting: '任务正在等待你的回复',
      failed: '任务执行失败',
      stopped: '任务已停止',
    }
    const testing = preview === true
    if (
      !testing &&
      (typeof status !== 'string' ||
        !(status in bodies) ||
        mainWindow.isFocused() ||
        mainWindow.webContents.isFocused())
    ) {
      return { ok: false, message: '已跳过' }
    }
    // macOS hides banners from the frontmost app. Step aside so a test is visible.
    const restore = testing && mainWindow.isFocused()
    if (restore) mainWindow.hide()
    const body = testing ? '这是一条测试通知' : bodies[String(status)]
    const shown = await new Promise<boolean>((resolve) => {
      // Avoid doubling the renderer's synthesized cue with macOS's default
      // notification sound; task state cues are the app's single sound source.
      const notice = new Notification({ title: 'Nioma', body, silent: true })
      const timer = setTimeout(() => resolve(true), 600)
      notice.once('failed', () => {
        clearTimeout(timer)
        resolve(false)
      })
      notice.show()
    })
    if (restore) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show()
          mainWindow.focus()
        }
      }, 1400)
    }
    return shown
      ? { ok: true, message: '已发送测试通知' }
      : { ok: false, message: '系统拒绝了通知，请在系统设置里允许 Nioma 或 Electron' }
  })
  registerCredentialIpc(secretStore, coreRouter)
  registerChannelIpc(channelService, coreRouter)
  // 高并发事件队列：按会话合并增量 + 事件数/字节双上限 + 溢出落盘（不静默丢事件）。
  // 隔离加密实验：溢出 spool 使用既有信封加密，文件放在加密根目录；
  // 启动门禁 blocked 时不落盘（只走有界内存），绝不在加密模式下写明文 spool。
  const spoolCipher =
    encryptedStorageMode === 'encrypted' && encryptionExperiment.provider
      ? createRuntimeEventSpoolCipher(encryptionExperiment.provider)
      : null
  const spoolPath =
    encryptedStorageMode === 'encrypted' && encryptionExperiment.rootDir
      ? join(encryptionExperiment.rootDir, 'spool', 'events.spool.enc')
      : encryptedStorageMode === 'plaintext'
        ? join(app.getPath('userData'), 'runtime-event-spool', 'events.jsonl')
        : null
  const agentEvents = new RuntimeEventQueue({
    limit: 2048,
    byteLimit: 4 * 1024 * 1024,
    spoolPath,
    ...(spoolCipher ? { spoolCipher } : {}),
    // 生产用异步批量落盘，避免每条溢出事件同步写盘；读取分块进行。
    writeMode: 'async',
  })
  // 启动时清理旧进程遗留 spool（同进程重建的队列仍可读回），避免旧事件误投递。
  agentEvents.purgeStaleSpool()
  ipcMain.handle(AGENT_IPC.QUEUE_STATS, () => agentEvents.statsSnapshot())
  ipcMain.handle(AGENT_IPC.RESOURCES, () => runtime.getResources())
  /**
   * 统一的入队口：运行时事件、宿主交互事件与恢复快照共用同一条有序队列。
   * 合并/有界策略见 RuntimeEventQueue；原始落盘日志仍在 runtime 侧单独产生。
   */
  // 严格受限的 isolated-test 观察钩子（禁止事件注入）：仅用于真实 Electron E2E
  // 对照队列入队与最终交付顺序/数量；未显式设置测试钩子环境变量时完全不启用。
  const e2eQueueHook =
    encryptedStorageMode === 'encrypted' &&
    process.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE === 'isolated-test' &&
    process.env.NIOMA_E2E_ENCRYPTED_HOOK === '1'
  type E2EEventSummary = { type: string; toolId?: string; status?: string; runId?: string }
  const e2eEnqueued: E2EEventSummary[] = []
  const e2eDelivered: E2EEventSummary[] = []
  const summarizeE2EEvent = (event: RuntimeEvent): E2EEventSummary => ({
    type: event.type,
    ...(event.type === 'run.tool' ? { toolId: event.step.id } : {}),
    ...(event.type === 'run.finished' ? { status: event.status } : {}),
    ...('runId' in event && typeof event.runId === 'string' ? { runId: event.runId } : {}),
  })
  const queueEvent = (event: RuntimeEvent): void => {
    if (e2eQueueHook && e2eEnqueued.length < 50_000) e2eEnqueued.push(summarizeE2EEvent(event))
    remoteService?.conversationChanged(event.sessionId)
    agentEvents.push(event)
  }
  const pollAgentEvents = async (
    ackBatchId?: number,
    clientId?: string,
  ): Promise<import('@nioma/protocol').RuntimeEventPollResult> => {
    const result = await agentEvents.pollAsync(ackBatchId, clientId)
    if (e2eQueueHook && result && 'events' in result) {
      for (const event of result.events) {
        if (e2eDelivered.length < 50_000) e2eDelivered.push(summarizeE2EEvent(event))
      }
    }
    return result
  }
  if (e2eQueueHook) {
    ;(globalThis as Record<string, unknown>).__niomaE2EQueueProbe = {
      reset: () => {
        e2eEnqueued.length = 0
        e2eDelivered.length = 0
      },
      stats: () => agentEvents.statsSnapshot(),
      enqueued: () => [...e2eEnqueued],
      delivered: () => [...e2eDelivered],
    }
  }
  // 进行中轮次的累计快照：渲染层刷新后靠它重建 live 轮次（agent:recover）。
  const runSnapshots = new RunSnapshotStore()
  /**
   * 每会话的执行记录（按命令分条、落盘）。
   *
   * 刻意不进 `agentEvents`：那份队列由渲染层 150ms 轮询拖走，把逐行输出塞进去
   * 会让轮询变成拉日志。这里直接推送 + 单独存一份有界快照，打开面板时能补历史。
   */
  const shellHistory =
    useEncryptedStorage && encryptionExperiment.shellHistoryStoreFactory
      ? encryptionExperiment.shellHistoryStoreFactory()
      : new ShellHistoryStore()
  // 退出前把防抖中的输出刷出去：最后几百毫秒的日志不该丢。
  app.on('will-quit', () => shellHistory.dispose())
  // 退出时收尾事件队列：丢弃未落盘缓冲并清理 spool 文件，不遗留半截明文事件。
  app.on('will-quit', () => {
    void agentEvents.dispose()
  })
  /**
   * 可见页面：渲染层挖洞报矩形，主进程把原生 WebContentsView 贴上去。
   *
   * owner 用回调而不是直接传 window：主窗口会在退出/重开时重建，闭包持有旧引用
   * 会让页面永久贴在已销毁的窗口上。
   */
  pageService.setOwnerWindowAccessor(() => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null))
  pageService.setStateListener((state) => pushToRenderers(PAGE_IPC.STATE, state))
  ipcMain.handle(PAGE_IPC.SET_LAYOUT, (_event, layout: PageViewLayout): void => {
    pageService.applyLayout(layout)
  })
  ipcMain.handle(PAGE_NAV_IPC.NAVIGATE, async (_event, sessionId: unknown, url: unknown): Promise<PageViewState | null> => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    if (typeof url !== 'string') throw new Error('地址无效')
    await pageService.navigate(sessionId, url)
    return pageService.currentState(sessionId)
  })
  ipcMain.handle(PAGE_NAV_IPC.RELOAD, async (_event, sessionId: unknown): Promise<PageViewState | null> => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    await pageService.reload(sessionId)
    return pageService.currentState(sessionId)
  })
  ipcMain.handle(PAGE_NAV_IPC.BACK, async (_event, sessionId: unknown): Promise<PageViewState | null> => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    await pageService.goBack(sessionId)
    return pageService.currentState(sessionId)
  })
  ipcMain.handle(PAGE_NAV_IPC.FORWARD, async (_event, sessionId: unknown): Promise<PageViewState | null> => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    await pageService.goForward(sessionId)
    return pageService.currentState(sessionId)
  })
  ipcMain.handle(PAGE_NAV_IPC.NEW_TAB, async (_event, sessionId: unknown): Promise<PageViewState> => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    return pageService.newTab(sessionId)
  })
  ipcMain.handle(PAGE_NAV_IPC.STATE, (_event, sessionId: unknown): PageViewState | null => {
    if (typeof sessionId !== 'string' || !sessionId) return null
    return pageService.currentState(sessionId)
  })
  ipcMain.handle(
    PAGE_NAV_IPC.SELECT_TAB,
    async (_event, sessionId: unknown, pageId: unknown): Promise<PageViewState | null> => {
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
      if (typeof pageId !== 'string' || !pageId) throw new Error('标签 ID 无效')
      return pageService.selectTab(sessionId, pageId)
    },
  )
  ipcMain.handle(
    PAGE_NAV_IPC.CLOSE_TAB,
    async (_event, sessionId: unknown, pageId: unknown): Promise<PageViewState | null> => {
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
      if (typeof pageId !== 'string' || !pageId) throw new Error('标签 ID 无效')
      await pageService.close(sessionId, pageId)
      return pageService.currentState(sessionId)
    },
  )
  ipcMain.handle(PAGE_PICK_IPC.PICK, async (_event, sessionId: unknown): Promise<PickedElement | null> => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    return pageService.pick(sessionId)
  })
  ipcMain.handle(
    PAGE_PICK_IPC.SET_ANNOTATIONS,
    async (
      _event,
      sessionId: unknown,
      items: unknown,
    ): Promise<number> => {
      if (typeof sessionId !== 'string' || !sessionId) return 0
      const list = Array.isArray(items)
        ? items.filter(
            (item): item is { selector: string; label: string } =>
              typeof item === 'object' &&
              item !== null &&
              typeof (item as { selector?: unknown }).selector === 'string',
          )
        : []
      return pageService.setAnnotations(sessionId, list)
    },
  )
  ipcMain.handle(PAGE_PICK_IPC.CANCEL, async (_event, sessionId: unknown): Promise<boolean> => {
    if (typeof sessionId !== 'string' || !sessionId) return false
    return pageService.cancelPick(sessionId)
  })

  ipcMain.handle(SHELL_IPC.HISTORY, (_event, sessionId: unknown): ShellHistory => {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 无效')
    return shellHistory.get(sessionId)
  })
  const runSessions = new Map<string, string>()
  // 每次 run 的归因信息：渠道/模型/来源在启动时确定，run.finished 写账本时使用。
  const runUsageMeta = new Map<
    string,
    { channelId?: string; provider?: string; modelId?: string; source: UsageSource }
  >()
  /** 会话是否有 run 在跑：渲染层改步骤时需要这道主进程校验，不只靠前端禁用。 */
  const sessionRunning = (sessionId: string): boolean => {
    for (const value of runSessions.values()) if (value === sessionId) return true
    return false
  }
  /** 会话当前活跃轮次 id（没有运行中的轮次时返回 undefined）；远控停止按它精确匹配轮次。 */
  const activeRunOf = (sessionId: string): string | undefined => {
    for (const [runId, value] of runSessions) if (value === sessionId) return runId
    return undefined
  }
  /**
   * 会话是否属于外部接管任务：任务主会话记 workerTaskId，它派发的子会话沿
   * parentSessionId 上溯。用户自己的会话（含手机发起的普通对话）不在此列，
   * 必须照常弹层，不能被外部接管的默认策略自动裁决掉。
   */
  const isWorkerTaskSession = (sessionId: string): boolean => {
    const seen = new Set<string>()
    let session = projectStore.getSession(sessionId)
    while (session && !seen.has(session.id)) {
      if (session.workerTaskId) return true
      seen.add(session.id)
      session = session.parentSessionId ? projectStore.getSession(session.parentSessionId) : undefined
    }
    return false
  }
  /**
   * 外部接管的受限自动策略：每次询问时按当前配置现算，改配置无需重建服务。
   * 只对 restricted_auto 且属于外部任务的会话返回裁决；manual 返回 null（正常弹层），
   * full_auto 走会话级自动模式。
   */
  const workerDecide = (request: HostRequest): { answer: unknown } | null => {
    const workerConfig = workerConfigStore.getConfig()
    const policy = createWorkerInteractionPolicy(
      workerConfig.approvalPolicy,
      (sessionId) => {
        const session = projectStore.getSession(sessionId)
        const project = session ? projectStore.getProject(session.projectId) : undefined
        return project ? [project.root] : []
      },
      isWorkerTaskSession,
      workerConfig.interactionPolicy,
    )
    return policy?.(request) ?? null
  }
  const interactions = new InteractionBroker({
    emit: (event) => {
      queueEvent(event)
      // 交互事件经 broker 直接入队，不经过 runtime.onEvent：在这里同步任务状态。
      if (event.type === 'interaction.requested' || event.type === 'interaction.resolved') {
        workerService?.handleRunEvent(event)
      }
    },
    decide: workerDecide,
    // 交互裁决同时进会话日志：导出/分叉/回退都能带走"这轮为什么被拒"，
    // 而按天分文件的审计日志做不到这一点。fail-safe 由 SessionLog 自己兜。
    onSettled: (record) => {
      sessionLog.appendInteraction(record.sessionId, {
        id: record.interactionId,
        turnId: record.runId,
        kind: record.kind,
        verdict: record.verdict,
        source: record.source,
        ...(record.tool ? { tool: record.tool } : {}),
        ...(record.ruleId ? { ruleId: record.ruleId } : {}),
        ...(record.ruleTitle ? { ruleTitle: record.ruleTitle } : {}),
        ...(record.plan ? { plan: record.plan } : {}),
        ...(record.answers ? { answers: record.answers } : {}),
        ...(record.remoteDevice ? { remoteDevice: record.remoteDevice } : {}),
        ...(typeof record.waitedMs === 'number' ? { waitedMs: record.waitedMs } : {}),
        at: record.at,
      })
    },
  })
  // 后置注入（delegation 建得更早）：让派发的子会话继承父会话的完全自动模式。
  delegation.setInteractions(interactions)

  // 会话级临时目录授权（P0-B1）：只活在内存里，应用重启失效。模型只能发起
  // 请求，用户在弹层里选择目录后才产生有效授权；撤销时立刻通知运行时。
  const sessionDirGrants = new SessionDirGrantService({
    listProjects: () =>
      projectStore.listProjects().map((project) => ({
        id: project.id,
        name: project.name,
        root: project.root,
        ...(project.archived !== undefined ? { archived: project.archived } : {}),
      })),
    emit: (event) => {
      if (event.type === 'requested') pushToRenderers(GRANT_PUSH.REQUESTED, event.request)
      else if (event.type === 'settled') {
        pushToRenderers(GRANT_PUSH.SETTLED, {
          id: event.id,
          sessionId: event.sessionId,
          decision: event.decision,
        })
      } else pushToRenderers(GRANT_PUSH.CHANGED, { sessionId: event.sessionId })
    },
    revokeInRuntime: (sessionId, grantIds) => {
      void runtime.revokeGrants(sessionId, grantIds)
    },
  })

  // 项目转交的结构化记录（ProjectHandoff）：存在通用会话自己的工作目录；
  // 项目身份由主进程按最新项目登记表补全，转交弹层按项目 ID 精确匹配。
  const projectHandoffs = new ProjectHandoffStore({
    listProjects: () =>
      projectStore.listProjects().map((project) => ({
        id: project.id,
        name: project.name,
        root: project.root,
      })),
    // 写入前复核：目标目录必须落在本会话当前有效的目录授权里（依赖扫描用的根
    // 也是从这些授权里来的），模型不能随手填一个路径把内容关联到别的项目。
    isRootAuthorized: (sessionId, realRoot) =>
      sessionDirGrants.active(sessionId).some((grant) => isInsideBase(realRoot, grant.root)),
  })

  // 外部接管：WorkerService 不依赖 MCP，HTTP 服务只是薄适配层。
  workerService = new WorkerService({
    configStore: workerConfigStore,
    tasks: workerTaskStore,
    auth: workerAuth,
    store: projectStore,
    channelService,
    sessionLog,
    memoryStore,
    skillStore,
    plugins: pluginManager,
    mcpStore,
    todoStore,
    taskStore,
    runtime,
    interactions,
    events: new WorkerEventStore(join(getConfigDir(), 'worker-events.json')),
    audit: new WorkerAuditLog(),
    git: gitService,
    serverStatus: () =>
      workerMcpServer?.status() ?? { running: false, address: `http://127.0.0.1:${workerConfigStore.getConfig().port}/mcp` },
    onChanged: () => broadcastWorkerChanged(coreRouter),
  })
  workerMcpServer = new WorkerMcpServer(workerService, app.getVersion(), (accessLog) => {
    pushToRenderers(WORKER_PUSH.ACCESS, {
      clients: workerConfigStore.listClients(),
      accessLog,
    } satisfies WorkerAccessSnapshot)
  })
  const syncWorkerServer = async (): Promise<void> => {
    if (!workerMcpServer) return
    const config = workerConfigStore.getConfig()
    try {
      if (config.enabled) await workerMcpServer.start(config.port)
      else await workerMcpServer.stop()
    } catch (error) {
      // 启动失败原因由 serverStatus 写回设置页快照，不打断应用。
      console.warn('[WorkerMcp] failed to sync server', error)
    }
  }
  // 移动远控：经 iroh 端点向已配对设备提供项目、对话与交互能力。
  // 最后轮次以会话日志恢复（重启后未读、lastRunStatus、失败聚合与通知仍有可靠依据）。
  profile?.mark('hydrate.begin')
  const lastRemoteRuns = new Map<string, string>(
    [...hydrateLastRuns({
      sessionIds: projectStore.listAllSessions().map((session) => session.id),
      readTurns: (sessionId) => sessionLog.readTurns(sessionId),
      readLastRun: (sessionId) => sessionLog.readLastRun(sessionId),
    })].map(([sessionId, info]) => [sessionId, info.id] as const),
  )
  profile?.mark('hydrate.end', lastRemoteRuns.size)
  // 第十六轮：终态结算状态机。区分终态接收/处理中/完整结算/待补偿，按步骤幂等补做；
  // 关键步骤失败保留 pending-recovery 并自动/重复终态补偿，重复/冲突终态不重复投递。
  // 运行进度/无响应诊断：只被动消费既有事件，不额外模型调用/轮询/自动中止。
  const runProgress = new RunProgressTracker()
  // 第二十一轮：终态结算完成后的自动恢复（默认关闭，仅隔离测试显式开启）。
  // 只保存最近若干条终态事件，供 onSettled 判定一次受控恢复机会。
  const finishedEventsForAutoRecovery = new Map<string, RunFinishedEvent>()
  let maybeAutoRecover: ((runId: string) => void) | undefined
  // 仅隔离测试（NIOMA_E2E_RUNTIME_CRASH_HOOK）可通过 fixture 注入一次/多次
  // 终态历史写入失败，用于真实 Electron 验证结算阻断队列与补偿。
  let settlementSessionLogFaultRemaining = 0
  const runSettlement = new RunFinishedSettlement(
    {
      runSessions,
      runUsageMeta,
      interactions,
      sessionDirGrants,
      memoryTurnScopes,
      delegation,
      buildBatchSummary: (input) => buildDelegationBatchSummary(input),
      summarizeUsage,
      scheduler: {
        settle: (runId, ok, note, text, details) =>
          scheduler.settle(runId, ok, note, text, details),
      },
      worker: { settleRun: (event) => workerService?.settleRun(event) },
      recordUsage: ({ event, sessionId, session, usageMeta, childRunMeta }) => {
        if (!event.usage) return true
        const source: UsageSource =
          usageMeta?.source ??
          (session.workerTaskId
            ? 'worker'
            : session.flow === 'analysis' || session.origin === 'child' || session.parentSessionId
              ? 'child'
              : 'user')
        return usageService.record({
          turnId: event.runId,
          sessionId,
          ...(session.projectId ? { projectId: session.projectId } : {}),
          ...(session.mode ? { mode: session.mode } : {}),
          source,
          ...(childRunMeta
            ? {
                parentRunId: childRunMeta.parentRunId,
                batchId: childRunMeta.batchId,
                delegationRole: childRunMeta.role,
              }
            : {}),
          ...(usageMeta?.channelId ? { channelId: usageMeta.channelId } : {}),
          ...(usageMeta?.provider ? { provider: usageMeta.provider } : {}),
          ...(usageMeta?.modelId ? { modelId: usageMeta.modelId } : {}),
          timings: event.timings,
          status: event.status === 'running' ? 'failed' : event.status,
          at: event.startedAt ?? Date.now(),
          ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
          input: event.usage.input,
          output: event.usage.output,
          cacheRead: event.usage.cacheRead,
          cacheWrite: event.usage.cacheWrite,
          ...(event.usage.billing && Number.isFinite(event.usage.billing.amount)
            ? {
                cost: event.usage.billing.amount,
                costCurrency: event.usage.billing.currency,
                costSource:
                  event.usage.billing.source === 'reported'
                    ? 'reported'
                    : event.usage.billing.source === 'official'
                      ? 'official'
                      : 'catalog',
              }
            : {}),
          ...(event.steps && event.steps.length > 0 ? { toolCalls: event.steps.length } : {}),
          ...(event.changes && event.changes.length > 0
            ? { changedFiles: event.changes.length }
            : {}),
        })
      },
      projectStore,
      sessionLog: {
        appendTurnEnd: (sessionId, turn) => {
          if (settlementSessionLogFaultRemaining > 0) {
            settlementSessionLogFaultRemaining -= 1
            throw new Error('injected settlement session log failure')
          }
          return sessionLog.appendTurnEnd(sessionId, turn)
        },
      },
      turnQueue: {
        onRunFinished: (sessionId, status, options) =>
          turnQueue?.onRunFinished(sessionId, status, options),
        captureReleaseToken: (sessionId) => turnQueue?.captureReleaseToken(sessionId) ?? 0,
        // 第十八轮 P0：结算真正完成后释放被阻塞的队列（含补偿成功路径）。
        notifySettled: (sessionId) => turnQueue?.notifySettled(sessionId),
      },
      lastRemoteRuns,
      resolveTaskResult,
      resolveTaskPlan: (sessionId, runId) => taskStore.planForRun(sessionId, runId),
      // 无论首次结算、自动补偿、手动补偿还是重复终态补偿，只要真正进入 settled
      // 就统一同步运行进度（不依赖 renderer 推测结算状态）。
      onSettled: (runId) => {
        runProgress.markSettled(runId)
        maybeAutoRecover?.(runId)
      },
      onDiagnostic: (entry) => {
        if (entry.type === 'conflict') {
          console.error(
            `[RunSettlement] 冲突终态已忽略 run=${entry.runId} expected=${entry.expected} received=${entry.received}`,
          )
        } else if (entry.type === 'step-failed') {
          console.error(
            `[RunSettlement] 结算步骤失败 run=${entry.runId} step=${entry.stepId} critical=${entry.critical} attempt=${entry.attempt}: ${entry.error}`,
          )
        } else if (entry.type === 'step-blocked') {
          console.warn(
            `[RunSettlement] 结算步骤等待依赖 run=${entry.runId} step=${entry.stepId}: ${entry.error}`,
          )
        } else if (entry.type === 'evicted') {
          console.warn(`[RunSettlement] 待恢复记录超过上限已淘汰 run=${entry.runId}: ${entry.error}`)
        } else if (entry.type === 'recovered') {
          console.info(`[RunSettlement] 补偿结算成功 run=${entry.runId}`)
        }
      },
    },
    // 关键历史写入失败时自动做有限轮补偿（只补未完成步骤）；仍失败则留在
    // pending-recovery 供重复终态/诊断处理，不静默吞掉。
    { autoRecoveryDelayMs: 400, maxAutoRecoveryRounds: 2 },
  )
  remoteService = new RemoteService({
    configStore: remoteConfigStore,
    requests: remoteRequestStore,
    identity: remoteIdentityStore,
    worker: workerService,
    records: remoteInteractionStore,
    interactions: {
      listPendingInteractions: () => interactions.listPending(),
      respondRemoteInteraction: (interactionId, response, device) =>
        interactions.respondRemoteInteraction(interactionId, response, device),
    },
    network: () => mobileNetwork.snapshot(),
    onRevoked: (id) => mobileNetwork.revoke(id),
    attachments: remoteAttachmentStore,
    // 会话步骤计划：与桌面 SessionTaskPanel 同一份存储；手机勾选后也推给桌面刷新。
    sessionTasks: {
      list: (sessionId) => taskStore.list(sessionId),
      setStatus: (sessionId, taskId, status) => {
        const item = taskStore.setStatus(sessionId, taskId, status, { editedBy: 'user' })
        pushToRenderers(SESSION_PUSH.TASK_PROGRESS, taskStore.progress(sessionId))
        return item
      },
    },
    // 手机改名 / 星标 / 归档 / 删除：写桌面存储，同时推给桌面窗口；两端立即一致。
    renameSession: (sessionId, title) => {
      const updated = projectStore.renameSession(sessionId, title)
      pushToRenderers(SESSION_PUSH.UPDATED, updated)
      return { id: updated.id, title: updated.title }
    },
    setSessionStarred: (sessionId, starred) => {
      const updated = projectStore.setSessionStarred(sessionId, starred)
      pushToRenderers(SESSION_PUSH.UPDATED, updated)
    },
    setSessionArchived: (sessionId, archived) => {
      const updated = projectStore.setSessionArchived(sessionId, archived)
      pushToRenderers(SESSION_PUSH.UPDATED, updated)
    },
    removeSession: (sessionId) => {
      // 与桌面 REMOVE 同一套级联与清理：子会话一并移除、会话级授权与隐藏页随删。
      const result = removeSessionWithChildren(
        {
          store: projectStore,
          isRunning: sessionRunning,
          analysisBusy: (id) => analysisService.isRunning(id),
          cleanup: (removedId) => {
            memoryStore.clearSession(removedId)
            memoryTurnScopes.clearSession(removedId)
            interactions.clearSession(removedId)
            void pageService.close(removedId).catch(() => undefined)
            // 会话删除：释放运行时内的持久 shell、进程登记表与后台作业。
            void runtime.releaseSession(removedId).catch(() => undefined)
            try {
              attachmentService.removeSessionAttachments(removedId)
              referenceService.removeSession(removedId)
            } catch {
              /* 附加清理失败不阻断会话删除 */
            }
          },
        },
        sessionId,
      )
      if (result.removed.length > 0) {
        void executionRecordService.removeSessions(result.removed).catch(() => undefined)
        pushToRenderers(SESSION_PUSH.REMOVED, result)
      }
      // 手机删会话与桌面 REMOVE 同一套级联：同步清掉这些会话的索引行。
      indexService.remove(result.removed)
      return result
    },
    renameProject: (projectId, name) => {
      const updated = projectStore.renameProject(projectId, name)
      pushToRenderers(PROJECT_PUSH.RENAMED, updated)
      return { id: updated.id, name: updated.name }
    },
    conversations: {
      list: () => {
        const waiting = new Map(interactions.listPending().map((request) => {
          const payload = request.kind === 'approval' ? request.approval :
            request.kind === 'plan' ? request.plan : request.askUser
          return [payload.sessionId, request.interactionId] as const
        }))
        const projects = new Set(projectStore.listProjects().map((project) => project.id))
        return projectStore.listAllSessions()
        .map((session) => ({ session, scope: remoteSessionVisibility(session, projects) }))
        .filter((item): item is { session: (typeof item)['session']; scope: 'project' | 'general' } => item.scope !== null)
        .map(({ session, scope }) => {
          const { id, projectId, title, updatedAt, workerTaskId, workerLabel, starred, archived } = session
          const lastRunId = lastRemoteRuns.get(id)
          // lastRunId 在 run.finished 时更新，对应轮次已落盘：真实终态供手机区分成功/失败/停止。
          const lastTurn = lastRunId ? sessionLog.getTurn(id, lastRunId) : undefined
          const running = sessionRunning(id)
          const activeRunId = activeRunOf(id)
          const pendingId = waiting.get(id)
          // 排队里还有未发出的消息（含暂停队列）：工具开关与模型切换都锁定。
          const queued = turnQueue?.hasPending(id) === true
          // 通用会话：工具开关与锁定状态（运行中 / 停在待处理交互 / 有排队时不能切换）。
          const lockedReason = scope === 'general'
            ? remoteToolsLockedReason({ running, pendingInteraction: pendingId !== undefined, queued })
            : undefined
          return {
            id, projectId, scope, title, updatedAt, running,
            ...(session.channelId ? { channelId: session.channelId } : {}),
            ...(session.modelId ? { modelId: session.modelId } : {}),
            ...(scope === 'general'
              ? {
                  tools: currentToolsOf(session),
                  toolsLocked: lockedReason !== undefined,
                  ...(lockedReason ? { toolsLockedReason: lockedReason } : {}),
                }
              : { autoMode: interactions.isAutoMode(id) }),
            ...(activeRunId ? { activeRunId } : {}),
            ...(starred ? { starred: true } : {}),
            ...(archived !== undefined ? { archived } : {}),
            ...(workerTaskId ? { workerTaskId } : {}),
            ...(workerLabel ? { workerLabel } : {}),
            ...(pendingId ? { pendingInteractionId: pendingId } : {}),
            ...(lastRunId ? { lastRunId } : {}),
            ...(lastTurn ? { lastRunStatus: lastTurn.status } : {}),
            // 结构化任务结果（向后兼容：旧客户端忽略；不含工具输出/敏感路径）。
            ...(lastTurn
              ? {
                  lastTaskResult: toRemoteTaskResult({
                    ...lastTurn,
                    ...(lastTurn.error
                      ? { error: lastTurn.error }
                      : deriveTurnError({ status: lastTurn.status, text: lastTurn.text })
                        ? {
                            error: deriveTurnError({
                              status: lastTurn.status,
                              text: lastTurn.text,
                            })!,
                          }
                        : {}),
                  }),
                }
              : {}),
          }
        })
      },
      turns: (sessionId) => {
        const root = projectStore.getProject(projectStore.getSession(sessionId)?.projectId ?? '')?.root
        const turns = sessionLog.readTurns(sessionId)
        return turns.map(({ id, input, text, status, startedAt, steps, thinkingChars, thinkingRedacted, interactions, attachments, changes, error }, index) => {
          // 历史只附带最近几轮可见思考，避免重复加载整个会话的 sidecar。
          const thinking = index >= turns.length - 3 && thinkingChars && !thinkingRedacted
            ? sessionLog.readThinking(sessionId, id)?.text.slice(-12000) : undefined
          const runError = toRemoteRunError(
            error ??
              deriveTurnError({
                status,
                text,
              }),
          )
          return {
            id, input, text, status, startedAt,
            ...(thinking ? { thinking } : {}),
            ...(runError ? { error: runError } : {}),
            steps: toRemoteConversationSteps(steps),
            decisions: (interactions ?? []).filter((item) => item.kind === 'approval').map((item) => ({
              title: item.ruleTitle ?? item.tool ?? '操作', approved: item.verdict === 'approved',
            })),
            ...(attachments && attachments.length
              ? { attachments: attachments.map(({ id: attachmentId, name, mimeType, size, kind, source, createdAt }) => ({
                  id: attachmentId, name, mimeType, size, kind, source, createdAt,
                })) }
              : {}),
            ...(changes && changes.length
              ? { changes: changes.map((change) => ({
                  path: projectRelativePath(root, change.path),
                  added: change.added,
                  removed: change.removed,
                  ...(change.isNew ? { isNew: true } : {}),
                  hasDiff: typeof change.diff === 'string' && change.diff.length > 0,
                  ...(change.diffTruncated ? { diffTruncated: true } : {}),
                  ...(change.reverted ? { reverted: true } : {}),
                })) }
              : {}),
          }
        })
      },
      turnDetail: (sessionId, turnId) => {
        const turn = sessionLog.getTurn(sessionId, turnId)
        if (!turn) return undefined
        return { status: turn.status, changes: turn.changes, steps: turn.steps, attachments: turn.attachments }
      },
      send: async ({ projectId, sessionId, content, attachmentIds, scope, tools, channelId, modelId }) => {
        const channel = channelService.list()[0]
        const id = sessionId ?? projectStore.createSession({
          ...(scope === 'general'
            // 通用会话：不分配虚拟项目，也不回退到第一个项目；工具开关首轮即生效。
            ? { projectId: '', mode: 'agent' as const, scope: 'general' as const, tools: tools ?? 'auto' }
            : { projectId: projectId ?? '', mode: 'agent' as const }),
          title: '新会话', channelId: channel?.id ?? '',
          modelId: pickChannelModel(channel?.models ?? []),
          // 新建时选定的模型随首轮一起落盘（已由宿主校验过可用性）。
          ...(channelId ? { channelId } : {}),
          ...(modelId ? { modelId } : {}),
        }).id
        try {
          // 草稿附件在会话创建后才落入会话附件库；已有会话的 id 原样返回。
          const resolved = attachmentIds?.length ? remoteAttachmentStore.materialize(id, attachmentIds) : []
          const runId = await agentIpc.send(id, content, resolved)
          return { sessionId: id, runId }
        } catch (error) {
          if (!sessionId && !sessionRunning(id) && !sessionLog.readTurns(id).length) projectStore.removeSession(id)
          throw error
        }
      },
    },
    sessionExists: (id) => !!projectStore.getSession(id),
    runSnapshot: (sessionId) => runSnapshots.forSession(sessionId),
    // 通用会话工具开关与桌面共用同一套服务；手机切换后推给桌面窗口，两端同步。
    setSessionTools: (sessionId, tools, options) => {
      setGeneralTools(
        {
          store: projectStore,
          interactions,
          sessionDirGrants,
          isRunning: sessionRunning,
          hasQueued: (id) => turnQueue?.hasPending(id) === true,
          onUpdated: (updated) => pushToRenderers(SESSION_PUSH.UPDATED, updated),
        },
        sessionId,
        tools,
        options,
      )
    },
    // 项目会话完全自动模式：与桌面输入栏共用一个 broker 开关；手机切换后推给桌面窗口。
    isSessionAutoMode: (sessionId) => interactions.isAutoMode(sessionId),
    setSessionAutoMode: (sessionId, enabled) => {
      const next = interactions.setAutoMode(sessionId, enabled)
      pushToRenderers(AGENT_PUSH.GRANTS, { sessionId })
      return next
    },
    // 停止普通会话当前轮次：sessionId 与 runId 同时匹配才停，不影响下一轮或另一个会话。
    stopSession: (sessionId, runId) => {
      if (activeRunOf(sessionId) !== runId) return false
      void runtime.cancelRun(runId).catch(() => undefined)
      interactions.cancelRun(runId)
      void delegation.cancelForRun(runId)
      remoteService?.conversationChanged(sessionId)
      return true
    },
    // 模型选择：只返回渠道/模型展示信息与可用状态，不含 Key 或完整配置。
    models: () =>
      channelService.list().flatMap((channel) => {
        const available = channel.hasApiKey || !providerRequiresKey(channel.provider)
        return channel.models.map((model) => ({
          channelId: channel.id,
          channelLabel: channel.label,
          provider: channel.provider,
          modelId: model,
          label: model,
          available,
        }))
      }),
    // 切换会话绑定的模型：只改指定会话，不动全局默认值，也不改工具开关。
    // 与桌面 `session:setChannel` 走同一个共享服务（运行中 / 待审批 / 排队中一律拒绝）。
    setSessionModel: (targetId, targetChannelId, targetModelId, options) => {
      const session = projectStore.getSession(targetId)
      if (!session) throw new Error('会话不存在，请刷新会话列表')
      const channel = channelService.list().find((item) => item.id === targetChannelId)
      if (!channel || !channel.models.includes(targetModelId)) {
        throw new Error(describeError('REMOTE_STATE_CHANGED', '模型或渠道已不可用'))
      }
      if (!channel.hasApiKey && providerRequiresKey(channel.provider)) {
        throw new Error(describeError('REMOTE_STATE_CHANGED', '渠道尚未配置凭据'))
      }
      const updated = setSessionModel(
        {
          store: projectStore,
          channelService,
          interactions,
          isRunning: sessionRunning,
          hasQueued: (id) => turnQueue?.hasPending(id) === true,
        },
        targetId,
        {
          channelId: targetChannelId,
          modelId: targetModelId,
          strict: true,
          ...(options.expectedChannelId !== undefined
            ? { expectedChannelId: options.expectedChannelId }
            : {}),
          ...(options.expectedModelId !== undefined ? { expectedModelId: options.expectedModelId } : {}),
        },
      )
      pushToRenderers(SESSION_PUSH.UPDATED, updated)
      return updated
    },
    // 会话排队：桌面与手机共用同一个队列；主进程唯一调度。
    get turnQueue() {
      return turnQueue
    },
    // 会话搜索：只返回该设备可见（同一判定函数）的会话命中；标题与正文都搜。
    // 索引可用时优先走索引（与 searchSessions 逐字段一致），失败/未启用回退原扫描。
    searchSessions: async (input) => {
      const result = await searchSessionsWithIndex(
        {
          store: projectStore,
          log: sessionLog,
          ...(encryptedStorageMode === 'blocked' ? {} : { index: indexService }),
        },
        input.query,
        { limit: 500, perSessionLimit: 4 },
      )
      const hits = result.hits.map((hit) => ({
        sessionId: hit.sessionId,
        sessionTitle: hit.sessionTitle,
        ...(hit.turnId ? { turnId: hit.turnId } : {}),
        field: hit.field,
        snippet: hit.snippet,
      }))
      return buildRemoteSearchResult({
        hits,
        sessions: new Map(projectStore.listAllSessions().map((session) => [session.id, session])),
        projectIds: new Set(projectStore.listProjects().map((project) => project.id)),
        scope: input.scope,
        projectId: input.projectId,
        archived: input.archived,
        includeGeneral: input.includeGeneral,
        offset: input.offset,
        limit: input.limit,
        now: Date.now(),
      })
    },
    hostConfirms: () =>
      sessionDirGrants.listPending().map((view) => ({
        id: view.id,
        sessionId: view.sessionId,
        runId: view.runId,
        expiresAt: view.expiresAt,
        title: '请求访问本机目录',
      })),
    onChanged: () => broadcastRemoteChanged(coreRouter),
    onPairRequest: () => {
      if (Notification.isSupported()) {
        new Notification({ title: 'Nioma · 手机申请配对', body: '请在设置 → 远程连接中核对手机设备码并确认授权。' }).show()
      }
    },
  })
  const mobileService = remoteService
  const syncRemoteServer = (): Promise<void> => mobileNetwork.sync(mobileService)
  runtime.onHostRequest(async (request) => {
    switch (request.method) {
      case 'webSearch':
        return webSearch(request.payload.query, request.payload.maxResults)
      case 'pageOpen':
        return pageService.open(request.payload.sessionId, request.payload)
      case 'pageObserve':
        return pageService.observe(request.payload.sessionId, request.payload.maxElements)
      case 'pageAct':
        return pageService.act(request.payload.sessionId, request.payload)
      case 'pageExtract':
        return pageService.extract(request.payload.sessionId, request.payload)
      case 'pageScreenshot':
        return pageService.screenshot(request.payload.sessionId)
      case 'pageFind':
        return pageService.find(request.payload.sessionId, request.payload)
      case 'pageWait':
        return pageService.waitFor(
          request.payload.sessionId,
          request.payload.condition,
          request.payload.timeoutMs,
        )
      case 'pageEvaluate':
        return pageService.evaluateScript(request.payload.sessionId, request.payload.script)
      case 'pageClose':
        return pageService.close(request.payload.sessionId)
      case 'pageTabs': {
        const { sessionId, action, pageId } = request.payload
        if (action === 'list') return pageService.currentState(sessionId)
        if (action === 'select') {
          if (!pageId) return null
          return pageService.selectTab(sessionId, pageId)
        }
        if (!pageId) return null
        await pageService.close(sessionId, pageId)
        return pageService.currentState(sessionId)
      }
      case 'requestDirectoryGrant': {
        const { sessionId, runId, purpose, mode, scope, files } = request.payload
        return sessionDirGrants.request({
          sessionId,
          runId,
          purpose,
          ...(mode ? { mode } : {}),
          ...(scope ? { scope } : {}),
          ...(files ? { files } : {}),
        })
      }
      case 'systemOperation': {
        const { sessionId, runId, ...operation } = request.payload
        return runSystemOperation(
          { sessionId, runId, ...operation },
          {
            approve: async (approval) => {
              // 一次性审批：noAuto 让 broker 跳过完全自动模式与会话级允许列表，
              // 签名里带 approvalId，下一次操作不会命中旧许可（禁止重放）。
              const answer = (await interactions.handleHostRequest({
                kind: 'request',
                id: approval.approvalId,
                method: 'approval',
                payload: {
                  sessionId: approval.sessionId,
                  runId: approval.runId,
                  toolName: 'system_operation',
                  command: `${approval.executable} ${approval.args.join(' ')}`,
                  cwd: approval.executable,
                  signature: `system-operation:${approval.approvalId}`,
                  rule: {
                    id: 'system-operation',
                    title: approval.action === 'install' ? '安装软件包' : '启动系统服务',
                    reason: approval.summary,
                  },
                  preview: [approval.summary],
                  timeoutMs: 120_000,
                  noAuto: true,
                },
              })) as { decision?: string; source?: string }
              if (answer?.decision === 'once') return 'approved'
              if (answer?.source === 'timeout') return 'timeout'
              if (answer?.source === 'cancelled') return 'cancelled'
              return 'denied'
            },
          },
        )
      }
      case 'dependencyScan':
        return runDependencyScan(request.payload, {
          grants: sessionDirGrants,
          assertReportWritable: (paths) => {
            // 报告写入本会话工作目录；若该目录被登记为项目，Chat 仍然最多只读。
            const decision = sessionDirGrants.checkWriteProtection({
              paths,
              operation: 'create',
            })
            if (!decision.allowed) {
              throw new Error(decision.message ?? '目标受已登记项目保护，拒绝写入')
            }
          },
        })
      case 'projectHandoff': {
        const { sessionId, ...input } = request.payload
        try {
          const handoff = projectHandoffs.record(sessionId, input)
          return { ok: true, handoff }
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }
        }
      }
      case 'projectWriteCheck': {
        // 写入前复核（B1.1）：裁决在主进程按最新项目登记表做出——目录先获写
        // 授权、之后才被导入为项目时，下一次写入会在这里被拒。
        const { sessionId, operation, paths } = request.payload
        const session = projectStore.getSession(sessionId)
        const ownProjectId =
          session && session.mode === 'agent' && sessionScopeOf(session) === 'project'
            ? session.projectId
            : undefined
        const decision = sessionDirGrants.checkWriteProtection({
          paths: Array.isArray(paths) ? paths : [],
          operation,
          ...(ownProjectId ? { ownProjectId } : {}),
        })
        if (decision.allowed) return { allowed: true }
        return {
          allowed: false,
          ...(decision.message ? { message: decision.message } : {}),
          projects: decision.hits.map((hit) => ({
            id: hit.project.id,
            name: hit.project.name,
            root: hit.realRoot,
            relation: hit.relation,
          })),
        }
      }
      case 'approval':
      case 'askUser':
      case 'planApproval':
        return interactions.handleHostRequest(request)
      case 'memoryList':
      case 'memoryAdd':
      case 'memoryUpdate':
      case 'memoryRemove':
        return handleMemoryTool(request)
      case 'todoList':
      case 'todoAdd':
      case 'todoToggle':
      case 'todoRemove':
        return handleTodoTool(request)
      case 'taskList':
      case 'taskPlan':
      case 'taskSetStatus':
      case 'taskClear':
        return handleTaskTool(request)
      case 'delegateAgents':
        return delegateAgentsHostResult(delegation, request.payload)
      case 'auditLog': {
        const entry = request.payload.entry
        if (!entry || typeof entry !== 'object') throw new Error('无效审计事件')
        appendAudit(entry as unknown as Parameters<typeof appendAudit>[0])
        return { ok: true }
      }
      case 'terminalLog': {
        const issue = request.payload.issue
        if (!issue || typeof issue !== 'object') throw new Error('无效终端日志事件')
        terminalIssue(issue as unknown as Parameters<typeof terminalIssue>[0])
        return { ok: true }
      }
      case 'attachmentRead': {
        const { sessionId, attachmentId } = request.payload
        const { attachment, data } = attachmentService.readContent(sessionId, attachmentId)
        return {
          data: data.toString('base64'),
          size: data.length,
          name: attachment.name,
          mimeType: attachment.mimeType,
        }
      }
    }
  })
  const handleRuntimeEvent = (event: RuntimeEvent): void => {
    if (event.type === 'run.finished') tracePhase('finished.received', event.runId)
    if (event.type === 'run.started' || event.type === 'run.finished') markResource?.(event.type)
    runProgress.markRuntimeAlive()
    runProgress.observe(event)
    if (
      (event.type === 'run.delta' && event.delta.text.length > 0) ||
      event.type === 'run.tool' || event.type === 'run.change' ||
      event.type === 'context.compacted' || event.type === 'interaction.resolved'
    ) {
      delegation.markChildProgress(event.runId)
    }
    // 终态进入结算状态机：只有首次接收才向渲染层/队列投递；重复或冲突不再重复投递。
    if (event.type === 'run.finished') {
      runProgress.markSettling(event.runId)
      // 第十八轮：把与本次运行绑定的任务计划闭环摘要并入 outcome，使结算、
      // SessionLog 与渲染层（TurnOutcomeBadge）使用同一份结构化判定依据。
      const boundTasks = taskStore.planForRun(event.sessionId, event.runId)
      try {
        if (taskStore.completeFinalReply(event, boundTasks)) {
          pushToRenderers(SESSION_PUSH.TASK_PROGRESS, taskStore.progress(event.sessionId))
          remoteService?.conversationChanged(event.sessionId)
        }
      } catch (error) {
        console.warn('更新最终汇报步骤失败', error)
      }
      const planSummary = summarizeTaskPlan(
        boundTasks.map((item) => ({ id: item.id, text: item.text, status: item.status, ...(item.blockReason ? { blockReason: item.blockReason } : {}) })),
        boundTasks.find((item) => item.goal?.trim())?.goal,
      )
      const finishedEvent =
        planSummary === undefined
          ? event
          : {
              ...event,
              outcome: {
                toolFailureCount: 0,
                unresolvedFailures: 0,
                unresolvedTools: [],
                unresolvedDetails: [],
                verification: 'not-run' as const,
                ...(event.outcome ?? {}),
                taskPlan: planSummary,
              },
            }
      // 必须在 handle 之前登记：onSettled 在 handle 内同步触发，自动恢复
      // 需要按 runId 取到本次终态事件。
      if (finishedEventsForAutoRecovery.size > 32) {
        const oldest = finishedEventsForAutoRecovery.keys().next().value
        if (typeof oldest === 'string') finishedEventsForAutoRecovery.delete(oldest)
      }
      finishedEventsForAutoRecovery.set(event.runId, finishedEvent)
      tracePhase('settlement.begin', event.runId)
      const finished = runSettlement.handle(finishedEvent)
      tracePhase('settlement.end.' + finished.status, event.runId)
      // 结算真正完成（含自动/手动/重复终态补偿）时由 settlement.onSettled 统一通知
      // runProgress.markSettled；这里不再自行标记，避免补偿成功却漏同步进度。
      if (finished.notify) {
        runSnapshots.observe(finishedEvent)
        queueEvent(finishedEvent)
        tracePhase('finished.queued', event.runId)
      }
      return
    }
    // 执行记录只用于展示：不进轮询队列，直接推给渲染层并写入本会话的落盘记录。
    if (event.type === 'shell.command.start') {
      const started = shellHistory.begin(event.sessionId, {
        id: event.commandId,
        command: event.command,
        source: event.source,
        startedAt: event.startedAt,
      })
      pushToRenderers(SHELL_PUSH.COMMAND, {
        sessionId: event.sessionId,
        kind: 'start',
        entry: started.entry,
        dropped: started.dropped,
      })
      return
    }

    if (event.type === 'shell.output') {
      const appended = shellHistory.append(event.sessionId, event.commandId, event.chunk)
      if (!appended) return
      pushToRenderers(SHELL_PUSH.COMMAND, {
        sessionId: event.sessionId,
        kind: 'chunk',
        id: appended.entry.id,
        chunk: event.chunk,
        lastOutputAt: appended.entry.lastOutputAt,
        outputTruncated: appended.entry.outputTruncated,
      })
      return
    }

    if (event.type === 'shell.command.end') {
      const ended = shellHistory.end(event.sessionId, event.commandId, {
        status: event.status,
        exitCode: event.exitCode,
        endedAt: event.endedAt,
        ...(event.cwd ? { cwd: event.cwd } : {}),
      })
      if (!ended) return
      pushToRenderers(SHELL_PUSH.COMMAND, {
        sessionId: event.sessionId,
        kind: 'end',
        entry: ended,
      })
      return
    }

    runSnapshots.observe(event)
    queueEvent(event)

    if (event.type === 'run.started') {
      runSessions.set(event.runId, event.sessionId)
      // 归因信息在启动时就固定，避免 run 结束后会话切了模型/渠道而错记。
      const startedSession = projectStore.getSession(event.sessionId)
      if (startedSession) {
        const target = channelService.getTarget(startedSession.channelId)
        runUsageMeta.set(event.runId, {
          channelId: startedSession.channelId,
          ...(target?.provider ? { provider: target.provider } : {}),
          ...(event.modelId ?? startedSession.modelId
            ? { modelId: event.modelId ?? startedSession.modelId }
            : {}),
          source: startedSession.workerTaskId
            ? 'worker'
            : startedSession.flow === 'analysis' ||
                startedSession.origin === 'child' ||
                startedSession.parentSessionId
              ? 'child'
              : 'user',
        })
      }
    }

  }
  runtime.onEvent(handleRuntimeEvent)
  // `#专家` 单轮引用：派一个只读子会话拿建议；它不改文件，实施仍由主 Agent 做。
  let expertAdviceSeq = 0
  const consultExpert = async (input: {
    sessionId: string
    expertId: string
    question: string
    /** 用户在这一段等待里按了停止：立刻取消子会话，别让它白跑。 */
    signal?: AbortSignal
  }): Promise<{ expertName: string; advice: string } | null> => {
    const expert = expertStore.get(input.expertId)
    if (!expert) return null
    const runId = `expert-advice-${++expertAdviceSeq}`
    // 咨询发生在主 run 之前，界面此刻没有任何可依附的 run；先告诉渲染层「在等谁」，
    // 否则这一段（可能十几秒）在会话里就是一片空白。
    queueEvent({
      kind: 'event',
      type: 'expert.consulting',
      sessionId: input.sessionId,
      expertName: expert.name,
    })
    const cancel = (): void => {
      void delegation.cancelForRun(runId)
    }
    input.signal?.addEventListener('abort', cancel, { once: true })
    if (input.signal?.aborted) cancel()
    try {
      const outcomes = await delegation.delegateWith({
        sessionId: input.sessionId,
        runId,
        items: [
          {
            task: [
              '你是顾问，只给建议：不要修改任何文件，也不要派发子会话。',
              '主 Agent 会自己回答用户并动手实施，你不需要替它把整件事答完；',
              '只给那些它容易漏掉的判断、风险与取舍，让人看了能立刻做决定。',
              '',
              input.question.trim(),
            ].join('\n'),
            title: `咨询：${expert.name}`,
            expectedOutput: '建议、风险与取舍',
          },
        ],
        policy: { writeScope: 'readonly', rolePrompt: expert.systemPrompt },
        timeoutMs: 180_000,
      })
      const outcome = outcomes[0]
      if (!outcome || outcome.status !== 'done' || !outcome.output.trim()) return null
      return { expertName: expert.name, advice: outcome.output.trim() }
    } finally {
      input.signal?.removeEventListener('abort', cancel)
    }
  }

  const agentIpc = registerAgentIpc(
    channelService,
    projectStore,
    runtime,
    pollAgentEvents,
    sessionLog,
    memoryStore,
    skillStore,
    fileService,
    interactions,
    attachmentService,
    referenceService,
    coreRouter,
    app.isPackaged,
    todoStore,
    mcpStore,
    taskStore,
    // 用户主动停止（含 Esc 停全部）：立即作废运行级记忆上限，不等 run.finished；
    // 停止后迟到的工具调用不能再用旧上限写入。
    (runId) => {
      memoryTurnScopes.expireRun(runId)
      // 用户主动停止：作废该会话延迟补偿的自动派发资格（Q9）。
      const stoppedSession = runSessions.get(runId)
      if (stoppedSession) turnQueue?.markUserStopped(stoppedSession)
      return delegation.cancelForRun(runId)
    },
    runSnapshots,
    queueEvent,
    consultExpert,
    pluginManager,
    sessionDirGrants,
    memoryTurnScopes,
    (sessionId) => {
      pushToRenderers(AGENT_PUSH.GRANTS, { sessionId })
      remoteService?.conversationChanged(sessionId)
    },
    (sessionId) => sessionSendBlockReason(runSettlement.sessionSettlementState(sessionId)),
    sessionRunning,
  )
  // 第二十一轮 P1：一次受控自动恢复。只在隔离测试模式 + 显式允许时启用，
  // 正式环境默认不产生任何额外付费请求；同一故障链最多一次，用户可随时停止。
  maybeAutoRecover = (runId: string): void => {
    if (process.env.NIOMA_AUTO_RECOVERY_MODE !== 'isolated-test') return
    if (process.env.NIOMA_AUTO_RECOVERY_ALLOW !== '1') return
    if (app.isPackaged) return
    const event = finishedEventsForAutoRecovery.get(runId)
    if (!event || event.status === 'stopped' || event.status === 'done') return
    const sessionId = event.sessionId
    if (!projectStore.getSession(sessionId)) return
    if (sessionRunning(sessionId) || runSettlement.sessionSettlementState(sessionId) !== 'idle') return
    const turns = sessionLog.readTurns(sessionId)
    const target = turns.find((turn) => turn.id === runId) ?? turns[turns.length - 1]
    if (!target || target.id !== runId) return
    const planSteps = taskStore.list(sessionId)
    const source = { turn: target, turns, planSteps }
    const denied =
      (target.interactions ?? []).some((item) => item.verdict === 'denied') ||
      (event.steps ?? []).some(
        (step) =>
          step.status === 'error' &&
          /(USER_DENIED|APPROVAL_REQUIRED|APPROVAL_TIMEOUT|BLOCKED_COMMAND|SANDBOX_WRITE_DENIED|PATH_OUTSIDE_GRANT)/.test(
            step.output ?? '',
          ),
      )
    const maxTokens = Number(process.env.NIOMA_AUTO_RECOVERY_MAX_TOKENS ?? 400_000)
    const maxMs = Number(process.env.NIOMA_AUTO_RECOVERY_MAX_MS ?? 600_000)
    const overBudget =
      (Number.isFinite(maxTokens) && (event.usage?.total ?? 0) > maxTokens) ||
      (Number.isFinite(maxMs) && (event.durationMs ?? 0) > maxMs)
    const decision = canAutoRecover({
      source,
      userStopped: false,
      approvalDenied: denied,
      securityBlocked: false,
      authFailed: event.error?.rawCode === 'auth',
      overBudget,
      autoRecoveryEnabled: true,
      isIsolatedTest: true,
    })
    if (!decision.ok) {
      if (target.error) {
        console.info(`[AutoRecovery] 跳过 run=${runId}: ${decision.reason}`)
      }
      return
    }
    void agentIpc
      .continueTurn(sessionId, runId, { auto: true })
      .then(() => {
        console.info(`[AutoRecovery] 已对 run=${runId} 发起一次受控恢复`)
      })
      .catch((error: unknown) => {
        console.warn(
          `[AutoRecovery] 恢复失败 run=${runId}: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
  }
  turnQueue = new TurnQueueService({
    file: join(getConfigDir(), 'turn-queues.json'),
    isRunning: sessionRunning,
    sessionExists: (sessionId) => !!projectStore.getSession(sessionId),
    // 第十八轮 P0：统一调度资格判断，结算待补偿期间任何入口都不得提前派发。
    settlementState: (sessionId) => runSettlement.sessionSettlementState(sessionId),
    // 主进程唯一调度入口：桌面与手机的排队都经这里发出；回显走 run.snapshot 事件。
    send: (sessionId, text) => agentIpc.send(sessionId, text),
    onChanged: (sessionId) => {
      const service = turnQueue
      if (!service) return
      // 空快照告诉渲染层移除该会话的排队；同一变化也唤醒手机的长轮询订阅。
      pushToRenderers(AGENT_PUSH.QUEUE, service.snapshot(sessionId))
      remoteService?.conversationChanged(sessionId)
    },
  })
  ipcMain.handle(AGENT_IPC.QUEUE_LIST, () => turnQueue?.list() ?? [])
  const requireQueue = (): TurnQueueService => {
    if (!turnQueue) throw new Error('排队服务不可用')
    return turnQueue
  }
  const queueSessionId = (value: unknown): string => {
    if (typeof value !== 'string' || !value) throw new Error('会话 ID 无效')
    return value
  }
  // 桌面渲染层的排队操作都是增量的（按队列项 id 定位）：与手机追加互不覆盖。
  ipcMain.handle(AGENT_IPC.QUEUE_APPEND, (_event, input: unknown) => {
    const raw = (input ?? {}) as { sessionId?: unknown; text?: unknown }
    const sessionId = queueSessionId(raw.sessionId)
    if (typeof raw.text !== 'string') throw new Error('排队内容无效')
    return requireQueue().append(sessionId, raw.text)
  })
  ipcMain.handle(AGENT_IPC.QUEUE_PAUSED, (_event, input: unknown) => {
    const raw = (input ?? {}) as { sessionId?: unknown; paused?: unknown; resume?: unknown }
    const sessionId = queueSessionId(raw.sessionId)
    if (typeof raw.paused !== 'boolean') throw new Error('排队状态无效')
    return requireQueue().setPaused(sessionId, raw.paused, raw.resume === true)
  })
  ipcMain.handle(AGENT_IPC.QUEUE_EDIT, (_event, input: unknown) => {
    const raw = (input ?? {}) as { sessionId?: unknown; queueId?: unknown; text?: unknown }
    const sessionId = queueSessionId(raw.sessionId)
    if (typeof raw.queueId !== 'string' || !raw.queueId) throw new Error('队列项无效')
    if (typeof raw.text !== 'string') throw new Error('排队内容无效')
    return requireQueue().edit(sessionId, raw.queueId, raw.text)
  })
  ipcMain.handle(AGENT_IPC.QUEUE_MOVE, (_event, input: unknown) => {
    const raw = (input ?? {}) as { sessionId?: unknown; queueId?: unknown; toIndex?: unknown }
    const sessionId = queueSessionId(raw.sessionId)
    if (typeof raw.queueId !== 'string' || !raw.queueId) throw new Error('队列项无效')
    if (typeof raw.toIndex !== 'number' || !Number.isFinite(raw.toIndex)) throw new Error('目标位置无效')
    return requireQueue().move(sessionId, raw.queueId, Math.trunc(raw.toIndex))
  })
  ipcMain.handle(AGENT_IPC.QUEUE_REMOVE, (_event, input: unknown) => {
    const raw = (input ?? {}) as { sessionId?: unknown; queueId?: unknown }
    const sessionId = queueSessionId(raw.sessionId)
    if (typeof raw.queueId !== 'string' || !raw.queueId) throw new Error('队列项无效')
    return requireQueue().remove(sessionId, raw.queueId)
  })
  ipcMain.handle(AGENT_IPC.QUEUE_CLEAR, (_event, input: unknown) => {
    const raw = (input ?? {}) as { sessionId?: unknown }
    const sessionId = queueSessionId(raw.sessionId)
    return requireQueue().clear(sessionId)
  })
  ipcMain.handle(AGENT_IPC.QUEUE_DROP, (_event, sessionId: unknown) => {
    turnQueue?.drop(queueSessionId(sessionId))
  })
  const terminalService = new TerminalService({
    getTabLimits: () => uiPrefsStore.get().terminalTabLimits,
    store: projectStore,
    runtime: terminalRuntime,
    deliver: (ownerId, event) => {
      const contents = webContents.fromId(ownerId)
      if (contents && !contents.isDestroyed()) contents.send(TERMINAL_IPC.EVENT, event)
    },
    isOwnerValid: (ownerId) => {
      const contents = webContents.fromId(ownerId)
      return Boolean(contents && !contents.isDestroyed())
    },
  })
  terminalCoordinator = new TerminalCloseCoordinator({
    service: terminalService,
    sendConfirm: (request) => {
      const win =
        mainWindow && !mainWindow.isDestroyed()
          ? mainWindow
          : BrowserWindow.getAllWindows().find((item) => !item.isDestroyed())
      if (!win) return false
      win.webContents.send(TERMINAL_IPC.CONFIRM_REQUEST, request)
      return true
    },
    broadcastResult: (result) => pushToRenderers(TERMINAL_IPC.COORDINATOR_RESULT, result),
    projectName: (id) => projectStore.getProject(id)?.name,
  })
  registerProjectIpc(
    projectStore,
    coreRouter,
    platformDialogs,
    platformOpener,
    () => projectWatcher.sync(projectStore.listProjects()),
    terminalCoordinator,
    (removedSessionIds, projectId) => {
      // 项目移除会一并移除名下会话：清索引行并同步成员集，同时清理执行记录。
      indexService.remove(removedSessionIds)
      indexService.sync()
      void executionRecordService.removeProject(projectId, removedSessionIds).catch(() => undefined)
      for (const sessionId of removedSessionIds) {
        void runtime.releaseSession(sessionId).catch(() => undefined)
      }
    },
  )
  registerTerminalIpc(terminalService, terminalCoordinator, (focused, contents) => {
    if (contents.isDestroyed()) return
    if (terminalFocused === focused) return
    terminalFocused = focused
    try {
      contents.setIgnoreMenuShortcuts(focused)
    } catch {
      // 某些平台不支持时仍有菜单重建兜底。
    }
    // 录制快捷键期间也已经是挂起态；离开终端后按录制状态恢复。
    rebuildMenu()
  })
  registerServicesIpc(
    new ServiceScanner({
      sessionOwners: () => readSessionRegistries(join(getConfigDir(), 'processes')),
      sessionTitle: (sessionId) => projectStore.getSession(sessionId)?.title ?? null,
      terminalOwners: () =>
        terminalService.listAll().map((info) => {
          const project = projectStore.getProject(info.projectId)
          return {
            id: info.id,
            name: `终端 · ${info.profileId}`,
            ...(typeof info.pid === 'number' ? { pid: info.pid } : {}),
            projectId: info.projectId,
            projectName: project?.name ?? '项目',
            createdAt: info.createdAt,
          }
        }),
    }),
    coreRouter,
    (event) => {
      const ev = event as {
        senderFrame?: { parent?: unknown; url?: string } | null
        sender?: unknown
      } | null
      if (!ev?.senderFrame || ev.senderFrame.parent !== null || !ev.sender) return false
      if (!BrowserWindow.fromWebContents(ev.sender as never)) return false
      const devUrl = process.env.ELECTRON_RENDERER_URL
      const url = ev.senderFrame.url ?? ''
      return devUrl ? url.startsWith(devUrl) : url.startsWith('file://')
    },
  )
  // 第二十六轮：数据与安全设置页（状态/诊断/真实后台备份恢复/迁移编排）。
  // 正式模式下生产准入门禁禁用加密操作；隔离实验模式可完整操作。
  const dataSecurityService = new DataSecurityService({
    configDir,
    env: process.env,
    protection: electronSafeStorage,
    platform: process.platform,
    appVersion: app.getVersion(),
    onEvent: (event) => broadcastDataSecurityEvent(event, coreRouter),
  })
  registerDataSecurityIpc(dataSecurityService, coreRouter, platformDialogs, app.getPath('documents'))
  app.on('will-quit', () => dataSecurityService.dispose())

  registerStoreRecoveryIpc(
    projectStore,
    coreRouter,
    () => {
      projectWatcher.sync(projectStore.listProjects())
      // 备份还原 / 索引重建后成员集可能变化：重新同步索引。
      indexService.sync()
    },
    () => {
      terminalService.invalidateStale()
      indexService.sync()
    },
  )

  // 退出协调：只有真正放行后才执行终端/运行时/页面收尾；取消时保持工作区原样。
  let quitFlow: Promise<void> | null = null
  app.on('before-quit', (event) => {
    if (quitCleanupDone) return
    event.preventDefault()
    if (quitFlow) return
    const flow = (async (): Promise<void> => {
      if (!quitApproved) {
        if (!terminalCoordinator) {
          quitApproved = true
        } else {
          const outcome = await terminalCoordinator.request({ operation: 'quit' })
          if (!outcome.approved) return
          quitApproved = true
        }
      }
      await terminalService.dispose().catch(() => undefined)
      await runtime.stop().catch(() => undefined)
      await executionRecordService.dispose().catch(() => undefined)
      // O6：加密存储若启用文本追加批量缓冲，退出前刷出，避免丢失缓冲行。
      for (const storage of [
        encryptionExperiment.auditLogStorage,
        encryptionExperiment.terminalLogStorage,
        encryptionExperiment.skillStorage,
      ]) {
        try {
          storage?.flushTextAppends?.()
        } catch {
          // 刷出失败不阻断退出流程。
        }
      }
      // 索引 worker 置 clean_shutdown 后退出；超时/失败都不阻塞退出。
      let indexStopTimer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        indexService.stop().catch(() => undefined),
        new Promise<void>((resolve) => {
          indexStopTimer = setTimeout(resolve, 2000)
        }),
      ])
      if (indexStopTimer) clearTimeout(indexStopTimer)
      pageService.disposeAll()
      try {
        const storageClosed = sessionLog.closeStorage()
        if (storageClosed.errors.length > 0) {
          console.error(`[storage] 关闭会话存储存在释放失败：${storageClosed.errors.join('; ')}`)
        }
      } catch (error) {
        console.error(`[storage] 关闭会话存储失败：${error instanceof Error ? error.message : String(error)}`)
      }
      quitCleanupDone = true
      app.quit()
    })()
    quitFlow = flow
      .catch(() => undefined)
      .finally(() => {
        quitFlow = null
      })
  })
  registerLibraryIpc(libraryService, coreRouter, (payload) =>
    pushToRenderers(LIBRARY_PUSH.CHANGED, payload),
  )
  registerAttachmentIpc(attachmentService, projectStore, coreRouter, {
    dialogs: platformDialogs,
    opener: platformOpener,
    readClipboard: () => clipboard.read(),
    toPng: (bytes, mime) => (mime === 'image/png' ? bytes : nativeImage.createFromBuffer(bytes).toPNG()),
  })
  registerReferenceIpc(referenceService, projectStore, coreRouter, platformDialogs, platformOpener)
  registerGrantIpc(sessionDirGrants, coreRouter, platformDialogs)
  registerHandoffIpc(projectHandoffs, coreRouter)
  registerSessionIpc(
    sessionLog,
    projectStore,
    channelService,
    coreRouter,
    platformDialogs,
    platformOpener,
    app.getPath('documents'),
    todoStore,
    interactions,
    attachmentService,
    mcpStore,
    taskStore,
    runtime,
    sessionRunning,
    pageService,
    (sessionId) => analysisService.isRunning(sessionId),
    sessionDirGrants,
    memoryStore,
    // 电脑端切换工具开关后唤醒手机的长轮询订阅。
    (sessionId) => remoteService?.conversationChanged(sessionId),
    // 有排队消息（含暂停）同样禁止切换工具开关。
    (sessionId) => turnQueue?.hasPending(sessionId) === true,
    // P1 搜索索引：检索优先走索引、分叉/删除同步失效；隔离实验模式回退扫描。
    encryptedStorageMode === 'blocked' ? undefined : indexService,
    // 会话删除同步清理对应执行记录与运行时会话资源。
    (removedSessionIds) => {
      void executionRecordService.removeSessions(removedSessionIds).catch(() => undefined)
      for (const sessionId of removedSessionIds) {
        void runtime.releaseSession(sessionId).catch(() => undefined)
      }
    },
    // 电脑端手动改步骤或撤销轮次回退步骤后，唤醒手机的长轮询订阅。
    (sessionId) => remoteService?.conversationChanged(sessionId),
    // 会话级加密业务数据清理（引用索引）。
    (sessionId) => {
      referenceService.removeSession(sessionId)
    },
  )
  // 定时任务：只在应用运行时触发，触发的是普通 Agent 轮次（授权仍来自项目）。
  const scheduler = new Scheduler({
    store: scheduleStore,
    run: (schedule) => startScheduledRun({
      store: projectStore,
      channelService,
      sessionLog,
      memoryStore,
      skillStore,
      plugins: pluginManager,
      runtime,
      todoStore,
      taskStore,
      isPlanBypassed: (id) => interactions.isPlanBypassed(id),
    }, schedule),
    // 首次触发还没确定会话时，只要有任何一轮在跑就跳过：忙时不排队，排队
    // 只会让任务积压到用户不在场时集中爆发。
    isBusy: (sessionId) => (sessionId ? sessionRunning(sessionId) : runSessions.size > 0),
    workspaceBlockedReason: (schedule) => {
      if (schedule.mode === 'chat') return null
      const project = projectStore.getProject(schedule.projectId)
      if (!project) return '定时任务绑定的项目已不存在，已暂停调度'
      if (isWorkspacePending(project)) return '定时任务绑定的项目工作区待重新绑定/授权，已暂停调度'
      return null
    },
    onChanged: () => broadcastSchedules(coreRouter),
  })
  registerScheduleIpc(
    scheduleStore,
    scheduler,
    coreRouter,
    platformDialogs,
    () => broadcastSchedules(coreRouter),
    (projectId) => {
      const project = projectStore.getProject(projectId)
      return project !== undefined && !isWorkspacePending(project)
    },
  )
  app.on('will-quit', () => scheduler.stop())
  app.on('will-quit', () => runSettlement.dispose())

  // 第十五轮：utilityProcess 异常退出时，为所有活跃 run 合成 failed 终态并走同一
  // 结算链路（会话日志/用量/调度历史/Worker/委托批次），再清理排队子任务占用。
  // 否则这些 run 会长期停在「运行中」，直到重启或超时。
  runtime.onExit((activeRuns) => {
    memoryTurnScopes.clearAll()
    runProgress.markRuntimeLost()
    let crashEvents: RunFinishedEvent[] = []
    try {
      const seen = new Set(activeRuns.map((ref) => ref.runId))
      const merged = [...activeRuns]
      for (const [runId, sessionId] of runSessions) {
        if (seen.has(runId)) continue
        seen.add(runId)
        merged.push({ runId, sessionId })
      }
      crashEvents = buildRuntimeCrashEvents(merged).map((event) => {
        // 保留崩溃前已确认产生的文件改动/步骤与错误原因，不能让有效业务数据随进程退出丢失。
        const snapshot = runSnapshots.snapshotOf(event.runId)
        return {
          ...event,
          ...(snapshot && snapshot.changes.length > 0 ? { changes: snapshot.changes } : {}),
          ...(snapshot && snapshot.steps.length > 0 ? { steps: snapshot.steps } : {}),
        }
      }) as RunFinishedEvent[]
    } finally {
      // 单个 run 的崩溃结算异常不得阻止其余 run 收尾，也不得跳过状态清理。
      try {
        delegation.resetRuntimeState()
      } catch (error) {
        console.error(`[RuntimeCrash] 清理委托状态失败: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const dispatch = dispatchRuntimeCrashEvents(crashEvents, handleRuntimeEvent, (event, error) => {
      // 兜底隔离：即使事件处理本身抛错，也继续处理剩余 run，并清掉内存活跃登记。
      console.error(
        `[RuntimeCrash] run=${event.runId} 结算异常（已隔离，继续其他运行）: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
      )
      runSessions.delete(event.runId)
      runUsageMeta.delete(event.runId)
    })
    for (const event of crashEvents) {
      const record = runSettlement.coordinator.get(event.runId)
      if (record && record.status !== 'settled') {
        console.error(
          `[RuntimeCrash] run=${event.runId} 崩溃结算待补偿 steps=${record.failedSteps.join(',') || 'none'}`,
        )
      }
    }
    if (dispatch.failed.length > 0) {
      console.error(`[RuntimeCrash] 结算异常已隔离: ${dispatch.failed.join(',')}`)
    }
  })

  // 第二十五轮：真实 Electron utilityProcess 后台备份/恢复任务。
  // 正式环境（打包后或非 isolated-test）不注册任何任务执行入口。
  if (
    encryptedStorageMode === 'encrypted' &&
    backupTaskTestModeEnabled(process.env, app.isPackaged)
  ) {
    const backupTaskManager = createBackupTaskTestManager({
      spawn: createElectronBackupTaskSpawner(),
      onEvent: (snapshot) => broadcastBackupTaskEvent(snapshot, coreRouter),
    })
    registerBackupTaskTestIpc(backupTaskManager, coreRouter, app.isPackaged)
    app.on('will-quit', () => backupTaskManager.dispose())
  }

  // 外部接管：IPC 与 HTTP MCP 服务；启动时按已保存配置决定是否监听。
  registerWorkerIpc(workerService, syncWorkerServer, coreRouter)
  void syncWorkerServer()
  app.on('will-quit', () => {
    void workerMcpServer?.stop()
  })

  // 移动远控：IPC、本机远程接入服务与托管 Bridge；启动时按已保存配置决定是否监听/启动。
  registerRemoteIpc(mobileService, syncRemoteServer, coreRouter)
  void syncRemoteServer()
  app.on('will-quit', () => {
    void mobileNetwork.sync(mobileService, false)
  })

  // 第十六轮真实 Electron + utilityProcess 崩溃 E2E 的严格隔离测试钩子：
  // 仅在非打包 + 隔离 NIOMA_HOME + 显式环境变量下注册；只能终止本应用自己
  // 创建并持有的 Agent utilityProcess，不按进程名/外部 pid 杀进程。
  if (
    process.env.NIOMA_E2E_RUNTIME_CRASH_HOOK === '1' &&
    !app.isPackaged &&
    typeof process.env.NIOMA_HOME === 'string' &&
    process.env.NIOMA_HOME.length > 0
  ) {
    const fixtureInfo = () => ({
      pid: runtime.getChildPid() ?? null,
      activeRunIds: [...runSessions.keys()],
      activeSessions: [...new Set(runSessions.values())],
      pendingInteractions: interactions.listPending().length,
      settlement: runSettlement.coordinator.snapshot(),
      workerRunning: (workerService?.snapshot().queue.running ?? 0),
      workerQueued: (workerService?.snapshot().queue.queued ?? 0),
      progress: runProgress.snapshots(true),
      stalledRuns: runProgress.diagnoseAll(),
    })
    const killRuntime = () => {
      const pid = runtime.killFixtureChildForTest()
      return { pid: pid ?? null, killed: pid !== undefined }
    }
    const retrySettlement = () => runSettlement.retryPending()
    const armSettlementFault = (count: unknown) => {
      const n = typeof count === 'number' && Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0
      settlementSessionLogFaultRemaining = n
      return n
    }
    ipcMain.handle('round16:fixture-info', () => fixtureInfo())
    ipcMain.handle('round16:kill-runtime', () => killRuntime())
    ipcMain.handle('round16:retry-settlement', () => retrySettlement())
    ipcMain.handle('round16:arm-settlement-fault', (_event, count: unknown) => armSettlementFault(count))
    ;(globalThis as Record<string, unknown>).__niomaRound16Fixture = {
      info: fixtureInfo,
      killRuntime,
      retrySettlement,
      armSettlementFault,
    }
  }

  // 诊断摘要：只汇总环境、计数与错误码，不含提示词、文件内容与密钥。
  registerUpdateIpc(coreRouter, {
    version: app.getVersion(),
    downloadsDir: app.getPath('downloads'),
    fetch: (url, init) => net.fetch(url, init),
    opener: platformOpener,
  })
  registerPiSdk(piManager, coreRouter, {
    cliPath: app.isPackaged
      ? join(process.resourcesPath, 'pi-npm', 'bin', 'npm-cli.js')
      : join(__dirname, '../..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    notify: (title, body) => {
      if (Notification.isSupported()) new Notification({ title, body }).show()
    },
  })
  registerDiagnosticsIpc(async () => {
    const state = await runtime.getState().catch(() => ({ status: 'unknown' }))
    const resources = await runtime.getResources().catch(() => undefined)
    const workerMemory = await indexService.collectWorkerDiagnostics().catch(() => undefined)
    return collectDiagnostics({
      appVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron ?? 'unknown',
      node: process.versions.node,
      startedAt: Date.now() - Math.round(process.uptime() * 1000),
      runtime: state.status,
      ...(resources
        ? {
            resources: {
              backgroundJobsRunning: resources.backgroundJobs.running,
              backgroundJobsTotal: resources.backgroundJobs.total,
              shells: resources.shells,
              ...(resources.memory ? { agentMemory: resources.memory } : {}),
            },
          }
        : {}),
      channels: channelService.list().length,
      schedules: {
        total: scheduleStore.list().length,
        enabled: scheduleStore.list().filter((item) => item.enabled).length,
      },
      sections: { store: projectStore, log: sessionLog },
      ...(encryptedStorageMode === 'blocked'
        ? {}
        : {
            searchIndex: {
              ...indexService.diagnostics(),
              ...(workerMemory ? { workerMemory } : {}),
            },
          }),
      executionRecords: executionRecordService.diagnostics(),
      ...(getRendererStats() ? { rendererStats: getRendererStats() } : {}),
      ...(profile
        ? {
            startup: {
              points: profile.points
                .filter((point) => point.phase !== 'sample')
                .map(({ phase, ms, rss, heapUsed, external, arrayBuffers }) => ({
                  phase,
                  ms,
                  rss,
                  heapUsed,
                  external,
                  arrayBuffers,
                })),
            },
          }
        : {}),
      ipc: { channels: ipcMetrics.snapshot().slice(0, 12) },
      activeSessionIds: [...new Set(runSessions.values())],
    })
  }, coreRouter, {
    version: app.getVersion(),
    documentsDir: app.getPath('documents'),
    dialogs: platformDialogs,
    clipboard: platformClipboard,
    opener: platformOpener,
    cpuPercentForPid: (pid) => {
      const usage = app.getAppMetrics().find(metric => metric.pid === pid)?.cpu.percentCPUUsage
      return usage !== undefined && Number.isFinite(usage) && usage >= 0 ? usage : null
    },
  })

  registerSearchIndexIpc(indexService, coreRouter)
  registerUsageIpc(usageService, coreRouter)
  registerDiskIpc(projectStore, coreRouter, platformOpener)
  registerFileIpc(projectStore, fileService, coreRouter, platformDialogs, platformOpener)
  registerGitIpc(
    projectStore,
    gitService,
    gitMessages,
    gitPrefs,
    () => projectWatcher.sync(projectStore.listProjects()),
    sessionRunning,
    coreRouter,
    platformDialogs,
    gitDraftStore,
  )

  const mediaResolver: MediaResolver = (reference) => {
    const [ownerId, ...rest] = reference.segments
    if (!ownerId) return null

    try {
      if (reference.scope === 'project') {
        const project = projectStore.listProjects().find((item) => item.id === ownerId)
        if (!project) return null
        const relPath = rest.join('/')
        if (!relPath) return null
        // 引用工作区（绝对路径）用首段 `@abs` 标记；相对路径按项目内解析。
        let requested: string
        if (rest[0] === '@abs') {
          const raw = rest.slice(1).join('/')
          requested = /^[A-Za-z]:\//.test(raw) ? raw : `/${raw.replace(/^\/+/, '')}`
        } else {
          requested = relPath
        }
        // 关键校验：路径必须在项目工作区的授权根内（项目根或已引用根；防止 ../ 穿越）。
        const absolute = resolveWorkspacePath(project, requested, 'read').absolute
        const media = mediaKindFromPath(requested)
        if (!media) return null
        return { path: absolute, mimeType: media.mimeType }
      }

      if (reference.scope === 'generated') {
        const relPath = rest.join('/')
        if (!relPath) return null
        const absolute = attachmentService.generatedFilePath(ownerId, relPath)
        const media = mediaKindFromPath(relPath)
        if (!media) return null
        return { path: absolute, mimeType: media.mimeType }
      }

      // scope === 'attachment'：segments 已被解析成 [sessionId, attachmentId]
      const attachmentId = rest[0]
      if (!attachmentId) return null
      if (attachmentService.isEncryptedPersistence()) {
        const item = attachmentService.list(ownerId).find((entry) => entry.id === attachmentId)
        if (!item) return null
        const media =
          mediaKindFromMime(item.mimeType) ??
          mediaKindFromPath(item.name) ?? { mimeType: item.mimeType || 'application/octet-stream' }
        return {
          mimeType: media.mimeType,
          size: item.size,
          createReadStream: () => attachmentService.createReadStream(ownerId, attachmentId),
          readRange: (start, endExclusive) =>
            attachmentService.readRange(ownerId, attachmentId, start, endExclusive - start),
        }
      }
      const { path: absolute, mimeType } = attachmentService.fileFor(ownerId, attachmentId)
      const media = mediaKindFromMime(mimeType) ?? mediaKindFromPath(absolute) ?? { mimeType: 'application/octet-stream' }
      return { path: absolute, mimeType: media.mimeType }
    } catch {
      // 校验失败（穿越/文件已删/附件不属于该会话）统一按 404 处理。
      return null
    }
  }

  registerMediaProtocol(mediaResolver)
  // 记忆管理 IPC 的可见范围与会话绑定一致：项目范围只认会话里保存的 projectId。
  registerMemoryIpc(memoryStore, {
    router: coreRouter,
    resolveViewer: (sessionId) => {
      const session = projectStore.getSession(sessionId)
      return session ? viewerOfSession(session) : { sessionId }
    },
    onChanged: () => pushToRenderers(MEMORY_PUSH.CHANGED, {}),
  })
  registerSkillIpc(skillStore, projectStore, coreRouter, platformOpener)
  registerPluginIpc(pluginManager, coreRouter, platformDialogs, app.getPath('documents'), {
    // 保留完整项目记录（含 workspaceBinding/linkedRoots）：插件发现过滤待授权项目，
    // 复制插件到项目必须按当前安装的写授权校验，不能用裁剪后的记录绕过只读。
    listProjects: () => projectStore.listProjects(),
  })
  registerAnalysisIpc(analysisService, expertStore, analysisBudgetStore, projectStore, coreRouter, platformDialogs, app.getPath('documents'))
  registerMcpIpc(mcpStore, coreRouter)

  // O4：非首屏必需任务排队，窗口加载完成后再逐项执行；NIOMA_STARTUP_DEFER=off 回退原同步顺序。
  const deferStartupWork = process.env.NIOMA_STARTUP_DEFER !== 'off'
  const startupQueue = new StartupTaskQueue({
    defer: deferStartupWork,
    onError: (name, error) => console.warn(`[startup] deferred task failed: ${name}`, error),
  })
  // 启动对账：主进程重启意味着所有子会话都已结束，把「运行中」的任务标成阻塞，
  // 绝不自动重派写任务。
  startupQueue.add('analysis-reconcile', () => analysisService.reconcileAll())
  startupQueue.add('watcher-sync', () => projectWatcher.sync(projectStore.listProjects()))
  // O1：首次启动为会话生成的 last-run 缓存延后到首屏后批量落盘，避免拖慢窗口创建。
  startupQueue.add('last-run-cache-flush', () => {
    sessionLog.flushLastRunCaches()
  })
  profile?.mark('watcher')

  mainWindow = createWindow()
  profile?.mark('window')
  if (profile) mainWindow.webContents.once('did-finish-load', () => profile.mark('loaded'))
  // 窗口首帧完成后再逐项执行非首屏任务，避免与首屏渲染/加载争抢主线程与磁盘。
  if (deferStartupWork) {
    const runDeferredTasks = (): void => startupQueue.run()
    if (mainWindow.webContents.isLoading()) {
      mainWindow.webContents.once('did-finish-load', () => setTimeout(runDeferredTasks, 0))
    } else {
      setTimeout(runDeferredTasks, 0)
    }
  }
  mainWindowInitialized = true
  void piManager.ready()
  if (pendingWindowWake) {
    pendingWindowWake = false
    summonWindow()
  }
  // 非首屏必要的清理放到窗口加载之后：启动不再同步扫描目录/清理过期文件。
  startupQueue.add('cleanup', () => {
    cleanSpillDirs(join(getConfigDir(), 'spill'))
    if (encryptionExperiment.rootDir) cleanSpillDirs(join(encryptionExperiment.rootDir, 'spill'))
    cleanProcessRegistries(join(getConfigDir(), 'processes'), SPILL_MAX_AGE_MS)
    try {
      libraryService.sweepOrphans()
    } catch {
      // 清理失败不影响启动。
    }
  })
  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(windowBackgroundColor())
    }
  })
  const summon = summonAccelerator()
  if (!switchSummon(summon)) {
    console.warn(`[Shortcut] failed to register ${summon} (already taken?)`)
  }

  runtime
    .start()
    .then(() => {
      // 等运行时握手就绪再启动调度：否则首次到期任务会因 Runtime is not started 白跑。
      scheduler.start()
    })
    .catch((error: unknown) => {
      console.error('[AgentRuntime] failed to start', error)
    })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
  })
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
})

app.on('window-all-closed', () => {
  // 单窗口应用：Windows/Linux 关掉窗口就等于关掉程序（macOS 留在菜单栏）。
  // 「关闭窗口」占 ⇧⌘W / Ctrl+Shift+W，⌘W / Ctrl+W 归预览标签——Windows 上
  // 这条尤其重要：默认菜单的 close 角色曾在 Ctrl+W 上把整个进程关掉（见 app-menu.ts）。
  if (process.platform !== 'darwin') app.quit()
})

/** 把会话记录的改动路径换算成项目相对路径；不在项目内时保留原样（仅展示）。 */
function projectRelativePath(root: string | undefined, path: string): string {
  const normalized = path.replace(/\\/g, '/')
  if (!root) return normalized
  const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
  if (normalized === normalizedRoot) return ''
  if (normalized.startsWith(`${normalizedRoot}/`)) return normalized.slice(normalizedRoot.length + 1)
  return normalized
}
