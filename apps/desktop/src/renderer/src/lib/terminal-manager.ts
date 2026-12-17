/**
 * 窗口级终端管理器：每个窗口创建一次，安装一次事件订阅，作用域覆盖设置、
 * Chat 和引导分支（在 main.tsx 里初始化）。
 *
 * 职责划分：
 * - 按 terminalId 保存 xterm 实例、插件、稳定 DOM 容器、输入队列与清理句柄；
 * - 只把轻量元数据写进 `terminal-atoms`，输出直接写 xterm，不经 Jotai/React state；
 * - 标签释放或页面真正销毁时才 dispose xterm（视图切换只解除挂接并停放容器）。
 *
 * 事件路由：全窗口只有一份 `terminal.onEvent`，按 ID 路由；后台标签同样执行
 * `term.write` 与解析回调 ACK，不依赖屏幕绘制。
 */
import { createElement } from 'react'
import { getDefaultStore } from 'jotai'
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import '@xterm/xterm/css/xterm.css'
import {
  describeError,
  ERROR_CODES,
  pasteNeedsConfirmation,
  terminalShortcutAction,
  TERMINAL_DEFAULT_HEIGHT,
  TERMINAL_LIMITS,
  TERMINAL_MAX_HEIGHT,
  TERMINAL_MIN_HEIGHT,
  TERMINAL_RESERVED_TOP,
  type ErrorCode,
  type ProfileId,
  type TerminalEvent,
  type TerminalInfo,
  type TerminalProfilesResult,
  type TerminalShortcutAction,
  type TerminalState,
} from '@nioma/protocol'
import { projectsAtom } from '../atoms/project-atoms'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import { appViewAtom, settingsSectionAtom } from '../atoms/app-view-atoms'
import {
  terminalActiveAtom,
  terminalExpandedAtom,
  terminalHeightAtom,
  terminalMaximizedAtom,
  terminalMetaAtom,
  terminalSearchRequestAtom,
  terminalShellPrefsAtom,
  terminalTabsAtom,
  type TerminalTabMeta,
} from '../atoms/terminal-atoms'
import { confirm, notify } from '../ui'
import { focusComposer } from './app-commands'
import { formatIpcError } from './ipc-error'
import { TerminalInputQueue } from './terminal-input'

const store = getDefaultStore()

const FONT_FAMILY =
  '"SF Mono", Menlo, Monaco, "Cascadia Mono", Consolas, "PingFang SC", "Microsoft YaHei Mono", monospace'

/** 每个窗口只确认过一次「终端以系统账户运行」的项目。 */
const warnedProjects = new Set<string>()

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failureDetail(code: string): string {
  if (typeof code === 'string' && code in ERROR_CODES) {
    return describeError(code as ErrorCode)
  }
  return code
}

/** 读取 CSS 主题变量组装 xterm 主题；跟随明暗主题实时切换。 */
function readTheme(): ITheme {
  if (typeof document === 'undefined') {
    return { background: '#0f1115', foreground: '#e6e8eb', cursor: '#e6e8eb' }
  }
  const styles = getComputedStyle(document.documentElement)
  const v = (name: string, fallback: string): string => {
    const value = styles.getPropertyValue(name).trim()
    return value || fallback
  }
  return {
    background: v('--terminal-bg', '#0f1115'),
    foreground: v('--terminal-fg', '#e6e8eb'),
    cursor: v('--terminal-cursor', '#e6e8eb'),
    cursorAccent: v('--terminal-bg', '#0f1115'),
    selectionBackground: v('--terminal-selection', 'rgba(47, 111, 237, 0.35)'),
    black: v('--terminal-ansi-black', '#2b3038'),
    red: v('--terminal-ansi-red', '#e06c75'),
    green: v('--terminal-ansi-green', '#98c379'),
    yellow: v('--terminal-ansi-yellow', '#e5c07b'),
    blue: v('--terminal-ansi-blue', '#61afef'),
    magenta: v('--terminal-ansi-magenta', '#c678dd'),
    cyan: v('--terminal-ansi-cyan', '#56b6c2'),
    white: v('--terminal-ansi-white', '#d7dae0'),
    brightBlack: v('--terminal-ansi-bright-black', '#5c6370'),
    brightRed: v('--terminal-ansi-bright-red', '#ff7b86'),
    brightGreen: v('--terminal-ansi-bright-green', '#b5e890'),
    brightYellow: v('--terminal-ansi-bright-yellow', '#ffd38a'),
    brightBlue: v('--terminal-ansi-bright-blue', '#7cc0ff'),
    brightMagenta: v('--terminal-ansi-bright-magenta', '#dc9df0'),
    brightCyan: v('--terminal-ansi-bright-cyan', '#74d0dc'),
    brightWhite: v('--terminal-ansi-bright-white', '#ffffff'),
  }
}

interface ExitInfo {
  lastSeq: number
  code: number | null
  signal?: number
}

