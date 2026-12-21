import type { QuitGuard, QuitGuardConfig } from './quit-guard'

type QuitGuardPatch = Partial<QuitGuardConfig>

/**
 * 退出守卫单例桥。
 *
 * 控制器由启动期入口 `boot-quit.ts` 安装，早于 React；React 里的
 * `QuitExitGuard` 只负责把设置页改动的偏好同步到这里。两者是不同入口
 * 打包出来的模块，靠共享模块实例拿到同一个桥；挂载顺序不会反过来，
 * 但更新先到也可以先暂存。
 */
let current: QuitGuard | null = null
let pending: QuitGuardPatch = {}

export function registerQuitGuard(guard: QuitGuard): void {
  current = guard
  if (Object.keys(pending).length > 0) {
    guard.update(pending)
    pending = {}
  }
}

export function updateQuitGuard(patch: QuitGuardPatch): void {
  if (!current) {
    pending = { ...pending, ...patch }
    return
  }
  current.update(patch)
}
