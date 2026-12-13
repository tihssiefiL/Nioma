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
 * 失败静默：离线启动、GitHub 不可达都只影响这一次提示，不该额外弹错误。
 * 每次启动只查一次（用 ref 闩住），结果交给调用方存起来给关于面板直接显示，
 * 面板不再重发请求。用户手动点「检查更新」仍是一次新的网络请求。
 */
export function useStartupUpdateCheck(input: {
  /** 渠道列表；`null` 表示还在读，空数组是首次安装的引导态。 */
  channels: readonly unknown[] | null
  /** 检查完成（无论结论）时调用；错误不会走到这里。 */
  onResult: (result: UpdateCheckResult) => void
}): void {
  const startedRef = useRef(false)
  // 回调每次渲染都是新函数，放进 ref 才能让「只查一次」的 effect 依赖保持干净。
  const onResultRef = useRef(input.onResult)
  onResultRef.current = input.onResult

  // 只在真卸载时放弃结果：渠道列表重读会重建依赖，那不是离开页面，不该把
  // 已经发出的请求判死刑。空依赖 effect 的 cleanup 只在卸载时跑一次。
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const { channels } = input
  useEffect(() => {
    if (startedRef.current) return
    if (channels === null || channels.length === 0) return
    startedRef.current = true
    void window.nioma.update
      .check()
      .then((result) => {
        if (aliveRef.current) onResultRef.current(result)
      })
      .catch(() => undefined)
  }, [channels])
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
