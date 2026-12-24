import { useState } from 'react'
import { getGreeting, pickTip, type WelcomeMode } from '../lib/welcome'

/**
 * ChatView 的外壳件：欢迎空状态与界面图标。
 *
 * 纯展示、没有会话状态；放在入口文件里只会让它继续变长。
 */

/** 空状态引导：时段问候 + 随机小贴士 + 模式说明。 */
export function ChatWelcome({ mode, hasProject }: { mode: WelcomeMode; hasProject: boolean }): React.JSX.Element {
  const [tip] = useState(() => pickTip(mode))
  const greeting = getGreeting(new Date().getHours())
  return (
    <div className="empty chat-empty">
      <h2 className="chat-greeting">{greeting}</h2>
      <p className="chat-tip">
        <span className="chat-tip-badge">提示</span>
        {tip}
      </p>
      <p className="muted">
        {mode === 'agent'
          ? hasProject
            ? '描述你想在当前项目中完成的任务。'
            : '还没有可用的项目。导入一个项目，或切到 Chat 直接提问。'
          : '通用助手：不绑定项目，可直接提问、查环境或分析依赖；输入框里可关闭工具变成纯对话。'}
      </p>
    </div>
  )
}

export function CopyIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15V5a2 2 0 0 1 2-2h10" />
    </svg>
  )
}

export function QuoteIcon(): React.JSX.Element {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9 7H5a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2h2v1a3 3 0 0 1-3 3" />
      <path d="M19 7h-4a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2h2v1a3 3 0 0 1-3 3" />
    </svg>
  )
}

export function CheckIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M4 12.5 9.5 18 20 6" />
    </svg>
  )
}

/** 分叉：主干在下、上下两条叉路。与侧栏的 BranchIcon 同一个语意。 */
export function ForkIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M12 20v-7" />
      <path d="M12 13 6.4 4.8" />
      <path d="M12 13 17.6 4.8" />
    </svg>
  )
}

/** 回退：左折箭头，语意是「把对话拨回这里」。 */
export function RewindIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 10h9a5 5 0 0 1 0 10h-3" />
      <path d="M8 5.5 3.5 10 8 14.5" />
    </svg>
  )
}

export function AlertIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v6" />
      <path d="M12 16.5v.5" />
    </svg>
  )
}

export function AttachIcon(): React.JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 11.5 12 19.5a4.5 4.5 0 0 1-6.4-6.4l8.4-8.4a3 3 0 0 1 4.3 4.3l-8.4 8.4a1.5 1.5 0 0 1-2.2-2.2l7.7-7.7" />
    </svg>
  )
}

export function SendIcon(): React.JSX.Element {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 19V5" />
      <path d="m5.5 11.5 6.5-6.5 6.5 6.5" />
    </svg>
  )
}

export function StopIcon(): React.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="2.5" />
    </svg>
  )
}

