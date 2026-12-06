/**
 * `Range: bytes=...` 的最小实现。
 *
 * 只有视频/音频拖动进度条时才需要它，所以只处理最常见的「单段」写法：
 * `bytes=start-end`、`bytes=start-`、`bytes=-suffix`。多段请求直接返回 null，
 * 让调用方回落成完整响应（Chromium 的单段请求已经够用）。
 */
export interface ByteRange {
  start: number
  end: number
}

export function parseByteRange(header: string | null, size: number): ByteRange | null {
  if (!header || size <= 0) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null

  const [, rawStart = '', rawEnd = ''] = match
  if (rawStart === '' && rawEnd === '') return null

  if (rawStart === '') {
    // bytes=-500 表示「最后 500 字节」
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    const start = Math.max(0, size - suffix)
    return { start, end: size - 1 }
  }

  const start = Number(rawStart)
  if (!Number.isFinite(start) || start >= size) return null
  const end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1)
  if (!Number.isFinite(end) || end < start) return null
  return { start, end }
}
