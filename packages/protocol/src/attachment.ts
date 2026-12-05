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
  data?: string
  text?: string
  truncated: boolean
}

export const ATTACHMENT_IPC = {
  PICK: 'attachments:pick',
  CREATE_TEXT: 'attachments:createText',
  CREATE_IMAGE: 'attachments:createImage',
  LIST: 'attachments:list',
  PREVIEW: 'attachments:preview',
  REMOVE: 'attachments:remove',
  GENERATED_TREE: 'attachments:generatedTree',
  GENERATED_READ: 'attachments:generatedRead',
  REMOVE_GENERATED: 'attachments:removeGenerated',
} as const
