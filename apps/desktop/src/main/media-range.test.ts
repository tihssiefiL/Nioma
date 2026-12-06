import { describe, expect, it } from 'vitest'
import { parseByteRange } from './media-range'

describe('parseByteRange', () => {
  it('parses a closed range', () => {
    expect(parseByteRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 })
  })

  it('treats an open-ended range as "to the end"', () => {
    expect(parseByteRange('bytes=900-', 1000)).toEqual({ start: 900, end: 999 })
  })

  it('handles suffix ranges (last N bytes)', () => {
    expect(parseByteRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 })
    expect(parseByteRange('bytes=-5000', 1000)).toEqual({ start: 0, end: 999 })
  })

  it('clamps an end beyond the file size', () => {
    expect(parseByteRange('bytes=0-5000', 1000)).toEqual({ start: 0, end: 999 })
  })

  it('returns null for unusable headers so the caller can serve the whole file', () => {
    expect(parseByteRange(null, 1000)).toBeNull()
    expect(parseByteRange('', 1000)).toBeNull()
    expect(parseByteRange('bytes=1000-', 1000)).toBeNull()
    expect(parseByteRange('bytes=100-50', 1000)).toBeNull()
    expect(parseByteRange('bytes=0-10,20-30', 1000)).toBeNull()
    expect(parseByteRange('items=0-10', 1000)).toBeNull()
    expect(parseByteRange('bytes=0-10', 0)).toBeNull()
  })
})
