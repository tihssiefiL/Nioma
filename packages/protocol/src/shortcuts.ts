/**
 * 应用内可重绑定的快捷键。
 *
 * 这里是唯一的事实来源：主进程用它建菜单栏加速键，渲染层用它执行命令，
 * 设置页用它列出可改的项与默认值。`id` 会写进 `ui.json`，一旦发布就不再改名。
 *
 * 快捷键走菜单加速键而不是渲染层 keydown：菜单是 macOS 上的标准位置，
 * 用户能在菜单里看见当前按键，改绑后菜单与设置页永远显示同一个值。
 */

/** 设置页顺序 = 菜单里的分组顺序。 */
export type ShortcutId =
  | 'new-session'
  | 'new-analysis'
  | 'close-preview'
  | 'close-window'
  | 'open-settings'
  | 'toggle-side-panel'
  | 'focus-composer'
  | 'search-sessions'
  | 'summon'

/**
 * 两类快捷键的注册方式不同：
 * - `menu`：挂在应用菜单的加速键上，只在 Nioma 窗口内生效。
 * - `global`：系统级热键（globalShortcut），在任何应用前面都能触发。
 * 冲突校验把两类放在同一张表里比，避免两条规则抢同一组键。
 */
export type ShortcutScope = 'menu' | 'global'

export interface ShortcutDefinition {
  id: ShortcutId
  /** 设置页与菜单里的名字。 */
  label: string
  /** 一句说明，用于设置页副标题。 */
  description: string
  /** Electron accelerator 形式的默认值。 */
  defaultAccelerator: string
  scope: ShortcutScope
}

/**
 * 目录。默认键刻意贴近平台习惯：
 * - ⌘N 新建、⌘W 只关当前预览、⌘, 设置：macOS 标准位置。
 * - ⌘W 被预览标签占用后，关窗口退到 ⇧⌘W，并保留在「窗口」菜单里。
 * - ⌘B 侧栏开关、⌘L 聚焦输入框：与常见编辑器/浏览器一致。
 * - ⌘Q 连按两次退出程序：不是可重绑项，菜单里照旧显示 ⌘Q（见 app-menu.ts）。
 */
export const SHORTCUTS: readonly ShortcutDefinition[] = [
  {
    id: 'new-session',
    label: '新建会话',
    description: '在当前模式下新建一个空会话并进入对话',
    defaultAccelerator: 'CmdOrCtrl+N',
    scope: 'menu',
  },
  {
    id: 'new-analysis',
    label: '新建需求分析',
    description: '打开需求分析弹窗：多位专家评估后汇总成实施计划',
    defaultAccelerator: 'CmdOrCtrl+Shift+N',
    scope: 'menu',
  },
  {
    id: 'close-preview',
    label: '关闭当前预览',
    description: '关掉右侧栏正在看的文件；没有预览时什么都不做',
    defaultAccelerator: 'CmdOrCtrl+W',
    scope: 'menu',
  },
  {
    id: 'close-window',
    label: '关闭窗口',
    description: '关闭 Nioma 窗口（macOS 关掉后仍在菜单栏，Windows 下即退出应用）',
    defaultAccelerator: 'CmdOrCtrl+Shift+W',
    scope: 'menu',
  },
  {
    id: 'open-settings',
    label: '打开设置',
    description: '在对话与设置页之间切换',
    defaultAccelerator: 'CmdOrCtrl+,',
    scope: 'menu',
  },
  {
    id: 'toggle-side-panel',
    label: '显示/隐藏右侧栏',
    description: '收起或展开文件、改动、记忆、待办面板',
    defaultAccelerator: 'CmdOrCtrl+B',
    scope: 'menu',
  },
  {
    id: 'focus-composer',
    label: '聚焦输入框',
    description: '把光标放到对话输入框，不用再点一下',
    defaultAccelerator: 'CmdOrCtrl+L',
    scope: 'menu',
  },
  {
    id: 'search-sessions',
    label: '搜索对话',
    description: '在当前分支的历史对话里搜关键词，回车跳到对应轮次',
    defaultAccelerator: 'CmdOrCtrl+F',
    scope: 'menu',
  },
  {
    id: 'summon',
    label: '全局唤起窗口',
    description: '在其他应用前面也能把 Nioma 叫出来；系统级热键，不进菜单',
    defaultAccelerator: 'Alt+Space',
    scope: 'global',
  },
]

/** 只取一类作用域的 id，菜单与全局注册各用一半。 */
export function shortcutIdsOfScope(scope: ShortcutScope): ShortcutId[] {
  return SHORTCUTS.filter((item) => item.scope === scope).map((item) => item.id)
}

