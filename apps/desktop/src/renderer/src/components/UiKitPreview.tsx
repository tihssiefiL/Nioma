import { useState } from 'react'
import { Button, Cascader, Checkbox, CheckboxGroup, Drawer, Icon, IconPicker, Input, KeyValueList, Menu, Modal, Popover, Progress, RadioGroup, Select, ShortcutInput, SortableList, StringList, Switch, Textarea, Tooltip, TreeSelect, Upload, alert, confirm, notify } from '../ui'
import type { CascaderOption, TreeNode } from '../ui'
import { ResizeHandle } from './ResizeHandle'

const FRUITS = [
  { value: 'apple', label: '苹果' },
  { value: 'banana', label: '香蕉' },
  { value: 'cherry', label: '樱桃' },
  { value: 'durian', label: '榴莲', description: '气味浓烈，谨慎选择' },
  { value: 'elderberry', label: '接骨木莓', disabled: true },
]

const GROUPED = [
  {
    label: '常用',
    options: [
      { value: 'gpt', label: 'GPT-5', description: '通用对话与推理' },
      { value: 'claude', label: 'Claude', description: '长上下文与写作' },
    ],
  },
  {
    label: '本地',
    options: [
      { value: 'qwen', label: 'Qwen', description: '中文任务' },
      { value: 'deepseek', label: 'DeepSeek', description: '代码与数学' },
    ],
  },
]

const REGIONS: CascaderOption[] = [
  {
    value: 'east',
    label: '华东',
    children: [
      {
        value: 'shanghai',
        label: '上海',
        children: [
          { value: 'pudong', label: '浦东新区' },
          { value: 'xuhui', label: '徐汇区' },
        ],
      },
      { value: 'hangzhou', label: '杭州' },
    ],
  },
  {
    value: 'south',
    label: '华南',
    children: [
      { value: 'guangzhou', label: '广州' },
      { value: 'shenzhen', label: '深圳' },
    ],
  },
  {
    value: 'north',
    label: '华北',
    children: [{ value: 'beijing', label: '北京' }],
  },
]

const TREE: TreeNode[] = [
  {
    key: 'renderer',
    label: 'renderer',
    children: [
      { key: 'app', label: 'App.tsx' },
      { key: 'ui', label: 'ui/', children: [
        { key: 'select', label: 'Select.tsx' },
        { key: 'tree', label: 'TreeSelect.tsx' },
      ] },
    ],
  },
  {
    key: 'main',
    label: 'main',
    children: [
      { key: 'ipc', label: 'ipc.ts' },
      { key: 'runtime', label: 'runtime.ts' },
    ],
  },
  { key: 'readme', label: 'README.md', description: '项目说明' },
]

