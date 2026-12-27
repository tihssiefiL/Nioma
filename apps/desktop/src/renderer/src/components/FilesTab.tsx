import { useFolderTarget } from '../lib/folder-reveal'
import { panelDrag } from '../lib/composer-files'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type { FileNode, LinkedRootCandidate } from '@nioma/protocol'
import { MAX_REFERENCES } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom, refreshProjectsAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom, modeAtom } from '../atoms/session-atoms'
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
import { composerReferenceAtom, fileRevealAtom } from '../atoms/ui-atoms'
import {
  MAX_ATTACHMENT_BYTES,
  notifyAttachmentsChanged,
  wechatDropHint,
  subscribeAttachmentsChanged,
} from '../lib/attachments'
import { subscribeAgentEvents } from '../lib/agent-events'
import { projectDropPath } from '../lib/reference-drop'
import { formatIpcError } from '../lib/ipc-error'
import { fileManagerLabel, fileManagerName } from '../lib/file-manager'
import { repoStatusAtom } from '../atoms/git-atoms'
import { createTerminalTab } from '../lib/terminal-manager'
import { FileIcon } from './FileIcon'
import { FileIcon as FileGlyph, FolderIcon } from '../ui/icons'
import { Button, Checkbox, Input, Menu, Modal, Select, Textarea, Tooltip, confirm, notify } from '../ui'

/* ------------------------------------------------------------------ */
/* Tab: files（目录树；预览在顶栏的独立标签里打开）        */
/* ------------------------------------------------------------------ */

/**
 * 文件 Tab：项目目录树。
 *
 * 从 SidePanel 整块搬出：它自带全部状态（展开、拖拽、新建、重命名/移动），
 * 与其它 Tab 不共享变量。搬移前先补了初始渲染测试兜底。
 */

/** 一个路径的全部祖先目录（由浅到深）：`a/b/c.txt` → `['a', 'a/b']`。 */
function ancestorsOf(path: string): string[] {
  const parts = path.split('/')
  const ancestors: string[] = []
  for (let index = 1; index < parts.length; index += 1) {
    ancestors.push(parts.slice(0, index).join('/'))
  }
  return ancestors
}

/** 确认框里的待授权路径清单：每条路径独立成块，避免多条长路径挤成一段读不清。 */
function AuthorizePathList({ paths }: { paths: string[] }): React.JSX.Element {
  return (
    <>
      <p className="confirm-intro">
        Agent 将可以创建、修改、删除以下{paths.length > 1 ? ` ${paths.length} 个` : ''}路径下的文件，改动会被记录并支持撤销：
      </p>
      <ul className="confirm-path-list">
        {paths.map((path) => (
          <li key={path}>
            <code>{path}</code>
          </li>
        ))}
      </ul>
    </>
  )
}