export const SHORTCUT_IDS: readonly ShortcutId[] = SHORTCUTS.map((item) => item.id)

export function isShortcutId(value: unknown): value is ShortcutId {
  return typeof value === 'string' && SHORTCUT_IDS.includes(value as ShortcutId)
}

/** 出厂按键表：id → Electron accelerator。 */
export const DEFAULT_SHORTCUTS: Record<ShortcutId, string> = Object.fromEntries(
  SHORTCUTS.map((item) => [item.id, item.defaultAccelerator]),
) as Record<ShortcutId, string>

/* ------------------------------------------------------------------ */
/* Accelerator 规范化                                                  */
/* ------------------------------------------------------------------ */

/**
 * 修饰键别名 → 规范写法。
 *
 * 同一个键有太多种写法（⌘ / Command / Cmd / Super / Meta），不归一化的话
 * 「设置页记录的串」和「菜单实际注册的串」会对不上，冲突检测也会漏。
 */
const MODIFIER_ALIASES: Record<string, Modifier> = {
  cmdorctrl: 'CmdOrCtrl',
  commandorcontrol: 'CmdOrCtrl',
  cmd: 'Cmd',
  command: 'Cmd',
  super: 'Cmd',
  meta: 'Cmd',
  ctrl: 'Ctrl',
  control: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  opt: 'Alt',
  shift: 'Shift',
}

type Modifier = 'CmdOrCtrl' | 'Cmd' | 'Ctrl' | 'Alt' | 'Shift'

/** 规范化输出顺序：菜单栏显示与冲突比较都依赖一个稳定顺序。 */
const MODIFIER_ORDER: readonly Modifier[] = ['CmdOrCtrl', 'Cmd', 'Ctrl', 'Alt', 'Shift']

/** 可以单独作为主键的具名键（Electron 认这些名字）。 */
const NAMED_KEYS = new Set([
  'Space',
  'Enter',
  'Return',
  'Tab',
  'Escape',
  'Esc',
  'Backspace',
  'Delete',
  'Insert',
  'Up',
  'Down',
  'Left',
  'Right',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Plus',
  'Minus',
  'Comma',
  'Period',
  'Slash',
  'Backslash',
  'Semicolon',
  'Quote',
  'BracketLeft',
  'BracketRight',
  'Backquote',
])

/** 具名键的规范大小写；用户录进来的 "escape" 要变成 "Escape"。 */
const NAMED_KEY_CANONICAL: Record<string, string> = {
  space: 'Space',
  enter: 'Enter',
  return: 'Return',
  tab: 'Tab',
  escape: 'Escape',
  esc: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  insert: 'Insert',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  plus: 'Plus',
  minus: 'Minus',
  comma: 'Comma',
  period: 'Period',
  slash: 'Slash',
  backslash: 'Backslash',
  semicolon: 'Semicolon',
  quote: 'Quote',
  bracketleft: 'BracketLeft',
  bracketright: 'BracketRight',
  backquote: 'Backquote',
}

/**
 * 把任意写法的加速键收成 `CmdOrCtrl+Alt+Shift+W` 这种规范形式。
 *
 * 拒绝（返回 null）的情况都出于同一个考虑：不能让一次手滑把普通打字吞掉。
 * - 没有 Cmd/Ctrl/Alt 任何修饰键（只剩 Shift 或裸字母都不行）。
 * - 主键缺失或无法识别（超过 4 个字符又不是具名键 / F1–F24）。
 * - 同一修饰键重复出现。
 */
export function normalizeAccelerator(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const parts = value
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (parts.length < 2) return null

  const modifiers = new Set<Modifier>()
  let mainKey: string | null = null

  for (const part of parts) {
    const alias = MODIFIER_ALIASES[part.toLowerCase()]
    if (alias) {
      // Cmd 与 CmdOrCtrl 同时出现时无法表达，视为无效。
      if (modifiers.has(alias)) return null
      modifiers.add(alias)
      continue
    }
    // 主键只能有一个；出现第二个说明输入本身就是错的。
    if (mainKey !== null) return null
    mainKey = canonicalMainKey(part)
    if (mainKey === null) return null
  }

  if (mainKey === null) return null
  if (!modifiers.has('CmdOrCtrl') && !modifiers.has('Cmd') && !modifiers.has('Ctrl') && !modifiers.has('Alt')) {
    return null
  }
  // Cmd 与 CmdOrCtrl 语义重叠，同时出现会注册成两条不同的键，禁止。
  if (modifiers.has('Cmd') && modifiers.has('CmdOrCtrl')) return null
  if (modifiers.has('Ctrl') && modifiers.has('CmdOrCtrl')) return null
  if (modifiers.size + 1 !== parts.length) return null

  const ordered = MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier))
  return [...ordered, mainKey].join('+')
}

