import { QUIT_CONFIRM_MS, type QuitMode } from '@nioma/protocol'
import {
  isQuitExitKey,
  isQuitReleaseKey,
  quitConfirmProgress,
  quitHoldProgress,
  quitKeyLabel,
} from './quit-exit'

/** 退出守卫的当前偏好；设置在运行中改动时通过 `update` 同步进来。 */
export interface QuitGuardConfig {
  /** 当前运行平台，决定退出键是 ⌘Q 还是 Ctrl+Q。 */
  platform: string
  mode: QuitMode
  holdMs: number
  /** 设置页正在录制快捷键：退出键可能是要录成别的动作，不能当成退出确认。 */
  blocked: boolean
}

/** 提示层需要的最小视图数据：模式、键名与 0..1 的进度。 */
export interface QuitGuardView {
  mode: QuitMode
  quitKey: string
  progress: number
}

/** 按键事件源；真实环境传 `window`，测试可传合成事件源。 */
export interface QuitGuardHost {
  addEventListener(type: string, listener: (event: Event) => void): void
  removeEventListener(type: string, listener: (event: Event) => void): void
}

export interface QuitGuardTiming {
  now: () => number
  requestFrame: (callback: () => void) => number
  cancelFrame: (handle: number) => void
}

export interface QuitGuardOptions {
  host: QuitGuardHost
  config: QuitGuardConfig
  onView: (view: QuitGuardView | null) => void
  onQuit: () => void
  timing?: QuitGuardTiming
}

function defaultTiming(): QuitGuardTiming {
  return {
    now: () => performance.now(),
    requestFrame: (callback) => requestAnimationFrame(callback),
    cancelFrame: (handle) => cancelAnimationFrame(handle),
  }
}

/**
 * 退出守卫的框架无关实现。
 *
 * 键位是 ⌘Q（macOS）/ Ctrl+Q（Windows、Linux）。菜单里的「退出 Nioma」不挂
 * accelerator：macOS 会把菜单加速键交给 NSMenu 先行处理，挂了按键根本到不了
 * 渲染层（见 app-menu.ts）。不挂之后退出键作为普通 keydown 进来，这里按偏好
 * 分两种处理：
 *
 * - `confirm`：第一次只弹提示和倒计时条，窗口内再按一次才退出；
 * - `hold`：按住到设定时长才退出，松手/失焦即取消。
 *
 * 两种方式都以 keydown 为主；hold 模式额外用 keyup 取消，但对 keyup 丢失的
 * 环境（注入的合成按键）也会在到点时退出，不会卡死。
 *
 * 不依赖 React：冷启动时静态启动动画先于主包出现，这个控制器必须从第一帧起
 * 就监听，不能等 App 挂载。
 */
export class QuitGuard {
  private readonly host: QuitGuardHost
  private readonly timing: QuitGuardTiming
  private readonly onView: QuitGuardOptions['onView']
  private readonly onQuit: QuitGuardOptions['onQuit']

  private config: QuitGuardConfig
  private started = false
  private active = false

  private kind: QuitMode = 'confirm'
  private startedAt = 0
  private deadline = 0
  private progress = 0
  private frame = 0

  constructor(options: QuitGuardOptions) {
    this.host = options.host
    this.timing = options.timing ?? defaultTiming()
    this.onView = options.onView
    this.onQuit = options.onQuit
    this.config = { ...options.config }
  }

  /** 开始监听；重复调用无副作用。 */
  start(): void {
    if (this.started) return
    this.started = true
    this.host.addEventListener('keydown', this.onKeyDown)
    this.host.addEventListener('keyup', this.onKeyUp)
    this.host.addEventListener('blur', this.onBlur)
  }

  /** 停止监听并收掉提示；之后再 update 也不会重新生效。 */
  dispose(): void {
    if (this.started) {
      this.host.removeEventListener('keydown', this.onKeyDown)
      this.host.removeEventListener('keyup', this.onKeyUp)
      this.host.removeEventListener('blur', this.onBlur)
      this.started = false
    }
    this.stop()
  }

  /** 运行中更新偏好；下一次按键与当前提示立即读取新值。 */
  update(patch: Partial<QuitGuardConfig>): void {
    this.config = { ...this.config, ...patch }
  }

  private readonly onKeyDown = (event: Event): void => {
    const key = event as KeyboardEvent
    if (!isQuitExitKey(key, this.config.platform)) return
    if (this.config.blocked) return
    // 按住不放会连续发 keydown(repeat)：不能让长按变成“第二次按下”。
    if (key.repeat) return

    const now = this.timing.now()
    // confirm 模式下的第二次按下：真的退出。
    if (this.kind === 'confirm' && this.deadline !== 0 && now < this.deadline) {
      this.stop()
      this.onQuit()
      return
    }
    // 已经在计时（长按进行中）时忽略重复按下。
    if (this.deadline !== 0) return

    this.kind = this.config.mode
    this.startedAt = now
    this.deadline = now + (this.kind === 'hold' ? this.config.holdMs : QUIT_CONFIRM_MS)
    this.active = true
    this.progress = this.kind === 'hold' ? 0 : 1
    this.emit()
    this.frame = this.timing.requestFrame(this.tick)
  }

  private readonly onKeyUp = (event: Event): void => {
    // 长按模式松手即取消；连按模式不看 keyup（窗口自然过期）。
    if (!this.active) return
    if (this.kind === 'hold' && isQuitReleaseKey(event as KeyboardEvent, this.config.platform)) {
      this.stop()
    }
  }

  private readonly onBlur = (): void => {
    // 切到别的应用后计时没有意义，直接复位。
    this.stop()
  }

  private readonly tick = (): void => {
    this.frame = 0
    const now = this.timing.now()
    if (this.kind === 'hold') {
      const elapsed = now - this.startedAt
      if (elapsed >= this.deadline - this.startedAt) {
        this.stop()
        this.onQuit()
        return
      }
      this.progress = quitHoldProgress(elapsed, this.deadline - this.startedAt)
    } else {
      const remaining = this.deadline - now
      if (remaining <= 0) {
        this.stop()
        return
      }
      this.progress = quitConfirmProgress(remaining)
    }
    this.emit()
    this.frame = this.timing.requestFrame(this.tick)
  }

  private stop(): void {
    if (this.frame !== 0) this.timing.cancelFrame(this.frame)
    this.frame = 0
    this.startedAt = 0
    this.deadline = 0
    const wasActive = this.active
    this.active = false
    if (wasActive) this.onView(null)
  }

  private emit(): void {
    if (!this.active) return
    this.onView({
      mode: this.kind,
      quitKey: quitKeyLabel(this.config.platform),
      progress: this.progress,
    })
  }
}
