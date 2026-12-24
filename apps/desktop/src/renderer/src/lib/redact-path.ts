/**
 * 界面展示用目录路径脱敏：把本机用户主目录缩写成 `~`，避免把用户名
 * （例如 `/Users/yangyang`）原样显示在弹层与截图中。
 * 只替换路径开头的家目录部分，其余目录结构保留，方便用户辨认要授权的位置。
 */
export function redactHomePath(path: string): string {
  const trimmed = path.trim()
  const match = trimmed.match(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=$|[\\/])/)
  if (!match) return trimmed
  return `~${trimmed.slice(match[0].length)}`
}
