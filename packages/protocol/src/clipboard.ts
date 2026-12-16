export const CLIPBOARD_IPC = { WRITE: 'clipboard:write', READ: 'clipboard:read' } as const

export type ClipboardIpcChannel = (typeof CLIPBOARD_IPC)[keyof typeof CLIPBOARD_IPC]