import type {
  ChannelPublic,
  ContextUsage,
  McpServerConfig,
  McpSessionChoice,
  PluginInfo,
  SessionToolMode,
  SkillInfo,
  ToolStep,
  Usage,
} from '@nioma/protocol'
import type { ChatStatus } from '../atoms/chat-atoms'
import type { CompactionSummary } from '../lib/chat-reducer'
import { Switch, Tooltip } from '../ui'
import { ContextMeter } from './ContextMeter'
import { McpSelector } from './McpSelector'
import { ModelSelector } from './ModelSelector'
import { ExpertSelector } from './ExpertSelector'
import { SkillPinSelector } from './SkillPinSelector'
import { PluginSelector } from './plugins/PluginSelector'
import { AttachIcon, SendIcon, StopIcon } from './ChatChrome'

export interface ComposerToolbarProps {
  turnButtons?: React.ReactNode
  children?: React.ReactNode
  status: ChatStatus
  /**
   * 本轮在等顾问建议（`#专家` 或会话顾问）。
   *
   * 咨询阶段没有 run、没有流式输出，不把它当一回事的话，输入区只会写
   * 「执行中」——用户没法知道到底在跑什么。
   */
  consulting?: { expertName: string } | null
  compacting: boolean
  attachmentBusy: boolean
  toolSteps: ToolStep[]
  canSend: boolean
  modelReady: boolean
  /** Agent 会话才渲染 MCP 指定器；Chat 无工具，不显示（与技能一致）。 */
  showMcp: boolean
  mcpBusy: boolean
  channels: ChannelPublic[] | null
  selectedChannelId: string | null
  selectedModelId: string | null
  channelSaving: boolean
  /** 运行中 / 待审批 / 有排队消息时为原因文案：禁用模型切换并说明原因。 */
  modelLockedReason?: string | null
  mcpServers: McpServerConfig[]
  mcpChoice: McpSessionChoice
  /** Agent 会话才渲染技能指定器；Chat 无工具，不显示。 */
  showSkills?: boolean
  skills?: SkillInfo[]
  skillPins?: string[]
  skillsBusy?: boolean
  onSelectSkillPins?: (names: string[]) => void
  /** Agent 会话才渲染插件指定器；Chat 不加载插件能力。 */
  showPlugins?: boolean
  plugins?: PluginInfo[]
  pluginPins?: string[]
  pluginsBusy?: boolean
  onSelectPluginPins?: (ids: string[]) => void
  /** 点击插件快捷指令：把 `/name ` 插入当前输入草稿。 */
  onInsertPluginCommand?: (name: string) => void
  /** Agent 会话才渲染「会话顾问」：每轮先由这位专家给建议。 */
  showExpert?: boolean
  experts?: Array<{ id: string; name: string }>
  expertId?: string | null
  onSelectExpert?: (expertId: string | null) => void
  sessionId: string | null
  /** 仅通用助手会话（general + agent）显示的工具开关。 */
  showToolsMode?: boolean
  toolsMode?: SessionToolMode
  toolsBusy?: boolean
  /** 运行中/等待审批：开关置为禁用，悬停提示原因。 */
  toolsLocked?: boolean
  onSelectToolsMode?: (next: SessionToolMode) => void
  /** Agent 会话才渲染完全自动开关：Chat 没有工具，没有可授权的对象。 */
  showAutoMode?: boolean
  autoMode?: boolean
  autoModeBusy?: boolean
  onToggleAutoMode?: () => void
  context: ContextUsage | undefined
  usage: Usage | undefined
  contextNotice: string
  contextError: string
  /** 最近一次成功压缩的前后规模；面板里用它说明「压了多少」。 */
  lastCompaction?: CompactionSummary
  canCompact: boolean
  onPickAttachments: () => void
  /** 打开提示词模板面板（列表、插入、保存当前输入、暂存为任务）。 */
  onOpenPromptLibrary?: () => void
  onSend: () => void
  onStop: () => void
  /** 发送 IPC 等待中：禁用重复发送并给出状态反馈。 */
  sending?: boolean
  /** 已点击停止，等待运行时终态：立即禁用并显示停止中。 */
  stopping?: boolean
  onSelectMcp: (next: McpSessionChoice) => void
  onSelectModel: (channelId: string, modelId: string) => void
}
/**
 * 输入区工具栏：附件、模型选择、发送与停止。
 *
 * 从 ChatView 抽出的第一块「有交互但无自有状态」的区域：所有状态仍由 ChatView
 * 持有，这里只负责渲染与回调。状态迁移留到有更完整的交互测试之后再谈。
 */
