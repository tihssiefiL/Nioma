import { notify } from '../ui'
import type { PreviewTab } from '../atoms/preview-atoms'
import { formatIpcError } from './ipc-error'

/**
 * 把预览目标交给系统：各来源对应各自的 IPC。
 * 引用没有「用系统程序打开」（外部路径只读，主进程刻意不提供该通道）；
 * 其余来源 open/reveal 都支持，调用方按能力展示或隐藏菜单项。
 */
export async function openPreviewTabWithSystem(tab: PreviewTab): Promise<void> {
  try {
    if (tab.kind === 'project' && tab.projectId && tab.path) {
      const result = await window.nioma.files.open(tab.projectId, tab.path)
      if (!result.ok) notify.warn({ title: '系统未打开该文件', description: result.message })
    } else if (tab.kind === 'generated' && tab.sessionId && tab.path) {
      await window.nioma.attachments.openGenerated(tab.sessionId, tab.path)
    } else if (tab.kind === 'attachment' && tab.sessionId && tab.attachmentId) {
      await window.nioma.attachments.open(tab.sessionId, tab.attachmentId)
    }
  } catch (cause) {
    notify.error({ title: '打开失败', description: formatIpcError(cause) })
  }
}

export async function revealPreviewTabInFileManager(tab: PreviewTab): Promise<void> {
  try {
    if (tab.kind === 'project' && tab.projectId && tab.path) {
      await window.nioma.files.openInFileManager(tab.projectId, tab.path)
    } else if (tab.kind === 'generated' && tab.sessionId && tab.path) {
      await window.nioma.attachments.openGeneratedInFileManager(tab.sessionId, tab.path)
    } else if (tab.kind === 'attachment' && tab.sessionId && tab.attachmentId) {
      await window.nioma.attachments.openInFileManager(tab.sessionId, tab.attachmentId)
    } else if (tab.kind === 'reference' && tab.sessionId && tab.referenceId) {
      await window.nioma.references.openInFileManager(tab.sessionId, tab.referenceId, tab.path ?? '')
    }
  } catch (cause) {
    notify.error({ title: '定位失败', description: formatIpcError(cause) })
  }
}