export function FilesTab(): React.JSX.Element {
  const projects = useAtomValue(projectsAtom)
  const activeId = useAtomValue(activeProjectIdAtom)
  const project = projects.find((item) => item.id === activeId) ?? null
  const projectId = project?.id ?? null

  const git = useAtomValue(repoStatusAtom)
  const [blame, setBlame] = useState<{ id: string; path: string; text: string } | null>(null)
  const changes = useMemo(() => new Map(git && git.project === projectId
    ? git.status.files.map((file) => [file.path, file] as const) : []), [git, projectId])
  const [tree, setTree] = useState<FileNode[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [reveal, setReveal] = useAtom(fileRevealAtom)
  const [refreshAt, setRefreshAt] = useState(0)
  /** 目录树自身加载失败：面板无内容时用它做内联错误态；操作类失败走 notify。 */
  const [loadError, setLoadError] = useState('')
  const [loading, setLoading] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [newPath, setNewPath] = useState('')
  const [fileBusy, setFileBusy] = useState(false)
  const [dropActive, setDropActive] = useState(false)
  /** 引用授权确认框的候选清单；null 表示未打开。 */
  const [linkCandidates, setLinkCandidates] = useState<LinkedRootCandidate[] | null>(null)
  const refreshProjects = useSetAtom(refreshProjectsAtom)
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
    setLoadError('')
  }, [projectId])

  const folder = useFolderTarget('project', projectId, setExpanded)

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
    setLoadError('')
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
        setLoadError(formatIpcError(cause))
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
    // 预览不再挤在目录树下方，而是在侧栏顶栏开一个可关闭的标签。
    openPreview(projectPreviewTab(project.id, path))
  }

  // A composer reference chip asks for one file; open its preview tab, unfold
  // its ancestors so the tree shows where it lives, then clear the request.
  useEffect(() => {
    if (!reveal) return
    if (!project || reveal.projectId !== project.id) return
    setExpanded((previous) => new Set([...previous, ...ancestorsOf(reveal.path)]))
    openPreview(projectPreviewTab(project.id, reveal.path))
    setReveal(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- openPreview closes over atoms only
  }, [reveal, project])

  async function createFile(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    if (!project || fileBusy || !newPath.trim()) return
    setFileBusy(true)
    try {
      const created = await window.nioma.files.create(project.id, newPath)
      openPreview(projectPreviewTab(project.id, created.path))
      // 新建可能是在多层目录里：只刷新树不够，祖先目录仍折叠的话，
      // 文件建好了却在树里看不见（预览标签是唯一线索）。和上面 reveal 同一套展开规则。
      setExpanded((previous) => new Set([...previous, ...ancestorsOf(created.path)]))
      setNewPath('')
      setCreateOpen(false)
      setRefreshAt(Date.now())
    } catch (cause) {
      notify.error({ title: '新建文件失败', description: formatIpcError(cause) })
    } finally {
      setFileBusy(false)
    }
  }

  /** 原生选择器选文件/文件夹 → 打开引用授权确认框（不落盘）。 */
  async function referencePick(kind: 'file' | 'dir'): Promise<void> {
    if (!project || fileBusy) return
    setFileBusy(true)
    try {
      const candidates = await window.nioma.projects.pickLinks(project.id, kind)
      if (candidates.length > 0) setLinkCandidates(candidates)
    } catch (cause) {
      notify.error({ title: '选择引用路径失败', description: formatIpcError(cause) })
    } finally {
      setFileBusy(false)
    }
  }

  /** 确认框中的引用：只读或授权读写。授权写必须用户点按钮并再次确认。 */
  async function confirmLinks(mode: 'read' | 'write'): Promise<void> {
    if (!project || fileBusy || linkCandidates === null) return
    const paths = linkCandidates.filter((item) => item.status === 'ok').map((item) => item.path)
    if (paths.length === 0) return
    if (mode === 'write') {
      const confirmed = await confirm({
        title: '授权读写？',
        content: <AuthorizePathList paths={paths} />,
        size: paths.length > 1 ? 'md' : 'sm',
        okText: '授权读写',
      })
      if (!confirmed) return
    }
    setFileBusy(true)
    try {
      await window.nioma.projects.addLinks(project.id, paths, mode)
      await refreshProjects()
      setLinkCandidates(null)
      setRefreshAt(Date.now())
      notify.success({
        title: mode === 'write' ? `已引用并授权读写 ${paths.length} 项` : `已引用 ${paths.length} 项（只读）`,
      })
    } catch (cause) {
      notify.error({ title: '引用失败', description: formatIpcError(cause) })
    } finally {
      setFileBusy(false)
    }
  }

  /** 保留旧的复制语义：把候选路径复制进项目根。 */
  async function copyLinksInProject(): Promise<void> {
    if (!project || fileBusy || linkCandidates === null) return
    const paths = linkCandidates.filter((item) => item.status === 'ok').map((item) => item.path)
    if (paths.length === 0) return
    setFileBusy(true)
    try {
      await window.nioma.files.importPaths(project.id, paths)
      setLinkCandidates(null)
      setRefreshAt(Date.now())
    } catch (cause) {
      notify.error({ title: '复制进项目失败', description: formatIpcError(cause) })
    } finally {
      setFileBusy(false)
    }
  }

  async function changeLinkMode(linkId: string, mode: 'read' | 'write', name = ''): Promise<void> {
    if (!project || fileBusy) return
    if (mode === 'write') {
      const confirmed = await confirm({
        title: '授权读写？',
        content: `Agent 将可以创建、修改、删除引用「${name || linkId}」下的文件，改动会被记录并支持撤销。`,
        okText: '授权读写',
      })
      if (!confirmed) return
    }
    setFileBusy(true)
    try {
      await window.nioma.projects.setLinkMode(project.id, linkId, mode)
      await refreshProjects()
      setRefreshAt(Date.now())
    } catch (cause) {
      notify.error({ title: '修改引用权限失败', description: formatIpcError(cause) })
    } finally {
      setFileBusy(false)
    }
  }

  async function removeLink(linkId: string, name: string, linkPath: string): Promise<void> {
    if (!project || fileBusy) return
    const confirmed = await confirm({
      title: '移除引用？',
      content: `只移除引用「${name}」，不会删除磁盘上的文件：\n${linkPath}`,
      tone: 'danger',
      okText: '移除引用',
    })
    if (!confirmed) return
    setFileBusy(true)
    try {
      await window.nioma.projects.removeLink(project.id, linkId)
      prunePreviews(
        (tab) =>
          !(tab.kind === 'project' && tab.projectId === project.id && tab.path?.startsWith(linkPath)),
      )
      await refreshProjects()
      setRefreshAt(Date.now())
    } catch (cause) {
      notify.error({ title: '移除引用失败', description: formatIpcError(cause) })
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
    let skipped = 0
    for (const file of Array.from(event.dataTransfer.files)) {
      try {
        const path = window.nioma.files.getPathForFile(file)
        if (projectDropPath(path, project.root) !== null) skipped++
        else if (path) paths.push(path)
      } catch {
        // Drags without a local path (e.g. from a browser) cannot be imported.
      }
    }
    if (skipped) notify.info({ title: `已跳过项目内的 ${skipped} 项，无需重复导入` })
    if (!paths.length && skipped) return
    if (paths.length === 0) {
      notify.warn({
        title: '无法识别拖入的内容',
        description: '请从本机拖入文件或文件夹，不要从浏览器拖拽。',
      })
      return
    }

    setFileBusy(true)
    try {
      const candidates = await window.nioma.projects.inspectLinks(project.id, paths)
      if (candidates.length > 0) setLinkCandidates(candidates)
    } catch (cause) {
      const message = formatIpcError(cause)
      const hint = /EPERM|EACCES/.test(message) ? wechatDropHint(message, true) : undefined
      notify.error({ title: '引用失败', description: hint ?? message })
    } finally {
      setFileBusy(false)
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
    try {
      await window.nioma.files.delete(project.id, path)
      // 文件没了，指向它的预览标签也必须立刻消失。
      prunePreviews(
        (tab) =>
          !(tab.kind === 'project' && tab.projectId === project.id && tab.path === path),
      )
      setRefreshAt(Date.now())
    } catch (cause) {
      notify.error({ title: '删除文件失败', description: formatIpcError(cause) })
    } finally {
      setFileBusy(false)
    }
  }

  /** 用系统默认程序打开（Finder 里双击的效果）。 */
  async function openWithSystem(path: string): Promise<void> {
    if (!project) return
    try {
      const result = await window.nioma.files.open(project.id, path)
      if (!result.ok) {
        notify.error({ title: '系统无法打开这个文件', description: result.message || undefined })
      }
    } catch (cause) {
      notify.error({ title: '系统无法打开这个文件', description: formatIpcError(cause) })
    }
  }

  /** 在系统文件管理器里定位：文件选中它，文件夹直接进去。 */
  async function openInFileManager(path: string): Promise<void> {
    if (!project) return
    try {
      await window.nioma.files.openInFileManager(project.id, path)
    } catch (cause) {
      notify.error({
        title: `无法在${fileManagerName()}中定位`,
        description: formatIpcError(cause),
      })
    }
  }

  /** 打开项目根目录：与项目列表里的文件夹按钮同一入口，托管项目默认建在 `~/.nioma/projects`。 */
  async function revealProjectRoot(): Promise<void> {
    if (!project) return
    try {
      await window.nioma.projects.openInFileManager(project.id)
    } catch (cause) {
      notify.error({ title: '打开项目文件夹失败', description: formatIpcError(cause) })
    }
  }

  /** 把项目文件拷进当前会话的附件（「添加到对话」）。 */
  async function addToConversation(path: string): Promise<void> {
    if (!project || !activeSessionId || fileBusy) return
    setFileBusy(true)
    try {
      const imported = await window.nioma.attachments.importProjectFile(
        activeSessionId,
        project.id,
        path,
      )
      notifyAttachmentsChanged(activeSessionId, imported)
      setRefreshAt(Date.now())
    } catch (cause) {
      notify.error({ title: '添加到对话失败', description: formatIpcError(cause) })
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
      setMoveError(formatIpcError(cause))
    } finally {
      setMoveBusy(false)
    }
  }

  async function authorizeRestoredLink(
    linkId: string,
    mode: 'read' | 'write',
    name: string,
  ): Promise<void> {
    if (!project || fileBusy) return
    if (mode === 'write') {
      const confirmed = await confirm({
        title: '重新授权读写？',
        content: `Agent 将可以在当前安装读写引用「${name || linkId}」下的文件，改动会被记录并支持撤销。`,
        okText: '授权读写',
      })
      if (!confirmed) return
    }
    setFileBusy(true)
    try {
      await window.nioma.projects.authorizeLink(project.id, linkId, mode)
      await refreshProjects()
      setRefreshAt(Date.now())
    } catch (cause) {
      notify.error({ title: '重新授权引用失败', description: formatIpcError(cause) })
    } finally {
      setFileBusy(false)
    }
  }

  async function denyRestoredLink(linkId: string, name: string): Promise<void> {
    if (!project || fileBusy) return
    setFileBusy(true)
    try {
      await window.nioma.projects.denyLink(project.id, linkId)
      await refreshProjects()
      setRefreshAt(Date.now())
      notify.info({ title: '已拒绝引用授权', description: `引用「${name || linkId}」保持不可访问。` })
    } catch (cause) {
      notify.error({ title: '拒绝引用授权失败', description: formatIpcError(cause) })
    } finally {
      setFileBusy(false)
    }
  }

  function renderNodes(
    nodes: FileNode[],
    depth: number,
    linkRoot?: { id: string; mode: 'read' | 'write'; name: string; available: boolean; pending?: boolean },
  ): React.JSX.Element[] {
    return nodes.map((node) => {
      const linkCtx = node.linkId
        ? {
            id: node.linkId,
            mode: node.linkMode ?? 'read',
            name: node.name,
            available: node.linkAvailable !== false,
            pending: node.linkAuthorizationPending === true,
          }
        : linkRoot
      const readOnlyLink =
        linkCtx?.mode === 'read' || linkCtx?.available === false || linkCtx?.pending === true
      const pendingLink = node.linkAuthorizationPending === true

      const linkBadge = node.linkId ? (
        <span
          className={[
            'tree-link-badge',
            pendingLink ? 'pending' : node.linkAvailable === false ? 'missing' : node.linkMode === 'write' ? 'write' : 'read',
          ].join(' ')}
          title={
            pendingLink
              ? '引用待重新授权（当前安装不可访问）'
              : node.linkAvailable === false
                ? '引用路径不存在'
                : node.linkMode === 'write'
                  ? '已授权读写'
                  : '只读引用'
          }
        >
          {pendingLink ? '待授权' : node.linkAvailable === false ? '路径不存在' : node.linkMode === 'write' ? '读写' : '只读'}
        </span>
      ) : null

      const linkMenuItems = node.linkId
        ? pendingLink
          ? [
              {
                id: 'link-authorize-read',
                label: '授权只读',
                onSelect: () => void authorizeRestoredLink(node.linkId as string, 'read', node.name),
              },
              {
                id: 'link-authorize-write',
                label: '授权读写…',
                onSelect: () => void authorizeRestoredLink(node.linkId as string, 'write', node.name),
              },
              {
                id: 'link-deny',
                label: '拒绝访问',
                onSelect: () => void denyRestoredLink(node.linkId as string, node.name),
              },
              {
                id: 'link-remove',
                label: '移除引用',
                danger: true,
                onSelect: () => void removeLink(node.linkId as string, node.name, node.path),
              },
            ]
          : [
            ...(node.linkMode === 'write'
              ? [
                  {
                    id: 'link-readonly',
                    label: '改为只读',
                    onSelect: () => void changeLinkMode(node.linkId as string, 'read'),
                  },
                ]
              : [
                  {
                    id: 'link-write',
                    label: '授权读写…',
                    onSelect: () => void changeLinkMode(node.linkId as string, 'write', node.name),
                  },
                ]),
            {
              id: 'link-remove',
              label: '移除引用',
              danger: true,
              onSelect: () => void removeLink(node.linkId as string, node.name, node.path),
            },
          ]
        : []

      if (node.type === 'dir') {
        const open = expanded.has(node.path)
        return (
          <div key={node.path}>
            <div
              ref={open && folder.target?.path === node.path ? folder.reveal : undefined}
              className="tree-row dir"
              {...panelDrag({ kind: 'project', projectId, path: node.path })}
            >
              <button
                type="button"
                className="tree-row-hit"
                style={{ paddingLeft: 8 + depth * 12 }}
                title={node.path}
                aria-expanded={open}
                onClick={() => toggle(node.path)}
              >
                <FileIcon name={node.name} isDir open={open} />
                <span className="tree-caret">{open ? '▾' : '▸'}</span>
                <span className="tree-name">{node.name}</span>
                {linkBadge}
              </button>
              <Menu
                label={`${node.name} 的更多操作`}
                triggerClassName="tree-menu"
                triggerTitle={`更多操作：${fileManagerLabel('dir')}`}
                items={[
                  {
                    id: 'terminal',
                    label: '在此打开终端',
                    disabled: readOnlyLink,
                    ...(readOnlyLink ? { hint: '只读引用不能在其中执行命令' } : {}),
                    onSelect: () => {
                      if (projectId) void createTerminalTab(projectId, { cwdRel: node.path })
                    },
                  },
                  {
                    id: 'reveal',
                    label: fileManagerLabel('dir'),
                    onSelect: () => void openInFileManager(node.path),
                  },
                  ...linkMenuItems,
                ]}
              />
            </div>
            {open ? renderNodes(node.children ?? [], depth + 1, linkCtx) : null}
          </div>
        )
      }

      return (
        <div
          {...panelDrag({ kind: 'project', projectId, path: node.path })}
          key={node.path}
          data-path={node.path}
          className={[
            'tree-row file',
            openPaths.has(node.path) ? 'open' : '',
            activePath === node.path ? 'active' : '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          <button
            type="button"
            className="tree-row-hit"
            style={{ paddingLeft: 8 + depth * 12 }}
            title={node.path}
            onClick={() => openFile(node.path)}
          >
            <FileIcon name={node.name} isDir={false} />
            <span className="tree-name" data-git={changes.get(node.path)?.state}>{node.name}</span>
            {linkBadge}
          </button>
          <Menu
            label={`${node.name} 的更多操作`}
            triggerClassName="tree-menu"
            triggerTitle="更多操作：打开、添加到对话、引用、重命名或移动、删除"
            items={[
              { id: 'open', label: '用系统程序打开', onSelect: () => void openWithSystem(node.path) },
              {
                id: 'blame', label: '查看行历史（Blame）',
                disabled: !projectId || git?.project !== projectId || !git.status.repo.isRepo || changes.get(node.path)?.state === 'untracked' || linkCtx !== undefined,
                onSelect: async () => {
                  if (!projectId) return
                  try {
                    const text = await window.nioma.git.inspect(projectId, { kind: 'blame', path: node.path })
                    setBlame({ id: projectId, path: node.path, text })
                  } catch (cause) { notify.error({ title: '无法读取行历史', description: formatIpcError(cause) }) }
                },
              },
              {
                id: 'terminal',
                label: '在此打开终端',
                disabled: readOnlyLink,
                ...(readOnlyLink ? { hint: '只读引用不能在其中执行命令' } : {}),
                ...(readOnlyLink ? {} : { hint: '以文件所在目录作为新标签的初始目录' }),
                onSelect: () => {
                  if (!projectId) return
                  const index = node.path.lastIndexOf('/')
                  const parent = index > 0 ? node.path.slice(0, index) : '.'
                  void createTerminalTab(projectId, { cwdRel: parent })
                },
              },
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
              {
                id: 'move',
                label: '重命名 / 移动…',
                disabled: readOnlyLink,
                ...(readOnlyLink ? { hint: '只读引用不可修改' } : {}),
                onSelect: () => startMove(node.path),
              },
              {
                id: 'delete',
                label: '删除文件',
                danger: true,
                disabled: readOnlyLink,
                ...(readOnlyLink ? { hint: '只读引用不可删除' } : {}),
                onSelect: () => void deleteFile(node.path),
              },
              ...linkMenuItems,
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
        <span className="side-file-heading-actions">
          {project ? (
            <Tooltip label={`${fileManagerLabel('dir')}项目文件夹`}>
              <Button variant="ghost"
                type="button"
                className="side-heading-reveal"
                aria-label={`${fileManagerLabel('dir')}项目文件夹：${project.name}`}
                onClick={() => void revealProjectRoot()}
              >
                <FolderIcon />
              </Button>
            </Tooltip>
          ) : null}
        </span>
      </header>
      {project ? (
        <>
          <div className="side-file-actions">
            <Button variant="ghost"
              type="button"
              disabled={fileBusy}
              onClick={() => setCreateOpen((open) => !open)}
            >
              <span className="file-plus">＋</span> 新建文件
            </Button>
            <Button variant="ghost" type="button" disabled={fileBusy} onClick={() => void referencePick('file')}>
              <FileGlyph />
              {fileBusy ? '处理中…' : '引用文件'}
            </Button>
            <Button variant="ghost" type="button" disabled={fileBusy} onClick={() => void referencePick('dir')}>
              <FolderIcon />
              {fileBusy ? '处理中…' : '引用文件夹'}
            </Button>
          </div>
          <p className="drag-hint">支持拖拽文件或文件夹到此处引用（不复制内容）</p>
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
      ) : tree.length > 0 ? (
        <div className="file-tree">
          {loadError ? (
            <div className="file-tree-error" role="alert">
              <span>{loadError}</span>
              <button type="button" className="ghost" onClick={() => setRefreshAt(Date.now())}>
                重试
              </button>
            </div>
          ) : null}
          {renderNodes(tree, 0)}
        </div>
      ) : loadError ? (
        <div className="file-tree">
          <div className="file-empty file-empty-error">
            <p>目录加载失败</p>
            <p className="muted">{loadError}</p>
            <button type="button" className="ghost" onClick={() => setRefreshAt(Date.now())}>
              重试
            </button>
          </div>
        </div>
      ) : (
        <div className="file-tree">
          <div className="file-empty">
            <p>项目为空</p>
            <p className="muted">拖拽文件/文件夹到此处，或用上方按钮新建、导入。</p>
          </div>
        </div>
      )}

      {dropActive ? <p className="drop-overlay">松开以引用文件或文件夹到项目</p> : null}

      {blame && blame.id === projectId && <Modal open onClose={() => setBlame(null)} title={'行历史 · ' + blame.path} size="lg" footer={null}>
        <pre className="git-inspection">{blame.text || '没有行历史'}</pre>
      </Modal>}
      <Modal
        open={linkCandidates !== null}
        onClose={() => {
          if (!fileBusy) setLinkCandidates(null)
        }}
        title="引用到项目"
        description="引用的路径不复制内容，仍是磁盘上的原文件。请选择授权方式："
        size="md"
        footer={
          <>
            <button
              type="button"
              className="ui-button ui-button-ghost"
              disabled={fileBusy}
              onClick={() => setLinkCandidates(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="ui-button ui-button-ghost"
              disabled={fileBusy || !linkCandidates?.some((item) => item.status === 'ok')}
              onClick={() => void copyLinksInProject()}
            >
              复制进项目
            </button>
            <button
              type="button"
              className="ui-button ui-button-ghost"
              disabled={fileBusy || !linkCandidates?.some((item) => item.status === 'ok')}
              onClick={() => void confirmLinks('read')}
            >
              仅引用（只读）
            </button>
            <button
              type="button"
              className="ui-button ui-button-primary"
              disabled={fileBusy || !linkCandidates?.some((item) => item.status === 'ok')}
              onClick={() => void confirmLinks('write')}
            >
              {fileBusy ? '处理中…' : '授权读写'}
            </button>
          </>
        }
      >
        <ul className="link-candidates">
          {(linkCandidates ?? []).map((candidate) => (
            <li
              key={`${candidate.status}:${candidate.path}`}
              className={candidate.status === 'ok' ? 'ok' : 'rejected'}
            >
              <span className="link-candidate-name">
                {candidate.kind === 'dir' ? `${candidate.name}/` : candidate.name || candidate.path}
              </span>
              <span className="link-candidate-path">{candidate.path}</span>
              {candidate.status !== 'ok' ? (
                <span className="link-candidate-reason">{candidate.message ?? '不可引用'}</span>
              ) : null}
            </li>
          ))}
        </ul>
        <p className="muted">
          授权读写后 Agent 可以创建、修改、删除这些路径下的文件，改动会被记录并支持撤销；仅引用（只读）只允许读取。
        </p>
      </Modal>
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

