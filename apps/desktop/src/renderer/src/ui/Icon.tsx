import { ICON_NAMES, isIconEmoji, isIconName, type IconName } from '@nioma/protocol'
import { Button } from './Button'
import { Input } from './Input'

const icons = {
  clock: ['时钟', 'accent', 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2'],
  news: ['新闻', 'code-link', 'M5 20h13a3 3 0 0 0 3-3V4H7v14a2 2 0 0 1-4 0V8h4M11 8h6v4h-6zM11 16h6'],
  report: ['报告', 'code-keyword', 'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h4'],
  chart: ['数据分析', 'ok', 'M3 3v18h18M7 16v-4m5 4V6m5 10V9'],
  code: ['代码', 'code-function', 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16'],
  test: ['测试', 'ok', 'M9 3h6m-5 0v7L4 19q-1 2 2 2h12q3 0 2-2l-6-9V3M8 14h8'],
  globe: ['网络', 'code-link', 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M3 12h18M12 3C6 9 6 15 12 21 18 15 18 9 12 3Z'],
  mail: ['邮件', 'code-tag', 'M3 5h18v14H3zM3 6l9 7 9-7'],
  folder: ['文件', 'code-number', 'M3 5h6l2 3h10v12H3zM3 11h18'],
  calendar: ['日程', 'code-keyword', 'M4 5h16v16H4zM4 10h16M8 3v4m8-4v4M8 15h3'],
  bell: ['提醒', 'code-number', 'M5 12a7 7 0 1 1 14 0v2l2 3H3l2-3zM10 20q2 2 4 0M12 3v2'],
  sparkles: ['创作', 'code-literal', 'M10 5q1 8 8 8-7 1-8 8-1-7-8-8 7 0 8-8ZM18 2v6m-3-3h6'],
} satisfies Record<IconName, [string, string, string]>

export function Icon({ name = 'clock', size = 18, badge = false, decorative = false }: {
  name?: string
  size?: number
  badge?: boolean
  decorative?: boolean
}) {
  const emoji = isIconEmoji(name)
  const [label, color, path] = icons[isIconName(name) ? name : 'clock']
  return <span className={badge ? 'ui-icon ui-icon-badge' : 'ui-icon'}
    style={{ fontSize: size, color: `var(--${color})` }}
    role={decorative ? undefined : 'img'} aria-hidden={decorative || undefined}
    aria-label={decorative ? undefined : emoji ? name : label}>
    {emoji ? name : <svg width="1em" height="1em" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={path} />
    </svg>}
  </span>
}

/** 受控选择器。自定义输入在提交前保留原文，方便用户修正多余字符。 */
export function IconPicker({ value, onChange, disabled = false, label = '图标' }: {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  label?: string
}) {
  const custom = !isIconName(value)
  const invalid = custom && !isIconEmoji(value)
  return <div className="ui-icon-picker" role="group" aria-label={label}>
    <div className="ui-icon-options" role="radiogroup" aria-label="预设图标">
      {ICON_NAMES.map((name, index) => (
        <Button key={name} variant="ghost" disabled={disabled} role="radio"
          aria-label={icons[name][0]} title={icons[name][0]} aria-checked={value === name}
          tabIndex={value === name || (custom && index === 0) ? 0 : -1}
          onClick={() => onChange(name)}
          onKeyDown={event => {
            const count = ICON_NAMES.length
            const next = ({
              ArrowRight: (index + 1) % count, ArrowDown: (index + 1) % count,
              ArrowLeft: (index + count - 1) % count, ArrowUp: (index + count - 1) % count,
              Home: 0, End: count - 1,
            } as Record<string, number>)[event.key]
            if (next === undefined) return
            event.preventDefault()
            onChange(ICON_NAMES[next]!)
            event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus()
          }}>
          <Icon name={name} decorative />
        </Button>
      ))}
    </div>
    <Input size="sm" className="ui-icon-custom" disabled={disabled} aria-label="自定义 Emoji"
      placeholder="Emoji" aria-invalid={invalid} value={custom ? value : ''}
      onChange={text => onChange(text.trim() || 'clock')} />
    {invalid && <span role="alert">请输入一个 Emoji</span>}
  </div>
}
