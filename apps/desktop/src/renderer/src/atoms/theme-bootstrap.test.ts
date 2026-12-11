import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ThemeMode, UiBootstrap } from '@nioma/protocol'

/**
 * ui-atoms 只在模块初始化时读一次 preload 的 bootstrap，所以每个用例都要换一份
 * window、重置模块缓存再重新导入，才能观察“启动那一刻”的初值。
 */
async function initialThemeMode(bootstrap: UiBootstrap | undefined): Promise<ThemeMode> {
  vi.stubGlobal('window', {
    innerWidth: 1440,
    nioma: bootstrap ? { ui: { bootstrap: () => bootstrap } } : {},
  })
  vi.resetModules()
  const [{ createStore }, { themeModeAtom }] = await Promise.all([
    import('jotai'),
    import('./ui-atoms'),
  ])
  return createStore().get(themeModeAtom)
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('themeModeAtom 初值', () => {
  it('跟随 preload 带下来的落盘主题，而不是固定的深色默认值', async () => {
    // 回归：曾经固定 atom('dark')，启动时把 preload 已画好的浅色顶回深色，
    // 只有打开设置页（异步 ui.get）才纠正回来。
    expect(await initialThemeMode({ theme: 'light', resolved: 'light' })).toBe('light')
  })

  it('保留「跟随系统」，交给 App 解析成实际观感', async () => {
    expect(await initialThemeMode({ theme: 'system', resolved: 'dark' })).toBe('system')
  })

  it('没有 bootstrap 时回落到深色', async () => {
    expect(await initialThemeMode(undefined)).toBe('dark')
  })
})
