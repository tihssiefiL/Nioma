/**
 * Gallery paging that wraps at both ends: a single-image gallery stays put,
 * and stepping past either edge lands on the opposite side.
 */
export function stepIndex(current: number, length: number, delta: number): number {
  if (length <= 0) return 0
  const size = Math.trunc(length)
  const from = ((Math.trunc(current) % size) + size) % size
  return (((from + Math.trunc(delta)) % size) + size) % size
}

export const MIN_ZOOM = 1
export const MAX_ZOOM = 4
export const ZOOM_STEP = 0.25

/** Zoom is quarter-step, clamped, and free of float drift (1.0000000000002). */
export function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return MIN_ZOOM
  const stepped = Math.round(value / ZOOM_STEP) * ZOOM_STEP
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(stepped.toFixed(2))))
}

export function stepZoom(current: number, delta: number): number {
  return clampZoom(current + delta)
}