function canonicalMainKey(raw: string): string | null {
  const lower = raw.toLowerCase()

  const named = NAMED_KEY_CANONICAL[lower]
  if (named && NAMED_KEYS.has(named)) return named

  // F1–F24
  const functionKey = /^f([1-9]|1[0-9]|2[0-4])$/.exec(lower)
  if (functionKey) return `F${functionKey[1]}`

  // 单字母/单数字（不含中文等非 ASCII 键，Electron 也注册不了它们）。
  if (/^[a-z0-9]$/.test(lower)) return lower.toUpperCase()

  // 只有单个 ASCII 符号时，用它本来的大小写无关字形。
  if (raw.length === 1 && /^[!-~]$/.test(raw)) return raw
  return null
}

/* ------------------------------------------------------------------ */
/* 显示格式                                                            */
/* ------------------------------------------------------------------ */

const MAC_MODIFIER_GLYPHS: Record<Modifier, string> = {
  CmdOrCtrl: '⌘',
  Cmd: '⌘',
  Ctrl: '⌃',
  Alt: '⌥',
  Shift: '⇧',
}

const KEY_GLYPHS: Record<string, string> = {
  Space: 'Space',
  Enter: '↩',
  Return: '↩',
  Tab: '⇥',
  Escape: '⎋',
  Esc: '⎋',
  Backspace: '⌫',
  Delete: '⌦',
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
  PageUp: '⇞',
  PageDown: '⇟',
  Plus: '+',
  Minus: '−',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backquote: '`',
}

/**
 * 给人看的按键写法。
 *
 * macOS 用符号连写（⌘⇧W），其它平台用 `Ctrl+Shift+W`：抄的是系统自己的显示习惯，
 * 不用让用户去猜 `CmdOrCtrl` 到底代表哪个键。
 */
export function formatAccelerator(accelerator: string, platform: string): string {
  const normalized = normalizeAccelerator(accelerator)
  if (!normalized) return accelerator
  const parts = normalized.split('+')
  const mainKey = parts[parts.length - 1] ?? ''
  const modifierParts = parts.slice(0, -1) as Modifier[]
  const keyLabel = KEY_GLYPHS[mainKey] ?? mainKey

  if (platform === 'darwin') {
    return modifierParts.map((modifier) => MAC_MODIFIER_GLYPHS[modifier]).join('') + keyLabel
  }

  const modifierLabels: Record<Modifier, string> = {
    CmdOrCtrl: 'Ctrl',
    Cmd: '⌘',
    Ctrl: 'Ctrl',
    Alt: 'Alt',
    Shift: 'Shift',
  }
  return [...modifierParts.map((modifier) => modifierLabels[modifier]), keyLabel].join('+')
}

/* ------------------------------------------------------------------ */
/* 生效表与清洗                                                        */
/* ------------------------------------------------------------------ */

/**
 * 把存储里的覆盖表解成每个动作的生效按键。
 *
 * 非法 id、无法规范的串直接忽略；撞车的覆盖优先让回默认值（宁可回到出厂键，
 * 也不要留一个悄悄不生效的绑定）。两遍扫描：先算候选，再按目录顺序登记，
 * 已占用的键只能由后到者退让。
 */
export function resolveShortcuts(overrides?: Record<string, string> | null): Record<ShortcutId, string> {
  const overridden = new Map<ShortcutId, string>()
  for (const id of SHORTCUT_IDS) {
    const normalized = normalizeAccelerator(overrides?.[id])
    if (normalized) overridden.set(id, normalized)
  }

  // 先给「没被覆盖的动作」占住它们的默认键：覆盖值不许抢走它们，否则那个动作
  // 明明没被改过却悄悄失效。这一条比「谁先声明谁赢」更符合用户预期。
  const used = new Set<string>()
  for (const id of SHORTCUT_IDS) {
    if (!overridden.has(id)) used.add(DEFAULT_SHORTCUTS[id])
  }

  const effective = {} as Record<ShortcutId, string>
  for (const id of SHORTCUT_IDS) {
    const fallback = DEFAULT_SHORTCUTS[id]
    const candidate = overridden.get(id)
    if (!candidate) {
      effective[id] = fallback
      continue
    }
    if (!used.has(candidate)) {
      effective[id] = candidate
      used.add(candidate)
      continue
    }
    // 抢不了就退回默认键；默认键也被占时保持默认值，宁可重复也不留空绑定。
    effective[id] = fallback
    used.add(fallback)
  }

  return effective
}

