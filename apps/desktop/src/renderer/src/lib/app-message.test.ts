import { describe, expect, it } from 'vitest'
import { parseAppMessage, toneForCode } from './app-message'

describe('parseAppMessage', () => {
  it('splits a protocol code from its Chinese sentence', () => {
    const parsed = parseAppMessage('COMPACT_NOTHING: 对话还太短，没有可压缩的历史')
    expect(parsed.code).toBe('COMPACT_NOTHING')
    expect(parsed.text).toBe('对话还太短，没有可压缩的历史')
    expect(parsed.detail).toBeUndefined()
  })

  it('moves the trailing parenthetical into detail', () => {
    const parsed = parseAppMessage('COMPACT_FAILED: 上下文压缩失败（boom）')
    expect(parsed.code).toBe('COMPACT_FAILED')
    expect(parsed.text).toBe('上下文压缩失败')
    expect(parsed.detail).toBe('boom')
  })

  it('strips the Electron IPC wrapper first', () => {
    const parsed = parseAppMessage(
      "Error invoking remote method 'agent:compact': Error: COMPACT_IN_PROGRESS: 正在压缩上下文，请稍候",
    )
    expect(parsed.code).toBe('COMPACT_IN_PROGRESS')
    expect(parsed.text).toBe('正在压缩上下文，请稍候')
  })

  it('keeps plain sentences untouched', () => {
    const parsed = parseAppMessage('上下文已压缩，原始历史仍保留在会话日志中')
    expect(parsed).toEqual({ text: '上下文已压缩，原始历史仍保留在会话日志中' })
  })

  it('does not mistake a lowercase prefix for a code', () => {
    const parsed = parseAppMessage('note: 这是一句普通说明')
    expect(parsed.code).toBeUndefined()
    expect(parsed.text).toBe('note: 这是一句普通说明')
  })
})

describe('toneForCode', () => {
  it('keeps benign codes quiet instead of red', () => {
    expect(toneForCode('COMPACT_NOTHING')).toBe('info')
    expect(toneForCode('RUN_IN_PROGRESS')).toBe('warn')
  })

  it('defaults to error for unknown or missing codes', () => {
    expect(toneForCode('COMPACT_FAILED')).toBe('error')
    expect(toneForCode(undefined)).toBe('error')
  })
})