interface Instance {
  id: string
  projectId: string
  /** xterm 打开的稳定容器；隐藏时停放到 parkRoot。 */
  container: HTMLDivElement
  term: Terminal | null
  fit: FitAddon | null
  search: SearchAddon | null
  searchLoading: Promise<SearchAddon> | null
  /** 当前挂接的 React 宿主元素；null 表示停放中。 */
  attachedHost: HTMLElement | null
  resizeObserver: ResizeObserver | null
  disposables: Array<{ dispose(): void }>
  started: boolean
  /** 已解析（term.write 回调触发）的最高连续序号。 */
  lastParsedSeq: number
  /** 已收到但尚未连续确认的序号。 */
  parsedOutOfOrder: Set<number>
  exitInfo: ExitInfo | null
  exitTimer: number | null
  disposed: boolean
  /** 首次出现后台输出时置未读。 */
  unreadPending: boolean
}

const instances = new Map<string, Instance>()
let subscribed = false
let themeObserver: MutationObserver | null = null
let parkRoot: HTMLDivElement | null = null
/** 下一次挂接后需要聚焦的标签（用户主动动作才设）。 */
let focusOnAttachId: string | null = null
/** 每次创建用请求去重：同项目的并发创建共享进行中的流程。 */
const creatingByProject = new Map<string, Promise<TerminalTabMeta | null>>()
/** 标签选区变化订阅（引用选中文本到对话等界面动作）。 */
const selectionWatchers = new Map<string, Set<() => void>>()

const inputQueue = new TerminalInputQueue(
  (id, data) => window.nioma.terminal.write(id, data),
  {
    onFailure: (id, reason) => {
      if (instances.get(id)?.disposed) return
      const message =
        reason === 'TERMINAL_INPUT_LIMIT'
          ? '输入超过上限，请检查当前命令后重试'
          : '终端写入失败，请检查当前命令后重试'
      notify.error({ title: '终端输入未送达', description: message })
    },
  },
)

/* ───────────────────────── 订阅与生命周期 ───────────────────────── */

function ensureParkRoot(): HTMLDivElement {
  if (parkRoot && parkRoot.isConnected) return parkRoot
  parkRoot = document.createElement('div')
  parkRoot.className = 'terminal-park'
  parkRoot.setAttribute('aria-hidden', 'true')
  // 不可见、不可聚焦：保留 xterm 实例与事件订阅，不再调用 open。
  parkRoot.style.position = 'fixed'
  parkRoot.style.left = '-10000px'
  parkRoot.style.top = '0'
  parkRoot.style.width = '1px'
  parkRoot.style.height = '1px'
  parkRoot.style.overflow = 'hidden'
  parkRoot.style.pointerEvents = 'none'
  document.body.appendChild(parkRoot)
  return parkRoot
}

/** 每个窗口安装一次事件订阅与主题观察；StrictMode 重复调用无副作用。 */
export function initTerminalManager(): void {
  if (subscribed || typeof window === 'undefined') return
  subscribed = true
  window.nioma.terminal.onEvent((event) => handleEvent(event))
  if (typeof MutationObserver !== 'undefined') {
    themeObserver = new MutationObserver(() => {
      const theme = readTheme()
      for (const instance of instances.values()) {
        if (instance.term) instance.term.options.theme = theme
      }
    })
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
  }
  window.addEventListener('pagehide', () => destroyTerminalManager())
}

/** 页面真正销毁：释放全部实例（标签释放只走 cleanupInstance）。 */
export function destroyTerminalManager(): void {
  for (const id of [...instances.keys()]) cleanupInstance(id)
  inputQueue.dispose()
  themeObserver?.disconnect()
  themeObserver = null
  parkRoot?.remove()
  parkRoot = null
  subscribed = false
}

/** 仅测试用：清空管理器内存状态。 */
export function resetTerminalManagerForTests(): void {
  for (const id of [...instances.keys()]) cleanupInstance(id)
  warnedProjects.clear()
  creatingByProject.clear()
  focusOnAttachId = null
  store.set(terminalMetaAtom, {})
  store.set(terminalTabsAtom, {})
  store.set(terminalActiveAtom, {})
  store.set(terminalExpandedAtom, {})
  store.set(terminalMaximizedAtom, false)
  store.set(terminalHeightAtom, TERMINAL_DEFAULT_HEIGHT)
  store.set(terminalShellPrefsAtom, {})
  subscribed = false
}

/* ───────────────────────── 元数据辅助 ───────────────────────── */

function patchMeta(id: string, patch: Partial<TerminalTabMeta>): void {
  store.set(terminalMetaAtom, (previous) => {
    const current = previous[id]
    if (!current) return previous
    return { ...previous, [id]: { ...current, ...patch } }
  })
}

function removeTabFromAtoms(projectId: string, id: string): void {
  store.set(terminalMetaAtom, (previous) => {
    if (!(id in previous)) return previous
    const next = { ...previous }
    delete next[id]
    return next
  })
  const previousTabs = store.get(terminalTabsAtom)[projectId] ?? []
  const remaining = previousTabs.filter((item) => item !== id)
  if (remaining.length !== previousTabs.length) {
    store.set(terminalTabsAtom, (previous) => ({ ...previous, [projectId]: remaining }))
  }
  store.set(terminalActiveAtom, (previous) => {
    if (previous[projectId] !== id) return previous
    return { ...previous, [projectId]: remaining.at(-1) ?? null }
  })
}

