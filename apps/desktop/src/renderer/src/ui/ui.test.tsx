import { beforeEach, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { getDefaultStore } from 'jotai'
import { Button } from './Button'
import { Cascader } from './Cascader'
import { Checkbox, CheckboxGroup } from './Checkbox'
import { Modal } from './Modal'
import { Menu, edgeEnabledIndex, stepEnabledIndex } from './Menu'
import { DEFAULT_NOTIFY_DURATION_MS } from '@nioma/protocol'
import { destroyNotifications, notificationsAtom, notify } from './Notification'
import { RadioGroup } from './Radio'
import { Select } from './Select'
import { SortableList, moveItem } from './SortableList'
import { Switch } from './Switch'
import { Input } from './Input'
import { KeyValueList } from './KeyValueList'
import { StringList } from './StringList'
import { Textarea } from './Textarea'
import { Tooltip } from './Tooltip'
import { TreeSelect } from './TreeSelect'
import type { CascaderOption, TreeNode } from './index'

function html(element: React.ReactElement): string {
  return renderToStaticMarkup(element)
}

const FRUITS = [
  { value: 'apple', label: '苹果' },
  { value: 'banana', label: '香蕉' },
  { value: 'cherry', label: '樱桃' },
]

describe('Button', () => {
  it('does not submit by default and forwards disabled and accessible labels', () => {
    const markup = html(<Button variant="ghost" disabled aria-label="复制配置">复制</Button>)
    expect(markup).toContain('type="button"')
    expect(markup).toContain('ui-button ui-button-ghost')
    expect(markup).toContain('aria-label="复制配置"')
    expect(markup).toContain('disabled=""')
  })

  it('renders tinted accent and warn variants as their own classes', () => {
    expect(html(<Button variant="accent">采用本地</Button>)).toContain('ui-button ui-button-accent')
    expect(html(<Button variant="warn">采用右侧</Button>)).toContain('ui-button ui-button-warn')
  })
})

describe('Checkbox / Radio', () => {
  it('renders a labelled checkbox with checked state', () => {
    const markup = html(<Checkbox checked onChange={() => undefined}>启用通知</Checkbox>)
    expect(markup).toContain('class="ui-checkbox"')
    expect(markup).toContain('type="checkbox"')
    expect(markup).toContain('checked=""')
    expect(markup).toContain('启用通知')
  })

  it('renders a muted description on its own line', () => {
    const markup = html(<Checkbox description="每周发送">摘要</Checkbox>)
    expect(markup).toContain('ui-choice-label')
    expect(markup).toContain('ui-choice-desc')
  })

  it('renders every option in a checkbox group', () => {
    const markup = html(
      <CheckboxGroup
        value={['a']}
        options={[
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ]}
      />,
    )
    expect(markup).toContain('role="group"')
    expect(markup.match(/type="checkbox"/g)).toHaveLength(2)
  })

  it('renders a radiogroup with one checked option', () => {
    const markup = html(
      <RadioGroup
        value="b"
        options={[
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ]}
      />,
    )
    expect(markup).toContain('role="radiogroup"')
    expect(markup.match(/type="radio"/g)).toHaveLength(2)
    expect(markup).toContain('checked=""')
  })
})

describe('Select', () => {
  it('shows the placeholder when nothing is selected', () => {
    const markup = html(<Select options={FRUITS} />)
    expect(markup).toContain('role="combobox"')
    expect(markup).toContain('ui-select-placeholder')
  })

  it('shows the selected label instead of the raw value', () => {
    const markup = html(<Select value="banana" options={FRUITS} />)
    expect(markup).toContain('香蕉')
    expect(markup).not.toContain('ui-select-placeholder')
  })

  it('renders one tag per selected value and collapses overflow', () => {
    const markup = html(<Select multiple value={['apple', 'banana', 'cherry']} maxTagCount={2} options={FRUITS} />)
    expect(markup.match(/ui-select-tag"/g)).toHaveLength(2)
    expect(markup).toContain('+1')
  })

  it('does not render the popup until opened', () => {
    const markup = html(<Select options={FRUITS} />)
    expect(markup).not.toContain('role="listbox"')
  })
})

describe('Cascader / TreeSelect', () => {
  const options: CascaderOption[] = [
    {
      value: 'east',
      label: '华东',
      children: [{ value: 'shanghai', label: '上海', children: [{ value: 'pudong', label: '浦东新区' }] }],
    },
  ]
  const tree: TreeNode[] = [
    { key: 'ui', label: 'ui', children: [{ key: 'select', label: 'Select.tsx' }] },
  ]

  it('renders the selected cascade path', () => {
    const markup = html(<Cascader options={options} value={['east', 'shanghai', 'pudong']} />)
    expect(markup).toContain('华东')
    expect(markup).toContain('上海')
    expect(markup).toContain('浦东新区')
  })

  it('renders the selected tree node label', () => {
    const markup = html(<TreeSelect treeData={tree} value="select" />)
    expect(markup).toContain('Select.tsx')
    expect(markup).toContain('role="combobox"')
  })

  it('collapses a fully checked branch into one tag', () => {
    const markup = html(<TreeSelect multiple value={['ui', 'select']} treeData={tree} />)
    expect(markup.match(/ui-select-tag"/g)).toHaveLength(1)
    expect(markup).toContain('>ui<')
  })
})

describe('Modal', () => {
  it('renders nothing while closed', () => {
    expect(html(<Modal open={false} onClose={() => undefined} title="标题" />)).toBe('')
  })
})

describe('Menu', () => {
  const items = [
    { id: 'open', label: '用系统程序打开', onSelect: () => undefined },
    { id: 'attach', label: '添加到对话', disabled: true, onSelect: () => undefined },
    { id: 'delete', label: '删除文件', danger: true, onSelect: () => undefined },
  ]

  it('renders a collapsed trigger and no menu items until opened', () => {
    const markup = html(<Menu label="note.md 的更多操作" items={items} />)
    expect(markup).toContain('aria-haspopup="menu"')
    expect(markup).toContain('aria-expanded="false"')
    expect(markup).toContain('aria-label="note.md 的更多操作"')
    expect(markup).not.toContain('role="menu"')
  })

  it('skips disabled items when stepping', () => {
    const flags = [false, true, false]
    expect(stepEnabledIndex(flags, 0, 1)).toBe(2)
    expect(stepEnabledIndex(flags, 2, 1)).toBe(0)
    expect(stepEnabledIndex(flags, 0, -1)).toBe(2)
    // 全部禁用：停在原位，不会转到不存在的项。
    expect(stepEnabledIndex([true, true], 1, 1)).toBe(1)
    expect(stepEnabledIndex([], 0, 1)).toBe(-1)
  })

  it('jumps to the first or last enabled item', () => {
    expect(edgeEnabledIndex([true, false, false], 'first')).toBe(1)
    expect(edgeEnabledIndex([false, false, true], 'last')).toBe(1)
    expect(edgeEnabledIndex([true, true], 'first')).toBe(-1)
  })
})

describe('notify', () => {
  beforeEach(() => destroyNotifications())

  it('pushes a notification with the requested tone and placement', () => {
    notify.success({ title: '保存成功' })
    const items = getDefaultStore().get(notificationsAtom)
    expect(items).toHaveLength(1)
    expect(items[0]?.tone).toBe('success')
    expect(items[0]?.placement).toBe('bottom-right')
    // 未显式指定时长的普通通知走设置里的展示时长（测试环境无 bootstrap，取默认 10 秒）。
    expect(items[0]?.durationMs).toBe(DEFAULT_NOTIFY_DURATION_MS)
  })

  it('keeps errors persistent by default and caps the stack', () => {
    notify.error({ title: '失败' })
    expect(getDefaultStore().get(notificationsAtom)[0]?.durationMs).toBe(0)
    for (let index = 0; index < 10; index += 1) notify.info({ title: `n${index}` })
    expect(getDefaultStore().get(notificationsAtom)).toHaveLength(6)
  })

  it('keeps pause-on-hover opt-out and in-place updates on the record', () => {
    // 撤回类通知：卡片可停留更久，但进度条只反映操作窗口；过期后用 update 原地换动作。
    const id = notify.open({ title: '已移到废纸篓', durationMs: 60000, progressMs: 5000, pauseOnHover: false })
    const items = getDefaultStore().get(notificationsAtom)
    expect(items[0]?.progressMs).toBe(5000)
    expect(items[0]?.pauseOnHover).toBe(false)
    notify.update(id, { title: '撤回已过期', progressMs: 55000, progressKey: 2 })
    const updated = getDefaultStore().get(notificationsAtom)[0]
    expect(updated?.title).toBe('撤回已过期')
    expect(updated?.progressMs).toBe(55000)
    expect(updated?.progressKey).toBe(2)
    notify.update('missing', { title: 'no-op' })
    expect(getDefaultStore().get(notificationsAtom)).toHaveLength(1)
    notify.info({ title: '普通通知' })
    expect(getDefaultStore().get(notificationsAtom)[1]?.pauseOnHover).toBeUndefined()
  })
})

describe('Textarea', () => {
  it('renders a multi-line field with the kit class and rows', () => {
    const markup = html(<Textarea aria-label="参数" rows={4} defaultValue="-y" />)
    expect(markup).toContain('class="ui-textarea"')
    expect(markup).toContain('rows="4"')
    expect(markup).toContain('-y')
    expect(markup).toContain('aria-label="参数"')
  })

  it('switches to the compact variant and can drop the resize grip', () => {
    expect(html(<Textarea size="sm" />)).toContain('ui-textarea-sm')
    expect(html(<Textarea resize="none" />)).toContain('ui-textarea-fixed')
    expect(html(<Textarea />)).not.toContain('ui-textarea-fixed')
  })

  it('renders the disabled, readonly and placeholder states', () => {
    const markup = html(<Textarea disabled readOnly placeholder="每行一个" />)
    expect(markup).toContain('disabled=""')
    expect(markup.toLowerCase()).toContain('readonly=""')
    expect(markup).toContain('placeholder="每行一个"')
  })
})

describe('Input', () => {
  it('renders a single-line field with the kit class and value', () => {
    const markup = html(<Input aria-label="名称" defaultValue="memory" />)
    expect(markup).toContain('class="ui-input"')
    expect(markup).toContain('type="text"')
    expect(markup).toContain('value="memory"')
    expect(markup).toContain('aria-label="名称"')
  })

  it('switches to the compact variant', () => {
    expect(html(<Input size="sm" />)).toContain('ui-input-sm')
    expect(html(<Input />)).not.toContain('ui-input-sm')
  })

  it('carries type, inputMode, invalid and disabled state', () => {
    const markup = html(
      <Input type="password" inputMode="numeric" aria-invalid disabled placeholder="粘贴 Key" />,
    )
    expect(markup).toContain('type="password"')
    expect(markup.toLowerCase()).toContain('inputmode="numeric"')
    expect(markup).toContain('aria-invalid="true"')
    expect(markup).toContain('disabled=""')
    expect(markup).toContain('placeholder="粘贴 Key"')
  })
})

describe('StringList', () => {
  it('renders one field per item plus the append button', () => {
    const markup = html(
      <StringList aria-label="参数" value={['-y', 'server-memory']} onChange={() => undefined} />,
    )
    expect(markup.match(/class="ui-input"/g)).toHaveLength(2)
    expect(markup).toContain('参数 第 1 项')
    expect(markup).toContain('参数 第 2 项')
    expect(markup).toContain('添加一项')
    expect(markup.match(/ui-list-remove/g)).toHaveLength(2)
  })

  it('shows the empty hint and keeps the append button', () => {
    const markup = html(
      <StringList aria-label="参数" value={[]} onChange={() => undefined} emptyLabel="还没有参数。" />,
    )
    expect(markup).toContain('还没有参数。')
    expect(markup).toContain('ui-list-add')
  })
})

describe('KeyValueList', () => {
  it('renders a key and a value field per row', () => {
    const markup = html(
      <KeyValueList
        aria-label="环境变量"
        value={[{ key: 'TOKEN', value: '${TOKEN}' }]}
        onChange={() => undefined}
      />,
    )
    expect(markup).toContain('ui-kv-key')
    expect(markup).toContain('ui-kv-value')
    expect(markup).toContain('环境变量第 1 行名称')
    expect(markup).toContain('环境变量第 1 行取值')
  })

  it('marks duplicated keys and explains why saving is blocked', () => {
    const markup = html(
      <KeyValueList
        aria-label="环境变量"
        value={[
          { key: 'TOKEN', value: '1' },
          { key: 'TOKEN', value: '2' },
        ]}
        onChange={() => undefined}
      />,
    )
    expect(markup).toContain('role="alert"')
    expect(markup).toContain('名称重复')
    expect(markup.match(/aria-invalid="true"/g)).toHaveLength(4)
  })

  it('marks a value without a name', () => {
    const markup = html(
      <KeyValueList
        aria-label="Header"
        value={[{ key: '', value: 'orphan' }]}
        onChange={() => undefined}
      />,
    )
    expect(markup).toContain('aria-invalid="true"')
  })
})

describe('Tooltip', () => {  it('renders the trigger without a bubble until it is hovered', () => {
    const markup = html(
      <Tooltip label="归档 · 收进下方归档组">
        <button type="button" aria-label="归档会话">
          归档
        </button>
      </Tooltip>,
    )
    expect(markup).toContain('ui-tooltip-anchor')
    expect(markup).toContain('aria-label="归档会话"')
    // 气泡是 Portal + 悬停后才挂载的，首帧不该出现在静态标记里。
    expect(markup).not.toContain('role="tooltip"')
    expect(markup).not.toContain('归档 · 收进下方归档组')
  })
})

describe('SortableList', () => {
  const items = [
    { id: 'a', title: '一' },
    { id: 'b', title: '二' },
  ]

  function renderList(): string {
    return html(
      <SortableList
        items={items}
        getId={(item) => item.id}
        getItemLabel={(item) => item.title}
        getItemClassName={() => 'project-item'}
        onReorder={() => undefined}
        renderItem={(item) => <span className="row-title">{item.title}</span>}
        label="星标会话"
        className="project-list"
        handleClassName="session-handle"
      />,
    )
  }

  it('按传入顺序渲染行，并把无障碍信息挂在手柄上', () => {
    const markup = renderList()
    expect(markup).toContain('class="ui-sortable project-list"')
    expect(markup).toContain('aria-label="星标会话"')
    expect(markup).toContain('aria-roledescription="可拖动排序"')
    expect(markup).toContain('aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Alt+Home Alt+End"')
    expect(markup).toContain('class="ui-sortable-handle session-handle"')
    expect(markup).toContain('aria-label="调整「一」的顺序，当前第 1 位"')
    expect(markup).toContain('data-sortable-id="a"')
    expect(markup.indexOf('row-title">一')).toBeLessThan(markup.indexOf('row-title">二'))
    // 播报区存在（内容由交互填充），读屏靠它听到「已移动到第 2 位」。
    expect(markup).toContain('aria-live="polite"')
  })

  it('把调用方的行类名加到 li 上，拖动中才加 is-dragging', () => {
    const markup = renderList()
    expect(markup).toContain('class="ui-sortable-item project-item"')
    expect(markup).not.toContain('is-dragging')
  })
})

describe('moveItem', () => {
  const ids = ['a', 'b', 'c', 'd']

  it('向前 / 向后移动一位', () => {
    expect(moveItem(ids, 0, 2)).toEqual(['b', 'c', 'a', 'd'])
    expect(moveItem(ids, 3, 1)).toEqual(['a', 'd', 'b', 'c'])
  })

  it('移到首尾', () => {
    expect(moveItem(ids, 2, 0)).toEqual(['c', 'a', 'b', 'd'])
    expect(moveItem(ids, 1, 3)).toEqual(['a', 'c', 'd', 'b'])
  })

  it('越界或原地移动返回等值新数组，且不改入参', () => {
    expect(moveItem(ids, 0, 0)).toEqual(ids)
    expect(moveItem(ids, -1, 2)).toEqual(ids)
    expect(moveItem(ids, 0, 4)).toEqual(ids)
    expect(ids).toEqual(['a', 'b', 'c', 'd'])
  })
})

describe('Switch', () => {
  it('renders as a role=switch checkbox with checked state and label', () => {
    const markup = html(<Switch checked onChange={() => undefined}>外部接管</Switch>)
    expect(markup).toContain('class="ui-switch"')
    expect(markup).toContain('role="switch"')
    expect(markup).toContain('aria-checked="true"')
    expect(markup).toContain('外部接管')
  })

  it('renders description and disabled state', () => {
    const markup = html(
      <Switch disabled description="关闭后不监听端口">
        启用
      </Switch>,
    )
    expect(markup).toContain('is-disabled')
    expect(markup).toContain('关闭后不监听端口')
  })
})
