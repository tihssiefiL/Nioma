import { useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type {
  AttachmentInfo,
  FileNode,
  MemoryItem,
  ReferenceTreeEntry,
  SessionReference,
  TodoItem,
  TurnRecord,
} from '@nioma/protocol'
import { MAX_REFERENCES } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import {
  activeSessionIdAtom,
  createSessionAtom,
  modeAtom,
  sessionsAtom,
} from '../atoms/session-atoms'
import {
  activatePreviewTabAtom,
  activePreviewIdAtom,
  attachmentPreviewTab,
  clearActivePreviewAtom,
  closePreviewTabAtom,
  collectFilePaths,
  generatedPreviewTab,
  openPreviewTabAtom,
  previewActiveByContextAtom,
  previewContextKey,
  previewTabsAtom,
  projectPreviewTab,
  prunePreviewTabsAtom,
  referencePreviewTab,
  visiblePreviewTabs,
  type PreviewScope,
} from '../atoms/preview-atoms'
import {
  DEFAULT_SIDE_PANEL_WIDTH,
  MAX_SIDE_PANEL_WIDTH,
  MIN_SIDE_PANEL_WIDTH,
  clampSidePanelWidth,
  composerReferenceAtom,
  fileRevealAtom,
  sidePanelCollapsedAtom,
  sidePanelTabAtom,
  sidePanelWidthAtom,
  type SidePanelTab,
} from '../atoms/ui-atoms'
import { PreviewPane, PreviewTabStrip, useRevalidatePreviews } from './PreviewTabs'
import { ResizeHandle } from './ResizeHandle'
import { subscribeAgentEvents } from '../lib/agent-events'
import { notifyAttachmentsChanged, MAX_ATTACHMENT_BYTES, readFileAsBase64, subscribeAttachmentsChanged } from '../lib/attachments'
import { planDrop, type DropCandidate } from '../lib/reference-drop'
import { formatIpcError } from '../lib/ipc-error'
import { fileManagerLabel, fileManagerName } from '../lib/file-manager'
import { ChangeItems } from './ChatView'
import { FileIcon } from './FileIcon'
import { Checkbox, Input, Menu, Modal, Select, Textarea, confirm, notify } from '../ui'

function errorMessage(error: unknown): string {
  return formatIpcError(error)
}

function formatClock(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/* ------------------------------------------------------------------ */
/* Tab: files（目录树 + 常驻上下文；预览在顶栏的独立标签里打开）        */
/* ------------------------------------------------------------------ */

function FilesTab(): React.JSX.Element {
  const [projects, setProjects] = useAtom(projectsAtom)
  const activeId = useAtomValue(activeProjectIdAtom)
  const project = projects.find((item) => item.id === activeId) ?? null
  const projectId = project?.id ?? null

  const [tree, setTree] = useState<FileNode[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [reveal, setReveal] = useAtom(fileRevealAtom)
  const [refreshAt, setRefreshAt] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [newPath, setNewPath] = useState('')
  const [fileBusy, setFileBusy] = useState(false)
  const [dropActive, setDropActive] = useState(false)
  /** 重命名 / 移动对话框：目标原路径与编辑中的相对路径。 */
  const [moveTarget, setMoveTarget] = useState<string | null>(null)
  const [moveValue, setMoveValue] = useState('')
  const [moveError, setMoveError] = useState('')
  const [moveBusy, setMoveBusy] = useState(false)
  const moveInputRef = useRef<HTMLInputElement>(null)

  const mode = useAtomValue(modeAtom)
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const setComposerReference = useSetAtom(composerReferenceAtom)
  /** 引用到输入框只在 Agent 会话里有意义：Chat 模式不读文件。 */
  const canReference = mode === 'agent' && activeSessionId !== null && project !== null

  const previewTabs = useAtomValue(previewTabsAtom)
  const activePreviewId = useAtomValue(activePreviewIdAtom)
  const openPreview = useSetAtom(openPreviewTabAtom)
  const prunePreviews = useSetAtom(prunePreviewTabsAtom)

  const pinned = useMemo(() => new Set(project?.contextFiles ?? []), [project])
  const [busy, setBusy] = useState(false)

  // 已经开着预览标签的文件：目录树里给一行标记，方便从预览回到列表时定位。
  const openPaths = useMemo(
    () =>
      new Set(
        previewTabs
          .filter((tab) => tab.kind === 'project' && tab.projectId === projectId)
          .map((tab) => tab.path ?? ''),
      ),
    [previewTabs, projectId],
  )

  // 当前激活的预览是否就是本项目的某个文件（其它项目的标签不算）。
  const activePath = useMemo(() => {
    const active = previewTabs.find((tab) => tab.id === activePreviewId)
    if (!active || active.kind !== 'project' || active.projectId !== projectId) return null
    return active.path ?? null
  }, [previewTabs, activePreviewId, projectId])

  // 新建/导入表单只跟随项目切换重置，目录刷新（含 Agent 运行后的刷新）不该打断输入。
  useEffect(() => {
    setCreateOpen(false)
    setNewPath('')
    setDropActive(false)
    setError('')
  }, [projectId])

  // Agent 跑完可能新增、改写或删除了文件：刷新目录，顺带收掉指向已删除文件的预览标签。
  useEffect(() => {
    if (!projectId) return
    return subscribeAgentEvents((event) => {
      if (event.type === 'run.finished') setRefreshAt(Date.now())
    })
  }, [projectId])

  // 外部改动不会产生 run.finished：文件管理器里删除/新增、外部编辑器保存、切分支
  // 都由主进程 watch 项目根目录后推过来，这里只接自己项目的事件。
  useEffect(() => {
    if (!projectId) return
    return window.nioma.files.onChanged((notice) => {
      if (notice.projectId === projectId) setRefreshAt(Date.now())
    })
  }, [projectId])

  useEffect(() => {
    if (!projectId) {
      // 没有选中项目：目录树清空，但各项目自己的预览标签要留着（切回来还在）。
      setTree([])
      setLoading(false)
      return
    }

    let cancelled = false
    setLoading(true)
    void window.nioma.files
      .tree(projectId)
      .then((nodes) => {
        if (cancelled) return
        setTree(nodes)
        setLoading(false)
        const alive = collectFilePaths(nodes)
        // 只校验本项目的标签；其它项目的标签等它们各自被打开时再校验。
        prunePreviews(
          (tab) =>
            !(tab.kind === 'project' && tab.projectId === projectId && !alive.has(tab.path ?? '')),
        )
      })
      .catch((cause) => {
        if (cancelled) return
        setError(errorMessage(cause))
        setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [projectId, refreshAt, prunePreviews])

  function toggle(path: string): void {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  function openFile(path: string): void {
    if (!project) return
    setError('')
    // 预览不再挤在目录树下方，而是在侧栏顶栏开一个可关闭的标签。
    openPreview(projectPreviewTab(project.id, path))
  }

  // A composer reference chip asks for one file; open its preview tab, unfold
  // its ancestors so the tree shows where it lives, then clear the request.
  useEffect(() => {
    if (!reveal) return
    if (!project || reveal.projectId !== project.id) return
    const parts = reveal.path.split('/')
    const ancestors: string[] = []
    for (let index = 1; index < parts.length; index += 1) {
      ancestors.push(parts.slice(0, index).join('/'))
    }
    setExpanded((previous) => new Set([...previous, ...ancestors]))
    if (project) openPreview(projectPreviewTab(project.id, reveal.path))
    setReveal(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- openPreview closes over atoms only
  }, [reveal, project])

  async function createFile(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    if (!project || fileBusy || !newPath.trim()) return
    setFileBusy(true)
    setError('')
    try {
      const created = await window.nioma.files.create(project.id, newPath)
      openPreview(projectPreviewTab(project.id, created.path))
      setNewPath('')
      setCreateOpen(false)
      setRefreshAt(Date.now())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setFileBusy(false)
    }
  }

  async function importFiles(): Promise<void> {
    if (!project || fileBusy) return
    setFileBusy(true)
    setError('')
    try {
      const imported = await window.nioma.files.import(project.id)
      if (imported.length > 0) setRefreshAt(Date.now())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setFileBusy(false)
    }
  }

  async function importFolders(): Promise<void> {
    if (!project || fileBusy) return
    setFileBusy(true)
    setError('')
    try {
      const imported = await window.nioma.files.importDir(project.id)
      if (imported.length > 0) {
        setExpanded((previous) => new Set([...previous, ...imported]))
        setRefreshAt(Date.now())
      }
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setFileBusy(false)
    }
  }

  /* Drag-and-drop import: files and folders straight from the desktop. */

  function handleDragOver(event: React.DragEvent): void {
    if (!project || !event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    setDropActive(true)
  }

  function handleDragLeave(event: React.DragEvent): void {
    // Moving between child elements is not leaving the zone.
    const related = event.relatedTarget as Node | null
    if (related && event.currentTarget.contains(related)) return
    setDropActive(false)
  }

  async function handleDrop(event: React.DragEvent): Promise<void> {
    event.preventDefault()
    event.stopPropagation()
    setDropActive(false)
    if (!project || fileBusy || !event.dataTransfer.types.includes('Files')) return

    const paths: string[] = []
    for (const file of Array.from(event.dataTransfer.files)) {
      try {
        const path = window.nioma.files.getPathForFile(file)
        if (path) paths.push(path)
      } catch {
        // Drags without a local path (e.g. from a browser) cannot be imported.
      }
    }
    if (paths.length === 0) {
      setError('无法识别拖入的内容，请从本机拖入文件或文件夹')
      return
    }

    setFileBusy(true)
    setError('')
    try {
      const imported = await window.nioma.files.importPaths(project.id, paths)
      if (imported.length > 0) {
        setExpanded((previous) => new Set([...previous, ...imported]))
        setRefreshAt(Date.now())
      }
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setFileBusy(false)
    }
  }

  async function togglePin(path: string): Promise<void> {
    if (!project || busy) return
    const next = new Set(pinned)
    if (next.has(path)) next.delete(path)
    else next.add(path)

    setBusy(true)
    setError('')
    try {
      const updated = await window.nioma.projects.setContextFiles(project.id, [...next])
      setProjects((current) => current.map((item) => (item.id === updated.id ? updated : item)))
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  async function deleteFile(path: string): Promise<void> {
    if (!project || fileBusy) return
    const confirmed = await confirm({
      title: '删除文件？',
      content: `将从磁盘删除「${path}」，删除后无法恢复。`,
      tone: 'danger',
      okText: '删除文件',
    })
    if (!confirmed) return
    setFileBusy(true)
    setError('')
    try {
      await window.nioma.files.delete(project.id, path)
      // 文件没了，指向它的预览标签也必须立刻消失。
      prunePreviews(
        (tab) =>
          !(tab.kind === 'project' && tab.projectId === project.id && tab.path === path),
      )
      setRefreshAt(Date.now())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setFileBusy(false)
    }
  }

  /** 用系统默认程序打开（Finder 里双击的效果）。 */
  async function openWithSystem(path: string): Promise<void> {
    if (!project) return
    setError('')
    try {
      const result = await window.nioma.files.open(project.id, path)
      if (!result.ok) setError(result.message || '系统无法打开这个文件')
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  /** 在系统文件管理器里定位：文件选中它，文件夹直接进去。 */
  async function openInFileManager(path: string): Promise<void> {
    if (!project) return
    setError('')
    try {
      await window.nioma.files.openInFileManager(project.id, path)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  /** 把项目文件拷进当前会话的附件（「添加到对话」）。 */
  async function addToConversation(path: string): Promise<void> {
    if (!project || !activeSessionId || fileBusy) return
    setFileBusy(true)
    setError('')
    try {
      const imported = await window.nioma.attachments.importProjectFile(
        activeSessionId,
        project.id,
        path,
      )
      notifyAttachmentsChanged(activeSessionId, imported)
      setRefreshAt(Date.now())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setFileBusy(false)
    }
  }

  /** 把 `@相对路径` 交给输入框（由 ChatView 追加到草稿）。 */
  function referenceInComposer(path: string): void {
    setComposerReference({ path, seq: Date.now() })
  }

  function startMove(path: string): void {
    setMoveTarget(path)
    setMoveValue(path)
    setMoveError('')
  }

  // 打开对话框时直接选中文件名部分：重命名是最常见的用法，不该先手动划选。
  useEffect(() => {
    if (moveTarget === null) return
    const frame = requestAnimationFrame(() => {
      const node = moveInputRef.current
      if (!node) return
      node.focus()
      const nameStart = moveTarget.lastIndexOf('/') + 1
      node.setSelectionRange(nameStart, moveTarget.length)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [moveTarget])

  async function submitMove(event?: React.FormEvent): Promise<void> {
    event?.preventDefault()
    if (!project || !moveTarget || moveBusy) return
    const next = moveValue.trim().replaceAll('\\', '/')
    if (!next) {
      setMoveError('请输入新的相对路径')
      return
    }
    setMoveBusy(true)
    setMoveError('')
    try {
      const movedTo = await window.nioma.files.move(project.id, moveTarget, next)
      // 旧路径的预览标签已经失效：改名后保留标签会读不到文件。
      prunePreviews(
        (tab) => !(tab.kind === 'project' && tab.projectId === project.id && tab.path === moveTarget),
      )
      setMoveTarget(null)
      setRefreshAt(Date.now())
      if (movedTo !== next) setMoveValue(movedTo)
    } catch (cause) {
      setMoveError(errorMessage(cause))
    } finally {
      setMoveBusy(false)
    }
  }

  function renderNodes(nodes: FileNode[], depth: number): React.JSX.Element[] {
    return nodes.map((node) => {
      if (node.type === 'dir') {
        const open = expanded.has(node.path)
        return (
          <div key={node.path}>
            <div className="tree-row dir" style={{ paddingLeft: 8 + depth * 12 }}>
              <button
                type="button"
                className="tree-row-hit"
                title={node.path}
                aria-expanded={open}
                onClick={() => toggle(node.path)}
              >
                <FileIcon name={node.name} isDir open={open} />
                <span className="tree-caret">{open ? '▾' : '▸'}</span>
                <span className="tree-name">{node.name}</span>
              </button>
              <span
                role="button"
                tabIndex={0}
                className={`tree-pin${pinned.has(node.path) ? ' on' : ''}`}
                aria-label={pinned.has(node.path) ? '取消常驻' : '设为常驻上下文'}
                title={pinned.has(node.path) ? '项目常驻上下文：设为目录，每轮注入其结构' : '设为项目常驻上下文'}
                onClick={() => void togglePin(node.path)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void togglePin(node.path)
                }}
              >
                ★
              </span>
              <Menu
                label={`${node.name} 的更多操作`}
                triggerClassName="tree-menu"
                triggerTitle={`更多操作：${fileManagerLabel('dir')}`}
                items={[
                  {
                    id: 'reveal',
                    label: fileManagerLabel('dir'),
                    onSelect: () => void openInFileManager(node.path),
                  },
                ]}
              />
            </div>
            {open ? renderNodes(node.children ?? [], depth + 1) : null}
          </div>
        )
      }

      return (
        <div
          key={node.path}
          data-path={node.path}
          className={[
            'tree-row file',
            openPaths.has(node.path) ? 'open' : '',
            activePath === node.path ? 'active' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={{ paddingLeft: 8 + depth * 12 }}
        >
          <button
            type="button"
            className="tree-row-hit"
            title={node.path}
            onClick={() => openFile(node.path)}
          >
            <FileIcon name={node.name} isDir={false} />
            <span className="tree-name">{node.name}</span>
          </button>
          <span
            role="button"
            tabIndex={0}
            className={`tree-pin${pinned.has(node.path) ? ' on' : ''}`}
            aria-label={pinned.has(node.path) ? '取消常驻' : '设为常驻上下文'}
            title={pinned.has(node.path) ? '项目常驻上下文：每轮注入该文件内容' : '设为项目常驻上下文'}
            onClick={(event) => {
              event.stopPropagation()
              void togglePin(node.path)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.stopPropagation()
                void togglePin(node.path)
              }
            }}
          >
            ★
          </span>
          <Menu
            label={`${node.name} 的更多操作`}
            triggerClassName="tree-menu"
            triggerTitle="更多操作：打开、添加到对话、引用、重命名或移动、删除"
            items={[
              { id: 'open', label: '用系统程序打开', onSelect: () => void openWithSystem(node.path) },
              {
                id: 'reveal',
                label: fileManagerLabel('file'),
                onSelect: () => void openInFileManager(node.path),
              },
              {
                id: 'attach',
                label: '添加到对话',
                disabled: !activeSessionId,
                hint: '先在左侧选择或新建一个会话',
                onSelect: () => void addToConversation(node.path),
              },
              {
                id: 'reference',
                label: '引用到输入框',
                disabled: !canReference,
                hint: '仅 Agent 会话且已绑定项目时可用',
                onSelect: () => referenceInComposer(node.path),
              },
              { id: 'move', label: '重命名 / 移动…', onSelect: () => startMove(node.path) },
              {
                id: 'delete',
                label: '删除文件',
                danger: true,
                onSelect: () => void deleteFile(node.path),
              },
            ]}
          />
        </div>
      )
    })
  }

  return (
    <section
      className={`side-file-section project-files${dropActive ? ' drag-over' : ''}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={(event) => void handleDrop(event)}
    >
      <header className="side-file-heading">
        <span>项目文件</span>
        <span className="muted">★ 常驻上下文</span>
      </header>
      {project ? (
        <>
          <div className="side-file-actions">
            <button
              type="button"
              className="ghost"
              disabled={fileBusy}
              onClick={() => setCreateOpen((open) => !open)}
            >
              ＋ 新建文件
            </button>
            <button type="button" className="ghost" disabled={fileBusy} onClick={() => void importFiles()}>
              {fileBusy ? '处理中…' : '导入文件'}
            </button>
            <button type="button" className="ghost" disabled={fileBusy} onClick={() => void importFolders()}>
              {fileBusy ? '处理中…' : '导入文件夹'}
            </button>
          </div>
          <p className="drag-hint">支持拖拽文件或文件夹到此处导入</p>
        </>
      ) : null}
      {project && createOpen ? (
        <form className="side-file-create" onSubmit={(event) => void createFile(event)}>
          <Input
            aria-label="项目内文件路径"
            size="sm"
            placeholder="例如 docs/note.md"
            value={newPath}
            disabled={fileBusy}
            onChange={setNewPath}
            autoFocus
          />
          <div>
            <button type="submit" className="primary" disabled={fileBusy || !newPath.trim()}>
              创建
            </button>
            <button type="button" className="ghost" disabled={fileBusy} onClick={() => setCreateOpen(false)}>
              取消
            </button>
          </div>
        </form>
      ) : null}
      {!project ? (
        <p className="muted file-hint">左侧选择一个项目。</p>
      ) : loading && tree.length === 0 ? (
        <p className="muted file-hint">加载中…</p>
      ) : (
        <div className="file-tree">
          {tree.length === 0 ? (
            <div className="file-empty">
              <p>项目为空</p>
              <p className="muted">拖拽文件/文件夹到此处，或用上方按钮新建、导入。</p>
            </div>
          ) : (
            renderNodes(tree, 0)
          )}
        </div>
      )}

      <p className="muted file-hint side-hint">
        ★ 标记的文件/目录会作为项目常驻上下文，每轮随提示注入。
      </p>

      {error ? <div className="alert error file-error">{error}</div> : null}
      {dropActive ? (
        <div className="drop-overlay" aria-hidden="true">
          <span>松开导入文件/文件夹</span>
        </div>
      ) : null}

      <Modal
        open={moveTarget !== null}
        onClose={() => {
          if (!moveBusy) setMoveTarget(null)
        }}
        title="重命名 / 移动"
        description="改末段就是重命名；把前面的目录改掉就是移动到那个目录。目标文件夹必须已存在。"
        size="sm"
        footer={
          <>
            <button
              type="button"
              className="ui-button ui-button-ghost"
              disabled={moveBusy}
              onClick={() => setMoveTarget(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="ui-button ui-button-primary"
              disabled={moveBusy || !moveValue.trim()}
              onClick={() => void submitMove()}
            >
              {moveBusy ? '处理中…' : '确认'}
            </button>
          </>
        }
      >
        <form className="move-form" onSubmit={(event) => void submitMove(event)}>
          <label className="move-form-label" htmlFor="move-dialog-path">
            项目内相对路径
          </label>
          <Input
            id="move-dialog-path"
            ref={moveInputRef}
            size="sm"
            value={moveValue}
            disabled={moveBusy}
            spellCheck={false}
            autoFocus
            onChange={(value) => {
              setMoveValue(value)
              setMoveError('')
            }}
          />
          {moveTarget ? <p className="move-form-origin">当前：{moveTarget}</p> : null}
          {moveError ? <div className="alert error">{moveError}</div> : null}
        </form>
      </Modal>
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* Tab: conversation uploads + generated files                         */
/* ------------------------------------------------------------------ */

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 附件的图标名：粘贴进来的图片可能叫 `pasted-image` 这种没有扩展名的名字，
 * 直接交给 FileIcon 会落成通用文件图标。这里只给图标补一个扩展名提示，
 * 展示用的名字仍然是 attachment.name。
 */
function attachmentIconName(attachment: AttachmentInfo): string {
  if (attachment.kind !== 'image') return attachment.name
  if (/\.[A-Za-z0-9]{1,5}$/.test(attachment.name)) return attachment.name
  const extension = attachment.mimeType.split('/')[1]?.replace('jpeg', 'jpg')
  return extension ? `${attachment.name}.${extension}` : attachment.name
}

/** 引用的访问状态：只表达「只读」与两种失效状态，不再展开 R/W/X。 */
function ReferenceAccess({ reference }: { reference: SessionReference }): React.JSX.Element {
  if (reference.available === false) {
    return <span className="conversation-file-meta access-flag">路径不存在</span>
  }
  const unreadable = reference.permissions?.readable === false
  return (
    <span className="conversation-file-tail">
      {unreadable ? <span className="conversation-file-meta access-flag">不可读</span> : null}
      <span className="conversation-file-meta read-only" title="Agent 可读取；不可写入；不在引用目录执行命令">
        只读
      </span>
    </span>
  )
}

function ConversationFiles(): React.JSX.Element {
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const createSession = useSetAtom(createSessionAtom)
  const [attachments, setAttachments] = useState<AttachmentInfo[]>([])
  const [generated, setGenerated] = useState<FileNode[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [refreshAt, setRefreshAt] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [addBusy, setAddBusy] = useState(false)
  const [references, setReferences] = useState<SessionReference[]>([])
  /** 引用目录的懒加载结果：键是 `引用ID\u0000子路径`。 */
  const [refTrees, setRefTrees] = useState<Record<string, ReferenceTreeEntry[]>>({})
  const [refExpanded, setRefExpanded] = useState<Set<string>>(new Set())
  const [dropActive, setDropActive] = useState(false)

  const previewTabs = useAtomValue(previewTabsAtom)
  const activePreviewId = useAtomValue(activePreviewIdAtom)
  const openPreview = useSetAtom(openPreviewTabAtom)
  const prunePreviews = useSetAtom(prunePreviewTabsAtom)

  const activeTab = useMemo(
    () => previewTabs.find((tab) => tab.id === activePreviewId) ?? null,
    [previewTabs, activePreviewId],
  )
  const activeAttachmentId =
    activeTab?.kind === 'attachment' && activeTab.sessionId === activeSessionId
      ? (activeTab.attachmentId ?? null)
      : null
  const activeGeneratedPath =
    activeTab?.kind === 'generated' && activeTab.sessionId === activeSessionId
      ? (activeTab.path ?? null)
      : null

  // 已经开着预览标签的附件/生成文件：列表行里给个标记，避免重复点开同一文件。
  const openAttachmentIds = useMemo(
    () =>
      new Set(
        previewTabs
          .filter((tab) => tab.kind === 'attachment' && tab.sessionId === activeSessionId)
          .map((tab) => tab.attachmentId ?? ''),
      ),
    [previewTabs, activeSessionId],
  )
  const openGeneratedPaths = useMemo(
    () =>
      new Set(
        previewTabs
          .filter((tab) => tab.kind === 'generated' && tab.sessionId === activeSessionId)
          .map((tab) => tab.path ?? ''),
      ),
    [previewTabs, activeSessionId],
  )

  useEffect(() => {
    const unsubscribeEvents = subscribeAgentEvents((event) => {
      if (event.type === 'run.finished' && event.sessionId === activeSessionId) {
        setRefreshAt(Date.now())
      }
    })
    const unsubscribeAttachments = subscribeAttachmentsChanged(activeSessionId, () => {
      setRefreshAt(Date.now())
    })
    return () => {
      unsubscribeEvents()
      unsubscribeAttachments()
    }
  }, [activeSessionId])

  useEffect(() => {
    setError('')
    if (!activeSessionId) {
      // 没有会话：列表清空，但各会话自己的预览标签保留（切回该会话时还在）。
      setAttachments([])
      setGenerated([])
      setReferences([])
      setRefTrees({})
      setRefExpanded(new Set())
      return
    }

    let cancelled = false
    setLoading(true)
    void Promise.all([
      window.nioma.attachments.list(activeSessionId),
      window.nioma.attachments.generatedTree(activeSessionId),
      window.nioma.references.list(activeSessionId),
    ])
      .then(([items, nodes, refs]) => {
        if (cancelled) return
        setAttachments(items)
        setGenerated(nodes)
        setReferences(refs)
        setLoading(false)
        // 列表就是存活事实：被删附件、被撤销的生成文件对应的标签必须跟着消失。
        const attachmentIds = new Set(items.map((item) => item.id))
        const generatedPaths = collectFilePaths(nodes)
        // 只校验当前会话的标签；其它会话的标签等切过去时再校验。
        prunePreviews((tab) => {
          if (tab.kind === 'attachment') {
            return tab.sessionId !== activeSessionId || attachmentIds.has(tab.attachmentId ?? '')
          }
          if (tab.kind === 'generated') {
            return tab.sessionId !== activeSessionId || generatedPaths.has(tab.path ?? '')
          }
          if (tab.kind === 'reference') {
            // 引用记录被移除才关标签；目标暂时不可读时保留标签，让预览自己报错，
            // 否则一个没挂载的外接盘会把标签默默吃掉。
            return tab.sessionId !== activeSessionId || refs.some((ref) => ref.id === tab.referenceId)
          }
          return true
        })
      })
      .catch((cause) => {
        if (cancelled) return
        setError(errorMessage(cause))
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId, refreshAt, prunePreviews])

  async function addAttachments(): Promise<void> {
    if (addBusy) return
    setAddBusy(true)
    setError('')
    try {
      const sessionId = activeSessionId ?? (await createSession())?.id
      if (!sessionId) throw new Error('请先选择项目，或新建一个会话')
      const items = await window.nioma.attachments.pick(sessionId)
      if (items.length > 0) {
        notifyAttachmentsChanged(sessionId, items)
        setRefreshAt(Date.now())
      }
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setAddBusy(false)
    }
  }

  async function addReferences(): Promise<void> {
    if (addBusy) return
    setAddBusy(true)
    setError('')
    try {
      const sessionId = activeSessionId ?? (await createSession())?.id
      if (!sessionId) throw new Error('请先选择项目，或新建一个会话')
      setReferences(await window.nioma.references.pick(sessionId))
      setRefreshAt(Date.now())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setAddBusy(false)
    }
  }

  /**
   * 拖拽导入：小文件复制进会话目录，目录与大文件只登记引用。
   *
   * 分流规则在 `planDrop` 里，保证纯函数可测；这里只负责收集候选、调 IPC、
   * 汇总一条反馈。
   */
  async function handleDrop(event: React.DragEvent): Promise<void> {
    event.preventDefault()
    event.stopPropagation()
    setDropActive(false)
    if (!activeSessionId || addBusy) return

    const files = Array.from(event.dataTransfer.files)
    if (files.length === 0) {
      notify.warn({
        title: '无法识别拖入的内容',
        description: `请从${fileManagerName()}拖入文件或文件夹。`,
      })
      return
    }

    // 目录拖入得到的 File 与空文件无法区分，只能靠 entry API 标记位置。
    const directories = new Set<number>()
    let position = 0
    for (const item of Array.from(event.dataTransfer.items)) {
      if (item.kind !== 'file') continue
      const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null
      if (entry?.isDirectory) directories.add(position)
      position += 1
    }

    const entries = files.map((file, index) => ({
      file,
      candidate: {
        path: window.nioma.files.getPathForFile(file),
        kind: directories.has(index) ? ('dir' as const) : ('file' as const),
        size: file.size,
      } satisfies DropCandidate,
    }))

    const plan = planDrop(entries.map((entry) => entry.candidate), {
      maxBytes: MAX_ATTACHMENT_BYTES,
      existingRefs: references.length,
      maxReferences: MAX_REFERENCES,
    })
    const fileByPath = new Map(entries.map((entry) => [entry.candidate.path, entry.file]))

    if (plan.uploads.length === 0 && plan.references.length === 0 && plan.rejected.length > 0) {
      const noPath = plan.rejected.filter((item) => item.reason === 'no-path').length
      notify.warn({
        title: noPath > 0 ? '无法获取本地路径' : '引用数量已达上限',
        description:
          noPath > 0
            ? `请从${fileManagerName()}拖入文件或文件夹，不要从浏览器拖拽。`
            : `每个会话最多引用 ${MAX_REFERENCES} 个路径，请先移除旧的引用。`,
      })
      return
    }

    setAddBusy(true)
    setError('')
    try {
      let uploaded = 0
      for (const path of plan.uploads) {
        const file = fileByPath.get(path)
        if (!file) continue
        const data = await readFileAsBase64(file)
        await window.nioma.attachments.createFile(
          activeSessionId,
          data,
          file.name,
          file.type || undefined,
        )
        uploaded += 1
      }
      if (uploaded > 0) notifyAttachmentsChanged(activeSessionId)

      let referenced = 0
      if (plan.references.length > 0) {
        const before = references.length
        const next = await window.nioma.references.addPaths(activeSessionId, plan.references)
        referenced = Math.max(0, next.length - before)
        setReferences(next)
      }

      setRefreshAt(Date.now())
      const parts: string[] = []
      if (uploaded > 0) parts.push(`已添加 ${uploaded} 个文件`)
      if (referenced > 0) parts.push(`已引用 ${referenced} 个路径`)
      const rejected = plan.rejected.length
      if (parts.length > 0) {
        notify.success({
          title: parts.join('，'),
          ...(rejected > 0 ? { description: `另有 ${rejected} 项未添加（超出上限或无本地路径）。` } : {}),
        })
      }
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setAddBusy(false)
    }
  }

  async function removeReference(reference: SessionReference): Promise<void> {
    if (!activeSessionId || addBusy) return
    const confirmed = await confirm({
      title: '移除引用？',
      content: `只移除「${reference.name}」这条引用记录，不会删除磁盘上的文件。`,
      tone: 'danger',
      okText: '移除引用',
    })
    if (!confirmed) return
    setAddBusy(true)
    setError('')
    try {
      setReferences(await window.nioma.references.remove(activeSessionId, reference.id))
      setRefTrees({})
      setRefExpanded(new Set())
      prunePreviews(
        (tab) =>
          !(
            tab.kind === 'reference' &&
            tab.sessionId === activeSessionId &&
            tab.referenceId === reference.id
          ),
      )
      setRefreshAt(Date.now())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setAddBusy(false)
    }
  }

  async function toggleReferenceDir(reference: SessionReference, subPath: string): Promise<void> {
    if (!activeSessionId) return
    const key = `${reference.id}\u0000${subPath}`
    const next = new Set(refExpanded)
    if (next.has(key)) {
      next.delete(key)
      setRefExpanded(next)
      return
    }
    next.add(key)
    setRefExpanded(next)
    if (refTrees[key]) return
    try {
      const entries = await window.nioma.references.tree(activeSessionId, reference.id, subPath)
      setRefTrees((current) => ({ ...current, [key]: entries }))
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  function openReferencedFile(reference: SessionReference, subPath: string, name: string): void {
    if (!activeSessionId) return
    setError('')
    openPreview(referencePreviewTab(activeSessionId, reference.id, subPath, name))
  }

  function openAttachment(id: string): void {
    if (!activeSessionId) return
    const attachment = attachments.find((item) => item.id === id)
    setError('')
    openPreview(attachmentPreviewTab(activeSessionId, id, attachment?.name ?? id))
  }

  function openGenerated(path: string): void {
    if (!activeSessionId) return
    setError('')
    openPreview(generatedPreviewTab(activeSessionId, path))
  }

  /** 用系统默认程序打开：附件与生成文件都需要主进程先解析真实路径。 */
  async function openAttachmentWithSystem(id: string): Promise<void> {
    if (!activeSessionId) return
    setError('')
    try {
      await window.nioma.attachments.open(activeSessionId, id)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function openGeneratedWithSystem(path: string): Promise<void> {
    if (!activeSessionId) return
    setError('')
    try {
      await window.nioma.attachments.openGenerated(activeSessionId, path)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  /** 在系统文件管理器里定位附件 / 生成文件；目录直接打开。 */
  async function openAttachmentInFileManager(id: string): Promise<void> {
    if (!activeSessionId) return
    setError('')
    try {
      await window.nioma.attachments.openInFileManager(activeSessionId, id)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function openGeneratedInFileManager(path: string): Promise<void> {
    if (!activeSessionId) return
    setError('')
    try {
      await window.nioma.attachments.openGeneratedInFileManager(activeSessionId, path)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function openReferenceInFileManager(
    reference: SessionReference,
    subPath = '',
  ): Promise<void> {
    if (!activeSessionId) return
    setError('')
    try {
      await window.nioma.references.openInFileManager(activeSessionId, reference.id, subPath)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  /** 生成文件也能当附件发送时会多一条 IPC；当前不提供，保持菜单只有打开与删除。 */

  async function removeAttachment(id: string): Promise<void> {
    if (!activeSessionId || addBusy) return
    const attachment = attachments.find((item) => item.id === id)
    const confirmed = await confirm({
      title: '删除附件？',
      content: `「${attachment?.name ?? id}」的副本会从磁盘删除，并从本会话移除，删除后无法恢复。`,
      tone: 'danger',
      okText: '删除附件',
    })
    if (!confirmed) return
    setAddBusy(true)
    setError('')
    try {
      await window.nioma.attachments.remove(activeSessionId, id)
      // 附件被移除后，它的预览标签同步关闭，而不是留给用户一个报错的死标签。
      prunePreviews(
        (tab) =>
          !(tab.kind === 'attachment' && tab.sessionId === activeSessionId && tab.attachmentId === id),
      )
      setRefreshAt(Date.now())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setAddBusy(false)
    }
  }

  async function removeGeneratedFile(path: string): Promise<void> {
    if (!activeSessionId || addBusy) return
    const confirmed = await confirm({
      title: '删除生成文件？',
      content: `将从磁盘删除「${path}」，删除后无法恢复。`,
      tone: 'danger',
      okText: '删除文件',
    })
    if (!confirmed) return
    setAddBusy(true)
    setError('')
    try {
      await window.nioma.attachments.removeGenerated(activeSessionId, path)
      prunePreviews(
        (tab) =>
          !(tab.kind === 'generated' && tab.sessionId === activeSessionId && tab.path === path),
      )
      setRefreshAt(Date.now())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setAddBusy(false)
    }
  }

  function renderGenerated(nodes: FileNode[], depth: number): React.JSX.Element[] {
    return nodes.map((node) => {
      if (node.type === 'dir') {
        const open = expanded.has(node.path)
        return (
          <div key={node.path}>
            <div className="tree-row dir" style={{ paddingLeft: 8 + depth * 12 }}>
              <button
                type="button"
                className="tree-row-hit"
                title={node.path}
                aria-expanded={open}
                onClick={() =>
                  setExpanded((previous) => {
                    const next = new Set(previous)
                    if (next.has(node.path)) next.delete(node.path)
                    else next.add(node.path)
                    return next
                  })
                }
              >
                <FileIcon name={node.name} isDir open={open} />
                <span className="tree-caret">{open ? '▾' : '▸'}</span>
                <span className="tree-name">{node.name}</span>
              </button>
              <Menu
                label={`${node.name} 的更多操作`}
                triggerClassName="tree-menu"
                triggerTitle={`更多操作：${fileManagerLabel('dir')}`}
                items={[
                  {
                    id: 'reveal',
                    label: fileManagerLabel('dir'),
                    onSelect: () => void openGeneratedInFileManager(node.path),
                  },
                ]}
              />
            </div>
            {open ? renderGenerated(node.children ?? [], depth + 1) : null}
          </div>
        )
      }
      return (
        <div key={node.path} data-path={node.path} className="tree-row file generated-file-row">
          <button
            type="button"
            className={[
              'tree-row-hit',
              openGeneratedPaths.has(node.path) ? 'open' : '',
              activeGeneratedPath === node.path ? 'active' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            title={node.path}
            onClick={() => openGenerated(node.path)}
          >
            <FileIcon name={node.name} isDir={false} />
            <span className="tree-name">{node.name}</span>
          </button>
          <Menu
            label={`${node.name} 的更多操作`}
            triggerClassName="tree-menu"
            triggerTitle="更多操作"
            items={[
              {
                id: 'open',
                label: '用系统程序打开',
                onSelect: () => void openGeneratedWithSystem(node.path),
              },
              {
                id: 'reveal',
                label: fileManagerLabel('file'),
                onSelect: () => void openGeneratedInFileManager(node.path),
              },
              {
                id: 'delete',
                label: '删除文件',
                danger: true,
                onSelect: () => void removeGeneratedFile(node.path),
              },
            ]}
          />
        </div>
      )
    })
  }

  function renderReferenceEntries(
    reference: SessionReference,
    subPath: string,
    depth: number,
  ): React.JSX.Element[] {
    const key = `${reference.id}\u0000${subPath}`
    const entries = refTrees[key] ?? []

    return entries.map((entry) => {
      const childKey = `${reference.id}\u0000${entry.path}`
      const expanded = refExpanded.has(childKey)
      const opened = previewTabs.some(
        (tab) =>
          tab.kind === 'reference' &&
          tab.sessionId === activeSessionId &&
          tab.referenceId === reference.id &&
          (tab.path ?? '') === entry.path,
      )

      return (
        <div key={childKey}>
          <div className={`tree-row file conversation-attachment-row${entry.permissions.readable ? '' : ' unreadable'}`}>
            <button
              type="button"
              className={['tree-row-hit', opened ? 'open' : '', expanded ? 'expanded' : '']
                .filter(Boolean)
                .join(' ')}
              style={{ paddingLeft: 8 + depth * 12 }}
              title={entry.path}
              onClick={() =>
                entry.type === 'dir'
                  ? void toggleReferenceDir(reference, entry.path)
                  : openReferencedFile(reference, entry.path, entry.name)
              }
            >
              <FileIcon name={entry.name} isDir={entry.type === 'dir'} open={expanded} />
              {entry.type === 'dir' ? (
                <span className="tree-caret">{expanded ? '▾' : '▸'}</span>
              ) : null}
              <span className="tree-name">{entry.name}</span>
              {entry.permissions.readable ? null : (
                <span className="conversation-file-meta access-flag">不可读</span>
              )}
            </button>
          </div>
          {entry.type === 'dir' && expanded
            ? renderReferenceEntries(reference, entry.path, depth + 1)
            : null}
        </div>
      )
    })
  }

  function renderReferenceRow(reference: SessionReference): React.JSX.Element {
    const key = `${reference.id}\u0000`
    const expanded = refExpanded.has(key)
    const opened = previewTabs.some(
      (tab) =>
        tab.kind === 'reference' &&
        tab.sessionId === activeSessionId &&
        tab.referenceId === reference.id &&
        (tab.path ?? '') === '',
    )
    const unreadable = reference.available !== false && reference.permissions?.readable === false

    return (
      <div key={reference.id}>
        <div
          className={[
            'tree-row file conversation-attachment-row',
            reference.available === false ? 'missing' : '',
            unreadable ? 'unreadable' : '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          <button
            type="button"
            className={['tree-row-hit', opened ? 'open' : '', expanded ? 'expanded' : '']
              .filter(Boolean)
              .join(' ')}
            title={reference.path}
            onClick={() =>
              reference.kind === 'dir'
                ? void toggleReferenceDir(reference, '')
                : openReferencedFile(reference, '', reference.name)
            }
          >
            <FileIcon name={reference.name} isDir={reference.kind === 'dir'} open={expanded} />
            {reference.kind === 'dir' ? (
              <span className="tree-caret">{expanded ? '▾' : '▸'}</span>
            ) : null}
            <span className="tree-name">{reference.name}</span>
            <ReferenceAccess reference={reference} />
          </button>
          <Menu
            label={`${reference.name} 的更多操作`}
            triggerClassName="tree-menu"
            triggerTitle="更多操作"
            items={[
              {
                id: 'reveal',
                label: fileManagerLabel(reference.kind === 'dir' ? 'dir' : 'file'),
                onSelect: () => void openReferenceInFileManager(reference),
              },
              {
                id: 'remove',
                label: '移除引用（不删磁盘文件）',
                danger: true,
                onSelect: () => void removeReference(reference),
              },
            ]}
          />
        </div>
        {reference.kind === 'dir' && expanded ? renderReferenceEntries(reference, '', 1) : null}
      </div>
    )
  }

  return (
    <section
      className={`side-file-section conversation-files${dropActive ? ' drag-over' : ''}`}
      onDragOver={(event) => {
        if (!activeSessionId || !event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        event.stopPropagation()
        setDropActive(true)
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget as Node | null
        if (next && event.currentTarget.contains(next)) return
        setDropActive(false)
      }}
      onDrop={(event) => void handleDrop(event)}
    >
      <header className="side-file-heading">
        <span>对话文件</span>
        <span className="side-file-heading-actions">
          <span className="muted">仅当前会话</span>
          <button
            type="button"
            className="ghost"
            disabled={addBusy}
            title="选择要复制进会话目录的文件"
            onClick={() => void addAttachments()}
          >
            {addBusy ? '处理中…' : '＋ 文件'}
          </button>
          <button
            type="button"
            className="ghost"
            disabled={addBusy}
            title="引用外部文件或文件夹：不复制内容，Agent 只读"
            onClick={() => void addReferences()}
          >
            ＋ 引用
          </button>
        </span>
      </header>
      {dropActive ? <p className="muted file-hint">松开即导入：小文件复制进会话，文件夹与大文件以引用添加。</p> : null}
      {!activeSessionId ? (
        <p className="muted file-hint">选择或创建会话后，这里会显示附件。</p>
      ) : (
        <div className="conversation-files-body">
          <h3>上传与粘贴</h3>
          {attachments.length === 0 ? (
            <p className="muted file-hint">暂无附件，点上方「＋ 添加」或从输入区粘贴。</p>
          ) : (
            <div className="conversation-file-list">
              {attachments.map((attachment) => (
                <div key={attachment.id} className="tree-row file conversation-attachment-row">
                  <button
                    type="button"
                    className={[
                      'tree-row-hit',
                      openAttachmentIds.has(attachment.id) ? 'open' : '',
                      activeAttachmentId === attachment.id ? 'active' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    title={attachment.name}
                    onClick={() => openAttachment(attachment.id)}
                  >
                    <FileIcon name={attachmentIconName(attachment)} isDir={false} />
                    <span className="tree-name">{attachment.name}</span>
                    <span className="conversation-file-meta">
                      {attachment.source === 'paste' ? '粘贴 · ' : ''}
                      {formatBytes(attachment.size)}
                    </span>
                  </button>
                  <Menu
                    label={`${attachment.name} 的更多操作`}
                    triggerClassName="tree-menu"
                    triggerTitle="更多操作"
                    items={[
                      {
                        id: 'open',
                        label: '用系统程序打开',
                        onSelect: () => void openAttachmentWithSystem(attachment.id),
                      },
                      {
                        id: 'reveal',
                        label: fileManagerLabel('file'),
                        onSelect: () => void openAttachmentInFileManager(attachment.id),
                      },
                      {
                        id: 'delete',
                        label: '删除附件',
                        danger: true,
                        onSelect: () => void removeAttachment(attachment.id),
                      },
                    ]}
                  />
                </div>
              ))}
            </div>
          )}

          <h3>引用路径</h3>
          {references.length === 0 ? (
            <p className="muted file-hint">把文件夹或大文件拖到这里，或点「＋ 引用」。引用不复制内容，Agent 只读。</p>
          ) : (
            <div className="conversation-file-list">
              {references.map((reference) => renderReferenceRow(reference))}
            </div>
          )}

          <h3>临时生成文件</h3>
          {loading && generated.length === 0 ? (
            <p className="muted file-hint">加载中…</p>
          ) : generated.length === 0 ? (
            <p className="muted file-hint">Agent 在本会话生成的文件会出现在这里。</p>
          ) : (
            <div className="generated-tree">{renderGenerated(generated, 0)}</div>
          )}
        </div>
      )}

      {error ? <div className="alert error file-error">{error}</div> : null}
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* Tab: changes across all turns, with per-file revert                 */
/* ------------------------------------------------------------------ */

function ChangesTab(): React.JSX.Element {
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const projects = useAtomValue(projectsAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)
  const projectRoot = projects.find((item) => item.id === activeProjectId)?.root
  const [turns, setTurns] = useState<TurnRecord[]>([])
  const [refreshAt, setRefreshAt] = useState(0)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const revalidatePreviews = useRevalidatePreviews()

  useEffect(() => {
    return subscribeAgentEvents((event) => {
      if (event.type === 'run.finished') setRefreshAt(Date.now())
    })
  }, [])

  useEffect(() => {
    if (!activeSessionId) {
      setTurns([])
      return
    }

    let cancelled = false
    void window.nioma.session
      .history(activeSessionId)
      .then((records) => {
        if (!cancelled) setTurns(records)
      })
      .catch((cause) => {
        // 读不动就明说：留空列表会让“版本不支持/文件损坏”看起来像“没有改动”。
        if (!cancelled) setError(errorMessage(cause))
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId, refreshAt])

  async function revert(turnId: string, path: string): Promise<void> {
    if (!activeSessionId || busy) return
    setBusy(path)
    setError('')
    try {
      await window.nioma.session.revert(activeSessionId, turnId, path)
      // Reverting a generated file deletes it on disk; the conversation file
      // tree listens for this event so it does not keep showing a dead row.
      notifyAttachmentsChanged(activeSessionId)
      // 撤销可能直接删除新建文件（或被还原成另一个内容），预读不到的标签立即关掉，
      // 避免用户点回预览时只看到一句报错。
      void revalidatePreviews()
      setRefreshAt(Date.now())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  if (!activeSessionId) {
    return (
      <p className="muted file-hint">左侧选择或创建一个会话。</p>
    )
  }

  const withChanges = turns.filter((turn) => turn.changes.length > 0)

  if (withChanges.length === 0) {
    return <p className="muted file-hint">还没有文件改动。Agent 修改文件后会出现在这里。</p>
  }

  return (
    <>
      {error ? <div className="alert error file-error">{error}</div> : null}
      <div className="tab-scroll">
        {withChanges
          .slice()
          .reverse()
          .map((turn, index) => {
            const number = withChanges.length - index
            return (
              <section key={turn.id} className="turn-changes">
                <header className="turn-changes-header">
                  <span className="turn-changes-title" title={turn.input}>
                    第 {number} 轮 · {formatClock(turn.finishedAt)}
                  </span>
                  <span className="muted">{turn.changes.length} 个文件</span>
                </header>
                <ChangeItems
                  turnId={turn.id}
                  changes={turn.changes}
                  reverting={busy === null ? null : `${turn.id}:${busy}`}
                  disabled={false}
                  onRevert={(turnId, path) => void revert(turnId, path)}
                  rootPath={projectRoot}
                />
              </section>
            )
          })}
      </div>
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Tab: project-scoped + global memory                                 */
/* ------------------------------------------------------------------ */

function MemoryTab(): React.JSX.Element {
  const projects = useAtomValue(projectsAtom)
  const activeId = useAtomValue(activeProjectIdAtom)
  const project = projects.find((item) => item.id === activeId) ?? null

  const [items, setItems] = useState<MemoryItem[]>([])
  const [text, setText] = useState('')
  const [scope, setScope] = useState<'project' | 'global'>(project ? 'project' : 'global')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setText('')
    setScope(project ? 'project' : 'global')
  }, [project])

  useEffect(() => {
    void refresh()
  }, [])

  async function refresh(): Promise<void> {
    try {
      setItems(await window.nioma.memory.list())
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function submit(): Promise<void> {
    const value = text.trim()
    if (!value || busy) return

    setBusy(true)
    setError('')
    try {
      await window.nioma.memory.add({
        text: value,
        source: 'user',
        ...(scope === 'project' && project ? { projectId: project.id } : {}),
      })
      setText('')
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: string): Promise<void> {
    try {
      await window.nioma.memory.remove(id)
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const projectItems = items.filter((item) => project && item.projectId === project.id)
  const globalItems = items.filter((item) => !item.projectId)

  function renderItem(item: MemoryItem): React.JSX.Element {
    return (
      <li key={item.id} className="memory-item">
        <div className="memory-main">
          <div className="memory-text">{item.text}</div>
          <div className="memory-meta">
            <span className="badge">{item.source === 'user' ? '用户指定' : '系统推断'}</span>
            <span>置信度 {item.confidence.toFixed(2)}</span>
          </div>
        </div>
        <div className="memory-actions">
          <button type="button" onClick={() => void remove(item.id)}>
            删除
          </button>
        </div>
      </li>
    )
  }

  return (
    <>
      {error ? <div className="alert error file-error">{error}</div> : null}

      <form
        className="side-memory-form"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <Textarea
          aria-label="记忆内容"
          size="sm"
          value={text}
          onChange={setText}
          placeholder={project ? `记到「${project.name}」或全局…` : '记一条全局记忆…'}
          rows={2}
        />
        <div className="memory-form-actions">
          <Select
            aria-label="记忆范围"
            value={scope}
            onChange={(value) => setScope(value as 'project' | 'global')}
            disabled={!project}
            options={[
              { value: 'project', label: '本项目' },
              { value: 'global', label: '全局' },
            ]}
          />
          <button type="submit" className="primary" disabled={!text.trim() || busy}>
            {busy ? '保存中…' : '添加'}
          </button>
        </div>
      </form>

      <div className="tab-scroll">
        {projectItems.length > 0 ? (
          <section className="memory-group">
            <header className="memory-group-header">{project?.name} · 本项目</header>
            <ul className="memory-list">{projectItems.map(renderItem)}</ul>
          </section>
        ) : null}

        <section className="memory-group">
          <header className="memory-group-header">全局记忆（所有会话可见）</header>
          {globalItems.length === 0 ? (
            <p className="muted file-hint">暂无全局记忆。</p>
          ) : (
            <ul className="memory-list">{globalItems.map(renderItem)}</ul>
          )}
        </section>
      </div>
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Tab: project todos                                                  */
/* ------------------------------------------------------------------ */

function TodoTab(): React.JSX.Element {
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const [items, setItems] = useState<TodoItem[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!activeSessionId) {
      setItems([])
      return
    }

    let cancelled = false
    const load = (): void => {
      void window.nioma.session.todos
        .list(activeSessionId)
        .then((todos) => {
          if (!cancelled) setItems(todos)
        })
        .catch(() => {})
    }
    load()
    // 待办属于项目，Agent 工具也会写入同一份清单：主进程推送后重新拉取。
    const off = window.nioma.session.todos.onChanged((notice) => {
      if (notice.sessionId === activeSessionId) load()
    })
    return () => {
      cancelled = true
      off()
    }
  }, [activeSessionId])

  async function add(): Promise<void> {
    const value = text.trim()
    if (!value || !activeSessionId || busy) return
    setBusy(true)
    setError('')
    try {
      await window.nioma.session.todos.add(activeSessionId, value)
      setText('')
      setItems(await window.nioma.session.todos.list(activeSessionId))
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  async function toggle(id: string): Promise<void> {
    if (!activeSessionId) return
    try {
      await window.nioma.session.todos.toggle(activeSessionId, id)
      setItems(await window.nioma.session.todos.list(activeSessionId))
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function remove(id: string): Promise<void> {
    if (!activeSessionId) return
    try {
      await window.nioma.session.todos.remove(activeSessionId, id)
      setItems(await window.nioma.session.todos.list(activeSessionId))
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  if (!activeSessionId) {
    return <p className="muted file-hint">左侧选择或创建一个会话后，可以在这里维护当前项目的待办。</p>
  }

  return (
    <>
      {error ? <div className="alert error file-error">{error}</div> : null}

      <form
        className="side-todo-form"
        onSubmit={(event) => {
          event.preventDefault()
          void add()
        }}
      >
        <Input
          aria-label="待办内容"
          size="sm"
          value={text}
          onChange={setText}
          placeholder="添加待办…"
        />
        <button type="submit" className="primary" disabled={!text.trim() || busy}>
          添加
        </button>
      </form>

      {items.length === 0 ? (
        <p className="muted file-hint">当前项目还没有待办。</p>
      ) : (
        <ul className="side-todo-list">
          {items.map((item) => (
            <li key={item.id} className={`side-todo-item${item.done ? ' done' : ''}`}>
              <Checkbox
                checked={item.done}
                onChange={() => void toggle(item.id)}
                aria-label={item.done ? `已完成：${item.text}` : `未完成：${item.text}`}
              >
                {item.text}
              </Checkbox>
              <button type="button" className="side-todo-remove" title="删除这条待办" onClick={() => void remove(item.id)} aria-label={`删除待办：${item.text}`}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Panel shell: tabs + collapse                                        */
/* ------------------------------------------------------------------ */

const TABS: Array<{ id: SidePanelTab; label: string }> = [
  { id: 'files', label: '文件' },
  { id: 'changes', label: '改动' },
  { id: 'memory', label: '记忆' },
  { id: 'todos', label: '待办' },
]

export function SidePanel(): React.JSX.Element | null {
  const mode = useAtomValue(modeAtom)
  const [collapsed, setCollapsed] = useAtom(sidePanelCollapsedAtom)
  const [tab, setTab] = useAtom(sidePanelTabAtom)
  const [width, setWidth] = useAtom(sidePanelWidthAtom)
  const reveal = useAtomValue(fileRevealAtom)

  const previewTabs = useAtomValue(previewTabsAtom)
  const activePreviewId = useAtomValue(activePreviewIdAtom)
  const activatePreview = useSetAtom(activatePreviewTabAtom)
  const closePreview = useSetAtom(closePreviewTabAtom)
  const clearActivePreview = useSetAtom(clearActivePreviewAtom)
  const prunePreviews = useSetAtom(prunePreviewTabsAtom)
  const [activeByContext, setActiveByContext] = useAtom(previewActiveByContextAtom)

  const projectId = useAtomValue(activeProjectIdAtom)
  const sessionId = useAtomValue(activeSessionIdAtom)
  const setActive = useSetAtom(activePreviewIdAtom)
  const scope = useMemo<PreviewScope>(
    () => ({ mode, projectId, sessionId }),
    [mode, projectId, sessionId],
  )
  // 只显示当前项目 + 当前会话的标签；其它作用域的标签保留但不显示。
  const visibleTabs = useMemo(() => visiblePreviewTabs(previewTabs, scope), [previewTabs, scope])
  const activePreview = visibleTabs.find((entry) => entry.id === activePreviewId) ?? null

  // Opening a referenced file from the composer must be visible: unfold the
  // panel and land on the files tab before FilesTab consumes the request.
  useEffect(() => {
    if (!reveal) return
    setCollapsed(false)
    setTab('files')
  }, [reveal, setCollapsed, setTab])

  // 顶栏整行横向滚动（固定 Tab 与预览标签一起滚）：鼠标滚轮竖着滚时转成横向，
  // 触控板横滑保持原生行为。
  const tabStripRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const strip = tabStripRef.current
    if (!strip) return
    const onWheel = (event: WheelEvent): void => {
      if (event.shiftKey) return
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
      if (delta === 0) return
      if (strip.scrollWidth <= strip.clientWidth) return
      // React 的 onWheel 是 passive 的，这里用原生监听才能阻止页面跟着滚。
      event.preventDefault()
      strip.scrollLeft += delta
    }
    strip.addEventListener('wheel', onWheel, { passive: false })
    return () => strip.removeEventListener('wheel', onWheel)
    // 顶栏常驻渲染，内容增删不改变监听目标，挂一次就够。
  }, [])

  // 项目或会话被删除后，它那些标签不会再有作用域显示出来，随列表清理掉。
  const projects = useAtomValue(projectsAtom)
  const sessions = useAtomValue(sessionsAtom)
  useEffect(() => {
    const projectIds = new Set(projects.map((item) => item.id))
    const sessionIds = new Set(sessions.map((item) => item.id))
    prunePreviews((entry) => {
      if (entry.kind === 'project') return projectIds.has(entry.projectId ?? '')
      return sessionIds.has(entry.sessionId ?? '')
    })
  }, [projects, sessions, prunePreviews])

  // 切换项目/会话：先把离开时的激活标签记到旧作用域，再恢复新作用域上次看的那一个。
  const contextKey = previewContextKey(scope)
  const previousContext = useRef(contextKey)
  const activeNow = useRef<string | null>(activePreviewId)
  activeNow.current = activePreviewId

  useEffect(() => {
    if (previousContext.current === contextKey) return
    const leaving = previousContext.current
    const leavingActive = activeNow.current
    previousContext.current = contextKey

    setActiveByContext((map) => {
      if ((map.get(leaving) ?? null) === leavingActive) return map
      const next = new Map(map)
      next.set(leaving, leavingActive)
      return next
    })

    const remembered = activeByContext.get(contextKey) ?? null
    setActive(remembered && visibleTabs.some((entry) => entry.id === remembered) ? remembered : null)
  }, [contextKey, visibleTabs, activeByContext, setActiveByContext, setActive])

  if (collapsed) {
    return (
      <aside className="file-panel side-panel collapsed" aria-label="侧栏已收起">
        <button
          type="button"
          className="side-expand"
          aria-label="展开侧栏"
          title="展开侧栏（文件 / 改动 / 记忆 / 待办）"
          onClick={() => setCollapsed(false)}
        >
          ‹
        </button>
      </aside>
    )
  }

  return (
    <aside className="file-panel side-panel">
      <ResizeHandle
        edge="left"
        width={width}
        min={MIN_SIDE_PANEL_WIDTH}
        max={MAX_SIDE_PANEL_WIDTH}
        defaultWidth={DEFAULT_SIDE_PANEL_WIDTH}
        label="调整侧栏宽度"
        clamp={(next) => clampSidePanelWidth(next, window.innerWidth)}
        onChange={setWidth}
      />
      <header className="side-panel-header">
        {/* 整行一起横向滚：固定 Tab 与预览标签共用同一个滚动容器，
            窄宽度或标签多时整行可以滚过去，而不是只剩一小条能滚。 */}
        <div className="side-tabbar" ref={tabStripRef}>
          <div className="side-tabs" role="tablist" aria-label="侧栏面板">
            {TABS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={!activePreview && tab === entry.id}
                className={`side-tab${!activePreview && tab === entry.id ? ' active' : ''}`}
                onClick={() => {
                  setTab(entry.id)
                  // 切回固定 Tab 时正文让给目录/改动/记忆/待办，预览标签仍留在顶栏。
                  clearActivePreview()
                }}
              >
                {entry.label}
              </button>
            ))}
          </div>
          {visibleTabs.length > 0 ? (
            <div className="side-preview-strip" role="tablist" aria-label="文件预览">
              <PreviewTabStrip
                tabs={visibleTabs}
                activeId={activePreview?.id ?? null}
                onActivate={activatePreview}
                onClose={closePreview}
              />
            </div>
          ) : null}
        </div>
        <button
          type="button"
          className="side-collapse"
          aria-label="收起侧栏"
          title="收起侧栏"
          onClick={() => setCollapsed(true)}
        >
          ›
        </button>
      </header>

      <div className="side-panel-body" role="tabpanel">
        {activePreview ? (
          <PreviewPane
            key={activePreview.id}
            tab={activePreview}
            onClose={() => closePreview(activePreview.id)}
          />
        ) : null}

        {/* 文件 Tab 常驻挂载：预览占据正文时不丢目录展开状态，也让附件/目录的
            刷新订阅继续生效，从而能收掉被删除或被撤销的预览标签。 */}
        <div
          className="side-pane files-pane"
          hidden={activePreview !== null || tab !== 'files'}
        >
          <div className="side-files">
            {mode === 'agent' ? <FilesTab /> : null}
            <ConversationFiles />
          </div>
        </div>

        {!activePreview && tab === 'changes' ? (
          <div className="side-pane">
            <ChangesTab />
          </div>
        ) : null}
        {!activePreview && tab === 'memory' ? (
          <div className="side-pane">
            <MemoryTab />
          </div>
        ) : null}
        {!activePreview && tab === 'todos' ? (
          <div className="side-pane">
            <TodoTab />
          </div>
        ) : null}
      </div>
    </aside>
  )
}