function nextSeq(projectId: string): number {
  const meta = store.get(terminalMetaAtom)
  const ids = store.get(terminalTabsAtom)[projectId] ?? []
  let max = 0
  for (const id of ids) {
    const item = meta[id]
    if (item && item.seq > max) max = item.seq
  }
  return max + 1
}

function defaultTabName(shellLabel: string, seq: number): string {
  return `${shellLabel} ${seq}`
}

/* ───────────────────────── 创建标签 ───────────────────────── */

function resolveProfileChoice(
  profiles: TerminalProfilesResult,
  prefs: Partial<Record<string, ProfileId>>,
  explicit?: ProfileId,
): { profileId: ProfileId | null; message?: string } {
  const platform = window.nioma.platform
  const key = platform === 'darwin' || platform === 'win32' || platform === 'linux' ? platform : null
  const preferred = explicit ?? (key ? prefs[key] : undefined)
  const available = profiles.profiles.filter((item) => item.available)
  if (preferred) {
    const chosen = profiles.profiles.find((item) => item.id === preferred)
    if (chosen?.available) return { profileId: chosen.id }
    // 指定默认项失效：不静默替代，让用户改选。
    return {
      profileId: null,
      message: `所选 Shell 不可用：${chosen?.reason ?? '未找到'}。请点新建旁的下拉选择其他 Shell。`,
    }
  }
  if (profiles.defaultProfileId) return { profileId: profiles.defaultProfileId }
  const first = available[0]
  if (first) return { profileId: first.id }
  return { profileId: null, message: '当前没有可用的 Shell' }
}

export interface CreateTerminalOptions {
  cwdRel?: string
  profileId?: ProfileId
  /** 已在调用方确认过「以系统账户运行」警告（例如目录菜单入口）。 */
  skipWarning?: boolean
}

export async function createTerminalTab(
  projectId: string,
  options: CreateTerminalOptions = {},
): Promise<TerminalTabMeta | null> {
  const existing = creatingByProject.get(projectId)
  if (existing) return existing
  const flow = doCreateTerminalTab(projectId, options)
  creatingByProject.set(projectId, flow)
  try {
    return await flow
  } finally {
    if (creatingByProject.get(projectId) === flow) creatingByProject.delete(projectId)
  }
}

async function doCreateTerminalTab(
  projectId: string,
  options: CreateTerminalOptions,
): Promise<TerminalTabMeta | null> {
  try {
    if (!options.skipWarning && !warnedProjects.has(projectId)) {
      const projects = store.get(projectsAtom)
      const project = projects.find((item) => item.id === projectId) ?? null
      const confirmed = await confirm({
        title: '在项目中打开终端',
        content: createElement(
          'p',
          null,
          '终端以你的系统账户运行，命令可以访问项目之外的文件和配置。初始目录：',
          project ? `${project.name}（${project.root}）` : '项目根目录',
        ),
        okText: '打开终端',
      })
      if (!confirmed) return null
      warnedProjects.add(projectId)
    }

    const profiles = await window.nioma.terminal.profiles()
    const choice = resolveProfileChoice(profiles, store.get(terminalShellPrefsAtom), options.profileId)
    if (!choice.profileId) {
      notify.warn({ title: '无法打开终端', description: choice.message ?? '当前没有可用的 Shell' })
      return null
    }
    const shellLabel = profiles.profiles.find((item) => item.id === choice.profileId)?.label ?? '终端'

    const info = await window.nioma.terminal.create({
      requestId: crypto.randomUUID(),
      projectId,
      profileId: choice.profileId,
      ...(options.cwdRel === undefined ? {} : { cwdRel: options.cwdRel }),
    })

    const seq = nextSeq(projectId)
    const meta: TerminalTabMeta = {
      id: info.id,
      projectId,
      profileId: info.profileId,
      shellLabel,
      cwdRel: info.cwdRel,
      createdAt: info.createdAt,
      seq,
      name: defaultTabName(shellLabel, seq),
      customName: false,
      state: info.state,
      detail: null,
      unread: false,
    }
    store.set(terminalMetaAtom, (previous) => ({ ...previous, [info.id]: meta }))
    store.set(terminalTabsAtom, (previous) => ({
      ...previous,
      [projectId]: [...(previous[projectId] ?? []), info.id],
    }))
    store.set(terminalActiveAtom, (previous) => ({ ...previous, [projectId]: info.id }))
    store.set(terminalExpandedAtom, (previous) => ({ ...previous, [projectId]: true }))
    focusOnAttachId = info.id
    return meta
  } catch (error) {
    const message = formatIpcError(error)
    if (message.includes('TERMINAL_LIMIT_REACHED')) {
      notify.error({
        title: '已达到终端标签上限',
        description: `${message.replace(/^TERMINAL_LIMIT_REACHED:\s*/, '')}。请关闭不再使用的标签，或调整上限。`,
        action: {
          label: '调整终端上限',
          onClick: () => {
            store.set(appViewAtom, 'settings')
            store.set(settingsSectionAtom, 'terminal')
          },
        },
      })
    } else {
      notify.error({ title: '无法打开终端', description: message })
    }
    return null
  }
}

