import { getConfigDir } from '../config-paths'

/**
 * H0 平台能力注入起点（当前只覆盖路径与应用信息；窗口/对话框/钥匙串等后续逐个补齐）。
 * 核心组合根只通过该接口读取平台信息，避免直接依赖 electron。
 */
export interface PlatformOpener {
  openPath(path: string): Promise<string>
  showItemInFolder(path: string): void
  openExternal(url: string): Promise<void>
  trashItem(path: string): Promise<void>
}

export interface PlatformFileDialogOptions {
  title?: string
  buttonLabel?: string
  defaultPath?: string
  properties?: string[]
  filters?: Array<{ name: string; extensions: string[] }>
}

export interface PlatformDialogs {
  showOpenDialog(options: PlatformFileDialogOptions): Promise<{ canceled: boolean; filePaths: string[] }>
  showSaveDialog(options: PlatformFileDialogOptions): Promise<{ canceled: boolean; filePath?: string }>
}

export interface PlatformClipboard {
  writeText(text: string): void
  readText(): string | Promise<string>
}

export interface CorePlatform {
  paths: { configDir: string }
  appInfo: {
    version: string
    isPackaged: boolean
    platform: NodeJS.Platform
    arch: string
  }
}

export interface HeadlessPlatformOptions {
  configDir?: string
  version?: string
}

export function createHeadlessPlatform(options: HeadlessPlatformOptions = {}): CorePlatform {
  return {
    paths: { configDir: options.configDir ?? getConfigDir() },
    appInfo: {
      version: options.version ?? process.env.NIOMA_HEADLESS_VERSION ?? 'headless',
      isPackaged: false,
      platform: process.platform,
      arch: process.arch,
    },
  }
}

/** Headless 场景没有本地文件选择器：直接视为用户取消，调用方需显式传入路径。 */
export function createHeadlessDialogs(): PlatformDialogs {
  return {
    async showOpenDialog() {
      return { canceled: true, filePaths: [] }
    },
    async showSaveDialog() {
      return { canceled: true }
    },
  }
}
