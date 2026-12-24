import { useEffect, useRef } from 'react'
import type { UpdateCheckResult } from '@nioma/protocol'

/**
 * 「打开应用就查一次新版本」。
 *
 * 只在渲染层做：发现新版本后要跳到「设置 → 关于」，那是一次纯界面跳转，
 * 主进程看不见也不该看见。检查时机有两道闸：
 *
 * - `channels !== null`：渠道列表已经读过。这同时是启动画面收起、首帧稳定下来的
 *   条件，早于此刻跳转会和工作区首屏渲染抢同一帧。
 * - `channels.length > 0`：确实装过渠道。空数组是首次安装的引导态（OnboardingView），
 *   这时候把人拽去设置页，只会让本该先配 Key 的用户一脸问号。
 *
 * 首次成功即停止。离线启动时静默退避，网络恢复时可提前补查。
 */
export function useStartupUpdateCheck(input: {
  channels: readonly unknown[] | null
  onResult: (result: UpdateCheckResult) => void
}): void {
  const ready = Boolean(input.channels?.length)
  const done = useRef(false)
  const pending = useRef<Promise<UpdateCheckResult> | null>(null)
  const onResult = useRef(input.onResult)
  onResult.current = input.onResult

  useEffect(() => {
    if (!ready || done.current) return
    let disposed = false
    let timer: number | undefined
    let failures = 0
    const retryDelays = [15_000, 60_000, 300_000]

    async function check(): Promise<void> {
      window.clearTimeout(timer)
      try {
        // StrictMode 重挂 effect 时复用进行中的 IPC。
        pending.current ??= window.nioma.update.check()
        const result = await pending.current
        if (disposed) return
        done.current = true
        window.removeEventListener('online', online)
        onResult.current(result)
      } catch {
        if (disposed || done.current) return
        const delay = retryDelays[failures++]
        if (delay !== undefined) timer = window.setTimeout(check, delay)
      } finally {
        pending.current = null
      }
    }
    function online(): void {
      if (!pending.current && !done.current) void check()
    }
    window.addEventListener('online', online)
    void check()
    return () => {
      disposed = true
      window.clearTimeout(timer)
      window.removeEventListener('online', online)
    }
  }, [ready])
}

/**
 * 有新版本时应该打开的设置分区。
 *
 * 只有 `available` 才算：`up-to-date` 每次启动都会成立，`no-release` 更是常态，
 * 这两种情况跳到「关于」只会打扰用户。
 */
export function startupUpdateTarget(result: UpdateCheckResult | null): 'about' | null {
  return result?.status === 'available' ? 'about' : null
}
