import { useMemo, useState } from 'react'
import type { ChangedFile } from '@nioma/protocol'
import { buildChangeTree, changeStats, type ChangeTreeNode } from '../lib/change-tree'
import { formatRelativeTime } from '../lib/relative-time'
import { Menu, Tooltip, type MenuItem } from '../ui'
import { FileIcon } from './FileIcon'

function ChangeDiff({ file }: { file: ChangedFile }): React.JSX.Element {
  if (!file.diff) {
    return <p className="change-diff-empty">该历史改动只记录了行数，未保存详细 diff。</p>
  }

  const lines = file.diff.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return (
    <pre className="change-diff" aria-label={`${file.path} 的改动内容`}>
      {lines.map((line, index) => {
        const kind =
          line.startsWith('@@') ||
          line.startsWith('---') ||
          line.startsWith('+++') ||
          line.startsWith('Index:') ||
          line.startsWith('===') ||
          line.startsWith('\\')
            ? 'meta'
            : line.startsWith('+')
              ? 'add'
              : line.startsWith('-')
                ? 'del'
                : 'context'
        return (
          <span key={index} className={`change-diff-line ${kind}`}>
            {line || ' '}
            {'\n'}
          </span>
        )
      })}
      {file.diffTruncated ? (
        <span className="change-diff-line meta">详细 diff 过长，仅显示前 256KB。{'\n'}</span>
      ) : null}
    </pre>
  )
}

/**
 * 改动块：按轮次汇总文件改动，目录聚合 + 逐文件撤销。
 *
 * 从 ChatView 搬出：它只吃 props，不碰会话状态；ChangesTab 也直接复用 ChangeItems。
 */
