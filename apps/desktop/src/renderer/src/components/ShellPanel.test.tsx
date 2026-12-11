import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { getDefaultStore } from 'jotai'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { ShellPanel } from './ShellPanel'

/**
 * 执行记录面板的渲染基线。
 *
 * 用 SSR 而不是交互测试：记录来自 useEffect 里的 IPC 拉取，SSR 不执行副作用，
 * 正好锁住「没会话 / 有会话但还没拉到记录」这两种初始态与类名契约。
 */
describe('ShellPanel', () => {
  it('asks for a session before showing records', () => {
    getDefaultStore().set(activeSessionIdAtom, null)
    const html = renderToStaticMarkup(<ShellPanel />)
    expect(html).toContain('先在左侧选一个会话')
  })

  it('renders the record shell and explains what fills it', () => {
    getDefaultStore().set(activeSessionIdAtom, 's1')
    const html = renderToStaticMarkup(<ShellPanel />)

    // 副作用不在 SSR 里跑，所以这是「有会话、历史还没回来」的真实初始态。
    expect(html).toContain('还没有执行记录')
    expect(html).toContain('shell-empty')
    expect(html).toContain('bash')
    expect(html).toContain('shell_run')
    expect(html).toContain('重启后仍然保留')
    expect(html).not.toContain('先在左侧选一个会话')
  })
})
