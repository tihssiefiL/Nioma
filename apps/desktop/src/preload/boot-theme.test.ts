import { describe, expect, it } from 'vitest'
import { applyBootTheme, type BootThemeHost, type BootThemeRoot } from './boot-theme'

interface FakeHost extends BootThemeHost {
  /** 模拟 `<html>` 出现（只会触发一次延迟回调，与 MutationObserver 的 disconnect 行为一致）。 */
  insertRoot(): BootThemeRoot
  pending: number
}

function fakeHost(): FakeHost {
  let root: BootThemeRoot | null = null
  let deferred: (() => void) | null = null
  const host: FakeHost = {
    pending: 0,
    documentElement: () => root,
    whenDocumentElementReady: (callback) => {
      if (host.pending > 0 || deferred) throw new Error('只应注册一次延迟回调')
      host.pending += 1
      deferred = callback
    },
    insertRoot: () => {
      root = { dataset: {} }
      const callback = deferred
      deferred = null
      callback?.()
      return root
    },
  }
  return host
}

describe('applyBootTheme', () => {
  it('根元素已存在时立即写入，不注册延迟回调', () => {
    const host = fakeHost()
    host.insertRoot()
    applyBootTheme(host, 'light')
    expect(host.documentElement()?.dataset.theme).toBe('light')
    expect(host.pending).toBe(0)
  })

  it('根元素还没出现时等到它出现再写入（启动首帧闪黑的回归）', () => {
    // preload 在真实文档的 <html> 之前执行，此时 documentElement 是 null。
    const host = fakeHost()
    applyBootTheme(host, 'light')
    expect(host.pending).toBe(1)
    expect(host.insertRoot().dataset.theme).toBe('light')
  })

  it('没有解析出的主题时什么都不做', () => {
    const host = fakeHost()
    applyBootTheme(host, undefined)
    expect(host.pending).toBe(0)
    expect(host.insertRoot().dataset.theme).toBeUndefined()
  })
})
