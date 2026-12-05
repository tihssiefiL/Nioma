import { useEffect, useMemo, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type {
  AttachmentInfo,
  AttachmentPreview,
  FileNode,
  FilePreview,
  MemoryItem,
  TodoItem,
  TurnRecord,
} from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom, createSessionAtom, modeAtom } from '../atoms/session-atoms'
import { sidePanelCollapsedAtom, sidePanelTabAtom, type SidePanelTab } from '../atoms/ui-atoms'
import { subscribeAgentEvents } from '../lib/agent-events'
import { notifyAttachmentsChanged, subscribeAttachmentsChanged } from '../lib/attachments'
import { ChangeItems } from './ChatView'
import { FileIcon } from './FileIcon'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败'
}

function formatClock(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/* ------------------------------------------------------------------ */
/* Tab: files (tree + preview + persistent reference files)            */
/* ------------------------------------------------------------------ */

function FilesTab(): React.JSX.Element {
  const [projects, setProjects] = useAtom(projectsAtom)
  const activeId = useAtomValue(activeProjectIdAtom)
  const project = projects.find((item) => item.id === activeId) ?? null
  const projectId = project?.id ?? null

  const [tree, setTree] = useState<FileNode[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [preview, setPreview] = useState<FilePreview | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [newPath, setNewPath] = useState('')
  const [fileBusy, setFileBusy] = useState(false)
  const [dropActive, setDropActive] = useState(false)

  const pinned = useMemo(() => new Set(project?.contextFiles ?? []), [project])
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!projectId) {
      setTree([])
      setPreview(null)
      return
    }

    let cancelled = false
    setLoading(true)
    setPreview(null)
    setCreateOpen(false)
    setNewPath('')
    setDropActive(false)

    void window.nioma.files
      .tree(projectId)
      .then((nodes) => {
        if (cancelled) return
        setTree(nodes)
        setLoading(false)
      })
      .catch((cause) => {
        if (cancelled) return
        setError(errorMessage(cause))
        setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [projectId])

  function toggle(path: string): void {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  async function openFile(path: string): Promise<void> {
    if (!project) return
    setError('')
    try {
      setPreview(await window.nioma.files.read(project.id, path))
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function createFile(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    if (!project || fileBusy || !newPath.trim()) return
    setFileBusy(true)
    setError('')
    try {
      const created = await window.nioma.files.create(project.id, newPath)
      setTree(await window.nioma.files.tree(project.id))
      setPreview(created)
      setNewPath('')
      setCreateOpen(false)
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
      if (imported.length > 0) {
        setPreview(null)
        setTree(await window.nioma.files.tree(project.id))
      }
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
        setPreview(null)
        setTree(await window.nioma.files.tree(project.id))
        setExpanded((previous) => new Set([...previous, ...imported]))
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
        setPreview(null)
        setTree(await window.nioma.files.tree(project.id))
        setExpanded((previous) => new Set([...previous, ...imported]))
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
    const confirmed = window.confirm(`确认删除「${path}」？此操作不可撤销。`)
    if (!confirmed) return
    setFileBusy(true)
    setError('')
    try {
      await window.nioma.files.delete(project.id, path)
      if (preview?.path === path) setPreview(null)
      setTree(await window.nioma.files.tree(project.id))
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setFileBusy(false)
    }
  }

  function renderNodes(nodes: FileNode[], depth: number): React.JSX.Element[] {
    return nodes.map((node) => {
      if (node.type === 'dir') {
        const open = expanded.has(node.path)
        return (
          <div key={node.path}>
            <button
              type="button"
              className="tree-row dir"
              style={{ paddingLeft: 8 + depth * 12 }}
              onClick={() => toggle(node.path)}
            >
              <FileIcon name={node.name} isDir open={open} />
              <span className="tree-caret">{open ? '▾' : '▸'}</span>
              {node.name}
              <span
                role="button"
                tabIndex={0}
                className={`tree-pin${pinned.has(node.path) ? ' on' : ''}`}
                aria-label={pinned.has(node.path) ? '取消常驻' : '设为常驻上下文'}
                title={pinned.has(node.path) ? '项目常驻上下文：设为目录，每轮注入其结构' : '设为项目常驻上下文'}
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
            </button>
            {open ? renderNodes(node.children ?? [], depth + 1) : null}
          </div>
        )
      }

      return (
        <button
          key={node.path}
          type="button"
          className={preview?.path === node.path ? 'tree-row file active' : 'tree-row file'}
          style={{ paddingLeft: 8 + depth * 12 }}
          onClick={() => void openFile(node.path)}
        >
          <FileIcon name={node.name} isDir={false} />
          {node.name}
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
          <span
            role="button"
            tabIndex={0}
            className="tree-delete"
            aria-label={`删除 ${node.name}`}
            title="删除文件"
            onClick={(event) => {
              event.stopPropagation()
              void deleteFile(node.path)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.stopPropagation()
                void deleteFile(node.path)
              }
            }}
          >
            删除
          </span>
        </button>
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
          <input
            aria-label="项目内文件路径"
            placeholder="例如 docs/note.md"
            value={newPath}
            disabled={fileBusy}
            onChange={(event) => setNewPath(event.target.value)}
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
      ) : loading ? (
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

      {preview ? (
        <div className="file-preview">
          <div className="file-preview-header" title={preview.path}>
            {preview.path}
          </div>
          {preview.binary ? (
            <p className="muted file-hint">二进制文件，暂不预览。</p>
          ) : (
            <pre className="file-preview-body">{preview.content}</pre>
          )}
          {preview.truncated ? <p className="muted file-hint">内容过大，仅显示前 1MB。</p> : null}
        </div>
      ) : (
        <p className="muted file-hint side-hint">★ 标记的文件/目录会作为项目常驻上下文，每轮随提示注入。</p>
      )}

      {error ? <div className="alert error file-error">{error}</div> : null}
      {dropActive ? (
        <div className="drop-overlay" aria-hidden="true">
          <span>松开导入文件/文件夹</span>
        </div>
      ) : null}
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

function ConversationFiles(): React.JSX.Element {
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const createSession = useSetAtom(createSessionAtom)
  const [attachments, setAttachments] = useState<AttachmentInfo[]>([])
  const [generated, setGenerated] = useState<FileNode[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [attachmentPreview, setAttachmentPreview] = useState<AttachmentPreview | null>(null)
  const [generatedPreview, setGeneratedPreview] = useState<FilePreview | null>(null)
  const [refreshAt, setRefreshAt] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [addBusy, setAddBusy] = useState(false)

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
    setAttachmentPreview(null)
    setGeneratedPreview(null)
    setError('')
    if (!activeSessionId) {
      setAttachments([])
      setGenerated([])
      return
    }

    let cancelled = false
    setLoading(true)
    void Promise.all([
      window.nioma.attachments.list(activeSessionId),
      window.nioma.attachments.generatedTree(activeSessionId),
    ])
      .then(([items, nodes]) => {
        if (cancelled) return
        setAttachments(items)
        setGenerated(nodes)
        setLoading(false)
      })
      .catch((cause) => {
        if (cancelled) return
        setError(errorMessage(cause))
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId, refreshAt])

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

  async function openAttachment(id: string): Promise<void> {
    if (!activeSessionId) return
    setError('')
    try {
      setGeneratedPreview(null)
      setAttachmentPreview(await window.nioma.attachments.preview(activeSessionId, id))
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function openGenerated(path: string): Promise<void> {
    if (!activeSessionId) return
    setError('')
    try {
      setAttachmentPreview(null)
      setGeneratedPreview(await window.nioma.attachments.readGenerated(activeSessionId, path))
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function removeAttachment(id: string): Promise<void> {
    if (!activeSessionId || addBusy) return
    const attachment = attachments.find((item) => item.id === id)
    const confirmed = window.confirm(`确认删除「${attachment?.name ?? id}」？此操作不可撤销。`)
    if (!confirmed) return
    setAddBusy(true)
    setError('')
    try {
      await window.nioma.attachments.remove(activeSessionId, id)
      if (attachmentPreview?.attachment.id === id) setAttachmentPreview(null)
      setRefreshAt(Date.now())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setAddBusy(false)
    }
  }

  async function removeGeneratedFile(path: string): Promise<void> {
    if (!activeSessionId || addBusy) return
    const confirmed = window.confirm(`确认删除「${path}」？此操作不可撤销。`)
    if (!confirmed) return
    setAddBusy(true)
    setError('')
    try {
      await window.nioma.attachments.removeGenerated(activeSessionId, path)
      if (generatedPreview?.path === path) setGeneratedPreview(null)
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
            <button
              type="button"
              className="tree-row dir"
              style={{ paddingLeft: 8 + depth * 12 }}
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
              {node.name}
            </button>
            {open ? renderGenerated(node.children ?? [], depth + 1) : null}
          </div>
        )
      }
      return (
        <div key={node.path} className="tree-row file generated-file-row">
          <button
            type="button"
            className={
              generatedPreview?.path === node.path ? 'tree-row file active' : 'tree-row file'
            }
            style={{ paddingLeft: 8 + depth * 12 }}
            onClick={() => void openGenerated(node.path)}
          >
            <FileIcon name={node.name} isDir={false} />
            {node.name}
          </button>
          <span
            role="button"
            tabIndex={0}
            className="tree-delete"
            aria-label={`删除 ${node.name}`}
            title="删除文件"
            onClick={(event) => {
              event.stopPropagation()
              void removeGeneratedFile(node.path)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.stopPropagation()
                void removeGeneratedFile(node.path)
              }
            }}
          >
            删除
          </span>
        </div>
      )
    })
  }

  return (
    <section className="side-file-section conversation-files">
      <header className="side-file-heading">
        <span>对话文件</span>
        <span className="side-file-heading-actions">
          <span className="muted">仅当前会话</span>
          <button type="button" className="ghost" disabled={addBusy} onClick={() => void addAttachments()}>
            {addBusy ? '添加中…' : '＋ 添加'}
          </button>
        </span>
      </header>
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
                    className={
                      attachmentPreview?.attachment.id === attachment.id
                        ? 'tree-row file active'
                        : 'tree-row file'
                    }
                    title={attachment.name}
                    onClick={() => void openAttachment(attachment.id)}
                  >
                    <span className="conversation-file-name">
                      {attachment.kind === 'image' ? '▧' : '·'} {attachment.name}
                    </span>
                    <span className="conversation-file-meta">
                      {attachment.source === 'paste' ? '粘贴 · ' : ''}
                      {formatBytes(attachment.size)}
                    </span>
                  </button>
                  <span
                    role="button"
                    tabIndex={0}
                    className="tree-delete"
                    aria-label={`删除 ${attachment.name}`}
                    title="删除附件"
                    onClick={(event) => {
                      event.stopPropagation()
                      void removeAttachment(attachment.id)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.stopPropagation()
                        void removeAttachment(attachment.id)
                      }
                    }}
                  >
                    删除
                  </span>
                </div>
              ))}
            </div>
          )}

          <h3>临时生成文件</h3>
          {loading ? (
            <p className="muted file-hint">加载中…</p>
          ) : generated.length === 0 ? (
            <p className="muted file-hint">Agent 在本会话生成的文件会出现在这里。</p>
          ) : (
            <div className="generated-tree">{renderGenerated(generated, 0)}</div>
          )}
        </div>
      )}

      {attachmentPreview ? (
        <div className="file-preview attachment-preview">
          <div className="file-preview-header" title={attachmentPreview.attachment.name}>
            {attachmentPreview.attachment.name}
          </div>
          {attachmentPreview.data ? (
            <div className="attachment-image-wrap">
              <img
                className="attachment-image-preview"
                src={`data:${attachmentPreview.attachment.mimeType};base64,${attachmentPreview.data}`}
                alt={attachmentPreview.attachment.name}
              />
            </div>
          ) : typeof attachmentPreview.text === 'string' ? (
            <pre className="file-preview-body">{attachmentPreview.text}</pre>
          ) : (
            <p className="muted file-hint">该文件不可内联预览，Agent 可通过受控路径读取。</p>
          )}
          {attachmentPreview.truncated ? (
            <p className="muted file-hint">内容过大，仅显示前 64KB。</p>
          ) : null}
        </div>
      ) : generatedPreview ? (
        <div className="file-preview">
          <div className="file-preview-header" title={generatedPreview.path}>
            {generatedPreview.path}
          </div>
          {generatedPreview.binary ? (
            <p className="muted file-hint">二进制文件，暂不预览。</p>
          ) : (
            <pre className="file-preview-body">{generatedPreview.content}</pre>
          )}
          {generatedPreview.truncated ? (
            <p className="muted file-hint">内容过大，仅显示前 1MB。</p>
          ) : null}
        </div>
      ) : null}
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
      .catch(() => {})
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
        <textarea
          aria-label="记忆内容"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={project ? `记到「${project.name}」或全局…` : '记一条全局记忆…'}
          rows={2}
        />
        <div className="memory-form-actions">
          <select
            aria-label="记忆范围"
            value={scope}
            onChange={(event) => setScope(event.target.value as 'project' | 'global')}
            disabled={!project}
          >
            <option value="project">本项目</option>
            <option value="global">全局</option>
          </select>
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
/* Tab: session todos                                                  */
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
    void window.nioma.session.todos
      .list(activeSessionId)
      .then((todos) => {
        if (!cancelled) setItems(todos)
      })
      .catch(() => {})
    return () => {
      cancelled = true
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
    return <p className="muted file-hint">左侧选择或创建一个会话后，可以在这里维护本会话待办。</p>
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
        <input
          aria-label="待办内容"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="添加待办…"
        />
        <button type="submit" className="primary" disabled={!text.trim() || busy}>
          添加
        </button>
      </form>

      {items.length === 0 ? (
        <p className="muted file-hint">本会话还没有待办。</p>
      ) : (
        <ul className="side-todo-list">
          {items.map((item) => (
            <li key={item.id} className={`side-todo-item${item.done ? ' done' : ''}`}>
              <label>
                <input
                  type="checkbox"
                  checked={item.done}
                  onChange={() => void toggle(item.id)}
                  aria-label={item.done ? `已完成：${item.text}` : `未完成：${item.text}`}
                />
                <span>{item.text}</span>
              </label>
              <button type="button" className="side-todo-remove" onClick={() => void remove(item.id)} aria-label={`删除待办：${item.text}`}>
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
      <header className="side-panel-header">
        <div className="side-tabs" role="tablist" aria-label="侧栏面板">
          {TABS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={tab === entry.id}
              className={`side-tab${tab === entry.id ? ' active' : ''}`}
              onClick={() => setTab(entry.id)}
            >
              {entry.label}
            </button>
          ))}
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

      <div className="side-panel-body" role="tabpanel" key={tab}>
        {tab === 'files' ? (
          <div className="side-files">
            {mode === 'agent' ? <FilesTab /> : null}
            <ConversationFiles />
          </div>
        ) : null}
        {tab === 'changes' ? <ChangesTab /> : null}
        {tab === 'memory' ? <MemoryTab /> : null}
        {tab === 'todos' ? <TodoTab /> : null}
      </div>
    </aside>
  )
}
