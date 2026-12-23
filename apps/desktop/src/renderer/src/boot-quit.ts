import { DEFAULT_QUIT_HOLD_MS } from '@nioma/protocol'
import { QuitGuard, type QuitGuardView } from './lib/quit-guard'
import { registerQuitGuard } from './lib/quit-guard-instance'
import { quitPromptLabel } from './lib/quit-exit'

/**
 * 冷启动期的退出守卫入口。
 *
 * `index.html` 先用静态启动动画盖住页面，主包里的 React 要等 chunk 解析完才挂载。
 * 这段时间里菜单「退出 Nioma」没有加速键（macOS 会把加速键交给 NSMenu 先行处理，
 * 按键到不了渲染层，见 app-menu.ts），若退出监听只挂在 React 的 `QuitExitGuard`
 * 里，启动动画期间按 ⌘Q / Ctrl+Q 就完全没反应。
 *
 * 这个入口在主包之前执行：先装上同一条退出守卫，提示层用和 `QuitExitGuard`
 * 相同的 `.quit-exit` 结构，不依赖 React；等 React 挂载后由组件把设置页改动的
 * 退出方式、长按时长和录制状态同步进来。提示样式放在 index.html 的关键内联
 * 样式里（与启动动画同一处），不能等主包引入的 index.css。
 */
function createQuitPrompt(doc: Document): { render: (view: QuitGuardView | null) => void } {
  let host: HTMLDivElement | null = null
  let label: HTMLSpanElement | null = null
  let fill: HTMLSpanElement | null = null

  return {
    render(view) {
      if (!view) {
        host?.remove()
        host = null
        label = null
        fill = null
        return
      }
      if (!host) {
        host = doc.createElement('div')
        host.className = 'quit-exit'
        host.setAttribute('role', 'status')
        host.setAttribute('aria-live', 'polite')
        label = doc.createElement('span')
        label.className = 'quit-exit-label'
        const track = doc.createElement('span')
        track.className = 'quit-exit-track'
        track.setAttribute('aria-hidden', 'true')
        fill = doc.createElement('span')
        fill.className = 'quit-exit-fill'
        track.appendChild(fill)
        host.append(label, track)
        doc.body.appendChild(host)
      }
      label!.textContent = quitPromptLabel(view.mode, view.quitKey)
      fill!.style.width = `${Math.round(view.progress * 100)}%`
    },
  }
}

const nioma = window.nioma as typeof window.nioma | undefined
if (nioma) {
  const bootstrap = nioma.ui.bootstrap()
  const prompt = createQuitPrompt(document)
  const guard = new QuitGuard({
    host: window,
    config: {
      platform: nioma.platform,
      mode: bootstrap?.quitMode ?? 'confirm',
      holdMs: bootstrap?.quitHoldMs ?? DEFAULT_QUIT_HOLD_MS,
      blocked: false,
    },
    onView: (view) => prompt.render(view),
    onQuit: () => {
      void nioma.ui.quit().catch(() => undefined)
    },
  })
  registerQuitGuard(guard)
  guard.start()
}
