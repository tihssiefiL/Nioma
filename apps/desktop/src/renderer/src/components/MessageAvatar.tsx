import userAvatar from '../assets/apricot-smile.svg'
import assistantAvatar from '../assets/mint-calf.svg'

export interface MessageAvatarProps {
  role: 'user' | 'assistant'
}

// 气泡里的「你 / Nioma」已经标明说话人，装饰性头像不重复朗读。
export function MessageAvatar({ role }: MessageAvatarProps): React.JSX.Element {
  return (
    <img
      className={`message-avatar is-${role}`}
      src={role === 'user' ? userAvatar : assistantAvatar}
      alt=""
      aria-hidden="true"
      draggable={false}
    />
  )
}
