/**
 * 系统文件管理器的文案。
 *
 * 三平台叫法不同（访达 / 资源管理器 / 文件管理器），文案散落在各处迟早会串台，
 * 统一从这里取。目录是「打开」，文件是「显示并选中」——动词跟着行为走。
 */

export type FileManagerTarget = 'file' | 'dir'

/** 当前平台。测试与 SSR 里没有 preload，退回通用文案。 */
export function detectPlatform(): string {
  if (typeof window === 'undefined') return ''
  return window.nioma?.platform ?? ''
}

export function fileManagerLabel(
  target: FileManagerTarget,
  platform: string = detectPlatform(),
): string {
  if (platform === 'darwin') return target === 'dir' ? '在访达中打开' : '在访达中显示'
  if (platform === 'win32') {
    return target === 'dir' ? '在资源管理器中打开' : '在资源管理器中显示'
  }
  return target === 'dir' ? '在文件管理器中打开' : '在文件管理器中显示'
}

/**
 * 系统文件管理器的名字（不带动词）。
 *
 * 用在没有菜单上下文的提示文案里：「请从访达拖入」在 Windows 上是错的，
 * 「请从系统文件管理器拖入」又太抽象。三平台各叫各的名字。
 */
export function fileManagerName(platform: string = detectPlatform()): string {
  if (platform === 'darwin') return '访达'
  if (platform === 'win32') return '资源管理器'
  return '文件管理器'
}
