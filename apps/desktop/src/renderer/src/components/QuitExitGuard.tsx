import { useEffect } from 'react'
import { useAtomValue } from 'jotai'
import { quitHoldMsAtom, quitModeAtom, shortcutRecordingAtom } from '../atoms/ui-atoms'
import { updateQuitGuard } from '../lib/quit-guard-instance'

/**
 * 退出守卫的偏好同步组件。
 *
 * 真正的按键监听、计时与提示由启动期入口 `boot-quit.ts` 安装并维护——它早于
 * React 执行，冷启动动画期间也能响应 ⌘Q / Ctrl+Q。这里不再挂 keydown，只把
 * 设置页改动的退出方式、长按时长和快捷键录制状态同步给守卫。
 */
export function QuitExitGuard(): null {
  const mode = useAtomValue(quitModeAtom)
  const holdMs = useAtomValue(quitHoldMsAtom)
  const recording = useAtomValue(shortcutRecordingAtom)

  useEffect(() => {
    updateQuitGuard({ mode, holdMs, blocked: recording })
  }, [mode, holdMs, recording])

  return null
}
