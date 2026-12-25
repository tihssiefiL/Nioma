import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai'
import type {
  GitBranches,
  GitCommitDetail,
  GitFileChange,
  GitFileDiff,
  GitHunkInput,
  GitReviewResult,
  GitFileState,
  GitLogEntry,
  GitSplitPlan,
  GitPreferences,
  GitStatus,
} from '@nioma/protocol'
import { DEFAULT_GIT_PREFERENCES, GIT_FETCH_ARGS, GIT_PULL_FLAGS, gitStatusArgs } from '@nioma/protocol'
import { buildChangeTree, type ChangeTreeNode } from '../lib/change-tree'
import { activeProjectIdAtom, projectsAtom, refreshProjectsAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom, createSessionAtom, modeAtom } from '../atoms/session-atoms'
import { gitChangeViewAtom, gitDiffSplitAtom, gitReviewFilterAtom } from '../atoms/ui-atoms'
import {
  clearGitCommitDraft,
  flushGitCommitDrafts,
  readGitCommitDraft,
  writeGitCommitDraft,
  type GitCommitDraft,
} from '../lib/git-draft'
import { splitPatchByFile } from '../lib/git-patch'
import { formatIpcError } from '../lib/ipc-error'
import { formatRelativeTime } from '../lib/relative-time'
import { usePrefsSync } from '../lib/use-prefs-sync'
import { GitManager, type ManagerTarget } from './GitManager'
import { gitTargetsAtom, gitBusyProjectAtom, gitPageAtom, gitShortcutAtom, repoStatusAtom } from '../atoms/git-atoms'
import { GitHistory } from './GitHistory'
import { GitSplitDialog } from './GitSplitDialog'
import { GitReview } from './GitReview'
import { Button, Checkbox, Select, Input, Menu, Modal, Textarea, Tooltip, confirm, notify } from '../ui'
import type { MenuItem } from '../ui'
import { ChevronDownIcon, ChevronRightIcon } from '../ui/icons'

function GitBranchIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <circle cx="6" cy="18" r="3" /><circle cx="18" cy="6" r="3" />
      <path d="M6 3v12m12-6c0 7-9 3-10 7" />
    </svg>
  )
}

function GitManageIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3" />
      <path d="M14 2v4M16 18v4" />
      <path d="M8 10v4" />
    </svg>
  )
}

function quoteGitArg(value: string): string {
  return /^[a-zA-Z0-9_./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'"
}

const STATE_LETTER: Record<GitFileState, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  typechange: 'T',
  conflicted: 'U',
  untracked: '?',
}

const STATE_LABEL: Record<GitFileState, string> = {
  modified: '修改',
  added: '新增',
  deleted: '删除',
  renamed: '重命名',
  copied: '复制',
  typechange: '类型变更',
  conflicted: '冲突',
  untracked: '未跟踪',
}

/**
 * 成功后必须关掉 diff 面板的操作：索引或工作区变了，旧补丁不再对应当前状态，
 * 留着就像「提交完了还显示未提交的改动」。
 */
const INVALIDATES_DIFF = new Set([
  'commit',
  'stage',
  'unstage',
  'stage-all',
  'unstage-all',
  'discard',
  'checkout',
  'branch',
  'pull',
  'init',
])

/** 子树里的文件数：目录行只需要一个数字，不必按整棵树重新跑一遍 diff。 */
export function countTreeFiles(nodes: readonly ChangeTreeNode[]): number {
  return nodes.reduce(
    (total, node) => total + (node.kind === 'file' ? 1 : countTreeFiles(node.children)),
    0,
  )
}

/** diff 里每一行的着色类别；文件头与 hunk 头单独一档，避免被当成内容。 */
export function diffLineClass(line: string): string {
  if (line.startsWith('@@')) return 'is-hunk'
  if (
    line.startsWith('diff ') ||
    line.startsWith('index ') ||
    line.startsWith('---') ||
    line.startsWith('+++') ||
    line.startsWith('new file') ||
    line.startsWith('deleted file') ||
    line.startsWith('old mode') ||
    line.startsWith('new mode') ||
    line.startsWith('similarity') ||
    line.startsWith('rename ') ||
    line.startsWith('Binary files')
  ) {
    return 'is-meta'
  }
  if (line.startsWith('+')) return 'is-add'
  if (line.startsWith('-')) return 'is-del'
  return ''
}

/** 单段补丁的展示：行级着色 + 横向滚动，长 diff 截断到 2000 行。 */
function DiffBlock({ patch, truncated }: { patch: string; truncated: boolean }): React.JSX.Element {
  const lines = useMemo(() => patch.split('\n').slice(0, 2000), [patch])
  if (!patch.trim()) return <p className="muted git-diff-empty">没有可显示的 diff。</p>
  return (
    <pre className="git-diff-pre">
      {lines.map((line, index) => (
        <span key={index} className={`git-diff-line ${diffLineClass(line)}`}>
          {line === '' ? ' ' : line}
          {'\n'}
        </span>
      ))}
      {truncated ? <span className="git-diff-line is-meta">…（已截断）</span> : null}
    </pre>
  )
}

interface ChangeGroup {
  key: 'conflicted' | 'staged' | 'changed' | 'untracked'
  title: string
  staged: boolean
  files: GitFileChange[]
}

/**
 * 把同一份文件列表切成四组。
 *
 * 一个文件可以同时出现在「已暂存」和「更改」里：前者是索引，后者是工作区，
 * 这正是 git 的两种状态，不该合并成一行让人误以为只有一份改动。
 */
export function groupChanges(files: GitFileChange[]): ChangeGroup[] {
  return [
    {
      key: 'conflicted',
      title: '冲突',
      staged: false,
      files: files.filter((file) => file.state === 'conflicted'),
    },
    { key: 'staged', title: '已暂存', staged: true, files: files.filter((file) => file.staged) },
    {
      key: 'changed',
      title: '更改',
      staged: false,
      files: files.filter((file) => file.unstaged && file.state !== 'untracked' && file.state !== 'conflicted'),
    },
    {
      key: 'untracked',
      title: '未跟踪',
      staged: false,
      files: files.filter((file) => file.state === 'untracked'),
    },
  ]
}

/**
 * Git Tab：仓库状态、改动、提交、历史与同步。
 *
 * 与其它 Tab 同一判据：自带状态、不与其他 Tab 共享变量。仓库操作全部经
 * `window.nioma.git` 走主进程，渲染层不拼命令，也不接触绝对路径。
 */
