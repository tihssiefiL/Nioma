import { atom } from 'jotai'
import type { UpdateCheckResult } from '@nioma/protocol'

/**
 * 启动时那次更新检查的结论。
 *
 * 检查由 `lib/startup-update` 在应用打开时做一次，结论同时决定「要不要跳到关于」，
 * 也直接给关于面板显示。所以它不是「缓存」而是同一次检查的共享结果：面板拿到就
 * 立刻能画出「有新版本 x.y.z」，不必再等一次网络往返，也不会出现面板结论和跳转
 * 依据不一致的情况。用户点「检查更新」时照常重新请求并覆盖这里。
 */
export const startupUpdateAtom = atom<UpdateCheckResult | null>(null)
