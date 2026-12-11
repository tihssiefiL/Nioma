/** 把落盘主题写进 `<html>` 的最早时机；只在 preload 里用，保持可单测。 */

/** 只要 `<html>` 的 dataset，避免把整个 DOM 依赖带进测试。 */
export interface BootThemeRoot {
  dataset: { theme?: string | undefined }
}

export interface BootThemeHost {
  /** 当前文档的根元素；新文档刚创建时还是 null。 */
  documentElement(): BootThemeRoot | null
  /** 根元素出现后回调一次。必须是微任务级（早于首次绘制），否则仍会闪一帧。 */
  whenDocumentElementReady(callback: () => void): void
}

/**
 * 在首次绘制之前把主题模式写到 `<html data-theme>`。
 *
 * preload 在真实文档的 `<html>` 创建之前就执行（此时 `document.documentElement`
 * 是 null），直接赋值会抛 TypeError 被吞掉，页面于是按 CSS 的深色默认值画首帧：
 * 浅色用户看到「启动先黑一下，几百毫秒后瞬间变白」。所以根元素还没出现时等它
 * 出现立刻补上，而不是放弃这一次写入。
 */
export function applyBootTheme(host: BootThemeHost, resolved: 'dark' | 'light' | undefined): void {
  if (resolved !== 'dark' && resolved !== 'light') return
  const root = host.documentElement()
  if (root) {
    root.dataset.theme = resolved
    return
  }
  host.whenDocumentElementReady(() => {
    const later = host.documentElement()
    if (later) later.dataset.theme = resolved
  })
}
