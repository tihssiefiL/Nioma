import { folderChain, useFolderTarget } from '../lib/folder-reveal'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import type {
  AttachmentInfo,
  FileNode,
  ReferenceTreeEntry,
  SessionReference,
} from '@nioma/protocol'
import { MAX_REFERENCES } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom, createSessionAtom, modeAtom } from '../atoms/session-atoms'
import {
  activatePreviewTabAtom,
  activePreviewIdAtom,
  collectFilePaths,
  attachmentPreviewTab,
  generatedPreviewTab,
  openPreviewTabAtom,
  previewTabsAtom,
  prunePreviewTabsAtom,
  referencePreviewTab,
  workspacePreviewTab,
} from '../atoms/preview-atoms'
import { panelDrag } from '../lib/composer-files'
import { subscribeAgentEvents } from '../lib/agent-events'
import {
  MAX_ATTACHMENT_BYTES,
  notifyAttachmentsChanged,
  readFileAsBase64,
  subscribeAttachmentsChanged,
} from '../lib/attachments'
import { planDrop, projectDropPath, type DropCandidate } from '../lib/reference-drop'
import { formatIpcError } from '../lib/ipc-error'
import { fileManagerLabel, fileManagerName } from '../lib/file-manager'
import { FileIcon } from './FileIcon'
import { Button, Checkbox, Input, Menu, Modal, Select, Textarea, confirm, notify } from '../ui'

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 附件的图标名：粘贴进来的图片可能叫 `pasted-image` 这种没有扩展名的名字，
 * 直接交给 FileIcon 会落成通用文件图标。这里只给图标补一个扩展名提示，
 * 展示用的名字仍然是 attachment.name。
 */
