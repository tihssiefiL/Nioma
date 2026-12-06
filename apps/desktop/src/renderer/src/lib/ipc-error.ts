/**
 * Electron wraps errors thrown inside `ipcMain.handle` before they reach the
 * renderer:
 *
 *   Error invoking remote method 'attachments:generatedRead': Error: 文件不存在…
 *
 * Showing that whole string to the user leaks the internal channel name and
 * buries the actual message. Keep only what the handler meant to say, while
 * leaving ordinary renderer errors untouched.
 */
const REMOTE_PREFIX = /^Error invoking remote method '[^']*':\s*/
const PLAIN_ERROR_PREFIX = /^Error:\s*/

/** Strip the IPC/`Error:` wrapper from a message string (not an Error object). */
export function stripIpcWrapper(message: string): string {
  return message.replace(REMOTE_PREFIX, '').replace(PLAIN_ERROR_PREFIX, '').trim()
}

export function formatIpcError(error: unknown, fallback = '操作失败'): string {
  if (!(error instanceof Error)) return fallback
  return stripIpcWrapper(error.message) || fallback
}
