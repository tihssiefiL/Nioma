/**
 * 聊天历史 id → 下标索引的惰性缓存（O9）。
 *
 * 旧实现每次 `historyMessages` 变化（含流式期间）都在渲染期重建整张 Map；
 * 实际只有视口锚点/搜索跳转等少数事件需要按 id 查下标。改为按数组引用缓存、
 * 需要时才构建，同一数组重复查询直接复用，数组更新后首次查询再重建。
 */
export interface LazyHistoryIndex<T extends { id: string }> {
  getIndex(messages: readonly T[]): Map<string, number>
  /** 仅测试/诊断：实际构建次数。 */
  builds(): number
}

export function createLazyHistoryIndex<T extends { id: string }>(): LazyHistoryIndex<T> {
  let cachedMessages: readonly T[] | null = null
  let cachedMap: Map<string, number> | null = null
  let buildCount = 0
  return {
    getIndex(messages) {
      if (cachedMap && cachedMessages === messages) return cachedMap
      const map = new Map<string, number>()
      for (let index = 0; index < messages.length; index += 1) {
        map.set(messages[index]!.id, index)
      }
      cachedMessages = messages
      cachedMap = map
      buildCount += 1
      return map
    },
    builds: () => buildCount,
  }
}