export function ComposerToolbar(props: ComposerToolbarProps): React.JSX.Element {
  const toolsDisabled = props.toolsBusy || props.toolsLocked
  const running = props.status === 'streaming' || props.status === 'running'

  return (
    <div className="composer-toolbar">
      <Tooltip label="添加附件 · 也可拖拽文件到输入框或直接粘贴">
        <button
          type="button"
          className="tool-icon"
          disabled={props.attachmentBusy || props.compacting}
          onClick={props.onPickAttachments}
          aria-label="添加附件"
        >
          <AttachIcon />
        </button>
      </Tooltip>

      {props.onOpenPromptLibrary ? (
        <Tooltip label="提示词模板 · 也可在行首或空白后输入 // 唤起">
          <button
            type="button"
            className="tool-icon prompt-tool"
            aria-label="提示词模板"
            onClick={props.onOpenPromptLibrary}
          >
            <span aria-hidden="true" className="prompt-tool-mark">
              //
            </span>
          </button>
        </Tooltip>
      ) : null}

      {props.showAutoMode ? (
        <Tooltip
          variant="detail"
          label={
            props.autoMode ? (
              <>
                <strong>完全自动模式开着</strong>
                <br />
                本会话不再弹任何审批：命令、写入范围、执行方案与 Agent 提问都直接通过。
                <br />
                文件授权（WorkspaceGrant）不受影响——没授权的路径依旧写不进去。
                <br />
                关掉它，或到「授权」清单里撤回这一条。
              </>
            ) : (
              <>
                <strong>开启完全自动模式</strong>
                <br />
                本会话不再弹任何审批：命令、写入范围、执行方案与 Agent 提问都直接通过。
                <br />
                只对当前会话生效，重启后自动关闭。
              </>
            )
          }
        >
          <button
            type="button"
            className={`auto-mode-chip${props.autoMode ? ' is-on' : ''}`}
            onClick={props.onToggleAutoMode}
            disabled={props.autoModeBusy}
            aria-pressed={props.autoMode === true}
            aria-label={props.autoMode ? '关闭完全自动模式' : '开启完全自动模式'}
          >
            <span className="auto-mode-dot" aria-hidden="true" />
            {props.autoMode ? '全自动 · 免问' : '全自动'}
          </button>
        </Tooltip>
      ) : null}

      {props.showToolsMode ? (
        <Tooltip
          label={
            props.toolsLocked
              ? '任务运行、排队或等待审批时无法切换工具'
              : props.toolsMode === 'off'
                ? '当前仅进行文字对话。开启后，助手可按需使用工具。'
                : '助手可按需使用工具。关闭后将撤销本会话的临时授权。'
          }
        >
          <span>
            <Switch
              className="composer-tools-switch"
              checked={props.toolsMode !== 'off'}
              disabled={toolsDisabled}
              onChange={(checked) => {
                if (!toolsDisabled) props.onSelectToolsMode?.(checked ? 'auto' : 'off')
              }}
            >
              工具
            </Switch>
          </span>
        </Tooltip>
      ) : null}

      {props.children}

      <div className="composer-info">
        {running && !props.compacting ? (
          <span className="composer-status" aria-live="polite">
            <span className="composer-status-dot" aria-hidden="true" />
            {props.consulting ? `顾问咨询中 · ${props.consulting.expertName}` : '执行中'}
            {props.toolSteps.length > 0 ? ` · 工具 ${props.toolSteps.length} 步` : ''}
          </span>
        ) : props.showToolsMode && props.toolsMode === 'off' ? (
          <span className="composer-hint composer-tools-off-hint" role="status">
            工具已关闭 · 纯对话（可在本会话重新开启）
          </span>
        ) : null}
      </div>
      <div className="composer-meta">
        <ContextMeter
          sessionId={props.sessionId}
          context={props.context}
          usage={props.usage}
          compacting={props.compacting}
          notice={props.contextNotice}
          error={props.contextError}
          lastCompaction={props.lastCompaction}
          disabled={running || props.attachmentBusy}
          canCompact={props.canCompact}
        />
        <ModelSelector
          channels={props.channels}
          selectedChannelId={props.selectedChannelId}
          selectedModelId={props.selectedModelId}
          disabled={props.channelSaving || Boolean(props.modelLockedReason)}
          disabledReason={props.modelLockedReason ?? (props.channelSaving ? '正在切换模型' : undefined)}
          onSelect={props.onSelectModel}
        />
        {props.turnButtons}
        {running ? (
          <Tooltip label={props.stopping ? '正在停止当前运行…' : '停止当前运行 · 连按两次 Esc'}>
            {/* 停止按钮保持纯图标、与发送按钮同尺寸：运行时长由消息卡片的
                「执行中 m:ss」承担，输入区不再重复一份计时。 */}
            <button
              type="button"
              className={`composer-stop${props.stopping ? ' is-stopping' : ''}`}
              onClick={props.onStop}
              disabled={props.stopping}
              aria-busy={props.stopping || undefined}
              aria-label={props.stopping ? '正在停止' : '停止'}
            >
              <StopIcon />
            </button>
          </Tooltip>
        ) : (
          <Tooltip label={props.sending ? '正在发送…' : props.modelReady ? '发送 · Enter' : '先配置模型渠道'}>
            <button
              type="button"
              className={`composer-send${props.sending ? ' is-sending' : ''}`}
              onClick={props.onSend}
              disabled={
                !props.canSend ||
                !props.modelReady ||
                props.attachmentBusy ||
                props.compacting ||
                props.sending
              }
              aria-busy={props.sending || undefined}
              aria-label={props.sending ? '正在发送' : '发送'}
            >
              <SendIcon />
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  )
}

type ComposerOptions = Omit<ComposerToolbarProps, 'canSend' | 'onSend'>

export function ComposerExtensions(props: ComposerOptions): React.JSX.Element {
  return (
    <div className="composer-extensions">
      {props.showMcp ? (
        <McpSelector
          servers={props.mcpServers}
          choice={props.mcpChoice}
          busy={props.mcpBusy}
          onSelect={props.onSelectMcp}
        />
      ) : null}
      {props.showSkills && props.onSelectSkillPins ? (
        <SkillPinSelector
          skills={props.skills ?? []}
          pins={props.skillPins ?? []}
          busy={props.skillsBusy}
          onSelect={props.onSelectSkillPins}
        />
      ) : null}
      {props.showPlugins && props.onSelectPluginPins ? (
        <PluginSelector
          plugins={props.plugins ?? []}
          pins={props.pluginPins ?? []}
          busy={props.pluginsBusy}
          onSelect={props.onSelectPluginPins}
          onInsertCommand={(name) => props.onInsertPluginCommand?.(name)}
        />
      ) : null}
      {props.showExpert ? (
        <ExpertSelector
          experts={props.experts ?? []}
          expertId={props.expertId ?? null}
          onSelect={(expertId) => props.onSelectExpert?.(expertId)}
        />
      ) : null}
      {/* 自动验收等紧随顾问的入口：与扩展行同一排，而不是挤在工具栏里。 */}
      {props.children}
    </div>
  )
}