/* ───────────────────────── 实例与 xterm ───────────────────────── */

function ensureInstance(id: string): Instance | null {
  const existing = instances.get(id)
  if (existing) return existing
  const meta = store.get(terminalMetaAtom)[id]
  if (!meta) return null
  const container = document.createElement('div')
  container.className = 'terminal-instance'
  container.dataset.terminalId = id
  const instance: Instance = {
    id,
    projectId: meta.projectId,
    container,
    term: null,
    fit: null,
    search: null,
    searchLoading: null,
    attachedHost: null,
    resizeObserver: null,
    disposables: [],
    started: false,
    lastParsedSeq: 0,
    parsedOutOfOrder: new Set(),
    exitInfo: null,
    exitTimer: null,
    disposed: false,
    unreadPending: false,
  }
  instances.set(id, instance)
  return instance
}

function ensureTerm(instance: Instance): Terminal {
  if (instance.term) return instance.term
  const term = new Terminal({
    cols: 80,
    rows: 24,
    fontSize: 13,
    fontFamily: FONT_FAMILY,
    cursorBlink: true,
    scrollback: 10_000,
    theme: readTheme(),
    allowProposedApi: true,
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  const dataDisposable = term.onData((data) => {
    // 用户键盘输入走串行队列（分片、限额、失败不重发）。
    const result = inputQueue.enqueue(instance.id, data)
    if (!result.accepted) {
      notify.warn({
        title: '终端输入积压',
        description: '待发送输入超过上限，请等待当前输出处理完再输入',
      })
    }
  })
  const resizeDisposable = term.onResize(({ cols, rows }) => {
    window.nioma.terminal.resize({ id: instance.id, cols, rows })
  })
  const selectionDisposable = term.onSelectionChange(() => {
    const watchers = selectionWatchers.get(instance.id)
    if (watchers) for (const listener of [...watchers]) listener()
  })
  instance.disposables.push(dataDisposable, resizeDisposable, selectionDisposable)

  const meta = store.get(terminalMetaAtom)[instance.id]
  if (meta && (meta.state === 'exited' || meta.state === 'failed' || meta.state === 'closing')) {
    term.options.disableStdin = true
  }

  // 焦点归属：终端输入区获得焦点时通知主进程让菜单加速键让位。
  const textarea = term.textarea
  if (textarea) {
    const onFocus = (): void => window.nioma.terminal.setFocused(true)
    const onBlur = (): void => window.nioma.terminal.setFocused(false)
    textarea.addEventListener('focus', onFocus)
    textarea.addEventListener('blur', onBlur)
    // 所有粘贴（菜单、快捷键、右键）统一取纯文本并走预览/限额/分片。
    const onPaste = (event: ClipboardEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      const text = event.clipboardData?.getData('text/plain') ?? ''
      void requestTerminalPaste(instance.id, text)
    }
    textarea.addEventListener('paste', onPaste, true)
    instance.disposables.push({
      dispose: () => {
        textarea.removeEventListener('focus', onFocus)
        textarea.removeEventListener('blur', onBlur)
        textarea.removeEventListener('paste', onPaste, true)
      },
    })
  }

  // 终端拥有焦点时的固定快捷键（实施文档 6.1）；其余按键交还 xterm / Shell。
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true
    if (event.isComposing) return true
    // 阻塞弹窗打开时不抢键。
    if (document.querySelector('[aria-modal="true"]')) return true
    const action = terminalShortcutAction(
      {
        key: event.key,
        code: event.code,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        isComposing: event.isComposing,
        repeat: event.repeat,
      },
      window.nioma.platform,
    )
    if (!action) return true
    event.preventDefault()
    event.stopPropagation()
    handleTerminalShortcut(instance, action)
    return false
  })

  instance.term = term
  instance.fit = fit
  return term
}

function handleTerminalShortcut(instance: Instance, action: TerminalShortcutAction): void {
  const meta = store.get(terminalMetaAtom)[instance.id]
  if (!meta) return
  switch (action) {
    case 'toggle-terminal': {
      const expanded = store.get(terminalExpandedAtom)[meta.projectId] === true
      setTerminalExpanded(meta.projectId, !expanded)
      if (!expanded) {
        const activeId = store.get(terminalActiveAtom)[meta.projectId] ?? instance.id
        if (activeId) selectTerminalTab(meta.projectId, activeId)
      }
      return
    }
    case 'new-terminal':
      void createTerminalTab(meta.projectId)
      return
    case 'copy': {
      const selection = instance.term?.getSelection() ?? ''
      if (selection) void window.nioma.clipboard.write(selection).catch(() => undefined)
      return
    }
    case 'paste':
      void pasteFromClipboard(instance.id)
      return
    case 'search':
      store.set(terminalSearchRequestAtom, { id: instance.id, at: Date.now() })
      return
    case 'return-workspace':
      focusComposer()
      return
  }
}