export function GitTab(): React.JSX.Element {
  const id = useAtomValue(activeProjectIdAtom)
  const project = useAtomValue(projectsAtom).find((item) => item.id === id)
  const [targets, setTargets] = useAtom(gitTargetsAtom)
  const busy = useAtomValue(gitBusyProjectAtom)
  const links = project?.linkedRoots?.filter((link) => link.kind === 'dir') ?? []
  const signature = JSON.stringify([id, links])
  const [found, setFound] = useState<{ signature: string; ids: string[] }>()
  const discover = links.some((link) => link.mode === 'write')
  useEffect(() => {
    if (!id || !discover) return
    let cancelled = false
    void window.nioma.git.repositories(id).then((ids) => {
      if (!cancelled) setFound({ signature, ids })
    }).catch((cause) => {
      if (cancelled) return
      setFound({ signature, ids: [] })
      notify.error({ title: '读取引用仓库失败', description: formatIpcError(cause) })
    })
    return () => { cancelled = true }
  }, [id, signature, discover])
  const ids = discover && found?.signature === signature ? found.ids : []
  const options = project ? [
    { value: project.id, label: project.name + '（项目根目录）' },
    ...links.filter((link) => ids.includes(id + '/' + link.id)).map((link) => ({
      value: id + '/' + link.id,
      label: links.some((other) => other !== link && other.name === link.name) ? link.path : link.name,
    })),
  ] : []
  const preferred = id && targets[id]
  const pending = discover && found?.signature !== signature
  const target = preferred && options.some((item) => item.value === preferred) ? preferred : ids[0] ?? id
  useEffect(() => {
    if (id && target && !pending && target !== preferred && (preferred || target !== id)) {
      setTargets((prev) => ({ ...prev, [id]: target }))
    }
  }, [id, target, preferred, pending, setTargets])
  if (!project || !id || !target) return <p className="muted file-hint">选择一个项目后，可以在这里查看改动、提交、拉取和推送。</p>
  if (pending) return <p className="muted file-hint">正在查找引用仓库…</p>
  return <>
    {options.length > 1 && <div style={{ padding: '8px 12px' }}>
      <Select aria-label="Git 仓库" options={options} value={target} disabled={!!busy}
        onChange={(value) => setTargets((prev) => ({ ...prev, [id]: value }))} />
    </div>}
    {links.some((link) => link.mode !== 'write') && <p className="muted file-hint">
      如需管理只读引用中的仓库，请在文件面板中对相应文件夹选择「授权读写」。
    </p>}
    <RepositoryPanel key={target} projectId={target} ownerId={id} />
  </>
}