export function attachmentIconName(attachment: AttachmentInfo): string {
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

/**
 * 对话文件 Tab：上传件、路径引用、临时生成文件三组。
 *
 * 从 SidePanel 整块搬出（连同它专用的 formatBytes / attachmentIconName /
 * ReferenceAccess）：自带全部状态，与其它 Tab 不共享变量。
 */
export function ConversationFiles(): React.JSX.Element {
  const mode = useAtomValue(modeAtom)
  const projectId = useAtomValue(activeProjectIdAtom)
  const project = useAtomValue(projectsAtom).find(item => item.id === projectId)
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const createSession = useSetAtom(createSessionAtom)
  const [attachments, setAttachments] = useState<AttachmentInfo[]>([])
  const [generated, setGenerated] = useState<FileNode[]>([])
  /** 通用会话工作目录里的产物（报告等）：只读取列出，内容由预览按需读取。 */
  const [workspaceFiles, setWorkspaceFiles] = useState<Array<{ path: string; size: number; modifiedAt: number }>>([])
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
  const activeWorkspacePath =
    activeTab?.kind === 'workspace' && activeTab.sessionId === activeSessionId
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

  // 项目工作区在磁盘上变了（项目面板里删除/新增、外部编辑器、引用目录改动）：
  // 对话文件里的引用目录树缓存必须跟着刷新，不能停在首次展开时的快照。
  useEffect(() => {
    if (!projectId) return
    return window.nioma.files.onChanged((notice) => {
      if (notice.projectId === projectId) setRefreshAt(Date.now())
    })
  }, [projectId])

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
      setWorkspaceFiles([])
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
      typeof window.nioma.session.listWorkspaceFiles === 'function'
        ? window.nioma.session.listWorkspaceFiles(activeSessionId).catch(() => [])
        : Promise.resolve([]),
    ])
      .then(([items, nodes, refs, workFiles]) => {
        if (cancelled) return
        setAttachments(items)
        setGenerated(nodes)
        setWorkspaceFiles(workFiles)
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
          if (tab.kind === 'workspace') {
            const paths = new Set(workFiles.map((file) => file.path))
            return tab.sessionId !== activeSessionId || paths.has(tab.path ?? '')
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
        setError(formatIpcError(cause))
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId, refreshAt, prunePreviews])

  const refTreesRef = useRef(refTrees)
  refTreesRef.current = refTrees

  // 刷新时重新校验已拉取过的引用目录：目录/文件被删、改名后，展开区不能留着旧条目。
  useEffect(() => {
    if (!activeSessionId) return
    const keys = Object.keys(refTreesRef.current)
    if (keys.length === 0) return

    let cancelled = false
    void Promise.all(
      keys.map(async (key) => {
        const [referenceId, subPath = ''] = key.split('\u0000')
        if (!referenceId) return null
        try {
          const entries = await window.nioma.references.tree(activeSessionId, referenceId, subPath)
          return [key, entries] as const
        } catch {
          // 目录被删或已不可读：清空该层缓存，条目随之消失。
          return [key, [] as ReferenceTreeEntry[]] as const
        }
      }),
    ).then((rows) => {
      if (cancelled) return
      setRefTrees((current) => {
        const next = { ...current }
        for (const row of rows) {
          if (row) next[row[0]] = row[1]
        }
        return next
      })
    })
    return () => {
      cancelled = true
    }
  }, [refreshAt, activeSessionId])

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
      setError(formatIpcError(cause))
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
      setError(formatIpcError(cause))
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
    // 面板内部拖动在到达输入框前松手只是取消，不走系统文件导入。
    if (!activeSessionId || addBusy || !event.dataTransfer.types.includes('Files')) return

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

    const projectPaths = new Set<string>()
    const outside = entries.filter(({ candidate }) => {
      const relative = projectDropPath(candidate.path, mode === 'agent' ? project?.root : undefined)
      if (relative === null) return true
      if (relative) projectPaths.add(relative)
      else notify.info({ title: '当前项目根目录无需重复添加' })
      return false
    })
    if (projectPaths.size) notifyAttachmentsChanged(activeSessionId, [], [], { projectPaths: [...projectPaths] })
    if (!outside.length) return
    const plan = planDrop(outside.map((entry) => entry.candidate), {
      existingPaths: new Set(references.map(item => item.path)),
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
      const known = new Set(attachments.map(item => item.id))
      let reused = 0
      let uploaded = 0
      for (const path of plan.uploads) {
        const file = fileByPath.get(path)
        if (!file) continue
        const data = await readFileAsBase64(file)
        const item = await window.nioma.attachments.createFile(
          activeSessionId,
          data,
          file.name,
          file.type || undefined,
        )
        if (known.has(item.id)) reused++
        else uploaded++
        known.add(item.id)
      }
      if (uploaded > 0) notifyAttachmentsChanged(activeSessionId)

      let referenced = 0
      if (plan.references.length > 0) {
        const before = references.length
        const next = await window.nioma.references.addPaths(activeSessionId, plan.references)
        referenced = Math.max(0, next.length - before)
        reused += Math.max(0, plan.references.length - referenced)
        setReferences(next)
        if (mode === 'agent') {
          const add = entries.filter(({ candidate }) =>
            candidate.kind === 'dir' && plan.references.includes(candidate.path),
          ).map(({ candidate }) => candidate.path)
          if (add.length) notifyAttachmentsChanged(activeSessionId, [], add)
        }
      }

      setRefreshAt(Date.now())
      const parts: string[] = []
      if (reused) parts.push(`已复用会话中的 ${reused} 项`)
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
      notify.error({ title: '添加对话文件失败', description: formatIpcError(cause) })
      setRefreshAt(Date.now())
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
      notifyAttachmentsChanged(activeSessionId, [], [], { removedPath: reference.path })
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
      setError(formatIpcError(cause))
    } finally {
      setAddBusy(false)
    }
  }

  const generatedFolder = useFolderTarget('generated', activeSessionId, setExpanded)
  const refFolder = useFolderTarget('reference', activeSessionId, setRefExpanded)
  const requested = refFolder.target
  useEffect(() => {
    if (!requested?.referenceId || !activeSessionId) return
    const id = requested.referenceId
    let cancelled = false
    const paths = new Set(['', ...folderChain(requested.path)])
    void Promise.all([...paths].map(async path => {
      const children = await window.nioma.references.tree(activeSessionId, id, path)
      return [id + '\0' + path, children] as const
    })).then(rows => {
      if (!cancelled) setRefTrees(current => ({ ...current, ...Object.fromEntries(rows) }))
    }).catch(cause => {
      if (!cancelled) notify.warn({ title: '无法展开文件夹', description: formatIpcError(cause) })
    })
    return () => { cancelled = true }
  }, [requested, activeSessionId])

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
      setError(formatIpcError(cause))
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
      setError(formatIpcError(cause))
    }
  }

  async function openGeneratedWithSystem(path: string): Promise<void> {
    if (!activeSessionId) return
    setError('')
    try {
      await window.nioma.attachments.openGenerated(activeSessionId, path)
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  /** 在系统文件管理器里定位附件 / 生成文件；目录直接打开。 */
  async function openAttachmentInFileManager(id: string): Promise<void> {
    if (!activeSessionId) return
    setError('')
    try {
      await window.nioma.attachments.openInFileManager(activeSessionId, id)
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  async function openGeneratedInFileManager(path: string): Promise<void> {
    if (!activeSessionId) return
    setError('')
    try {
      await window.nioma.attachments.openGeneratedInFileManager(activeSessionId, path)
    } catch (cause) {
      setError(formatIpcError(cause))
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
      setError(formatIpcError(cause))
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
      setError(formatIpcError(cause))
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
      setError(formatIpcError(cause))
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
            <div
              ref={open && generatedFolder.target?.path === node.path ? generatedFolder.reveal : undefined}
              className="tree-row dir"
              {...panelDrag({ kind: 'generated', sessionId: activeSessionId, path: node.path })}
            >
              <button
                type="button"
                className="tree-row-hit"
                style={{ paddingLeft: 8 + depth * 12 }}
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
        <div
          key={node.path} data-path={node.path} className="tree-row file generated-file-row"
          {...panelDrag({ kind: 'generated', sessionId: activeSessionId, path: node.path })}
        >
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
          <div
            ref={expanded && requested?.referenceId === reference.id && requested.path === entry.path && refTrees[childKey]
              ? refFolder.reveal : undefined}
            className={`tree-row file conversation-attachment-row${entry.permissions.readable ? '' : ' unreadable'}`}
            {...panelDrag({ kind: 'reference', sessionId: activeSessionId, path: reference.path + '/' + entry.path, isDir: entry.type === 'dir' })}
          >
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
          ref={expanded && requested?.referenceId === reference.id && !requested.path && refTrees[key]
            ? refFolder.reveal : undefined}
          {...panelDrag({ kind: 'reference', sessionId: activeSessionId, path: reference.path, isDir: reference.kind === 'dir' })}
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
          <Button variant="ghost"
            type="button"
            disabled={addBusy}
            title="选择要复制进会话目录的文件"
            onClick={() => void addAttachments()}
          >
            {addBusy ? '处理中…' : <><span className="file-plus">＋</span> 文件</>}
          </Button>
          <Button variant="ghost"
            type="button"
            disabled={addBusy}
            title="引用外部文件或文件夹：不复制内容，Agent 只读"
            onClick={() => void addReferences()}
          >
            <span className="file-plus">＋</span> 引用
          </Button>
        </span>
      </header>
      {dropActive ? <p className="drop-overlay">松开以添加文件或引用文件夹</p> : null}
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
                <div
                  key={attachment.id} className="tree-row file conversation-attachment-row"
                  {...panelDrag({ kind: 'attachment', sessionId: activeSessionId, item: attachment })}
                >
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
          {workspaceFiles.length > 0 ? (
            <>
              <h3>工作目录</h3>
              <div className="conversation-file-list">
                {workspaceFiles.map((file) => (
                  <div key={file.path} className="tree-row file conversation-workspace-row">
                    <button
                      type="button"
                      className={[
                        'tree-row-hit',
                        activeWorkspacePath === file.path ? 'active' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      title={file.path}
                      onClick={() => {
                        if (!activeSessionId) return
                        openPreview(workspacePreviewTab(activeSessionId, file.path))
                      }}
                    >
                      <FileIcon
                        name={file.path.split('/').pop() ?? file.path}
                        isDir={false}
                      />
                      <span className="tree-name">{file.path}</span>
                      <span className="conversation-file-meta">{formatBytes(file.size)}</span>
                    </button>
                  </div>
                ))}
              </div>
            </>
          ) : null}
        </div>
      )}

      {error ? <div className="alert error file-error">{error}</div> : null}
    </section>
  )
}