/** 找到与给定加速键冲突的动作（用于设置页即时提示）。 */
export function findShortcutConflict(
  accelerator: string,
  id: ShortcutId,
  effective: Record<ShortcutId, string>,
): ShortcutId | null {
  const normalized = normalizeAccelerator(accelerator)
  if (!normalized) return null
  const other = SHORTCUT_IDS.find((candidate) => candidate !== id && effective[candidate] === normalized)
  return other ?? null
}

/**
 * 清洗存储里的覆盖表：只保留已知 id、可规范、且不抢走别人默认键的条目。
 * 与默认值相同的覆盖没有意义，直接删掉，让 ui.json 保持最小。
 */
export function sanitizeShortcuts(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const input = value as Record<string, unknown>
  const candidates: Record<string, string> = {}

  for (const [key, raw] of Object.entries(input)) {
    if (!isShortcutId(key)) continue
    const normalized = normalizeAccelerator(raw)
    if (!normalized) continue
    if (normalized === DEFAULT_SHORTCUTS[key]) continue
    candidates[key] = normalized
  }

  // 按目录顺序登记，同一按键只留给第一个动作；没抢到的覆盖丢弃（走默认键）。
  const accepted: Record<string, string> = {}
  const used = new Set<string>()
  for (const id of SHORTCUT_IDS) {
    const accelerator = candidates[id]
    if (!accelerator || used.has(accelerator)) continue
    used.add(accelerator)
    // 抢了别的动作的默认键同样不行：那个动作没有覆盖，会直接失效。
    const stolen = SHORTCUT_IDS.some(
      (other) => other !== id && !candidates[other] && DEFAULT_SHORTCUTS[other] === accelerator,
    )
    if (stolen) continue
    accepted[id] = accelerator
  }

  // 最后以 resolve 的结果为准：被挤掉的覆盖不落盘，ui.json 里留的每一项都是
  // 真正生效的那一项（否则设置页改了却没反应，问题会很难查）。
  const effective = resolveShortcuts(accepted)
  for (const id of SHORTCUT_IDS) {
    if (accepted[id] && effective[id] !== accepted[id]) delete accepted[id]
  }

  return accepted
}


/* ------------------------------------------------------------------ */
/* 终端键盘归属（焦点在 xterm 时的固定快捷键）                          */
/* ------------------------------------------------------------------ */

/**
 * 终端拥有焦点时的固定快捷键（实施文档 6.1）。
 *
 * 这些键不进可改绑目录：它们只在焦点位于终端输入区时生效，离开后恢复应用
 * 原有行为；由渲染层用 `term.attachCustomKeyEventHandler` 按此表分派。
 */
export type TerminalShortcutAction =
  | 'toggle-terminal'
  | 'new-terminal'
  | 'copy'
  | 'paste'
  | 'search'
  | 'return-workspace'

export interface TerminalKeyLike {
  key: string
  code?: string
  metaKey?: boolean
  ctrlKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
  isComposing?: boolean
  repeat?: boolean
}

function isBackquoteKey(event: TerminalKeyLike): boolean {
  return event.code === 'Backquote' || event.key === '`' || event.key === '~'
}

function isLetterKey(event: TerminalKeyLike, letter: string): boolean {
  return event.key.toLowerCase() === letter
}

/** 判断一次按键在终端焦点下对应的动作；不匹配返回 null。 */
export function terminalShortcutAction(
  event: TerminalKeyLike,
  platform: string,
): TerminalShortcutAction | null {
  if (event.isComposing) return null
  const isMac = platform === 'darwin'
  const meta = event.metaKey === true
  const ctrl = event.ctrlKey === true
  const shift = event.shiftKey === true
  const alt = event.altKey === true

  if (event.key === 'F6' && !meta && !ctrl && !shift && !alt) return 'return-workspace'

  if (isBackquoteKey(event) && ctrl && !meta && !alt) {
    return shift ? 'new-terminal' : 'toggle-terminal'
  }

  if (isMac) {
    if (meta && !ctrl && !alt && !shift) {
      if (isLetterKey(event, 'c')) return 'copy'
      if (isLetterKey(event, 'v')) return 'paste'
      if (isLetterKey(event, 'f')) return 'search'
    }
    return null
  }

  if (ctrl && !meta && !alt && shift) {
    if (isLetterKey(event, 'c')) return 'copy'
    if (isLetterKey(event, 'v')) return 'paste'
    if (isLetterKey(event, 'f')) return 'search'
  }
  return null
}

/** 文本是否属于"需要预览确认"的粘贴：多行、结尾回车或异常控制字符。 */
export function pasteNeedsConfirmation(text: string): boolean {
  if (!text) return false
  if (text.includes('\n') || text.includes('\r')) return true
  // 除制表符、换行外的 C0 控制字符与 DEL 视为异常控制字符。
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      return true
    }
  }
  return false
}