/** 从系统剪贴板读取纯文本并粘贴到指定标签（带限额与预览确认）。 */
export async function pasteFromClipboard(id: string): Promise<void> {
  let text = ''
  try {
    text = await window.nioma.clipboard.read()
  } catch {
    notify.warn({ title: '无法读取剪贴板', description: '请重试或使用系统菜单粘贴' })
    return
  }
  await requestTerminalPaste(id, text)
}

/**
 * 粘贴请求：单次上限 64 KiB；多行、结尾回车或异常控制字符先预览确认；
 * 取消不写入，确认后重新核对目标（项目与当前标签）再写入。
 */
export async function requestTerminalPaste(id: string, rawText: string): Promise<boolean> {
  const text = rawText ?? ''
  if (!text) return false
  const meta = store.get(terminalMetaAtom)[id]
  if (!meta || meta.orphan) return false
  if (meta.state === 'exited' || meta.state === 'failed' || meta.state === 'closing') return false

  const bytes = new TextEncoder().encode(text).length
  if (bytes > TERMINAL_LIMITS.maxPasteBytes) {
    notify.warn({
      title: '粘贴内容超过上限',
      description: `单次最多 ${Math.round(TERMINAL_LIMITS.maxPasteBytes / 1024)} KiB，当前约 ${Math.ceil(bytes / 1024)} KiB。请分批粘贴。`,
    })
    return false
  }

  if (pasteNeedsConfirmation(text)) {
    const previewText = previewPasteText(text)
    const project = store.get(projectsAtom).find((item) => item.id === meta.projectId)
    const confirmed = await confirm({
      title: '粘贴到终端？',
      content: createElement(
        'div',
        { className: 'terminal-paste-preview' },
        createElement(
          'p',
          null,
          `目标：${project?.name ?? meta.projectId} / ${meta.name}`,
          text.includes('\r') || text.includes('\n')
            ? ' · 内容包含换行，粘贴后会按终端输入逐行送入。'
            : ' · 内容包含异常控制字符。',
        ),
        createElement('pre', null, previewText),
      ),
      okText: '粘贴',
    })
    if (!confirmed) return false
    // 确认期间目标可能已变化：重新核对记录、项目与当前标签。
    const fresh = store.get(terminalMetaAtom)[id]
    if (!fresh || fresh.orphan) return false
    if (fresh.state === 'exited' || fresh.state === 'failed' || fresh.state === 'closing') return false
    if (store.get(activeProjectIdAtom) !== fresh.projectId) return false
    if (store.get(terminalActiveAtom)[fresh.projectId] !== id) return false
    if (!isTerminalAttached(id)) return false
  }

  pasteIntoTerminal(id, text)
  return true
}

function previewPasteText(text: string): string {
  // 把控制字符显示成可见记号，避免预览里出现不可见效果。
  // eslint-disable-next-line no-control-regex
  const visible = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, (char) => {
    const code = char.codePointAt(0) ?? 0
    return `<${code.toString(16).padStart(2, '0')}>`
  })
  const clipped = visible.length > 800 ? `${visible.slice(0, 800)}…` : visible
  return clipped
}

function mountContainer(instance: Instance, host: HTMLElement): void {
  if (instance.container.parentElement !== host) host.appendChild(instance.container)
}

function parkContainer(instance: Instance): void {
  const root = ensureParkRoot()
  if (instance.container.parentElement !== root) root.appendChild(instance.container)
}

function fitInstance(instance: Instance): void {
  if (!instance.term || !instance.attachedHost) return
  const rect = instance.container.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return
  try {
    instance.fit?.fit()
  } catch {
    // 忽略瞬时布局错误，下一次尺寸变化再试
  }
}

function startInstance(instance: Instance): void {
  if (instance.started || instance.disposed) return
  const term = instance.term
  if (!term) return
  const meta = store.get(terminalMetaAtom)[instance.id]
  // 只有本页创建的预留/启动中记录才发起 start；孤儿只读记录与已结束标签不重开。
  if (!meta || meta.orphan || (meta.state !== 'reserved' && meta.state !== 'starting')) return
  const rect = instance.container.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return
  instance.started = true
  window.nioma.terminal
    .start({ id: instance.id, cols: term.cols, rows: term.rows })
    .then((result) => {
      if (instance.disposed) return
      if (!result.accepted) {
        // 已被关闭或取消：不覆盖 closing 状态
        const meta = store.get(terminalMetaAtom)[instance.id]
        if (meta && (meta.state === 'reserved' || meta.state === 'starting')) {
          patchMeta(instance.id, { state: 'failed', detail: '启动已取消' })
        }
      }
    })
    .catch((error: unknown) => {
      if (instance.disposed) return
      const meta = store.get(terminalMetaAtom)[instance.id]
      if (meta && meta.state === 'closing') return
      patchMeta(instance.id, { state: 'failed', detail: failureDetail(errorText(error)) })
      if (instance.term) instance.term.options.disableStdin = true
    })
}

/**
 * 挂接当前可见容器：首次挂接才 open + fit + start；再次挂接只重新测量。
 * 停放期间 xterm 实例与事件订阅保持不变。
 */
