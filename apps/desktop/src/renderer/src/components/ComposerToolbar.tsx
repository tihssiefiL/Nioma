import type {
  ChannelPublic,
  ContextUsage,
  McpServerConfig,
  McpSessionChoice,
  SkillInfo,
  ToolStep,
  Usage,
} from '@nioma/protocol'
import { formatRunDuration } from '../lib/relative-time'
import type { ChatStatus } from '../atoms/chat-atoms'
import { Tooltip } from '../ui'
import { ContextMeter } from './ContextMeter'
import { McpSelector } from './McpSelector'
import { ModelSelector } from './ModelSelector'
import { SkillPinSelector } from './SkillPinSelector'
import { AttachIcon, SendIcon, StopIcon } from './ChatChrome'

export interface ComposerToolbarProps {
  status: ChatStatus
  compacting: boolean
  attachmentBusy: boolean
  toolSteps: ToolStep[]
  elapsedSeconds: number
  canSend: boolean
  modelReady: boolean
  /** Agent 会话才渲染 MCP 指定器；Chat 无工具，不显示（与技能一致）。 */
  showMcp: boolean
  mcpBusy: boolean
  channels: ChannelPublic[] | null
  selectedChannelId: string | null
  selectedModelId: string | null
  channelSaving: boolean
  mcpServers: McpServerConfig[]
  mcpChoice: McpSessionChoice
  /** Agent 会话才渲染技能指定器；Chat 无工具，不显示。 */
  showSkills?: boolean
  skills?: SkillInfo[]
  skillPins?: string[]
  skillsBusy?: boolean
  onSelectSkillPins?: (names: string[]) => void
  sessionId: string | null
  context: ContextUsage | undefined
  usage: Usage | undefined
  contextNotice: string
  contextError: string
  canCompact: boolean
  onPickAttachments: () => void
  onSend: () => void
  onStop: () => void
  onSelectMcp: (next: McpSessionChoice) => void
  onSelectModel: (channelId: string, modelId: string) => void
}

/**
 * 输入区工具栏：附件、上下文用量、MCP/模型选择、发送与停止。
 *
 * 从 ChatView 抽出的第一块「有交互但无自有状态」的区域：所有状态仍由 ChatView
 * 持有，这里只负责渲染与回调。状态迁移留到有更完整的交互测试之后再谈。
 */
export function ComposerToolbar(props: ComposerToolbarProps): React.JSX.Element {
  const running = props.status === 'streaming' || props.status === 'running'

  return (
    <div className="composer-toolbar">
      <Tooltip label="添加附件 · 也可拖拽文件到输入框或直接粘贴">
        <button
          type="button"
          className="tool-icon"
          disabled={running || props.attachmentBusy || props.compacting}
          onClick={props.onPickAttachments}
          aria-label="添加附件"
        >
          <AttachIcon />
        </button>
      </Tooltip>

      {props.compacting ? (
        <span className="composer-status" aria-live="polite">
          <span className="composer-status-dot" aria-hidden="true" />
          压缩中
        </span>
      ) : running ? (
        <span className="composer-status" aria-live="polite">
          <span className="composer-status-dot" aria-hidden="true" />
          执行中
          {props.toolSteps.length > 0 ? ` · 工具 ${props.toolSteps.length} 步` : ''}
        </span>
      ) : (
        <span className="composer-hint">Enter 发送 · Shift+Enter 换行</span>
      )}

      {/* Right-hand cluster: usage ring, model, then the send/stop action,
          so the ring never pushes the primary button away from the edge. */}
      <div className="composer-meta">
        <ContextMeter
          sessionId={props.sessionId}
          context={props.context}
          usage={props.usage}
          compacting={props.compacting}
          notice={props.contextNotice}
          error={props.contextError}
          disabled={running || props.attachmentBusy}
          canCompact={props.canCompact}
        />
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
        <ModelSelector
          channels={props.channels}
          selectedChannelId={props.selectedChannelId}
          selectedModelId={props.selectedModelId}
          disabled={props.channelSaving}
          onSelect={props.onSelectModel}
        />
        {running ? (
          <Tooltip label="停止当前运行 · Esc">
            <button
              type="button"
              className="composer-stop"
              onClick={props.onStop}
              aria-label="停止"
            >
              <StopIcon />
              <span className="composer-stop-time">{formatRunDuration(props.elapsedSeconds)}</span>
            </button>
          </Tooltip>
        ) : (
          <Tooltip label={props.modelReady ? '发送 · Enter' : '先配置模型渠道'}>
            <button
              type="button"
              className="composer-send"
              onClick={props.onSend}
              disabled={!props.canSend || !props.modelReady || props.attachmentBusy || props.compacting}
              aria-label="发送"
            >
              <SendIcon />
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  )
}
