/**
 * 空状态问候与随机提示（时段问候 + 小贴士形态）。
 * 提示只描述 Nioma 真实存在的功能，按模式过滤。
 */

export type WelcomeMode = 'agent' | 'chat'

const TIPS: Record<WelcomeMode, string[]> = {
  agent: [
    '输入 @ 可以引用项目文件，随本轮消息一起发送',
    '输入 # 可以引用专家：这一轮先由他给建议，实施仍由 Agent 完成',
    '「改动」页能查看每轮 diff，并支持单文件撤销',
    '拖拽文件或文件夹到右侧「文件」面板即可导入',
    '按 Alt+Space 可以从任何地方唤起 Nioma',
    '按 ⌘N 快速新建会话，⌘, 打开设置',
  ],
  chat: [
    '粘贴截图或文字到输入框，可以直接作为附件发送',
    '想查本机安装了什么：直接问 Node、Python、Git 的版本',
    '选中多个仓库检查依赖前，需要先授权读取这些目录',
    '按 Alt+Space 可以从任何地方唤起 Nioma',
    '按 ⌘N 快速新建会话，⌘, 打开设置',
    '输入框里的「工具」可以关掉：关掉后就是纯对话',
  ],
}

/** 按小时返回时段问候 */
export function getGreeting(hour: number): string {
  if (hour < 6) return '夜深了'
  if (hour < 12) return '早上好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

/** 随机取一条当前模式的提示 */
export function pickTip(mode: WelcomeMode): string {
  const tips = TIPS[mode]
  return tips[Math.floor(Math.random() * tips.length)] ?? tips[0]!
}