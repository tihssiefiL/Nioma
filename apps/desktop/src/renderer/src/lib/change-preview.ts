import type { ChangedFile } from '@nioma/protocol'
import {
  generatedPreviewTab,
  projectPreviewTab,
  type PreviewTab,
} from '../atoms/preview-atoms'

/**
 * 把一条改动的绝对路径归类成侧栏预览标签。
 *
 * 改动可能落在项目根内（项目文件），也可能落在会话生成目录里（临时生成文件）；
 * 两者读取通道不同，所以必须先按根目录前缀分流。归类不出来（例如上传附件被
 * 原地改写）时返回 null，调用方回退到内联 diff，而不是开一个读不到的标签。
 */
export interface ChangePreviewContext {
  projectId: string | null
  projectRoot?: string
  sessionId: string | null
  /** 会话生成目录的绝对根路径，来自 attachments.generatedRoot。 */
  generatedRoot?: string | null
}

function normalize(path: string): string {
  return path.replaceAll('\\', '/').replace(/\/+$/, '')
}

/** 路径在根目录内时返回相对路径（posix 分隔），否则返回 null。 */
function relativeUnder(path: string, root: string): string | null {
  const base = normalize(root)
  if (!base) return null
  const normalized = normalize(path)
  if (!normalized.startsWith(`${base}/`)) return null
  return normalized.slice(base.length + 1) || null
}

export function changedFilePreviewTab(
  file: ChangedFile,
  context: ChangePreviewContext,
): PreviewTab | null {
  if (context.projectId && context.projectRoot) {
    const rel = relativeUnder(file.path, context.projectRoot)
    if (rel) return projectPreviewTab(context.projectId, rel)
  }
  if (context.sessionId && context.generatedRoot) {
    const rel = relativeUnder(file.path, context.generatedRoot)
    if (rel) return generatedPreviewTab(context.sessionId, rel)
  }
  return null
}