export function ChangeItems({
  turnId,
  changes,
  reverting,
  disabled,
  onRevert,
  rootPath,
  onOpenFile,
  onFileMenu,
}: {
  turnId: string
  changes: ChangedFile[]
  reverting: string | null
  disabled: boolean
  onRevert: (turnId: string, path: string) => void
  /** 项目根目录，用于把绝对改动路径相对化后按父文件夹聚合。 */
  rootPath?: string
  /** 点文件名在侧栏打开预览；返回 false（无法归类）时回退到内联 diff。 */
  onOpenFile?: (file: ChangedFile) => boolean
  /** 行尾「更多操作」菜单项（系统打开 / 定位等）；返回空数组时不渲染菜单。 */
  onFileMenu?: (file: ChangedFile) => MenuItem[]
}): React.JSX.Element {
  const [expandedPath, setExpandedPath] = useState<string | null>(null)
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set())
  const tree = useMemo(() => buildChangeTree(changes, rootPath), [changes, rootPath])

  function statusOf(file: ChangedFile): { label: string; cls: string } {
    if (file.isNew) return { label: '新增', cls: 'change-status-new' }
    if (file.added === 0 && file.removed > 0) return { label: '删除', cls: 'change-status-del' }
    return { label: '修改', cls: 'change-status-mod' }
  }

  function toggleDir(path: string): void {
    setCollapsedDirs((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  function renderNodes(nodes: ChangeTreeNode[]): React.JSX.Element[] {
    return nodes.map((node) => {
      if (node.kind === 'dir') {
        const open = !collapsedDirs.has(node.path)
        const stats = changeStats(node.children)
        return (
          <li key={`dir:${node.path}`} className="change-dir-item">
            <button
              type="button"
              className="change-dir-line"
              aria-expanded={open}
              aria-label={`${open ? '收起' : '展开'}文件夹 ${node.name}`}
              onClick={() => toggleDir(node.path)}
            >
              <span className="change-caret" aria-hidden="true">
                {open ? '▾' : '▸'}
              </span>
              <FileIcon name={node.name} isDir open={open} />
              <span className="change-dir-name" title={node.path}>
                {node.name}
              </span>
              <span className="change-dir-stats">
                <span className="change-add">+{stats.added}</span>
                <span className="change-del">-{stats.removed}</span>
              </span>
            </button>
            {open ? (
              <ul className="changes-list change-children">{renderNodes(node.children)}</ul>
            ) : null}
          </li>
        )
      }

      const file = node.file
      const revertKey = `${turnId}:${file.path}`
      const expanded = expandedPath === file.path
      const status = statusOf(file)
      const menuItems = onFileMenu?.(file) ?? []
      return (
        <li
          key={file.path}
          className={`change-item${expanded ? ' expanded' : ''}`}
        >
          <div className="change-line">
            <button
              type="button"
              className="change-detail-toggle change-caret-toggle"
              aria-label={`${expanded ? '收起' : '查看'} ${file.path} 的改动内容`}
              aria-expanded={expanded}
              onClick={() => setExpandedPath(expanded ? null : file.path)}
            >
              <span className="change-caret" aria-hidden="true">
                {expanded ? '▾' : '▸'}
              </span>
            </button>
            <button
              type="button"
              className="change-path change-open-file"
              title={file.path}
              aria-label={
                onOpenFile ? `在面板打开 ${file.path}` : `${expanded ? '收起' : '查看'} ${file.path} 的改动内容`
              }
              onClick={() => {
                if (onOpenFile?.(file)) return
                setExpandedPath(expanded ? null : file.path)
              }}
            >
              <FileIcon name={node.name} isDir={false} />
              <span className="change-path-label">{node.name}</span>
            </button>
            <button
              type="button"
              className="change-stats-toggle"
              title={file.path}
              aria-label={`${expanded ? '收起' : '查看'}改动内容（+${file.added} -${file.removed}）`}
              aria-expanded={expanded}
              onClick={() => setExpandedPath(expanded ? null : file.path)}
            >
              <span className="change-add">+{file.added}</span>
              <span className="change-del">-{file.removed}</span>
            </button>
            <span className={`change-status ${status.cls}`}>{status.label}</span>
            {menuItems.length > 0 ? (
              <Menu
                label={`${node.name} 的更多操作`}
                triggerClassName="tree-menu"
                triggerTitle="更多操作：系统打开、定位"
                items={menuItems}
              />
            ) : null}
            {file.reverted ? (
              <span className="change-reverted">已撤销</span>
            ) : (
              <button
                type="button"
                className="change-revert"
                disabled={reverting !== null || disabled}
                onClick={() => onRevert(turnId, file.path)}
              >
                {reverting === revertKey ? '撤销中…' : '撤销'}
              </button>
            )}
          </div>
          {expanded ? <ChangeDiff file={file} /> : null}
        </li>
      )
    })
  }

  return <ul className="changes-list">{renderNodes(tree)}</ul>
}

export function TurnChanges({
  turnId,
  changes,
  reverting,
  disabled,
  onRevert,
  onRevertTurn,
  rootPath,
  onOpenFile,
  onFileMenu,
}: {
  turnId?: string
  changes?: ChangedFile[]
  reverting: string | null
  disabled: boolean
  onRevert: (turnId: string, path: string) => void
  onRevertTurn?: (turnId: string) => void
  rootPath?: string
  onOpenFile?: (file: ChangedFile) => boolean
  onFileMenu?: (file: ChangedFile) => MenuItem[]
}): React.JSX.Element | null {
  if (!turnId || !changes?.length) return null
  const remaining = changes.filter((change) => !change.reverted)
  return (
    <div className="changes message-changes" data-turn-id={turnId}>
      <div className="changes-header">
        本轮改动 · {changes.length} 个文件
        {onRevertTurn && remaining.length > 0 ? (
          <button
            type="button"
            className="change-revert change-revert-turn"
            disabled={reverting !== null || disabled}
            onClick={() => onRevertTurn(turnId)}
          >
            撤销本轮
          </button>
        ) : null}
      </div>
      <ChangeItems
        turnId={turnId}
        changes={changes}
        reverting={reverting}
        disabled={disabled}
        onRevert={onRevert}
        rootPath={rootPath}
        onOpenFile={onOpenFile}
        onFileMenu={onFileMenu}
      />
    </div>
  )
}

