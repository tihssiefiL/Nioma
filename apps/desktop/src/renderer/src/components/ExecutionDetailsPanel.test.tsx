import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { getDefaultStore } from 'jotai'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { ExecutionDetailsPanel } from './ExecutionDetailsPanel'

/**
 * 执行详情面板的渲染基线。
 *
 * SSR 不执行 effect，正好锁住「没有会话」与「有会话但还没拉到列表」两种初始态：
 * 这两种状态是切会话/首次打开面板时最先看到的画面。列表行与定位动作由交互测试
 * 或 ChatView 侧覆盖。
 */
describe('ExecutionDetailsPanel', () => {
  it('asks for a session before listing records', () => {
    getDefaultStore().set(activeSessionIdAtom, null)
    const html = renderToStaticMarkup(<ExecutionDetailsPanel />)
    expect(html).toContain('先在左侧选一个会话')
  })

  it('renders the panel shell and loading state for a bound session', () => {
    getDefaultStore().set(activeSessionIdAtom, 's1')
    const html = renderToStaticMarkup(<ExecutionDetailsPanel />)
    expect(html).toContain('exec-panel')
    expect(html).toContain('正在读取执行记录')
    expect(html).not.toContain('先在左侧选一个会话')
  })
})
