/**
 * 为项目内置终端构造 Shell 环境变量。
 *
 * 从桌面进程环境出发，移除 Nioma 内部配置、测试开关、Electron 启动标志与调试
 * 注入项，不从渠道密钥库、Worker 配置或 Agent 环境追加任何凭据。用户自己已有
 * 的环境和 Shell 配置仍可能包含敏感值——这里只保证不额外扩散。
 */

/** 整类移除的前缀：Nioma 配置、Electron/Chromium 标志、Vite 开发期变量。 */
const STRIPPED_PREFIXES = ['NIOMA_', 'ELECTRON_', 'VITE_']

/** 按名字移除的调试/注入项。 */
const STRIPPED_KEYS = new Set(['NODE_OPTIONS', 'NODE_ENV'])

function keepEntry(key: string, value: string | undefined): value is string {
  if (value === undefined) return false
  if (STRIPPED_KEYS.has(key)) return false
  if (STRIPPED_PREFIXES.some((prefix) => key.startsWith(prefix))) return false
  return true
}

/** Windows 的 PATH 可能同时以 Path / PATH 出现：按分号合并、大小写不敏感去重。 */
function mergeWindowsPath(existing: string, incoming: string): string {
  const seen = new Set<string>()
  const parts: string[] = []
  for (const list of [existing, incoming]) {
    for (const raw of list.split(';')) {
      const entry = raw.trim()
      if (!entry) continue
      const key = entry.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      parts.push(entry)
    }
  }
  return parts.join(';')
}

export function buildTerminalEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (platform === 'win32') {
    // Windows 环境变量名大小写不敏感：按小写归并，避免出现 Path 与 PATH 两份。
    const merged = new Map<string, { key: string; value: string }>()
    for (const [key, value] of Object.entries(source)) {
      if (!keepEntry(key, value)) continue
      const lower = key.toLowerCase()
      const existing = merged.get(lower)
      if (!existing) {
        merged.set(lower, { key: lower === 'path' ? 'Path' : key, value })
      } else if (lower === 'path') {
        existing.value = mergeWindowsPath(existing.value, value)
      } else {
        existing.value = value
      }
    }
    // TERM 同样按大小写不敏感覆盖，避免残留 Term 之类的旧键。
    merged.delete('term')
    const env: Record<string, string> = {}
    for (const entry of merged.values()) env[entry.key] = entry.value
    env.TERM = 'xterm-256color'
    return env
  }

  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (!keepEntry(key, value)) continue
    env[key] = value
  }

  env.TERM = 'xterm-256color'
  // 从 Finder / 开始菜单启动时 locale 往往没设，UTF-8 输出才能正确解码。
  if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) {
    env.LANG = 'en_US.UTF-8'
  }
  return env
}