export function attachTerminal(id: string, host: HTMLElement): void {
  const instance = ensureInstance(id)
  if (!instance || instance.disposed) return
  const term = ensureTerm(instance)
  if (instance.attachedHost === host && instance.container.parentElement === host) return
  mountContainer(instance, host)
  instance.attachedHost = host

  if (!term.element) {
    term.open(instance.container)
  }
  if (instance.resizeObserver) instance.resizeObserver.disconnect()
  instance.resizeObserver = new ResizeObserver(() => {
    if (instance.disposed || instance.attachedHost !== host) return
    fitInstance(instance)
    if (!instance.started) startInstance(instance)
  })
  instance.resizeObserver.observe(host)
  // DOM 挂上后再测量一次：首帧可能还没尺寸，ResizeObserver 会补一次。
  fitInstance(instance)
  if (!instance.started) startInstance(instance)
  if (term.rows > 0) term.refresh(0, term.rows - 1)

  if (store.get(terminalMetaAtom)[id]?.unread) patchMeta(id, { unread: false })
  if (focusOnAttachId === id) {
    focusOnAttachId = null
    term.focus()
  }
}

/** 隐藏当前标签：把同一宿主节点停放到窗口内不可见、不可聚焦的容器。 */
export function detachTerminal(id: string): void {
  const instance = instances.get(id)
  if (!instance || instance.disposed) return
  if (instance.resizeObserver) {
    instance.resizeObserver.disconnect()
    instance.resizeObserver = null
  }
  instance.attachedHost = null
  parkContainer(instance)
}

function disposeTerm(instance: Instance): void {
  if (instance.exitTimer !== null) {
    window.clearTimeout(instance.exitTimer)
    instance.exitTimer = null
  }
  instance.resizeObserver?.disconnect()
  instance.resizeObserver = null
  for (const disposable of instance.disposables) disposable.dispose()
  instance.disposables = []
  instance.search?.dispose()
  instance.search = null
  instance.searchLoading = null
  instance.term?.dispose()
  instance.term = null
  instance.fit = null
}

function cleanupInstance(id: string): void {
  const instance = instances.get(id)
  inputQueue.close(id)
  selectionWatchers.delete(id)
  if (instance) {
    instance.disposed = true
    disposeTerm(instance)
    instance.container.remove()
    instances.delete(id)
  }
}

/* ───────────────────────── 事件路由 ───────────────────────── */

function recordParsed(instance: Instance, seq: number): void {
  if (seq <= instance.lastParsedSeq) return
  if (seq === instance.lastParsedSeq + 1) {
    instance.lastParsedSeq = seq
    while (instance.parsedOutOfOrder.has(instance.lastParsedSeq + 1)) {
      instance.lastParsedSeq += 1
      instance.parsedOutOfOrder.delete(instance.lastParsedSeq)
    }
  } else {
    instance.parsedOutOfOrder.add(seq)
  }
  window.nioma.terminal.ack({ id: instance.id, seq: instance.lastParsedSeq })
  maybeSettleExit(instance)
}

function handleEvent(event: TerminalEvent): void {
  const instance = instances.get(event.id)
  if (!instance || instance.disposed) {
    // 没有对应实例的残留记录（页面重载后的孤儿）：对象已在元数据里，交给结束入口。
    const meta = store.get(terminalMetaAtom)[event.id]
    if (!meta) return
    if (event.kind === 'exit') patchMeta(event.id, { state: 'exited', detail: exitDetail(event.code) })
    else if (event.kind === 'error') patchMeta(event.id, { state: 'failed', detail: failureDetail(event.code) })
    else if (event.kind === 'started') patchMeta(event.id, { state: 'running' })
    return
  }
  const term = instance.term

  switch (event.kind) {
    case 'started': {
      patchMeta(event.id, { state: 'running', detail: null })
      if (term) term.options.disableStdin = false
      return
    }
    case 'data': {
      if (term) {
        term.write(event.data, () => {
          if (instance.disposed) return
          recordParsed(instance, event.seq)
        })
      } else {
        // 极端情况：数据先于 attach（不应发生），直接确认避免背压卡死。
        window.nioma.terminal.ack({ id: event.id, seq: event.seq })
      }
      // 未读标记只在首次出现后台输出时更新：标签未挂接（隐藏/收起）。
      if (instance.attachedHost === null) {
        const meta = store.get(terminalMetaAtom)[event.id]
        if (meta && !meta.unread) patchMeta(event.id, { unread: true })
      }
      return
    }
    case 'exit': {
      instance.exitInfo = {
        lastSeq: event.lastSeq,
        code: event.code,
        ...(event.signal === undefined ? {} : { signal: event.signal }),
      }
      if (term) term.options.disableStdin = true
      announceExit(instance, event.lastSeq)
      return
    }
    case 'error': {
      if (term) term.options.disableStdin = true
      patchMeta(event.id, { state: 'failed', detail: failureDetail(event.code) })
      return
    }
  }
}

function exitDetail(code: number | null): string {
  return `退出码 ${code === null ? '未知' : code}`
}

