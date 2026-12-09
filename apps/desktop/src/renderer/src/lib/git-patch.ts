/**
 * 把一次提交的补丁按文件切开。
 *
 * 提交详情里文件列表和 diff 是同一份数据的两种视图：点某个文件只应看到那一段，
 * 不必在长补丁里翻找。主进程已经用 `--no-renames` 生成补丁，所以这里只要按
 * `diff --git` 分段即可，不需要处理重命名的双路径。
 */

export interface PatchFileSection {
  /** 文件路径（取 `b/` 侧，即提交后的路径）。 */
  path: string
  /** 这一段补丁的原文，包含 `diff --git` 头。 */
  patch: string
  /** 这一段的新增/删除行数，用于文件列表直接显示改动量。 */
  additions: number
  deletions: number
}

/** 统计一段补丁的增删行；`+++` / `---` 是文件头，不算内容。 */
function countLines(lines: readonly string[]): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of lines) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions += 1
    else if (line.startsWith('-')) deletions += 1
  }
  return { additions, deletions }
}

const DIFF_HEADER = /^diff --git (?:a\/)?(.+?) b\/(.+)$/

export function splitPatchByFile(patch: string): PatchFileSection[] {
  const sections: PatchFileSection[] = []
  let current: { path: string; lines: string[] } | null = null

  const flush = (): void => {
    if (!current) return
    const counted = countLines(current.lines)
    sections.push({
      path: current.path,
      patch: current.lines.join('\n').replace(/\n+$/, ''),
      ...counted,
    })
    current = null
  }

  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush()
      const match = DIFF_HEADER.exec(line)
      const path = match?.[2] ?? match?.[1] ?? line.slice('diff --git '.length)
      current = { path, lines: [line] }
      continue
    }
    if (current) current.lines.push(line)
  }
  flush()
  return sections
}
