import type { FileMedia } from './media'

export type AttachmentKind = 'file' | 'image'
export type AttachmentSource = 'upload' | 'paste'

export interface AttachmentInfo {
  id: string
  name: string
  mimeType: string
  size: number
  kind: AttachmentKind
  source: AttachmentSource
  createdAt: number
}

export interface RuntimeAttachment extends AttachmentInfo {
  path: string
  text?: string
  data?: string
  truncated?: boolean
}

export interface AttachmentPreview {
  attachment: AttachmentInfo
  text?: string
  truncated: boolean
  /** 图片、视频和音频不内联，由 `nioma-media://` 协议流式读取。 */
  media?: FileMedia
}

export const ATTACHMENT_IPC = {
  PICK: 'attachments:pick',
  CREATE_TEXT: 'attachments:createText',
  CREATE_IMAGE: 'attachments:createImage',
  CREATE_CLIPBOARD_IMAGE: 'attachments:createClipboardImage',
  CREATE_CLIPBOARD_FILES: 'attachments:createClipboardFiles',
  CREATE_FILE: 'attachments:createFile',
  LIST: 'attachments:list',
  PREVIEW: 'attachments:preview',
  REMOVE: 'attachments:remove',
  GENERATED_TREE: 'attachments:generatedTree',
  GENERATED_READ: 'attachments:generatedRead',
  /** 会话生成目录的绝对根路径；渲染层用它把改动的绝对路径归类成生成文件预览。 */
  GENERATED_ROOT: 'attachments:generatedRoot',
  REMOVE_GENERATED: 'attachments:removeGenerated',
  /** 把项目里的一个文件拷进会话附件（「添加到对话」）。 */
  IMPORT_PROJECT_FILE: 'attachments:importProjectFile',
  /** 用系统默认程序打开已上传的附件。 */
  OPEN: 'attachments:open',
  /** 用系统默认程序打开 Agent 生成的临时文件。 */
  OPEN_GENERATED: 'attachments:openGenerated',
  /** 在系统文件管理器里定位已上传的附件。 */
  OPEN_IN_FILE_MANAGER: 'attachments:openInFileManager',
  /** 在系统文件管理器里定位 Agent 生成的临时文件；目录则直接打开。 */
  OPEN_GENERATED_IN_FILE_MANAGER: 'attachments:openGeneratedInFileManager',
  /** 生成文件里的 HTML：与 `files:page-url` 同一套 `nioma-page://` 预览地址。 */
  PAGE_URL: 'attachments:pageUrl',
} as const
