import { diffArrays } from 'diff'

interface Hunk {
  /** Start index in the base sequence. */
  start: number
  /** Number of base elements replaced. */
  remove: number
  /** Replacement elements. */
  add: string[]
}

function toLines(text: string): string[] {
  return text.split('\n')
}

function changesBetween(base: string[], next: string[]): Hunk[] {
  const parts = diffArrays(base, next)
  const hunks: Hunk[] = []
  let baseIndex = 0
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!
    if (part.added) {
      // 单独的新增（前面没有对应的 removed）：在当前位置插入。
      hunks.push({ start: baseIndex, remove: 0, add: [...(part.value as string[])] })
      continue
    }
    if (part.removed) {
      const nextPart = parts[i + 1]
      const add = nextPart?.added ? (nextPart.value as string[]) : []
      if (nextPart?.added) i += 1
      hunks.push({ start: baseIndex, remove: part.value.length, add: [...add] })
      baseIndex += part.value.length
      continue
    }
    baseIndex += part.value.length
  }
  return hunks
}

function sameHunk(a: Hunk, b: Hunk): boolean {
  return (
    a.start === b.start &&
    a.remove === b.remove &&
    a.add.length === b.add.length &&
    a.add.every((line, index) => line === b.add[index])
  )
}

function overlaps(a: Hunk, b: Hunk): boolean {
  const aEnd = a.start + a.remove
  const bEnd = b.start + b.remove
  if (a.remove === 0 && b.remove === 0) return a.start === b.start
  if (a.remove === 0) return a.start >= b.start && a.start < bEnd
  if (b.remove === 0) return b.start >= a.start && b.start < aEnd
  return a.start < bEnd && b.start < aEnd
}

/**
 * 行级三方合并：base 为共同祖先，ours 与 theirs 各自在其上的修改。
 *
 * 只有两边的修改不重叠（或完全相同）时才能自动合并；任何重叠且不同的改动
 * 都返回 null，交给用户显式选择，不猜测意图。
 */
export function mergeThreeWay(
  base: string,
  ours: string,
  theirs: string,
): { text: string } | null {
  if (ours === theirs) return { text: ours }
  if (ours === base) return { text: theirs }
  if (theirs === base) return { text: ours }

  const baseLines = toLines(base)
  const oursChanges = changesBetween(baseLines, toLines(ours))
  const theirsChanges = changesBetween(baseLines, toLines(theirs))

  const merged: Hunk[] = []
  for (const hunk of oursChanges) merged.push(hunk)
  for (const hunk of theirsChanges) {
    const duplicate = merged.find((item) => sameHunk(item, hunk))
    if (duplicate) continue
    if (merged.some((item) => overlaps(item, hunk))) return null
    merged.push(hunk)
  }
  merged.sort((a, b) => a.start - b.start || a.remove - b.remove)

  const output: string[] = []
  let cursor = 0
  for (const hunk of merged) {
    while (cursor < hunk.start) {
      output.push(baseLines[cursor]!)
      cursor += 1
    }
    output.push(...hunk.add)
    cursor = hunk.start + hunk.remove
  }
  while (cursor < baseLines.length) {
    output.push(baseLines[cursor]!)
    cursor += 1
  }
  return { text: output.join('\n') }
}