export function UiKitPreview(): React.JSX.Element {
  const [icon, setIcon] = useState('news')
  const [single, setSingle] = useState('apple')
  const [multi, setMulti] = useState<string[]>(['apple', 'cherry'])
  const [searched, setSearched] = useState('')
  const [region, setRegion] = useState<string[]>(['east', 'shanghai', 'pudong'])
  const [treeSingle, setTreeSingle] = useState('select')
  const [treeMulti, setTreeMulti] = useState<string[]>(['ui'])
  const [checks, setChecks] = useState<string[]>(['notify'])
  const [radio, setRadio] = useState('balanced')
  const [agree, setAgree] = useState(true)
  const [note, setNote] = useState('第一行\n第二行：多行文本按内容换行，高度可拖拽调整。')
  const [args, setArgs] = useState(['-y', '@modelcontextprotocol/server-memory'])
  const [envRows, setEnvRows] = useState([
    { key: 'TOKEN', value: '${TOKEN}' },
    { key: 'MODE', value: 'read-only' },
  ])
  const [shortcut, setShortcut] = useState('CmdOrCtrl+Shift+W')
  const [menuOpens, setMenuOpens] = useState(0)
  const [modalOpen, setModalOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [sortableItems, setSortableItems] = useState([
    { id: 'plan', title: '梳理需求' },
    { id: 'build', title: '实现接口' },
    { id: 'verify', title: '跑测试与构建' },
    { id: 'ship', title: '提交并交付' },
  ])

  return (
    <div className="ui-kit">
      <header className="ui-kit-head">
        <h1>界面组件</h1>
        <p>
          公共组件预览与验收页。这里的控件都复用同一套主题变量，深色与浅色主题下保持一致；确认样式与交互后，再逐步替换系统里的原生元素。
        </p>
      </header>

      <section className="ui-kit-section">
        <h2>按钮</h2>
        <div className="ui-kit-row">
          <Button>次要按钮</Button>
          <Button variant="primary">主要按钮</Button>
          <Button variant="danger">危险操作</Button>
          <Button variant="ghost">幽灵按钮</Button>
          <Button variant="accent">蓝色调按钮</Button>
          <Button variant="warn">琥珀色调按钮</Button>
          <Button disabled>禁用</Button>
        </div>
      </section>

      <section className="ui-kit-section">
        <h2>图标（Icon / IconPicker）</h2>
        <div className="ui-kit-row">
          <Icon name={icon} badge size={20} />
          <IconPicker value={icon} onChange={setIcon} />
        </div>
        <IconPicker label="禁用图标选择" value="chart" disabled onChange={() => {}} />
      </section>

      <section className="ui-kit-section">
        <h2>分隔条（ResizeHandle）</h2>
        <p className="ui-kit-note">
          左右与上方分隔条共用实现：方向键步进、Home/End 到边界、双击复位，ARIA 标注当前值与上下限。
        </p>
        <ResizeHandleDemo />
      </section>

      <section className="ui-kit-section">
        <h2>文本输入（Input / Textarea）</h2>
        <div className="ui-kit-split">
          <div className="ui-kit-field">
            <span className="ui-kit-label">单行（md）</span>
            <Input aria-label="示例单行文本" defaultValue="Nioma" placeholder="占位提示" />
            <Input aria-label="密钥示例" type="password" defaultValue="secret-token" />
            <span className="ui-kit-note">单行输入支持 text / password / url / search 与数字键盘提示。</span>
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">单行（sm / 禁用 / 错误）</span>
            <Input aria-label="紧凑单行文本" size="sm" placeholder="侧栏里的短输入…" />
            <Input aria-label="禁用单行文本" size="sm" disabled defaultValue="禁用状态" />
            <Input aria-label="校验失败单行文本" size="sm" aria-invalid defaultValue="invalid" />
          </div>
        </div>
        <div className="ui-kit-split">
          <div className="ui-kit-field">
            <span className="ui-kit-label">多行（md）</span>
            <Textarea
              aria-label="示例多行文本"
              value={note}
              onChange={setNote}
              rows={3}
              placeholder="每行一条，例如参数或环境变量"
            />
            <span className="ui-kit-note">默认 13px 字号，可垂直拖拽；聚焦时描边高亮。</span>
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">多行（sm / 固定高度 / 禁用）</span>
            <Textarea aria-label="紧凑多行文本" size="sm" rows={2} placeholder="侧栏里的短输入…" />
            <Textarea
              aria-label="固定高度多行文本"
              size="sm"
              resize="none"
              rows={2}
              defaultValue="resize=none：不给拖拽手柄，适合短备注。"
            />
            <Textarea aria-label="禁用多行文本" disabled rows={2} defaultValue="禁用状态" />
          </div>
        </div>
      </section>

      <section className="ui-kit-section">
        <h2>可编辑列表（StringList / KeyValueList）</h2>
        <div className="ui-kit-split">
          <div className="ui-kit-field">
            <span className="ui-kit-label">字符串列表（顺序有意义）</span>
            <StringList
              aria-label="示例参数"
              value={args}
              onChange={setArgs}
              placeholder="-y"
              addLabel="添加参数"
              emptyLabel="还没有参数。"
            />
            <span className="ui-kit-note">
              Enter 跳到下一项、末项再 Enter 新增；粘贴多行会按行拆成多项。
            </span>
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">键值列表（顺序无关，重名会报错）</span>
            <KeyValueList
              aria-label="示例环境变量"
              value={envRows}
              onChange={setEnvRows}
              keyPlaceholder="TOKEN"
              valuePlaceholder="${MY_TOKEN}"
              addLabel="添加变量"
              emptyLabel="没有环境变量。"
            />
            <span className="ui-kit-note">
              Extra：把两行名称改成一样的，会立刻标红并给出提示。
            </span>
          </div>
        </div>
      </section>

      <section className="ui-kit-section">
        <h2>单选与复选</h2>
        <div className="ui-kit-split">
          <div className="ui-kit-field">
            <span className="ui-kit-label">复选框</span>
            <div className="ui-choice-group">
              <Checkbox checked={agree} onChange={setAgree}>启用通知</Checkbox>
              <Checkbox checked indeterminate onChange={() => undefined}>部分选中</Checkbox>
              <Checkbox disabled>禁用项</Checkbox>
              <Checkbox description="带有第二行说明的选项">带说明</Checkbox>
              <Switch checked={agree} onChange={setAgree}>开关</Switch>
              <Switch description="带说明的开关">带说明</Switch>
              <Switch disabled>禁用开关</Switch>
            </div>
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">复选框组</span>
            <CheckboxGroup
              value={checks}
              onChange={setChecks}
              options={[
                { value: 'notify', label: '消息通知' },
                { value: 'digest', label: '每周摘要', description: '周一早上发送' },
                { value: 'sound', label: '提示音' },
              ]}
            />
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">单选组</span>
            <RadioGroup
              value={radio}
              onChange={setRadio}
              options={[
                { value: 'fast', label: '速度优先' },
                { value: 'balanced', label: '均衡', description: '默认策略' },
                { value: 'quality', label: '质量优先' },
              ]}
            />
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">横向单选</span>
            <RadioGroup
              direction="horizontal"
              defaultValue="a"
              options={[
                { value: 'a', label: '全部' },
                { value: 'b', label: '已读' },
                { value: 'c', label: '未读' },
              ]}
            />
          </div>
        </div>
      </section>

      <section className="ui-kit-section">
        <h2>下拉选择</h2>
        <div className="ui-kit-grid">
          <div className="ui-kit-field">
            <span className="ui-kit-label">单选</span>
            <Select value={single} onChange={(value) => setSingle(value)} options={FRUITS} />
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">单选 + 搜索 + 分组</span>
            <Select
              searchable
              clearable
              value={searched}
              onChange={(value) => setSearched(value)}
              options={GROUPED}
              placeholder="选择模型"
            />
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">多选（标签折叠）</span>
            <Select multiple value={multi} onChange={(value) => setMulti(value)} options={FRUITS} maxTagCount={2} />
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">小尺寸 / 禁用</span>
            <div className="ui-kit-row">
              <Select size="sm" defaultValue="banana" options={FRUITS} aria-label="小尺寸单选" />
              <Select disabled defaultValue="apple" options={FRUITS} aria-label="禁用单选" />
            </div>
          </div>
        </div>
        <p className="ui-kit-note">
          下拉支持键盘操作：↑/↓ 移动、Enter 选择、Esc 关闭，多选时回车不会收起面板。
        </p>
      </section>

      <section className="ui-kit-section">
        <h2>级联与下拉树</h2>
        <div className="ui-kit-grid">
          <div className="ui-kit-field">
            <span className="ui-kit-label">级联（逐列选择）</span>
            <Cascader value={region} onChange={(value) => setRegion(value)} options={REGIONS} clearable />
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">级联（可选中中间层）</span>
            <Cascader changeOnSelect options={REGIONS} defaultValue={['south']} />
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">下拉树 · 单选</span>
            <TreeSelect
              searchable
              value={treeSingle}
              onChange={(value) => setTreeSingle(value)}
              treeData={TREE}
              defaultExpandAll
            />
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">下拉树 · 多选（父子联动）</span>
            <TreeSelect
              multiple
              searchable
              clearable
              value={treeMulti}
              onChange={(value) => setTreeMulti(value)}
              treeData={TREE}
              defaultExpandAll
            />
          </div>
        </div>
        <p className="ui-kit-note">
          下拉树多选会把父级勾选与子级联动；已整体勾选的父节点在触发器中只显示为一个标签，避免刷屏。
        </p>
      </section>

      <section className="ui-kit-section">
        <h2>通知（notify）</h2>
        <div className="ui-kit-row">
          <button
            type="button"
            className="ui-button"
            onClick={() => notify.info({ title: '已开始索引项目文件', description: '首次索引可能需要几十秒，完成前搜索只覆盖已读取的文件。' })}
          >
            信息通知
          </button>
          <button
            type="button"
            className="ui-button ui-button-primary"
            onClick={() => notify.success({ title: '保存成功', description: '渠道配置已更新。' })}
          >
            成功通知
          </button>
          <button
            type="button"
            className="ui-button"
            onClick={() => notify.warn({ title: '上下文接近上限', description: '剩余约 8%，建议压缩历史后再继续。' })}
          >
            警告通知
          </button>
          <button
            type="button"
            className="ui-button ui-button-danger"
            onClick={() =>
              notify.error({
                title: '命令执行失败',
                description: 'ENOENT: 找不到指定的可执行文件。',
                action: { label: '查看日志', onClick: () => notify.info({ title: '已打开日志（示例）' }) },
              })
            }
          >
            错误通知（常驻）
          </button>
        </div>
        <p className="ui-kit-note">
          通知与顶部居中提示（消息盒子）分属两种语义：通知带标题、正文和操作按钮，错误通知默认常驻，需要手动关闭。
        </p>
      </section>

      <section className="ui-kit-section">
        <h2>行动菜单（Menu）</h2>
        <div className="ui-kit-row">
          <Menu
            openOnHover
            side="right"
            label="悬停展开操作"
            triggerContent="悬停展开"
            triggerClassName="ui-kit-hover-menu"
            items={[{ id: 'rename', label: '重命名', onSelect: () => notify.info({ title: '重命名示例' }) }]}
          />
          <Menu
            label="示例文件 的更多操作"
            onOpen={() => setMenuOpens((count) => count + 1)}
            items={[
              { id: 'open', label: '用系统程序打开', onSelect: () => notify.info({ title: '已用系统程序打开（示例）' }) },
              { id: 'attach', label: '添加到对话', onSelect: () => notify.info({ title: '已添加到对话（示例）' }) },
              {
                id: 'reference',
                label: '引用到输入框',
                disabled: true,
                hint: '仅 Agent 会话且已绑定项目时可用',
                onSelect: () => undefined,
              },
              { id: 'move', label: '重命名 / 移动…', onSelect: () => undefined },
              {
                id: 'delete',
                label: '删除文件',
                danger: true,
                onSelect: () => notify.warn({ title: '删除需要二次确认（示例）' }),
              },
            ]}
          />
          <span className="muted">已打开 {menuOpens} 次</span>
          <span className="ui-kit-note" style={{ margin: 0 }}>
            ↑↓ 移动、Enter 选择、Esc 关闭；禁用项带原因说明，危险项红色且排在末尾。
          </span>
        </div>
      </section>

      <section className="ui-kit-section">
        <h2>快捷键录制（ShortcutInput）</h2>
        <div className="ui-kit-row">
          <ShortcutInput
            aria-label="示例快捷键"
            value={shortcut}
            platform={window.nioma.platform}
            onChange={setShortcut}
          />
          <ShortcutInput aria-label="禁用示例" value="" disabled onChange={() => {}} />
          <span className="ui-kit-note">
            点击后按下组合键即录制，Esc 取消；只接受带 ⌘ / ⌃ / ⌥ 的组合，纯字母会被拒。
          </span>
        </div>
      </section>

      <section className="ui-kit-section">
        <h2>文件选择（Upload）</h2>
        <div className="ui-kit-split">
          <div className="ui-kit-field">
            <span className="ui-kit-label">按钮模式</span>
            <div className="ui-kit-row">
              <Upload
                accept=".md"
                onFiles={(files) =>
                  notify.info({ title: `已选择 ${files.length} 个文件`, description: files.map((item) => item.name).join('、') })
                }
              >
                导入技能（.md）
              </Upload>
              <Upload
                multiple
                accept="image/*"
                onFiles={(files) =>
                  notify.info({ title: `已选择 ${files.length} 张图片`, description: files.map((item) => item.name).join('、') })
                }
              >
                选择图片（多选）
              </Upload>
              <Upload disabled onFiles={() => undefined}>禁用</Upload>
            </div>
            <span className="ui-kit-note">
              只负责选文件，不读取内容；选择后会清空 input，重复选同一文件仍会回调。
            </span>
          </div>
          <div className="ui-kit-field">
            <span className="ui-kit-label">落区模式（拖入或点击）</span>
            <Upload
              dropzone
              accept=".md"
              hint="支持 .md 文件，可拖入多个"
              aria-label="导入技能文件"
              onFiles={(files) =>
                notify.info({ title: `落区收到 ${files.length} 个文件`, description: files.map((item) => item.name).join('、') })
              }
            >
              拖入技能文件，或点击选择
            </Upload>
            <Upload dropzone disabled hint="禁用状态不可拖入" onFiles={() => undefined}>
              禁用落区
            </Upload>
            <span className="ui-kit-note">落区可聚焦，Enter / Space 打开文件选择；拖拽悬停时高亮。</span>
          </div>
        </div>
      </section>

      <section className="ui-kit-section">
        <h2>悬浮提示</h2>
        <div className="ui-kit-row">
          <Tooltip label="归档会话（可在归档组取消）">
            <button type="button" className="ui-button" aria-label="归档会话">
              归档
            </button>
          </Tooltip>
          <Tooltip label="从列表移除（保留磁盘记录）">
            <button type="button" className="ui-button" aria-label="移除会话">
              移除
            </button>
          </Tooltip>
          <Tooltip label="这个气泡贴在下方" placement="bottom">
            <button type="button" className="ui-button" aria-label="下方提示">
              下方
            </button>
          </Tooltip>
          <Tooltip label="不该出现的气泡" disabled>
            <button type="button" className="ui-button" aria-label="禁用提示">
              禁用
            </button>
          </Tooltip>
          <Tooltip variant="detail" label={<TooltipDetailSample />}>
            <button type="button" className="ui-button" aria-label="明细提示">
              明细
            </button>
          </Tooltip>
        </div>
        <span className="ui-kit-note">
          鼠标点击不会让气泡在焦点上复活；弹层打开时用 disabled 压住气泡，避免遮挡弹层文字。
          variant="detail" 用于多行明细：卡片更宽、左对齐，路径只在分隔符后断行。
        </span>
      </section>

      <section className="ui-kit-section">
        <h2>点击气泡（Popover）</h2>
        <div className="ui-kit-row">
          <Popover
            label="统计口径"
            trigger={
              <button type="button" className="ui-button">
                未使用
              </button>
            }
          >
            <p>
              <strong>「未使用」是怎么算的</strong>
            </p>
            <span className="ui-kit-note">只有加载技能说明才计数；读资源、看详情都不算。</span>
          </Popover>
          <Popover
            label="禁用示例"
            disabled
            trigger={
              <button type="button" className="ui-button">
                禁用
              </button>
            }
          >
            <span className="ui-kit-note">禁用时不该弹出的内容</span>
          </Popover>
          <Popover
            label="贴在下方"
            placement="top"
            trigger={
              <button type="button" className="ui-button">
                首选在上方
              </button>
            }
          >
            <span className="ui-kit-note">空间不够时自动翻到另一侧。</span>
          </Popover>
        </div>
        <span className="ui-kit-note">
          点击开合，Esc 或点击气泡外关闭；触发器带 aria-expanded / aria-controls，气泡带 role="dialog" 与
          aria-label。与 Tooltip 的分工：悬停提示用 Tooltip，需要点击保留的多行说明用 Popover。
        </span>
      </section>

      <section className="ui-kit-section">
        <h2>拖动排序（SortableList）</h2>
        <div className="ui-kit-row">
          <SortableList
            items={sortableItems}
            getId={(item) => item.id}
            getItemLabel={(item) => item.title}
            getItemClassName={() => 'ui-kit-sortable-item'}
            onReorder={(ids) =>
              setSortableItems((list) => ids.flatMap((id) => list.filter((item) => item.id === id)))
            }
            renderItem={(item) => <span className="ui-kit-sortable-title">{item.title}</span>}
            label="示例排序列表"
            className="ui-kit-sortable"
            handleClassName="ui-kit-sortable-handle"
          />
          <span className="ui-kit-note" style={{ margin: 0 }}>
            拖手柄重排；键盘 ⌥↑ / ⌥↓ 上下一格、⌥Home / ⌥End 到首尾，Esc 取消拖动。
          </span>
        </div>
      </section>

      <section className="ui-kit-section">
        <h2>弹框与抽屉</h2>
        <div className="ui-kit-row">
          <button type="button" className="ui-button" onClick={() => setModalOpen(true)}>
            打开弹框
          </button>
          <button
            type="button"
            className="ui-button"
            onClick={() => void confirm({ title: '删除这个会话？', content: '对话记录和附件会一并移除，且无法恢复。', tone: 'danger', okText: '删除' })}
          >
            Promise 确认框
          </button>
          <button
            type="button"
            className="ui-button"
            onClick={() => void alert({ title: '已复制到剪贴板', content: '你可以粘贴到任意编辑器。' })}
          >
            单按钮提示
          </button>
          <button type="button" className="ui-button" onClick={() => setDrawerOpen(true)}>
            打开抽屉
          </button>
        </div>
      </section>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="重命名项目"
        description="名称会显示在侧边栏与会话标题中。"
        footer={
          <div className="ui-modal-actions">
            <button type="button" className="ui-button" onClick={() => setModalOpen(false)}>
              取消
            </button>
            <button type="button" className="ui-button ui-button-primary" onClick={() => setModalOpen(false)}>
              保存
            </button>
          </div>
        }
      >
        <div className="ui-kit-field">
          <span className="ui-kit-label">项目名称</span>
          <Input aria-label="项目名称" defaultValue="Nioma" />
        </div>
      </Modal>

      <Drawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title="会话详情"
        description="右侧抽屉适合承载不打断主流程的次级信息。"
        footer={
          <>
            <button type="button" className="ui-button" onClick={() => setDrawerOpen(false)}>
              关闭
            </button>
            <button type="button" className="ui-button ui-button-primary" onClick={() => setDrawerOpen(false)}>
              完成
            </button>
          </>
        }
      >
        <div className="ui-kit-field">
          <span className="ui-kit-label">当前选择</span>
          <Select multiple value={multi} onChange={(value) => setMulti(value)} options={FRUITS} />
        </div>
        <p className="ui-kit-note">抽屉内的下拉依然会浮在抽屉之上，不会被裁切。</p>
      </Drawer>
    </div>
  )
}

/** 明细气泡的示例内容：与交付对账、交互回放用的是同一套排版类。 */
function TooltipDetailSample(): React.JSX.Element {
  return (
    <div className="tooltip-detail">
      <div className="tooltip-detail-group">
        <div className="tooltip-detail-title">
          一致
          <span className="tooltip-detail-count">1</span>
        </div>
        <div className="tooltip-detail-row">
          <div className="tooltip-detail-main">
            <span className="tooltip-detail-path">
              <span className="tooltip-detail-dir">
                apps/desktop/src/renderer/src/{<wbr />}
              </span>
              <span className="tooltip-detail-name">index.css</span>
            </span>
          </div>
          <span className="tooltip-detail-stat">
            <span className="change-add">+61</span>
            <span className="change-del">−4</span>
          </span>
        </div>
      </div>
      <div className="tooltip-detail-group">
        <div className="tooltip-detail-title">
          声明了但没改动
          <span className="tooltip-detail-count">1</span>
        </div>
        <div className="tooltip-detail-row">
          <div className="tooltip-detail-main">
            <span className="tooltip-detail-path">
              <span className="tooltip-detail-dir">
                C:/Users/yangz/.nioma-dev/sessions/2a03655e-dac2-4935-996c-a14232b4287b/generated/{<wbr />}
              </span>
              <span className="tooltip-detail-name">vue-skills-install.md</span>
            </span>
            <span className="tooltip-detail-note">只写进了说明文档，文件本身没有落盘</span>
          </div>
        </div>
      </div>
    </div>
  )
}


function ResizeHandleDemo(): React.JSX.Element {
  const [width, setWidth] = useState(280)
  const [height, setHeight] = useState(180)
  const clampWidth = (value: number): number => Math.min(Math.max(value, 180), 420)
  const clampHeight = (value: number): number => Math.min(Math.max(value, 120), 320)
  return (
    <div className="ui-kit-row">
      <div className="ui-kit-resize-demo ui-kit-resize-vertical" style={{ width: `${clampWidth(width)}px` }}>
        <ResizeHandle
          edge="right"
          width={clampWidth(width)}
          min={180}
          max={420}
          defaultWidth={280}
          label="调整示例宽度"
          clamp={clampWidth}
          onChange={setWidth}
        />
        <span>宽度 {Math.round(clampWidth(width))}px</span>
      </div>
      <div className="ui-kit-resize-demo ui-kit-resize-horizontal" style={{ height: `${clampHeight(height)}px` }}>
        <ResizeHandle
          edge="top"
          width={clampHeight(height)}
          min={120}
          max={320}
          defaultWidth={180}
          label="调整示例高度"
          clamp={clampHeight}
          onChange={setHeight}
        />
        <span>高度 {Math.round(clampHeight(height))}px</span>
      </div>
      <section className="ui-kit-section">
        <h2>进度条</h2>
        <Progress label="确定的真实进度" value={62} description="由后台任务真实 processedBytes / totalBytes 计算" />
        <Progress label="尚未可计算进度" busy description="只显示进行中状态，不伪造百分比" />
      </section>
    </div>
  )
}
