import { describe, expect, it } from 'vitest'
import { formatIpcError } from './ipc-error'

describe('formatIpcError', () => {
  it('strips the Electron remote-invocation wrapper from handler errors', () => {
    const error = new Error(
      "Error invoking remote method 'attachments:generatedRead': Error: 文件不存在，可能已被删除或撤销",
    )
    expect(formatIpcError(error)).toBe('文件不存在，可能已被删除或撤销')
  })

  it('keeps ordinary renderer messages intact', () => {
    expect(formatIpcError(new Error('撤销失败'))).toBe('撤销失败')
  })

  it('falls back for unknown values and empty messages', () => {
    expect(formatIpcError('boom', '操作失败')).toBe('操作失败')
    expect(formatIpcError(new Error("Error invoking remote method 'x': "), '兜底')).toBe('兜底')
  })
})
