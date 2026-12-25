/** 保存稳定的图标名或单个 Emoji，不接收图片路径、URL 或 SVG 标记。 */
export const ICON_NAMES = [
  'clock', 'news', 'report', 'chart', 'code', 'test',
  'globe', 'mail', 'folder', 'calendar', 'bell', 'sparkles',
] as const

export type IconName = typeof ICON_NAMES[number]

export function isIconName(value: string): value is IconName {
  return ICON_NAMES.some(name => name === value)
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export function isIconEmoji(value: string): boolean {
  return value.length <= 32 && /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3)/u.test(value)
    && Array.from(graphemes.segment(value)).length === 1
}

export function isIconValue(value: unknown): value is string {
  return typeof value === 'string' && (isIconName(value) || isIconEmoji(value))
}
