type Point = { clientX: number; clientY: number }

// 同一窗口内只有一条鼠标轨迹。相邻触发器等待当前菜单的保护期结束。
const protectedMenus = new WeakMap<Document, () => void>()

export function menuAimPending(doc: Document): boolean {
  return protectedMenus.has(doc)
}

/** 从触发器内最后一点向弹层近侧两角投射三角形，兼容向左翻转。 */
export function trackMenuAim(
  origin: Point,
  popup: HTMLElement,
  extend: () => void,
): () => void {
  const doc = popup.ownerDocument
  const rect = popup.getBoundingClientRect()
  if (!rect.height || (origin.clientX >= rect.left && origin.clientX <= rect.right)) {
    return () => {}
  }
  const edge = origin.clientX < rect.left ? rect.left : rect.right
  const span = edge - origin.clientX
  let progress = 0
  function stop(): void {
    doc.removeEventListener('mousemove', move, true)
    if (protectedMenus.get(doc) === stop) protectedMenus.delete(doc)
  }
  function move(event: MouseEvent): void {
    const t = (event.clientX - origin.clientX) / span
    const offset = event.clientY - origin.clientY
    // 给手部轻微抖动留出空间，只有持续靠近菜单才续期。
    if (
      t < progress - 2 / Math.abs(span) || t > 1 ||
      offset < (rect.top - origin.clientY) * t - 6 ||
      offset > (rect.bottom - origin.clientY) * t + 6
    ) {
      // 不再续期，等关闭计时结束后再放行相邻菜单，避免两个弹层重叠。
      doc.removeEventListener('mousemove', move, true)
      return
    }
    if (t <= progress) return
    progress = t
    if (protectedMenus.get(doc) !== stop) {
      protectedMenus.get(doc)?.()
      protectedMenus.set(doc, stop)
    }
    extend()
  }
  doc.addEventListener('mousemove', move, true)
  return stop
}
