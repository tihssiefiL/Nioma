import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue } from 'jotai'
import type {
  GitBranches,
  GitCommitDetail,
  GitFileChange,
  GitFileDiff,
  GitFileState,
  GitLogEntry,
  GitPreferences,
  GitStatus,
} from '@nioma/protocol'
import { DEFAULT_GIT_PREFERENCES } from '@nioma/protocol'
import { buildChangeTree, type ChangeTreeNode } from '../lib/change-tree'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { gitChangeViewAtom } from '../atoms/ui-atoms'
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
import { Checkbox, Input, Menu, Modal, Textarea, confirm, notify } from '../ui'
import type { MenuItem } from '../ui'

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
  const projects = useAtomValue(projectsAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)
  const project = projects.find((item) => item.id === activeProjectId) ?? null
  const projectId = project?.id ?? null

  const [status, setStatus] = useState<GitStatus | null>(null)
  const [log, setLog] = useState<GitLogEntry[]>([])
  const [branches, setBranches] = useState<GitBranches | null>(null)
  const [prefs, setPrefs] = useState<GitPreferences>(DEFAULT_GIT_PREFERENCES)
  const [message, setMessage] = useState('')
  const [stageAll, setStageAll] = useState(false)
  const [amend, setAmend] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [output, setOutput] = useState('')
  const [hint, setHint] = useState('')
  /** 提示是否是「模型失败、已回落模板」这类需要留意的信息。 */
  const [hintWarn, setHintWarn] = useState(false)
  const [diff, setDiff] = useState<GitFileDiff | null>(null)
  const [detail, setDetail] = useState<GitCommitDetail | null>(null)
  /** 提交详情里当前聚焦的文件；null 表示显示整次提交。 */
  const [detailFile, setDetailFile] = useState<string | null>(null)
  const [branchOpen, setBranchOpen] = useState(false)
  const [newBranch, setNewBranch] = useState('')
  const [view, setView] = useAtom(gitChangeViewAtom)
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
  projectIdRef.current = projectId
  /** 这个项目是否已经有草稿：有草稿时不被偏好里的默认值覆盖。 */
  const hasDraftRef = useRef(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const historyRef = useRef<HTMLElement | null>(null)

  const load = useCallback(async (): Promise<void> => {
    if (!projectId) return
    const next = await window.nioma.git.status(projectId)
    // 切换到别的项目后，旧请求返回的内容不能再写回界面。
    if (projectIdRef.current !== projectId) return
    setStatus(next)
    if (!next.repo.isRepo) {
      setLog([])
      setBranches(null)
      return
    }
    const [entries, refs] = await Promise.all([
      window.nioma.git.log(projectId, 30).catch(() => [] as GitLogEntry[]),
      window.nioma.git.branches(projectId).catch(() => null),
    ])
    if (projectIdRef.current !== projectId) return
    setLog(entries)
    setBranches(refs)
  }, [projectId])

  useEffect(() => {
    setStatus(null)
    setLog([])
    setBranches(null)
    setDiff(null)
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
    persistDraft({ message: next })
  }

  function updateStageAll(next: boolean): void {
    setStageAll(next)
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
      if (notice.projectId !== projectId) return
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        void load().catch(() => {})
      }, 400)
    })
    return () => {
      off()
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [projectId, load])

  async function run(label: string, action: () => Promise<{ ok: boolean; output: string; message: string } | void>): Promise<void> {
    if (!projectId || busy) return
    setBusy(label)
    setError('')
    setHint('')
    try {
      const result = await action()
      if (result) {
        setOutput(result.output)
        if (result.ok) notify.success({ title: result.message })
      }
      await load()
      if (result?.ok && INVALIDATES_DIFF.has(label)) {
        setDiff(null)
        setDetail(null)
      }
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(null)
    }
  }

  async function openDiff(file: GitFileChange, staged: boolean): Promise<void> {
    if (!projectId) return
    setDetail(null)
    setBusy(`diff:${file.path}`)
    setError('')
    try {
      setDiff(await window.nioma.git.diff(projectId, file.path, staged))
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(null)
    }
  }

  async function openCommit(hash: string): Promise<void> {
    if (!projectId) return
    setDiff(null)
    setDetailFile(null)
    setBusy(`detail:${hash}`)
    setError('')
    try {
      setDetail(await window.nioma.git.commitDetail(projectId, hash))
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(null)
    }
  }

  async function generate(): Promise<void> {
    if (!projectId || busy) return
    const target = projectId
    setBusy('generate')
    setError('')
    setHint('')
    setHintWarn(false)
    try {
      const suggestion = await window.nioma.git.generateMessage(target, { scope: 'auto' })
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
      setError(formatIpcError(cause))
    } finally {
      setBusy(null)
    }
  }

  async function commit(): Promise<void> {
    if (!projectId || !message.trim() || busy) return
    await run('commit', async () => {
      const result = await window.nioma.git.commit(projectId, {
        message,
        stageAll,
        amend,
        signOff: prefs.signOff,
      })
      setMessage('')
      setAmend(false)
      draftRef.current = { message: '', stageAll: draftRef.current.stageAll, amend: false }
      if (projectId) writeGitCommitDraft(projectId, draftRef.current)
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
    setDiff(null)
  }

  async function forcePush(): Promise<void> {
    if (!projectId || busy) return
    const ok = await confirm({
      title: `强制推送 ${repo.branch ?? ''}？`,
      content: '会覆盖远端分支上不在本地的提交。使用 --force-with-lease，远端被别人更新过时会失败。',
      okText: '强制推送',
      tone: 'danger',
    })
    if (!ok) return
    await run('force-push', () => window.nioma.git.push(projectId, { force: true }))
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

  if (!project) {
    return <p className="muted file-hint">选择一个项目后，可以在这里查看改动、提交、拉取和推送。</p>
  }

  if (!status) {
    return <p className="muted file-hint">{error || '正在读取仓库状态…'}</p>
  }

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
              const next = await window.nioma.git.init(project!.id)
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
  const groups = groupChanges(status.files)
  const totalChanges = status.files.length

  const branchItems: MenuItem[] = [
    ...(branches?.local ?? []).map((item) => ({
      id: `checkout:${item.name}`,
      label: `${item.current ? '✓ ' : ''}${item.name}`,
      hint: item.subject ?? undefined,
      disabled: item.current || busy !== null,
      onSelect: () =>
        void run('checkout', () => window.nioma.git.checkout(project!.id, { branch: item.name })),
    })),
    {
      id: 'create',
      label: '新建分支…',
      onSelect: () => {
        setNewBranch('')
        setBranchOpen(true)
      },
    },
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
        className={`git-file${diff?.path === file.path && diff.staged === staged ? ' active' : ''}`}
        style={depth > 0 ? { paddingLeft: depth * 12 } : undefined}
      >
        <button
          type="button"
          className="git-file-main"
          title={`${STATE_LABEL[file.state]}${file.origPath ? `（原 ${file.origPath}）` : ''} · ${file.path}`}
          onClick={() => void openDiff(file, staged)}
        >
          <span className={`git-state is-${file.state}`} aria-hidden="true">
            {STATE_LETTER[file.state]}
          </span>
          <span className="git-file-path">{label}</span>
          {file.origPath ? <span className="git-file-orig">← {file.origPath}</span> : null}
        </button>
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

  function fileMenu(file: GitFileChange, staged: boolean): MenuItem[] {
    return [
      {
        id: 'diff',
        label: '查看改动',
        onSelect: () => void openDiff(file, staged),
      },
      {
        id: staged ? 'unstage' : 'stage',
        label: staged ? '取消暂存' : '暂存',
        disabled: file.state === 'conflicted',
        onSelect: () =>
          void run(staged ? 'unstage' : 'stage', () =>
            staged
              ? window.nioma.git.unstage(project!.id, [file.path])
              : window.nioma.git.stage(project!.id, [file.path]),
          ),
      },
      {
        id: 'discard',
        label: file.state === 'untracked' ? '删除文件' : '丢弃改动',
        danger: true,
        disabled: staged,
        onSelect: () => void discard(file),
      },
    ]
  }

  return (
    <div className="git-panel">
      <header className="git-head">
        <div className="git-head-row">
          <span className="git-branch" title={repo.upstream ? `上游 ${repo.upstream}` : '没有设置上游'}>
            <span aria-hidden="true">⑂</span> {repo.branch ?? 'detached HEAD'}
          </span>
          {repo.ahead > 0 ? <span className="git-ahead" title="领先上游的提交">↑{repo.ahead}</span> : null}
          {repo.behind > 0 ? <span className="git-behind" title="落后上游的提交">↓{repo.behind}</span> : null}
          <Menu
            items={branchItems}
            label="切换或新建分支"
            align="end"
            triggerClassName="git-head-menu"
            disabled={busy !== null}
          />
        </div>
        <div className="git-sync-row">
          <button
            type="button"
            className="ghost"
            disabled={busy !== null}
            onClick={() => void run('fetch', () => window.nioma.git.fetch(project.id))}
          >
            获取
          </button>
          <button
            type="button"
            className="ghost"
            disabled={busy !== null || !repo.upstream}
            title={repo.upstream ? '按偏好策略拉取' : '当前分支没有上游，先推送一次'}
            onClick={() => void run('pull', () => window.nioma.git.pull(project.id))}
          >
            拉取{repo.behind > 0 ? ` ${repo.behind}` : ''}
          </button>
          <button
            type="button"
            className="ghost"
            disabled={busy !== null || !repo.hasRemote}
            title={repo.hasRemote ? '推送到上游' : '仓库没有配置远端'}
            onClick={() => void run('push', () => window.nioma.git.push(project.id))}
          >
            推送{repo.ahead > 0 ? ` ${repo.ahead}` : ''}
          </button>
          <Menu
            items={[
              {
                id: 'force-push',
                label: '强制推送（--force-with-lease）',
                disabled: !prefs.allowForcePush || busy !== null,
                hint: prefs.allowForcePush ? '覆盖远端分支，稍后仍需二次确认' : '先在设置 → Git 里允许',
                danger: true,
                onSelect: () => void forcePush(),
              },
            ]}
            label="更多同步操作"
            align="end"
          />
          <button
            type="button"
            className="ghost git-refresh"
            disabled={busy !== null}
            onClick={() => void run('refresh', async () => { await load() })}
          >
            刷新
          </button>
        </div>
        {repo.operation ? (
          <div className="alert warn git-op-alert">
            仓库正在进行 {repo.operation}，处理完再提交或切换分支。
          </div>
        ) : null}
      </header>

      {error ? <div className="alert error file-error">{error}</div> : null}

      <div className="git-scroll" ref={scrollRef}>
        <section className="git-commit-box">
          <div className="git-commit-head">
            <span className="git-commit-label">提交信息</span>
            <button
              type="button"
              className="ghost git-generate"
              disabled={busy !== null || totalChanges === 0}
              title={
                totalChanges === 0
                  ? '没有可生成的改动'
                  : '根据暂存区（其次工作区）的改动生成提交信息，可继续修改'
              }
              onClick={() => void generate()}
            >
              {busy === 'generate' ? '生成中…' : '生成'}
            </button>
          </div>
          <Textarea
            value={message}
            onChange={updateMessage}
            rows={4}
            placeholder={prefs.conventional ? 'feat(scope): 说明这次改动' : '说明这次改动'}
            aria-label="提交信息"
            size="sm"
          />
          <div className="git-commit-actions">
            <span
              className={`git-commit-hint${hintWarn ? ' is-warn' : ' muted'}`}
              title={hint || undefined}
            >
              {hint || (totalChanges === 0 ? '' : '点「生成」由模型起草，生成后仍可修改')}
            </span>
            <button
              type="button"
              className="primary git-commit-submit"
              disabled={
                busy !== null || !message.trim() || (status.counts.staged === 0 && !stageAll && !amend)
              }
              title={
                status.counts.staged === 0 && !stageAll && !amend
                  ? '先暂存文件，或勾选「提交全部改动」'
                  : '提交'
              }
              onClick={() => void commit()}
            >
              {busy === 'commit' ? '提交中…' : '提交'}
            </button>
          </div>
          <div className="git-commit-options">
            <Checkbox checked={stageAll} onChange={updateStageAll}>
              提交全部改动（含未跟踪）
            </Checkbox>
            <Checkbox checked={amend} onChange={updateAmend}>
              修补上次提交
            </Checkbox>
          </div>
        </section>

        <section className="git-section">
          <header className="git-section-head">
            <h3>改动</h3>
            <span className="muted git-change-counts">
              {status.counts.staged} 暂存 · {status.counts.unstaged} 更改 · {status.counts.untracked} 未跟踪
            </span>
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
              {totalChanges > 0 ? (
                <>
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy !== null || status.counts.unstaged + status.counts.untracked === 0}
                    onClick={() => void run('stage-all', () => window.nioma.git.stageAll(project.id))}
                  >
                    全部暂存
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy !== null || status.counts.staged === 0}
                    onClick={() => void run('unstage-all', () => window.nioma.git.unstageAll(project.id))}
                  >
                    全部取消
                  </button>
                </>
              ) : null}
            </div>
          </header>

          {totalChanges === 0 ? (
            <p className="muted git-empty">工作区干净，没有待提交的改动。</p>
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

          {diff && status.files.some((file) => file.path === diff.path && (diff.staged ? file.staged : file.unstaged)) ? (
            <div className="git-diff">
              <header className="git-diff-head">
                <span className="git-diff-title">
                  {diff.staged ? '已暂存' : '工作区'} · {diff.path}
                </span>
                <span className="muted">
                  +{diff.additions} −{diff.deletions}
                </span>
                <button type="button" className="ghost" onClick={() => setDiff(null)}>
                  关闭
                </button>
              </header>
              {diff.binary ? <p className="muted git-diff-empty">二进制文件，无法按行显示。</p> : null}
              <DiffBlock patch={diff.patch} truncated={diff.truncated} />
            </div>
          ) : null}
        </section>

        <section className="git-section" ref={historyRef}>
          <header className="git-section-head">
            <h3>{detail ? '提交详情' : '历史'}</h3>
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
              <span className="muted">{log.length} 条</span>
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
            <div className="git-log">
              {log.map((entry) => (
                <button
                  key={entry.hash}
                  type="button"
                  className="git-log-entry"
                  onClick={() => void openCommit(entry.hash)}
                  title={`${entry.author} · ${new Date(entry.at).toLocaleString()}`}
                >
                  <span className="git-log-subject">{entry.subject || '(无提交信息)'}</span>
                  <span className="git-log-meta">
                    <code>{entry.short}</code>
                    <span className="muted">
                      {entry.author}
                      {entry.at ? ` · ${formatRelativeTime(entry.at)}` : ''}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>

        {output ? (
          <details className="git-output">
            <summary>最近一次操作的输出</summary>
            <pre>{output}</pre>
          </details>
        ) : null}
      </div>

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
