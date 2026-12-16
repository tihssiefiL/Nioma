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

export function buildTerminalEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (STRIPPED_KEYS.has(key)) continue
    if (STRIPPED_PREFIXES.some((prefix) => key.startsWith(prefix))) continue
    env[key] = value
  }

  env.TERM = 'xterm-256color'
  // 从 Finder / 开始菜单启动时 locale 往往没设，UTF-8 输出才能正确解码。
  if (platform !== 'win32' && !env.LANG && !env.LC_ALL && !env.LC_CTYPE) {
    env.LANG = 'en_US.UTF-8'
  }
  return env
}
