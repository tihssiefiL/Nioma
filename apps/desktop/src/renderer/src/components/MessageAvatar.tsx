import niomaAvatarUrl from '../assets/nioma-avatar.png'

export interface MessageAvatarProps {
  role: 'user' | 'assistant'
}

/**
 * 气泡旁边的说话人头像。
 *
 * 助手用应用图标里的牛头（透明底，外面套一层品牌绿的圆角角标），用户用中性
 * 人像。两者的形状不同（圆角方形 vs 圆形），一眼就能分清是谁在说，不靠颜色。
 *
 * 整块 aria-hidden：说话人已经由气泡左右位置和气泡里的「你 / Nioma」标签表达，
 * 头像再出声只会让读屏在每条消息前重复一遍名字。
 */
export function MessageAvatar({ role }: MessageAvatarProps): React.JSX.Element {
  return (
    <span className={`message-avatar is-${role}`} aria-hidden="true">
      {role === 'user' ? (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="8" r="3.6" />
          <path d="M4.9 20c.7-3.7 3.7-5.8 7.1-5.8s6.4 2.1 7.1 5.8" />
        </svg>
      ) : (
        <img src={niomaAvatarUrl} alt="" />
      )}
    </span>
  )
}
