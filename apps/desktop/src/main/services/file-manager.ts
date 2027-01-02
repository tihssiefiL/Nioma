import { statSync } from 'node:fs'
import { describeError } from '@nioma/protocol'
import type { PlatformOpener } from '../core/platform'

/**
 * 在系统文件管理器里打开一个路径（平台能力由调用方注入，本模块不依赖 Electron）：
 * - 文件夹：直接进入该目录（各平台各自的文件管理器）；
 * - 文件：定位到它所在的目录并选中它。
 *
 * 授权不在这里判断：调用方必须先用 `assertInsideGrant` 把渲染层传来的相对路径
 * 解析成绝对路径。这里只补存在性检查与文件/目录的分支差异。
 */
export async function openInFileManager(
  absolute: string,
  opener: Pick<PlatformOpener, 'openPath' | 'showItemInFolder'>,
): Promise<void> {
  let isDirectory: boolean
  try {
    isDirectory = statSync(absolute).isDirectory()
  } catch {
    // 磁盘上的文件和界面上的目录树可能已经不同步（文件管理器里删了、移动了）。
    throw new Error(describeError('REVEAL_TARGET_MISSING', absolute))
  }

  if (!isDirectory) {
    // `showItemInFolder` 没有返回值，无法报告失败；目标刚刚被外部删除时
    // 文件管理器会停在父目录，这与用户预期一致，不必再抛错。
    opener.showItemInFolder(absolute)
    return
  }

  const message = await opener.openPath(absolute)
  if (message) throw new Error(describeError('REVEAL_FAILED', message))
}