/** 收到 exit 后等到 lastSeq 再显示退出结论；超时提示尾部可能不完整。 */
function announceExit(instance: Instance, _lastSeq: number): void {
  if (instance.exitTimer !== null) window.clearTimeout(instance.exitTimer)
  instance.exitTimer = window.setTimeout(() => {
    instance.exitTimer = null
    settleExit(instance, true)
  }, 3_000)
  settleExit(instance, false)
}

function maybeSettleExit(instance: Instance): void {
  settleExit(instance, false)
}

function settleExit(instance: Instance, timedOut: boolean): void {
  const info = instance.exitInfo
  if (!info) return
  const meta = store.get(terminalMetaAtom)[instance.id]
  if (!meta || meta.state === 'exited' || meta.state === 'closing') return
  if (!timedOut && instance.lastParsedSeq < info.lastSeq) return
  if (instance.exitTimer !== null) {
    window.clearTimeout(instance.exitTimer)
    instance.exitTimer = null
  }
  patchMeta(instance.id, {
    state: 'exited',
    detail: timedOut && instance.lastParsedSeq < info.lastSeq
      ? '尾部输出可能不完整'
      : exitDetail(info.code),
  })
}

/* ───────────────────────── 用户动作 ───────────────────────── */

export function selectTerminalTab(projectId: string, id: string, options: { focus?: boolean } = {}): void {
  store.set(terminalActiveAtom, (previous) => ({ ...previous, [projectId]: id }))
  store.set(terminalExpandedAtom, (previous) => ({ ...previous, [projectId]: true }))
  if (options.focus !== false) focusOnAttachId = id
  const meta = store.get(terminalMetaAtom)[id]
  if (meta?.unread) patchMeta(id, { unread: false })
}

export function setTerminalExpanded(projectId: string, expanded: boolean): void {
  store.set(terminalExpandedAtom, (previous) => ({ ...previous, [projectId]: expanded }))
  if (!expanded) store.set(terminalMaximizedAtom, false)
}

export function setTerminalMaximized(value: boolean): void {
  store.set(terminalMaximizedAtom, value)
}

export function setTerminalHeight(value: number): void {
  store.set(terminalHeightAtom, value)
  persistHeight(value)
}

let heightTimer: number | null = null
let pendingHeight: number | null = null
function persistHeight(value: number): void {
  pendingHeight = value
  if (heightTimer !== null) return
  heightTimer = window.setTimeout(() => {
    heightTimer = null
    const height = pendingHeight
    pendingHeight = null
    if (height === null) return
    void window.nioma.ui.set({ terminalHeight: height }).catch(() => undefined)
  }, 250)
}

export function focusTerminal(id: string): void {
  const instance = instances.get(id)
  if (instance?.term && instance.attachedHost) {
    instance.term.focus()
    return
  }
  focusOnAttachId = id
}

export function renameTerminalTab(id: string, rawName: string): boolean {
  const meta = store.get(terminalMetaAtom)[id]
  if (!meta) return false
  const name = rawName.trim().slice(0, TERMINAL_LIMITS.maxTitleLength)
  if (!name) {
    patchMeta(id, { name: defaultTabName(meta.shellLabel, meta.seq), customName: false })
    return true
  }
  patchMeta(id, { name, customName: true })
  return true
}

export function clearTerminalScrollback(id: string): void {
  const instance = instances.get(id)
  instance?.term?.clear()
  instance?.term?.focus()
}

export interface TerminalSearchOptions {
  caseSensitive?: boolean
}

export function searchNext(id: string, query: string, options: TerminalSearchOptions = {}): void {
  void ensureSearch(id).then((search) => {
    if (search && query) search.findNext(query, { caseSensitive: options.caseSensitive === true })
  })
}

export function searchPrevious(id: string, query: string, options: TerminalSearchOptions = {}): void {
  void ensureSearch(id).then((search) => {
    if (search && query) search.findPrevious(query, { caseSensitive: options.caseSensitive === true })
  })
}

export function clearTerminalSearch(id: string): void {
  const instance = instances.get(id)
  instance?.search?.clearDecorations()
}

async function ensureSearch(id: string): Promise<SearchAddon | null> {
  const instance = instances.get(id)
  if (!instance || instance.disposed) return null
  const term = ensureTerm(instance)
  if (instance.search) return instance.search
  if (!instance.searchLoading) {
    const addon = new SearchAddon()
    instance.searchLoading = Promise.resolve(addon)
    term.loadAddon(addon)
    instance.search = addon
  }
  return instance.searchLoading
}

/** 粘贴：整次粘贴只调用一次 term.paste，产生的输入再经队列按字节分片。 */
export function pasteIntoTerminal(id: string, text: string): void {
  const instance = instances.get(id)
  if (!instance?.term) return
  instance.term.paste(text)
}

/**
 * 关闭标签：活动标签先确认；调用 close 后等待结果再移除。
 * 关闭失败保留标签与重试入口（“未能确认进程已结束 · 重试”）。
 */
