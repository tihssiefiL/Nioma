import { describeError, type GitSplitGroup } from '@nioma/protocol'

/** 模型只返回文件序号，最终路径只能来自本次暂存区快照。 */
export function parseSplit(raw: string, paths: string[]): GitSplitGroup[] {
  const data: unknown = JSON.parse(raw.trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/, ''))
  if (!Array.isArray(data)) throw new Error(describeError('GIT_INVALID_SPLIT'))
  const groups = data.map((item) => ({
    message: item?.message,
    paths: Array.isArray(item?.files)
      ? item.files.map((id: unknown) => typeof id === 'number' && Number.isInteger(id) ? paths[id] : undefined)
      : [],
  }))
  validateSplit(groups, paths)
  return groups
}

export function validateSplit(groups: GitSplitGroup[], paths: string[]): void {
  const remaining = new Set(paths)
  const invalid = () => new Error(describeError('GIT_INVALID_SPLIT'))
  if (!Array.isArray(groups) || groups.length < 2 || groups.length > paths.length) throw invalid()
  for (const group of groups) {
    if (typeof group?.message !== 'string' || !group.message.trim() || group.message.length > 4000 ||
        !Array.isArray(group.paths) || !group.paths.length) throw invalid()
    for (const path of group.paths) {
      if (!remaining.delete(path)) throw invalid()
    }
  }
  if (remaining.size) throw invalid()
}