function RepositoryPanel({ projectId, ownerId }: { projectId: string; ownerId: string }) {
  const setActiveProject = useSetAtom(activeProjectIdAtom)
  const setMode = useSetAtom(modeAtom)
  const refreshProjects = useSetAtom(refreshProjectsAtom)
  const createSession = useSetAtom(createSessionAtom)
  const [worktreeOpen, setWorktreeOpen] = useState(false)
  const [worktreeError, setWorktreeError] = useState('')
  const [splitPlan, setSplitPlan] = useState<GitSplitPlan | null>(null)
  const [allBranches, setAllBranches] = useState(true)
  const [manager, setManager] = useState<ManagerTarget | null>(null)
  const publishStatus = useSetAtom(repoStatusAtom)
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [log, setLog] = useState<GitLogEntry[]>([])
  const [branches, setBranches] = useState<GitBranches | null>(null)
  const [prefs, setPrefs] = useState<GitPreferences>(DEFAULT_GIT_PREFERENCES)
  const [message, setMessage] = useState('')
  const [allOption, setStageAll] = useState(false)
  // 只消费一次跨 Tab 跳转。筛选保存在本次挂载，重新打开 Git 时回到全仓库。
  const [incoming, consume] = useAtom(gitReviewFilterAtom)
  const [filter, setFilter] = useState(incoming)
  useEffect(() => { consume(null) }, [consume])
  const sessionId = useAtomValue(activeSessionIdAtom)
  const scope = filter && filter.projectId === projectId && filter.sessionId === sessionId ? filter : null
  const stageAll = !scope && allOption
  const [report, setReport] = useState<GitReviewResult | null>(null)
  const [amend, setAmend] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [output, setOutput] = useState('')
  const [hint, setHint] = useState('')
  /** 提示是否是「模型失败、已回落模板」这类需要留意的信息。 */
  const [hintWarn, setHintWarn] = useState(false)
  const [page, setPage] = useAtom(gitPageAtom)
  const [selection, setSelection] = useState<{ path: string; staged: boolean } | null>(null)
  useEffect(() => {
    if (filter && !scope) setFilter(null)
    setSelection(null)
  }, [filter, scope])
  const [diff, setDiff] = useState<GitFileDiff | null>(null)
  const [detail, setDetail] = useState<GitCommitDetail | null>(null)
  /** 提交详情里当前聚焦的文件；null 表示显示整次提交。 */
  const [detailFile, setDetailFile] = useState<string | null>(null)
  const [branchOpen, setBranchOpen] = useState(false)
  const [newBranch, setNewBranch] = useState('')
  const [view, setView] = useAtom(gitChangeViewAtom)
  const [split, setSplit] = useAtom(gitDiffSplitAtom)
  // 改动列表的显示方式也存盘：重启后不用再点一次。
  usePrefsSync(view, (value) => {
    void window.nioma.ui.set({ gitChangeView: value }).catch(() => undefined)
  })
  /** 折叠状态按「分组:目录路径」记，切分组不会互相影响。 */
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set())
  const detailSections = useMemo(() => (detail ? splitPatchByFile(detail.patch) : []), [detail])
  const detailPatch = useMemo(() => {
    if (!detail) return ''
    if (!detailFile) return detail.patch
    return detailSections.find((section) => section.path === detailFile)?.patch ?? ''
  }, [detail, detailFile, detailSections])
  /**
   * 每个文件的增删行数。以补丁为准：主进程旧版本的 `files[].additions` 可能还是 0，
   * 补丁里的 +/- 行始终与展示内容一致。
   */
  const detailStats = useMemo(() => {
    const map = new Map<string, { additions: number; deletions: number }>()
    for (const section of detailSections) {
      map.set(section.path, { additions: section.additions, deletions: section.deletions })
    }
    return map
  }, [detailSections])
  const prefsLoaded = useRef(false)
  /** 当前项目的最新草稿；写盘与提交后清理都以它为准。 */
  const draftRef = useRef<GitCommitDraft>({ message: '', stageAll: false, amend: false })
  /** 生成请求返回时用来确认仍在同一个项目，避免把结果写进刚切过去的仓库。 */
  const projectIdRef = useRef<string | null>(projectId)
  useEffect(() => {
    projectIdRef.current = projectId
    return () => { projectIdRef.current = null }
  }, [projectId])
  /** 这个项目是否已经有草稿：有草稿时不被偏好里的默认值覆盖。 */
  const hasDraftRef = useRef(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const historyRef = useRef<HTMLElement | null>(null)

  const historyScope = useRef(allBranches)
  historyScope.current = allBranches
  const requestId = useRef(0)
  const load = useCallback(async (revealConflicts = false): Promise<GitStatus | undefined> => {
    if (!projectId) return
    const request = ++requestId.current
    const next = await window.nioma.git.status(projectId)
    // 切换到别的项目后，旧请求返回的内容不能再写回界面。
    if (projectIdRef.current !== projectId || request !== requestId.current) return
    publishStatus({ project: projectId, status: next })
    setStatus(next)
    if (revealConflicts && next.counts.conflicted) {
      setPage('工作区')
      setFilter(null)
      setCollapsedDirs(new Set())
      if (scrollRef.current) scrollRef.current.scrollTop = 0
    }
    if (!next.repo.isRepo) {
      setLog([])
      setBranches(null)
      return
    }
    const [entries, refs] = await Promise.all([
      window.nioma.git.log(projectId, 100, historyScope.current).catch(() => [] as GitLogEntry[]),
      window.nioma.git.branches(projectId).catch(() => null),
    ])
    if (projectIdRef.current !== projectId || request !== requestId.current) return
    setLog(entries)
    setBranches(refs)
    return next
  }, [projectId, publishStatus, setPage, setFilter])

  /**
   * 回到「工作区」页时重读仓库状态。命令行 `git add/rm/reset` 只改 .git/index，
   * 项目文件监听忽略 .git 目录，收不到任何事件；停留在历史/分支页期间面板也不会重挂载，
   * 不主动同步的话暂存区会一直停在旧快照。
   */
  const refreshWorkspace = useCallback((): void => {
    if (!projectId) return
    void load().catch((cause: unknown) => {
      if (projectIdRef.current === projectId) setError(formatIpcError(cause))
    })
  }, [projectId, load])

  useEffect(() => {
    setManager(null)
    setReport(null)
    setSplitPlan(null)
    setWorktreeOpen(false)
    setBranchOpen(false)
    setPage('工作区')
    setStatus(null)
    setLog([])
    setBranches(null)
    setSelection(null)
    setDetail(null)
    setDetailFile(null)
    setError('')
    setOutput('')
    setHint('')
    setHintWarn(false)
    // 草稿按项目保存：切 Tab、切项目回来都恢复，不把上一个仓库的内容带过来。
    const draft = projectId ? readGitCommitDraft(projectId) : null
    hasDraftRef.current = draft !== null
    draftRef.current = draft ?? { message: '', stageAll: false, amend: false }
    setMessage(draft?.message ?? '')
    setStageAll(draft?.stageAll ?? false)
    setAmend(draft?.amend ?? false)
    setBusy(null)
    setCollapsedDirs(new Set())
    prefsLoaded.current = false
    if (!projectId) return

    let cancelled = false
    void load()
      .then(() => {
        if (cancelled) return
        return window.nioma.git.prefs().then((value) => {
          if (cancelled) return
          setPrefs(value)
          if (!prefsLoaded.current) {
            // 有草稿就尊重草稿里的勾选；没有才套用偏好默认值。
            if (!hasDraftRef.current) setStageAll(value.commitStageAll)
            prefsLoaded.current = true
          }
        })
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(formatIpcError(cause))
      })

    return () => {
      cancelled = true
    }
  }, [projectId, load])

  // 卸载（切 Tab / 切项目）时把防抖中的草稿立刻落盘。
  useEffect(() => () => flushGitCommitDrafts(), [])

  /** 打开详情时把「历史」区块滚到滚动区顶部，不用手动划到最下面找 diff。 */
  function revealHistory(): void {
    const container = scrollRef.current
    const section = historyRef.current
    if (!container || !section) return
    const offset =
      section.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
    container.scrollTop = Math.max(0, offset - 6)
  }

  useEffect(() => {
    if (detail) revealHistory()
  }, [detail])

  /** 同步草稿：输入与勾选都走这里，保证组件的下一次挂载能恢复。 */
  function persistDraft(patch: Partial<GitCommitDraft>): void {
    draftRef.current = { ...draftRef.current, ...patch }
    if (projectId) writeGitCommitDraft(projectId, draftRef.current)
  }

  function updateMessage(next: string): void {
    setMessage(next)
    setHint('')
    setHintWarn(false)
    persistDraft({ message: next })
  }

  function updateStageAll(next: boolean): void {
    setStageAll(next)
    if (message) {
      setHint('提交范围已变更，请核对提交信息')
      setHintWarn(true)
    }
    persistDraft({ stageAll: next })
  }

  function updateAmend(next: boolean): void {
    setAmend(next)
    persistDraft({ amend: next })
  }

  // Agent 在别处改了文件时静默刷新：面板打开着也能看到新改动，不打断输入。
  useEffect(() => {
    if (!projectId) return
    let timer: number | null = null
    const off = window.nioma.files.onChanged((notice) => {
      if (notice.projectId !== ownerId) return
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        void load().catch(() => {})
      }, 400)
    })
    return () => {
      off()
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [projectId, ownerId, load])

  async function run(label: string, action: () => Promise<{ ok: boolean; output: string; message: string } | void>): Promise<void> {
    if (!projectId || busy) return
    setBusy(label)
    setError('')
    setHint('')
    try {
      const result = await action()
      if (projectIdRef.current !== projectId) return
      if (result) {
        if (['stage', 'unstage', 'stage-all', 'unstage-all', 'hunk'].includes(label) && message) {
          setHint('暂存区已变更，请核对提交信息')
          setHintWarn(true)
        }
        setOutput(result.output)
        if (result.ok) notify.success({ title: result.message })
      }
      await load()
      if (projectIdRef.current === projectId && result?.ok && INVALIDATES_DIFF.has(label)) {
        setSelection(null)
        setDetail(null)
      }
    } catch (cause) {
      if (projectIdRef.current !== projectId) return
      // pull 即使失败也可能已写入冲突索引，不能依赖工作区文件监听。
      if (label === 'pull') {
        const next = await load(true).catch(() => undefined)
        if (projectIdRef.current !== projectId) return
        // 只将本次拉取产生的冲突交给工作区提示，保留网络、权限等错误。
        const message = formatIpcError(cause)
        if (next?.counts.conflicted && !status?.counts.conflicted &&
          (message.startsWith('GIT_COMMAND_FAILED:') || /\bCONFLICT\b/.test(message))) {
          setOutput(message)
          return
        }
      }
      if (projectIdRef.current === projectId) setError(formatIpcError(cause))
    } finally {
      if (projectIdRef.current === projectId) setBusy(null)
    }
  }

  async function pullOnce(strategy: 'merge' | 'rebase') {
    if (!projectId || !await confirm({
      title: strategy === 'merge' ? '本次拉取使用合并？' : '本次拉取使用变基？',
      content: strategy === 'merge' ? '将远端更新合入当前分支，可能创建合并提交。' : '将在上游分支上重放本地提交，提交哈希会改变。',
      okText: '拉取',
    }) || projectIdRef.current !== projectId) return
    void run('pull', () => window.nioma.git.pull(projectId, { strategy }))
  }

  function openDiff(file: GitFileChange, staged: boolean): void {
    if (file.state === 'conflicted') {
      setManager({ page: '解决冲突', path: file.path })
      return
    }
    setDetail(null)
    setError('')
    setSelection({ path: file.path, staged })
  }

  // 文件监听、刷新与快速切换都会重新取补丁，丢弃上一份请求的迟到结果。
  useEffect(() => {
    if (!projectId || !selection || !status?.files.some((file) =>
      file.path === selection.path && (selection.staged ? file.staged : file.unstaged))) {
      setDiff(null)
      if (selection) setSelection(null)
      return
    }
    let cancelled = false
    void window.nioma.git.diff(projectId, selection.path, selection.staged)
      .then((value) => { if (!cancelled) setDiff(value) })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setSelection(null)
          setError(formatIpcError(cause))
        }
      })
    return () => { cancelled = true }
  }, [projectId, selection, status])

  async function openCommit(hash: string): Promise<void> {
    if (!projectId) return
    setSelection(null)
    setDetailFile(null)
    setBusy(`detail:${hash}`)
    setError('')
    try {
      const value = await window.nioma.git.commitDetail(projectId, hash)
      if (projectIdRef.current === projectId) setDetail(value)
    } catch (cause) {
      if (projectIdRef.current === projectId) setError(formatIpcError(cause))
    } finally {
      if (projectIdRef.current === projectId) setBusy(null)
    }
  }

  async function applyHunk(action: GitHunkInput['action'], index: number): Promise<void> {
    if (!diff?.revision || busy || !projectId) return
    const input = { action, index, path: diff.path, revision: diff.revision }
    if (action === 'discard' && !(await confirm({
      title: '丢弃这一段改动？',
      content: `${diff.path} 的第 ${index + 1} 段将从工作区还原，其他段与暂存区保持不变。此操作无法撤销。`,
      okText: '丢弃此段',
      tone: 'danger',
    }))) return
    if (projectIdRef.current !== projectId) return
    await run('hunk', async () => {
      try {
        return await window.nioma.git.applyHunk(projectId, input)
      } catch (cause) {
        if (projectIdRef.current === projectId) await load()
        throw cause
      }
    })
  }

  async function reviewStaged(): Promise<void> {
    if (!projectId || busy || stageAll || scope) return
    const ok = await confirm({
      title: '审查已暂存的改动？',
      content: '将当前项目的暂存区补丁发送给 Git 提交信息生成所用的模型渠道。请先确认不含敏感内容。审查不会修改文件或提交。',
      okText: '开始审查',
    })
    if (!ok || projectIdRef.current !== projectId) return
    await run('review', async () => {
      const value = await window.nioma.git.reviewStaged(projectId)
      if (projectIdRef.current === projectId) setReport(value)
    })
  }

  async function generate(): Promise<void> {
    if (!projectId || busy) return
    const target = projectId
    setBusy('generate')
    setError('')
    setHint('')
    setHintWarn(false)
    try {
      const suggestion = await window.nioma.git.generateMessage(target, { scope: stageAll ? 'all' : 'staged' })
      if (projectIdRef.current !== target) return
      setMessage(suggestion.message)
      // 生成结果也写进草稿，切走再回来不会只剩空输入框。
      persistDraft({ message: suggestion.message })
      setHintWarn(suggestion.source !== 'model')
      setHint(
        suggestion.source === 'model'
          ? `由 ${suggestion.model ?? '模型'} 生成，可继续修改`
          : suggestion.note ?? '已用本地模板生成',
      )
    } catch (cause) {
      if (projectIdRef.current === projectId) setError(formatIpcError(cause))
    } finally {
      if (projectIdRef.current === projectId) setBusy(null)
    }
  }

  async function commit(push = false): Promise<void> {
    if (!projectId || !message.trim() || busy) return
    await run('commit', async () => {
      const result = await window.nioma.git.commit(projectId, {
        message,
        stageAll,
        amend,
        signOff: prefs.signOff,
      })
      if (!result.ok) return result
      clearGitCommitDraft(projectId)
      if (projectIdRef.current === projectId) {
        setMessage('')
        setStageAll(false)
        setAmend(false)
        draftRef.current = { message: '', stageAll: false, amend: false }
      }
      if (push) {
        try {
          const pushed = await window.nioma.git.push(projectId)
          return { ...pushed, output: [result.output, pushed.output].join('\n'), message: result.message + '，' + pushed.message }
        } catch (cause) {
          if (projectIdRef.current === projectId) setError('本地提交已完成，推送失败，可单独重试推送。' + formatIpcError(cause))
        }
      }
      return result
    })
  }

  async function discard(file: GitFileChange): Promise<void> {
    if (!projectId) return
    const untracked = file.state === 'untracked'
    const ok = await confirm({
      title: untracked ? `删除 ${file.path}？` : `丢弃 ${file.path} 的改动？`,
      content: untracked
        ? '这是未跟踪文件，会被直接从磁盘删除，无法恢复。'
        : '工作区里的修改会被还原到暂存区/最近一次提交的内容，无法恢复。',
      okText: untracked ? '删除' : '丢弃',
      tone: 'danger',
    })
    if (!ok) return
    await run('discard', () => window.nioma.git.discard(projectId, file.path))
    setSelection(null)
  }

  async function planSplit(useModel: boolean): Promise<void> {
    if (!projectId || busy || scope || stageAll || amend) return
    if (useModel && !(await confirm({
      title: '让 AI 建议拆分方案？',
      content: '会向 Git 提交信息所用的模型渠道发送已暂存文件名和最多 6 万字符的补丁。请先确认不含敏感内容。生成后可编辑，确认前不会提交。',
      okText: '生成分组',
    }))) return
    if (projectIdRef.current !== projectId) return
    await run('plan-split', async () => {
      const plan = await window.nioma.git.planSplit(projectId, useModel)
      if (projectIdRef.current === projectId) setSplitPlan(plan)
    })
  }

  async function commitSplit(plan: GitSplitPlan): Promise<void> {
    if (!projectId || busy) return
    await run('commit', async () => {
      try {
        const result = await window.nioma.git.commitSplit(projectId, plan)
        if (projectIdRef.current === projectId && message) {
          setHint('已拆分提交，原草稿已保留')
          setHintWarn(true)
        }
        return result
      } catch (cause) {
        if (projectIdRef.current === projectId) {
          setSelection(null)
          await load().catch(() => {})
        }
        throw cause
      } finally {
        if (projectIdRef.current === projectId) setSplitPlan(null)
      }
    })
  }

  async function createWorktree(): Promise<void> {
    if (!projectId || busy || !newBranch.trim()) return
    setBusy('worktree')
    setWorktreeError('')
    try {
      const created = await window.nioma.git.worktree(projectId, newBranch.trim())
      if (!created) return
      await refreshProjects()
      if (projectIdRef.current !== projectId) {
        notify.success({ title: '独立工作区已创建', description: created.root })
        return
      }
      setWorktreeOpen(false)
      setMode('agent')
      setActiveProject(created.id)
      const session = await createSession()
      if (session) notify.success({ title: '已打开独立工作区', description: created.root })
      else notify.error({ title: '工作区已创建，但新建会话失败', description: created.root })
    } catch (cause) {
      setWorktreeError(formatIpcError(cause))
    } finally {
      if (projectIdRef.current === projectId) setBusy(null)
    }
  }

  async function createBranch(): Promise<void> {
    if (!projectId || !newBranch.trim() || busy) return
    const name = newBranch.trim()
    await run('branch', async () => {
      const result = await window.nioma.git.checkout(projectId, { create: name })
      setNewBranch('')
      setBranchOpen(false)
      return result
    })
  }

  function syncGit(kind: 'fetch' | 'pull' | 'push' | 'refresh') {
    if (!projectId) return
    void run(kind, kind === 'refresh' ? async () => {} : () => window.nioma.git[kind](projectId))
  }

  const store = useStore()
  const shortcut = useAtomValue(gitShortcutAtom)
  const publishBusy = useSetAtom(gitBusyProjectAtom)
  useEffect(() => {
    publishBusy(busy ? projectId : null)
    return () => publishBusy(null)
  }, [busy, projectId, publishBusy])

  useEffect(() => {
    // StrictMode 会重放挂载效果。先从 store 取走请求，保证一次点击只执行一次。
    if (!shortcut || store.get(gitShortcutAtom) !== shortcut) return
    if (!status && !error && shortcut.project === projectId) return
    store.set(gitShortcutAtom, null)
    if (!projectId || shortcut.project !== projectId || !status?.repo.isRepo || busy) return
    const target = shortcut.target
    setSelection(null)
    setFilter(null)
    setPage(target.kind === 'branches' ? '分支' : '工作区')
    scrollRef.current?.scrollTo?.(0, 0)
    switch (target.kind) {
      case 'conflict':
        setManager({ page: '解决冲突', path: target.path })
        break
      case 'checkout':
        checkout(target.branch)
        break
      case 'workspace':
        refreshWorkspace()
        break
      case 'fetch':
      case 'pull':
      case 'push':
      case 'refresh':
        syncGit(target.kind)
        break
    }
  }, [shortcut, store, projectId, busy, status, error, refreshWorkspace])

  if (!status) {
    return <p className="muted file-hint">{error || '正在读取仓库状态…'}</p>
  }

  if (!status.repo.isRepo && ownerId !== projectId) return <p className="muted file-hint">引用仓库不可用</p>
  if (!status.repo.isRepo) {
    return (
      <>
        {error ? <div className="alert error file-error">{error}</div> : null}
        <div className="git-init">
          <p className="muted">
            这个目录还不是 Git 仓库。初始化后就可以在这里查看改动、提交、拉取和推送。
          </p>
          <button
            type="button"
            className="primary"
            disabled={busy !== null}
            onClick={() => void run('init', async () => {
              const next = await window.nioma.git.init(projectId)
              setStatus(next)
            })}
          >
            {busy === 'init' ? '初始化中…' : '初始化仓库'}
          </button>
        </div>
      </>
    )
  }

  const repo = status.repo
  const operationName = repo.operation && {
    merge: '合并', rebase: '变基', 'cherry-pick': '拣选提交', revert: '还原提交', bisect: '二分查找',
  }[repo.operation]
  const visible = scope ? status.files.filter((file) => scope.paths.has(file.path)) : status.files
  const groups = groupChanges(visible)
  const totalChanges = visible.length

  const selectedCount = stageAll ? totalChanges : status.counts.staged
  const blocked = busy !== null || status.counts.conflicted > 0
  const cannotCommit = blocked || !message.trim() || (!selectedCount && !amend)
  const targets = groups.flatMap((group) => group.files.map((file) => ({ path: file.path, staged: group.staged })))
  const current = targets.findIndex((item) => item.path === selection?.path && item.staged === selection.staged)
  const previous = targets[current - 1]
  const next = targets[current + 1]

  const splitDisabled = blocked || stageAll || amend || selectedCount < 2 || !!repo.operation
  function openWorktreeDialog() {
    setNewBranch('')
    setWorktreeError('')
    setWorktreeOpen(true)
  }

  function openBranchDialog() {
    setNewBranch('')
    setBranchOpen(true)
  }

  function checkout(branch: string) {
    if (projectId) void run('checkout', () => window.nioma.git.checkout(projectId, { branch }))
  }

  const cannotCreateWorktree = busy !== null || !log.length
  const localBranches = branches?.local ?? []
  const branchItems: MenuItem[] = [
    {
      id: 'worktree', label: '新建独立工作区…', hint: '从当前提交创建分支和 Agent 会话',
      disabled: cannotCreateWorktree, onSelect: openWorktreeDialog,
    },
    ...localBranches.map((item) => ({
      id: `checkout:${item.name}`,
      label: `${item.current ? '✓ ' : ''}${item.name}`,
      hint: item.subject,
      disabled: item.current || busy !== null,
      onSelect: () => checkout(item.name),
    })),
    { id: 'create', label: '新建分支…', onSelect: openBranchDialog },
  ]

  function toggleDir(key: string): void {
    setCollapsedDirs((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  /** 一行文件：平铺与树共用，树里只换显示名与缩进。 */
  function fileRow(
    file: GitFileChange,
    staged: boolean,
    options: { label?: string; depth?: number } = {},
  ): React.JSX.Element {
    const label = options.label ?? file.path
    const depth = options.depth ?? 0
    return (
      <div
        key={`${staged ? 's' : 'w'}:${file.path}`}
        className={`git-file${selection?.path === file.path && selection.staged === staged ? ' active' : ''}`}
        style={depth > 0 ? { paddingLeft: depth * 12 } : undefined}
      >
        <Checkbox
          checked={staged || (stageAll && file.state !== 'conflicted')}
          disabled={busy !== null || file.state === 'conflicted' || stageAll}
          aria-label={`${staged ? '取消暂存' : '暂存'} ${file.path}`}
          onChange={() => toggleStage(file, staged)}
        />
        <Button
          className="git-file-main"
          title={`${STATE_LABEL[file.state]}${file.origPath ? `（原 ${file.origPath}）` : ''} · ${file.path}`}
          onClick={() => void openDiff(file, staged)}
        >
          <span className={`git-state is-${file.state}`} aria-hidden="true">
            {STATE_LETTER[file.state]}
          </span>
          <span className="git-file-path">{label}</span>
          {file.origPath ? <span className="git-file-orig">← {file.origPath}</span> : null}
        </Button>
        <Menu
          items={fileMenu(file, staged)}
          label={`${file.path} 的操作`}
          align="end"
          triggerClassName="git-file-menu"
          disabled={busy !== null}
        />
      </div>
    )
  }

  /** 把一组改动按目录聚合并递归渲染；连续单分支目录由 buildChangeTree 压缩成一行。 */
  function renderTree(
    files: GitFileChange[],
    staged: boolean,
    groupKey: string,
  ): React.JSX.Element[] {
    const byPath = new Map(files.map((file) => [file.path, file]))
    const tree = buildChangeTree(files.map((file) => ({ path: file.path, added: 0, removed: 0 })))
    const walk = (nodes: ChangeTreeNode[], depth: number): React.JSX.Element[] =>
      nodes.flatMap((node) => {
        if (node.kind === 'dir') {
          const key = `${groupKey}:${node.path}`
          const open = !collapsedDirs.has(key)
          return [
            <button
              key={`dir:${key}`}
              type="button"
              className="git-dir"
              aria-expanded={open}
              aria-label={`${open ? '收起' : '展开'}目录 ${node.path}`}
              style={{ paddingLeft: 4 + depth * 12 }}
              onClick={() => toggleDir(key)}
            >
              <span className="change-caret" aria-hidden="true">
                {open ? '▾' : '▸'}
              </span>
              <span className="git-dir-name" title={node.path}>
                {node.name}
              </span>
              <span className="muted">{countTreeFiles(node.children)}</span>
            </button>,
            ...(open ? walk(node.children, depth + 1) : []),
          ]
        }
        const file = byPath.get(node.relPath)
        return file ? [fileRow(file, staged, { label: node.name, depth: depth + 1 })] : []
      })
    return walk(tree, 0)
  }

  function toggleStage(file: GitFileChange, staged: boolean): void {
    if (!projectId) return
    const paths = staged && file.index === 'R' && file.origPath ? [file.origPath, file.path] : [file.path]
    void run(staged ? 'unstage' : 'stage', () =>
      staged ? window.nioma.git.unstage(projectId, paths) : window.nioma.git.stage(projectId, paths))
  }

  function fileMenu(file: GitFileChange, staged: boolean): MenuItem[] {
    return [
      {
        id: 'diff',
        label: '查看改动',
        onSelect: () => void openDiff(file, staged),
      },
      {
        id: staged ? 'unstage' : 'stage',
        label: file.state === 'conflicted' ? '已在外部解决，暂存文件' : staged ? '取消暂存' : '暂存',
        disabled: stageAll && file.state !== 'conflicted',
        onSelect: async () => {
          if (file.state === 'conflicted' && !await confirm({
            title: '确认在外部解决了冲突？', content: '将按当前磁盘内容暂存 ' + file.path + '，请先核对并移除所有冲突标记。',
          })) return
          toggleStage(file, staged)
        },
      },
      {
        id: 'blame',
        label: '查看行历史（Blame）',
        disabled: file.state === 'untracked' || file.state === 'added',
        onSelect: () => setManager({ page: '行历史', path: file.path }),
      },
      {
        id: 'discard',
        label: file.state === 'untracked' ? '删除文件' : '丢弃改动',
        danger: true,
        disabled: staged || file.state === 'conflicted',
        onSelect: () => void discard(file),
      },
    ]
  }

  const pushCommand = !repo.upstream && prefs.pushSetUpstream && repo.pushRemote && repo.branch
    ? `git push -u ${quoteGitArg(repo.pushRemote)} ${quoteGitArg(repo.branch)}`
    : 'git push'
  const syncActions: {
    id: 'fetch' | 'pull' | 'push' | 'refresh'
    label: string
    path: string
    fixedPath?: string
    command: string
    reason?: string
    detail?: string
  }[] = [
    {
      id: 'fetch', label: '获取', command: 'git ' + GIT_FETCH_ARGS.join(' '),
      fixedPath: 'M5 17a4 4 0 0 1-.5-7.9 7 7 0 0 1 13.5-1A4.5 4.5 0 0 1 19 17',
      path: 'M12 10v11m-4-4 4 4 4-4',
    },
    {
      id: 'pull', label: '拉取', command: 'git pull ' + GIT_PULL_FLAGS[prefs.pullStrategy],
      path: 'M12 3v13m-5-5 5 5 5-5', fixedPath: 'M5 21h14',
      reason: !repo.upstream ? '当前分支没有上游，先推送一次' : '',
    },
    {
      id: 'push', label: '推送', command: pushCommand,
      path: 'M12 16V3m-5 5 5-5 5 5', fixedPath: 'M5 21h14',
      reason: !repo.hasRemote ? '仓库没有配置远端' : '',
    },
    {
      id: 'refresh', label: '刷新', command: 'git ' + gitStatusArgs(repo.scoped).join(' '),
      detail: '同时执行 git log 和 git for-each-ref，更新历史和分支',
      path: 'M20 4v6h-6M4 20v-6h6M4.5 9a8 8 0 0 1 14-2L20 10M4 14l1.5 3a8 8 0 0 0 14-2',
    },
  ]

  return (
    <div className="git-panel">
      <header className="git-head">
        <div className="git-head-row">
          <Menu
            items={branchItems}
            label="切换或新建分支"
            triggerTitle={`${repo.branch ?? 'detached HEAD'} · ${repo.upstream ? '上游 ' + repo.upstream : '没有设置上游'}`}
            triggerClassName="git-head-menu"
            triggerContent={<><GitBranchIcon /><span className="git-branch">{repo.branch ?? 'detached HEAD'}</span><ChevronDownIcon className="git-branch-chevron" /></>}
            disabled={busy !== null}
          />
          {repo.ahead > 0 ? <span className="git-ahead" title="领先上游的提交">↑{repo.ahead}</span> : null}
          {repo.behind > 0 ? <span className="git-behind" title="落后上游的提交">↓{repo.behind}</span> : null}
          <Tooltip placement="bottom" label="Git 管理">
            <Button variant="ghost" className="git-manage" aria-label="Git 管理" disabled={!!busy}
              onClick={() => setManager({ page: '验收' })}>
              <GitManageIcon />
            </Button>
          </Tooltip>
          <div className="git-sync-row" role="group" aria-label="Git 同步">
            {syncActions.map(({ id, label, command, path, fixedPath, reason, detail }) => (
              <Tooltip key={id} placement="bottom" variant="detail" label={
                <>{label} · <code>{command}</code>{(reason || detail) && <div>{reason || detail}</div>}</>
              }>
                <Button variant="ghost" className={`git-${id}`} aria-label={label}
                  aria-description={[command, reason || detail].filter(Boolean).join('，')}
                  disabled={busy !== null || !!reason} onClick={() => syncGit(id)}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    {fixedPath && <path d={fixedPath} />}
                    <path className="git-sync-symbol" d={path} />
                  </svg>
                </Button>
              </Tooltip>
            ))}
          </div>
        </div>
        {!repo.operation && repo.upstream && repo.ahead > 0 && repo.behind > 0 && prefs.pullStrategy === 'ff-only' && (
          <div className="alert warn git-op-alert git-tools-row">
            分支已分叉，无法快进
            <Button disabled={blocked} onClick={() => void pullOnce('merge')}>合并拉取</Button>
            <Button disabled={blocked} onClick={() => void pullOnce('rebase')}>变基拉取</Button>
          </div>
        )}
        {repo.operation || status.counts.conflicted > 0 ? (
          <div className="alert warn git-op-alert git-tools-row" role="status">
            <span>{status.counts.conflicted > 0
              ? `${operationName ? operationName + '暂停，' : ''}${status.counts.conflicted} 个文件有冲突。点击文件逐个解决。`
              : `${operationName}进行中`}</span>
            {repo.operation && repo.operation !== 'bisect' &&
              <Button variant="ghost" onClick={() => setManager({ page: '提交操作' })}>
                {status.counts.conflicted ? '查看操作' : '继续或中止'}
              </Button>}
          </div>
        ) : null}
      </header>

      {error ? <div className="alert error file-error">{error}</div> : null}

      <nav className="git-pages" aria-label="Git 视图">
        {(['工作区', '历史', '分支'] as const).map((name) => (
          <Button key={name} variant="ghost" aria-pressed={page === name}
            onClick={() => {
              // 切回工作区就重读一次：外部暂存/取消暂存不产生文件事件，页面重挂载也只发生在切换侧栏时。
              if (name === '工作区' && page !== '工作区') refreshWorkspace()
              setPage(name); setSelection(null); scrollRef.current?.scrollTo(0, 0)
            }}>
            {name}{name === '工作区' ? ' ' + totalChanges : ''}
          </Button>
        ))}
      </nav>
      <div className="git-scroll" ref={scrollRef}>
        {page === '工作区' && (
          <section className="git-section">
            {scope && (
              <div className="git-filter">
                <strong>{scope.label} · {visible.length} / {scope.paths.size} 个文件有差异</strong>
                <span>显示这些文件的当前 Git 差异，可能包含其他来源的修改。提交前请返回全部改动。</span>
                <Button variant="ghost" onClick={() => { updateStageAll(false); setFilter(null) }}>查看全部改动 · {status.files.length}</Button>
              </div>
            )}
            <header className="git-section-head">
              <h3>改动</h3>
              <Button variant="ghost" className="git-manage" disabled={!!busy} onClick={() => setManager({ page: '贮藏' })}>贮藏</Button>
              {!scope && <span className="muted git-change-counts">
                {status.counts.staged} 暂存 · {status.counts.unstaged} 更改 · {status.counts.untracked} 未跟踪
              </span>}
              <div className="git-section-actions">
                <div className="git-view-toggle" role="group" aria-label="改动显示方式">
                  <button
                    type="button"
                    aria-pressed={view === 'list'}
                    title="平铺列表"
                    onClick={() => setView('list')}
                  >
                    列表
                  </button>
                  <button
                    type="button"
                    aria-pressed={view === 'tree'}
                    title="按目录树显示"
                    onClick={() => setView('tree')}
                  >
                    树
                  </button>
                </div>
                {totalChanges > 0 && !stageAll && !scope ? (
                  <>
                    <button
                      type="button"
                      className="ghost"
                      disabled={blocked || status.counts.unstaged + status.counts.untracked === 0}
                      onClick={() => void run('stage-all', () => window.nioma.git.stageAll(projectId))}
                    >
                      全部暂存
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={busy !== null || status.counts.staged === 0}
                      onClick={() => void run('unstage-all', () => window.nioma.git.unstageAll(projectId))}
                    >
                      全部取消
                    </button>
                  </>
                ) : null}
              </div>
            </header>

            {totalChanges === 0 ? (
              <p className="muted git-empty">{scope ? '这些文件当前没有 Git 差异。' : '工作区干净，没有待提交的改动。'}</p>
            ) : (
              groups
                .filter((group) => group.files.length > 0)
                .map((group) => (
                  <div key={group.key} className="git-group">
                    <div className={`git-group-head is-${group.key}`}>
                      {group.title}
                      <span className="muted">{group.files.length}</span>
                    </div>
                    {view === 'tree'
                      ? renderTree(group.files, group.staged, group.key)
                      : group.files.map((file) => fileRow(file, group.staged))}
                  </div>
                ))
            )}

            {selection && (
              <GitReview path={selection.path} staged={selection.staged} diff={diff}
                split={split} onSplitChange={setSplit}
                apply={applyHunk} disabled={blocked || stageAll} close={() => setSelection(null)}
                previous={previous ? () => setSelection(previous) : undefined}
                next={next ? () => setSelection(next) : undefined} />
            )}
          </section>
        )}

        {page === '分支' && (
          <section className="git-branches" aria-label="分支与工作区">
            <header>
              <h3>本地分支</h3>
              {branches && <span>{localBranches.length}</span>}
              <Button variant="ghost" disabled={!!busy} onClick={openBranchDialog}>
                <svg width="14" height="14" viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M4 10h12M10 4v12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                </svg>
                新建分支
              </Button>
            </header>
            {branches && !localBranches.length && <p className="git-empty muted">暂无本地分支</p>}
            {[...localBranches].sort((a, b) => Number(b.current) - Number(a.current)).map((branch) => {
              const title = [branch.name, branch.upstream, branch.subject].filter(Boolean).join(' · ')
              const content = (
                <>
                  <GitBranchIcon />
                  <span className="git-branch-name">
                    <strong>{branch.name}</strong>
                    {branch.current && <span className="git-current-label">当前</span>}
                  </span>
                  {!!branch.at && <span className="git-branch-time">{formatRelativeTime(branch.at)}</span>}
                  {branch.subject && <span className="git-branch-summary">{branch.subject}</span>}
                </>
              )
              return branch.current ? (
                <div key={branch.name} className="git-branch-row" aria-current="true" title={title}>{content}</div>
              ) : (
                <Button key={branch.name} variant="ghost" className="git-branch-row"
                  aria-label={`切换到 ${branch.name}`} title={`切换到 ${title}`} disabled={!!busy}
                  onClick={() => checkout(branch.name)}>{content}</Button>
              )
            })}
            <div className="git-branch-actions">
              <Button variant="ghost" disabled={!!busy} onClick={() => setManager({ page: '分支管理' })}>
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="6" cy="5" r="2.5" /><circle cx="6" cy="19" r="2.5" /><circle cx="18" cy="18" r="2.5" />
                  <path d="M6 7.5v9M6 8c0 6 12 1 12 7.5" />
                </svg>
                管理分支与合并<ChevronRightIcon />
              </Button>
              <Button variant="ghost" disabled={cannotCreateWorktree} onClick={openWorktreeDialog}
                title="从当前提交创建分支和 Agent 会话">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M10 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v3M13 17h9m-4.5-4.5v9" />
                </svg>
                新建独立工作区<ChevronRightIcon />
              </Button>
              <Button variant="ghost" disabled={!!busy} onClick={() => setManager({ page: '验收' })}>
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <rect x="4" y="5" width="16" height="17" rx="2" /><rect x="8" y="2" width="8" height="5" rx="2" />
                  <path d="m8 14 3 3 5-6" />
                </svg>
                独立工作区验收<ChevronRightIcon />
              </Button>
            </div>
          </section>
        )}
        {page === '历史' && (
          <section className="git-section" ref={historyRef}>
            <header className="git-section-head">
              <h3>{detail ? '提交详情' : '历史'}</h3>
              <Button className="git-manage" variant="ghost" onClick={() => setManager({ page: '提交操作', hash: detail?.entry.hash })}>提交操作</Button>
              {detail ? (
                <button
                  type="button"
                  className="ghost"
                  onClick={() => {
                    setDetail(null)
                    setDetailFile(null)
                  }}
                >
                  返回历史
                </button>
              ) : (
                <>
                  <span className="muted">{log.length} 条</span>
                  <Checkbox checked={allBranches} disabled={busy !== null} onChange={(value) => {
                    historyScope.current = value
                    setAllBranches(value)
                    void load().catch((cause) => setError(formatIpcError(cause)))
                  }}>全部分支</Checkbox>
                </>
              )}
            </header>

            {detail ? (
              <div className="git-detail">
                <div className="git-detail-head">
                  <div className="git-detail-subject">{detail.entry.subject || '(无提交信息)'}</div>
                  <div className="git-detail-meta">
                    <code>{detail.entry.short}</code>
                    <span className="muted">
                      {detail.entry.author}
                      {detail.entry.at ? ` · ${formatRelativeTime(detail.entry.at)}` : ''}
                    </span>
                  </div>
                </div>

                <div className="git-detail-files">
                  <button
                    type="button"
                    className={`git-detail-file${detailFile === null ? ' active' : ''}`}
                    aria-pressed={detailFile === null}
                    onClick={() => setDetailFile(null)}
                  >
                    <span className="git-detail-file-name">全部文件</span>
                    <span className="git-detail-stats">
                      <span className="muted">{detail.files.length} 个</span>
                    </span>
                  </button>
                  {detail.files.map((file) => {
                    const fallback = detailStats.get(file.path)
                    const additions = file.additions || fallback?.additions || 0
                    const deletions = file.deletions || fallback?.deletions || 0
                    return (
                      <button
                        key={file.path}
                        type="button"
                        className={`git-detail-file${detailFile === file.path ? ' active' : ''}`}
                        aria-pressed={detailFile === file.path}
                        title={file.path}
                        onClick={() => setDetailFile(file.path)}
                      >
                        <span className={`git-state is-${file.state}`} aria-hidden="true">
                          {STATE_LETTER[file.state]}
                        </span>
                        <span className="git-detail-file-name">{file.path}</span>
                        <span className="git-detail-stats">
                          <span className="git-add">+{additions}</span>
                          <span className="git-del">−{deletions}</span>
                        </span>
                      </button>
                    )
                  })}
                </div>

                <DiffBlock patch={detailPatch} truncated={detail.truncated && detailFile === null} />
              </div>
            ) : log.length === 0 ? (
              <p className="muted git-empty">还没有提交。</p>
            ) : (
              <GitHistory log={log} open={(hash) => void openCommit(hash)} />
            )}
          </section>
        )}
        {output ? (
          <details className="git-output">
            <summary>最近一次操作的输出</summary>
            <pre>{output}</pre>
          </details>
        ) : null}
      </div>

      {page === '工作区' && !scope && (
        <section className="git-commit-box" onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && !cannotCommit && !manager) {
            event.preventDefault()
            void commit()
          }
        }}>
          <div className="git-commit-head">
            <span className="git-commit-label">提交信息</span>
            <Button variant="ghost" className="git-generate" disabled={splitDisabled}
              title="暂存两个以上文件后按文件分组提交，可在更多操作中选择本地拆分"
              onClick={() => void planSplit(true)}>
              {busy === 'plan-split' ? '分组中…' : 'AI 拆分'}
            </Button>
            <Button variant="ghost" className="git-generate" disabled={blocked || stageAll || !selectedCount}
              title={stageAll ? '取消提交全部并暂存要审查的文件' : '仅审查已暂存的补丁'}
              onClick={() => void reviewStaged()}>
              {busy === 'review' ? '审查中…' : 'AI 审查'}
            </Button>
            <Button variant="ghost" className="git-generate"
              disabled={blocked || selectedCount === 0}
              title={
                selectedCount === 0 ? '请先勾选文件' : stageAll ? '根据全部改动生成' : '仅根据已暂存改动生成'
              }
              onClick={() => void generate()}
            >
              {busy === 'generate' ? '生成中…' : '生成'}
            </Button>
          </div>
          <Textarea
            value={message}
            onChange={updateMessage}
            rows={3}
            disabled={busy === 'commit' || busy === 'generate'}
            placeholder={prefs.conventional ? 'feat(scope): 说明这次改动' : '说明这次改动'}
            aria-label="提交信息"
            size="sm"
          />
          <div className="git-commit-actions">
            <span
              className={`git-commit-hint${hintWarn ? ' is-warn' : ' muted'}`}
              title={hint || undefined}
            >
              {hint || (stageAll ? '含未跟踪文件' : totalChanges ? '勾选文件即暂存' : '')}
            </span>
            <Button variant="primary" className="git-commit-submit" disabled={cannotCommit}
              onClick={() => void commit()}>
              {busy === 'commit' ? '提交中…' : amend ? '修补上次提交' : `提交 ${selectedCount} 个文件`}
            </Button>
            <Menu label="更多提交操作" triggerContent="▾" align="end" disabled={busy !== null}
              items={[
                { id: 'split', label: '本地拆分暂存区', disabled: splitDisabled,
                  hint: '至少暂存两个文件，不调用模型', onSelect: () => void planSplit(false) },
                { id: 'push', label: '提交并推送', disabled: cannotCommit || !repo.hasRemote || amend,
                  hint: !repo.hasRemote ? '未配置远端' : amend ? '修补后请单独推送' : undefined,
                  onSelect: () => void commit(true) },
                { id: 'amend', label: amend ? '取消修补' : '修补上次提交', disabled: !amend && !log.length,
                  onSelect: () => updateAmend(!amend) },
              ]} />
          </div>
          <div className="git-commit-options">
            <Checkbox disabled={busy !== null} checked={stageAll} onChange={updateStageAll}>
              提交全部改动（含未跟踪）
            </Checkbox>
            {amend && <Button variant="ghost" disabled={busy !== null} onClick={() => updateAmend(false)}>取消修补</Button>}
          </div>
        </section>
      )}

      {manager && <GitManager key={projectId} project={projectId} target={manager} status={status}
        log={log} branches={branches?.local ?? []} prefs={prefs} close={() => setManager(null)}
        reload={async () => {
          setSelection(null)
          setDetail(null)
          await load()
        }} />}
      {splitPlan && <GitSplitDialog initial={splitPlan} busy={busy !== null}
        close={() => setSplitPlan(null)} submit={(plan) => void commitSplit(plan)} />}

      <Modal open={worktreeOpen} title="新建独立工作区" size="sm"
        description="从当前提交创建新分支，并作为独立项目打开 Agent 会话。未提交内容和对话不会复制。工作区共享 Git 历史，文件和暂存区独立。"
        onClose={() => { if (!busy) setWorktreeOpen(false) }}
        footer={<div className="ui-modal-actions">
          <Button variant="ghost" disabled={!!busy} onClick={() => setWorktreeOpen(false)}>取消</Button>
          <Button variant="primary" disabled={!newBranch.trim() || !!busy} onClick={() => void createWorktree()}>
            {busy === 'worktree' ? '创建中…' : '选择位置并创建'}
          </Button>
        </div>}>
        <Input value={newBranch} onChange={setNewBranch} disabled={!!busy}
          placeholder="例如 feature/dashboard" autoFocus aria-label="独立工作区分支名"
          onKeyDown={(event) => { if (event.key === 'Enter') void createWorktree() }} />
        {worktreeError && <p className="alert error">{worktreeError}</p>}
      </Modal>

      <Modal open={report !== null} onClose={() => setReport(null)} title="暂存区审查" size="lg"
        description={report?.model} footer={<Button onClick={() => setReport(null)}>返回工作区</Button>}>
        {report?.truncated && <p className="alert warn">补丁过长，模型只审查了开头部分。</p>}
        <div className="git-report">{report?.text}</div>
      </Modal>

      <Modal
        open={branchOpen}
        onClose={() => setBranchOpen(false)}
        title="新建分支"
        size="sm"
        footer={
          <>
            <button type="button" className="ghost" onClick={() => setBranchOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="primary"
              disabled={!newBranch.trim() || busy !== null}
              onClick={() => void createBranch()}
            >
              创建并切换
            </button>
          </>
        }
      >
        <Input
          value={newBranch}
          onChange={setNewBranch}
          placeholder="例如 feature/git-panel"
          autoFocus
          aria-label="新分支名"
          onKeyDown={(event) => {
            if (event.key === 'Enter') void createBranch()
          }}
        />
      </Modal>
    </div>
  )
}