export async function closeTerminalTab(id: string, options: { confirmFirst?: boolean } = {}): Promise<void> {
  const meta = store.get(terminalMetaAtom)[id]
  if (!meta) return
  const needsConfirm =
    options.confirmFirst !== false && (meta.state === 'starting' || meta.state === 'running')
  if (needsConfirm) {
    const confirmed = await confirm({
      title: `关闭 ${meta.name}？`,
      content: '将结束这个终端及其中的程序。',
      tone: 'danger',
      okText: '结束终端',
    })
    if (!confirmed) return
  }
  // 确认框关闭后可能已发生其他变化：按最新状态再核对一次。
  const fresh = store.get(terminalMetaAtom)[id]
  if (!fresh) return

  patchMeta(id, { state: 'closing', detail: '正在结束', unread: false })
  const instance = instances.get(id)
  if (instance?.term) instance.term.options.disableStdin = true

  let result: { released: boolean; reason?: string }
  try {
    result = await window.nioma.terminal.close(id)
  } catch {
    result = { released: false, reason: 'TERMINAL_CLEANUP_TIMEOUT' }
  }

  if (result.released) {
    const projectId = fresh.projectId
    cleanupInstance(id)
    removeTabFromAtoms(projectId, id)
    return
  }
  patchMeta(id, {
    state: 'closing',
    detail: `未能确认进程已结束 · ${failureDetail(result.reason ?? 'TERMINAL_CLEANUP_TIMEOUT')}`,
  })
}

/** 对未确认结束的标签重试关闭（不再弹确认框）。 */
export async function retryCloseTerminal(id: string): Promise<void> {
  await closeTerminalTab(id, { confirmFirst: false })
}

/** 从主进程核对项目元数据：补上页面重载后残留的孤儿记录（不重建历史屏幕）。 */
export async function syncProjectTerminals(projectId: string): Promise<void> {
  let infos: TerminalInfo[]
  try {
    infos = await window.nioma.terminal.list(projectId)
  } catch {
    return
  }
  const known = store.get(terminalMetaAtom)
  const tabs = store.get(terminalTabsAtom)[projectId] ?? []
  const append: string[] = []
  let seq = nextSeq(projectId)
  for (const info of infos) {
    if (known[info.id]) {
      const current = known[info.id]!
      const orphan = !instances.has(info.id) || instances.get(info.id)?.disposed === true
      if (
        current.state !== info.state ||
        (info.reason && current.detail !== failureDetail(info.reason)) ||
        (orphan && current.orphan !== true)
      ) {
        patchMeta(info.id, {
          state: info.state,
          detail: info.reason ? failureDetail(info.reason) : current.detail,
          ...(orphan ? { orphan: true } : {}),
        })
      }
      continue
    }
    const tabSeq = seq
    seq += 1
    const meta: TerminalTabMeta = {
      id: info.id,
      projectId,
      profileId: info.profileId,
      shellLabel: info.profileId,
      cwdRel: info.cwdRel,
      createdAt: info.createdAt,
      seq: tabSeq,
      name: defaultTabName(info.profileId, tabSeq),
      customName: false,
      state: info.state,
      detail: info.reason ? failureDetail(info.reason) : null,
      unread: false,
      orphan: true,
    }
    store.set(terminalMetaAtom, (previous) => ({ ...previous, [info.id]: meta }))
    if (!tabs.includes(info.id)) append.push(info.id)
  }
  if (append.length > 0) {
    store.set(terminalTabsAtom, (previous) => {
      const current = previous[projectId] ?? []
      const merged = [...current]
      for (const id of append) if (!merged.includes(id)) merged.push(id)
      return { ...previous, [projectId]: merged }
    })
    store.set(terminalActiveAtom, (previous) => ({
      ...previous,
      [projectId]: previous[projectId] ?? append[0] ?? null,
    }))
  }
}

/* ───────────────────────── 导出供界面读取 ───────────────────────── */

/** 当前标签选区里的可见文本（没有选中返回空字符串）。 */
export function terminalSelectionText(id: string): string {
  return instances.get(id)?.term?.getSelection() ?? ''
}

/** 订阅某个标签的选区变化；返回取消订阅。 */
export function subscribeTerminalSelection(id: string, listener: () => void): () => void {
  let watchers = selectionWatchers.get(id)
  if (!watchers) {
    watchers = new Set()
    selectionWatchers.set(id, watchers)
  }
  watchers.add(listener)
  return () => {
    watchers!.delete(listener)
    if (watchers!.size === 0) selectionWatchers.delete(id)
  }
}

export function isTerminalAttached(id: string): boolean {
  return instances.get(id)?.attachedHost != null
}

export function terminalInputPending(id: string): number {
  return inputQueue.pendingBytes(id)
}

/** 面板高度上限：上方至少保留约 260 CSS px 与状态栏空间。 */
export function terminalManagerHeightMax(viewportHeight: number): number {
  return Math.max(
    TERMINAL_MIN_HEIGHT,
    Math.min(TERMINAL_MAX_HEIGHT, Math.round(viewportHeight - TERMINAL_RESERVED_TOP - 34)),
  )
}

export const TERMINAL_FAILURE_DETAIL = failureDetail
export type { TerminalState }
