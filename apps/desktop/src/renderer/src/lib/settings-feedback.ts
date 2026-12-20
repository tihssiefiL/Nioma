import { confirm, notify } from '../ui'

let savedTimer: number | undefined

/**
 * 静默保存的轻反馈。
 *
 * 主题/缩放/声音这类设置改完即落盘，原先没有任何确认；但每拨一次开关都弹
 * 一条 toast 又太吵，所以连续改动在 500ms 内合并成一条「设置已保存」。
 * 失败不走这里：各面板自己的 alert 负责把错误说清楚。
 */
export function notifySettingsSaved(description?: string): void {
  if (savedTimer !== undefined) window.clearTimeout(savedTimer)
  savedTimer = window.setTimeout(() => {
    savedTimer = undefined
    notify.success({ title: '设置已保存', durationMs: 3000, ...(description ? { description } : {}) })
  }, 500)
}

/**
 * 子页表单未保存时的离开确认（切分区、返回对话、子页返回/取消共用）。
 * true = 用户确认放弃修改；false = 留在表单继续编辑。
 */
export function confirmDiscardUnsaved(): Promise<boolean> {
  return confirm({
    title: '放弃未保存的修改？',
    content: '表单还没有保存，离开后填写的内容会丢失。',
    okText: '放弃修改',
    cancelText: '继续编辑',
    tone: 'warn',
  })
}