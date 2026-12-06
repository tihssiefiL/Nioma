import { beforeEach, describe, expect, it } from 'vitest'
import { getDefaultStore } from 'jotai'
import { dismissMessage, message, messagesAtom, pushMessage } from './message-atoms'

function items() {
  return getDefaultStore().get(messagesAtom)
}

/** Indexed access is unchecked project-wide; assert presence for clarity. */
function itemAt(index: number) {
  const toast = items()[index]
  if (!toast) throw new Error(`missing toast at ${index}`)
  return toast
}

beforeEach(() => {
  getDefaultStore().set(messagesAtom, [])
})

describe('message atoms', () => {
  it('parses protocol strings and derives the tone from the code', () => {
    message.protocol('COMPACT_NOTHING: 对话还太短，没有可压缩的历史')
    const toast = itemAt(0)
    expect(toast.tone).toBe('info')
    expect(toast.text).toBe('对话还太短，没有可压缩的历史')
    expect(toast.code).toBe('COMPACT_NOTHING')
  })

  it('stacks repeated notices instead of refreshing one card', () => {
    const first = message.info('同样的提示')
    const second = message.info('同样的提示')
    expect(second).not.toBe(first)
    expect(items().map((item) => item.text)).toEqual(['同样的提示', '同样的提示'])
  })

  it('keeps each stacked copy independently dismissable', () => {
    const first = message.info('同样的提示')
    message.info('同样的提示')
    dismissMessage(first)
    expect(items()).toHaveLength(1)
  })

  it('keeps distinct tones apart', () => {
    message.info('同样的文案')
    message.warn('同样的文案')
    expect(items()).toHaveLength(2)
  })

  it('drops empty text instead of rendering a blank card', () => {
    expect(pushMessage({ tone: 'info', text: '   ' })).toBe('')
    expect(items()).toHaveLength(0)
  })

  it('caps the stack at four newest messages', () => {
    for (let index = 0; index < 6; index += 1) message.info(`第 ${index} 条`)
    const texts = items().map((item) => item.text)
    expect(texts).toEqual(['第 2 条', '第 3 条', '第 4 条', '第 5 条'])
  })

  it('dismisses by id and ignores unknown ids', () => {
    const id = message.success('已保存')
    dismissMessage('missing')
    expect(items()).toHaveLength(1)
    dismissMessage(id)
    expect(items()).toHaveLength(0)
  })

  it('formats thrown IPC errors before display', () => {
    message.error(
      new Error("Error invoking remote method 'agent:compact': Error: COMPACT_FAILED: 上下文压缩失败"),
    )
    expect(itemAt(0).text).toBe('COMPACT_FAILED: 上下文压缩失败')
  })
})
