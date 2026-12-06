import { describe, expect, it } from 'vitest'
import { clampZoom, stepIndex, stepZoom, MAX_ZOOM, MIN_ZOOM } from './gallery'

describe('stepIndex', () => {
  it('wraps at both ends', () => {
    expect(stepIndex(0, 3, 1)).toBe(1)
    expect(stepIndex(2, 3, 1)).toBe(0)
    expect(stepIndex(0, 3, -1)).toBe(2)
    expect(stepIndex(1, 3, -1)).toBe(0)
  })

  it('stays on the only item for single-item galleries', () => {
    expect(stepIndex(0, 1, 1)).toBe(0)
    expect(stepIndex(0, 1, -1)).toBe(0)
  })

  it('tolerates an empty gallery and out-of-range input', () => {
    expect(stepIndex(0, 0, 1)).toBe(0)
    expect(stepIndex(5, 3, 0)).toBe(2)
    // -1 means "before the first": stepping forward lands on the first.
    expect(stepIndex(-1, 3, 1)).toBe(0)
    expect(stepIndex(0.9, 3, 1)).toBe(1)
  })
})

describe('zoom helpers', () => {
  it('clamps to the supported range and snaps to quarter steps', () => {
    expect(clampZoom(0.2)).toBe(MIN_ZOOM)
    expect(clampZoom(-3)).toBe(MIN_ZOOM)
    expect(clampZoom(9)).toBe(MAX_ZOOM)
    expect(clampZoom(1.12)).toBe(1.0)
    expect(clampZoom(1.13)).toBe(1.25)
    expect(clampZoom(0.1 + 0.2)).toBe(1)
    expect(clampZoom(Number.NaN)).toBe(MIN_ZOOM)
  })

  it('steps and stops at the ends', () => {
    expect(stepZoom(1, 0.25)).toBe(1.25)
    expect(stepZoom(1, -0.25)).toBe(1)
    expect(stepZoom(MAX_ZOOM, 0.25)).toBe(MAX_ZOOM)
    expect(stepZoom(1.25, 0.25)).toBe(1.5)
  })
})
