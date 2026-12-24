import { useEffect, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  findProjectHandoff,
  hasIdentifiedHandoffs,
  type ProjectHandoff,
  type ProjectInfo,
} from '@nioma/protocol'
import { Button, Modal, Select, Textarea, notify } from '../ui'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { activeProjectIdAtom, refreshProjectsAtom } from '../atoms/project-atoms'
import { draftsAtom } from '../atoms/ui-atoms'
import { getSessionChat, type ChatMessage } from '../atoms/chat-atoms'
import { persistDraft } from '../lib/composer-drafts'
import { formatIpcError } from '../lib/ipc-error'
import { redactHomePath } from '../lib/redact-path'

/**
 * 从 Chat 转交单个项目（B1.2）。
 *
 * 转交由用户主动发起，一次只处理一个目标项目：不自动派发、不自动执行修复。
 * 确认后只把选中项目的任务摘要、证据与建议预填到目标 Agent 会话的草稿里，
 * 用户检查后自己发送；来源会话保留，不复制授权与审批。
 *
 * 摘要优先从通用会话产出的结构化报告（`workspaces/general/<id>/reports/*.md`）
 * 里只提取与本项目相关的条目；找不到报告时回退到最近一轮对话，并在界面上说明
 * 「可能包含其他项目内容」。弹层里的内容可编辑。
 */

const MAX_SUMMARY_CHARS = 4000

/** 取最近一轮对话拼成回退摘要（未找到结构化报告时使用）。 */
export function buildHandoffSummary(
  sourceTitle: string,
  messages: readonly ChatMessage[],
): string {
  const lastUser = [...messages].reverse().find((item) => item.role === 'user' && item.text.trim())
  const lastAssistant = [...messages]
    .reverse()
    .find((item) => item.role === 'assistant' && item.text.trim() && item.status !== 'streaming')
  const parts = [`来自通用会话「${sourceTitle || '未命名'}」的转交摘要（检查后由你发送）：`]
  if (lastUser) parts.push(`任务：${lastUser.text.trim().slice(0, 1000)}`)
  if (lastAssistant) {
    parts.push(`证据与建议：\n${lastAssistant.text.trim().slice(0, MAX_SUMMARY_CHARS)}`)
  }
  parts.push('请在这个项目里核对以上内容，再决定如何修改。')
  return parts.join('\n\n')
}

/**
 * 判断一段标题 / 单元格文字是否指向「这一个项目」。
 *
 * 必须是完整项目名（或紧跟常见分隔符），不能用 `includes`：
 * 项目名 `Nioma` 不能匹配到 `Nioma-Remote`。分隔符不含 `-` `_` `+` `.` 这类
 * 项目名常用字符，避免前缀撞名。
 */
const PROJECT_NAME_BOUNDARY = /[\s:：()（）、,，]/

function normalizeLabel(text: string): string {
  return text.replace(/[*`]/g, '').trim()
}

export function matchesProjectName(text: string, projectName: string): boolean {
  const name = projectName.trim()
  if (!name) return false
  const cleaned = normalizeLabel(text)
  if (cleaned === name) return true
  if (!cleaned.startsWith(name)) return false
  const next = cleaned[name.length] ?? ''
  return next !== '' && PROJECT_NAME_BOUNDARY.test(next)
}

/** 一个项目在报告里可能出现的标识：唯一 ID、真实路径（目录名兜底）、项目名。 */
export interface HandoffProjectRef {
  id?: string
  name?: string
  root?: string
}

function containsToken(text: string, token: string): boolean {
  if (!token) return false
  let from = 0
  for (;;) {
    const at = text.indexOf(token, from)
    if (at < 0) return false
    const before = at === 0 ? '' : (text[at - 1] ?? '')
    const after = text[at + token.length] ?? ''
    const idChar = (ch: string): boolean => /[A-Za-z0-9_-]/.test(ch)
    if ((before === '' || !idChar(before)) && (after === '' || !idChar(after))) return true
    from = at + 1
  }
}

function containsPath(text: string, path: string): boolean {
  const needle = path.replace(/\\/g, '/').replace(/\/+$/g, '')
  if (!needle) return false
  const hay = text.replace(/\\/g, '/')
  let from = 0
  for (;;) {
    const at = hay.indexOf(needle, from)
    if (at < 0) return false
    const before = at === 0 ? '' : (hay[at - 1] ?? '')
    const after = hay[at + needle.length] ?? ''
    const boundary = (ch: string): boolean => ch === '' || PROJECT_NAME_BOUNDARY.test(ch)
    if (boundary(before) && boundary(after)) return true
    from = at + 1
  }
}

function rootBasename(root: string | undefined): string {
  if (!root) return ''
  return root.split(/[\\/]+/).filter(Boolean).pop() ?? ''
}

/**
 * 判断一段文字是否指向指定的项目。
 *
 * 匹配优先级（对应审查建议「优先使用项目真实路径或项目 ID」）：
 * 1. 项目 ID（唯一，边界是按 ID 字符集判断，不做子串）；
 * 2. 真实路径（按路径边界，`/a/demo` 不匹配 `/a/demo-2`）；
 * 3. 项目名 / 目录名（完整名字 + 分隔符边界，`Nioma` 不匹配 `Nioma-Remote`）。
 */
export function matchesProject(text: string, project: HandoffProjectRef): boolean {
  const cleaned = normalizeLabel(text)
  if (!cleaned) return false
  if (project.id && containsToken(cleaned, project.id)) return true
  if (project.root && containsPath(cleaned, project.root)) return true
  const names = [project.name ?? '', rootBasename(project.root)].map((n) => n.trim()).filter(Boolean)
  return names.some((name) => matchesProjectName(cleaned, name))
}

/**
 * 从 Markdown 报告里只提取与某个项目相关的条目（结构化排查报告用）。
 *
 * - 「结论摘要」表里项目名单元格精确等于该项目的行；
 * - 「逐仓库证据」里标题指向该项目的 section（`### <项目名>：命中` 等）。
 * 找不到任何相关条目返回 null（交给调用方回退到对话摘要）。
 */
export function extractProjectSummary(
  markdown: string,
  project: string | HandoffProjectRef,
): string | null {
  const ref: HandoffProjectRef = typeof project === 'string' ? { name: project } : project
  if (!ref.id && !ref.root && !(ref.name ?? '').trim()) return null
  const lines = markdown.split(/\r?\n/)

  // 1) 结论摘要表里提到该项目的那一行（跳过表头分隔线）。
  const rows: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) continue
    const cells = trimmed.split('|').map((cell) => cell.trim())
    const first = cells[1] ?? ''
    if (!first || /^[-: ]+$/.test(first)) continue
    if (matchesProject(first, ref)) rows.push(trimmed)
  }

  // 2) 逐仓库证据：标题包含项目名的 section（到下一个同级/更高级标题为止）。
  const sections: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const heading = /^(#{2,4})\s+(.*)$/.exec(lines[i] ?? '')
    if (!heading) continue
    const marks = heading[1] ?? ''
    const title = heading[2] ?? ''
    if (!marks || !matchesProject(title, ref)) continue
    const level = marks.length
    const body: string[] = [lines[i] ?? '']
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = /^(#{1,4})\s+/.exec(lines[j] ?? '')
      if (next && (next[1] ?? '').length <= level) break
      body.push(lines[j] ?? '')
    }
    sections.push(body.join('\n').trim())
  }

  const parts: string[] = []
  if (rows.length > 0) parts.push(`结论摘要：\n${rows.join('\n')}`)
  parts.push(...sections)
  return parts.length > 0 ? parts.join('\n\n') : null
}

export interface HandoffSummary {
  kind: 'structured' | 'legacy-report' | 'conversation'
  text: string
  /** structured: 记录的技能/来源标识；legacy-report: 报告相对路径。 */
  source?: string
  /** 需要用户确认（旧报告没有项目 ID，只按名称匹配）。 */
  requiresConfirm?: boolean
  /** 额外说明（例如有结构化记录但未命中目标项目）。 */
  note?: string
}

function formatStructuredHandoff(header: string, handoff: ProjectHandoff): string {
  const parts: string[] = [header]
  parts.push(
    handoff.projectId
      ? `来源：结构化转交记录（项目 ID ${handoff.projectId}，项目 ${handoff.projectName}）`
      : `来源：结构化转交记录（未登记目录 ${handoff.projectRoot}）`,
  )
  parts.push(`标题：${handoff.title}`)
  parts.push(`摘要：\n${handoff.summary}`)
  if (handoff.evidence.length > 0) {
    parts.push(`证据：\n${handoff.evidence.map((item) => `- ${item}`).join('\n')}`)
  }
  if (handoff.suggestions.length > 0) {
    parts.push(`建议：\n${handoff.suggestions.map((item) => `- ${item}`).join('\n')}`)
  }
  return parts.join('\n\n')
}

/**
 * 收集转交摘要：优先结构化报告（只取本项目相关条目），否则回退到最近一轮对话。
 *
 * 报告列表 / 读取失败都静默回退——转交弹层仍能给出对话摘要，由用户检查编辑。
 */
export async function loadHandoffSummary(input: {
  sourceId: string
  sourceTitle: string
  projectId?: string
  projectName: string
  projectRoot?: string
}): Promise<HandoffSummary> {
  const header = `来自通用会话「${input.sourceTitle || '未命名'}」的转交摘要（检查后由你发送）：`
  const platform = typeof window.nioma?.platform === 'string' ? window.nioma.platform : undefined

  // 1) 结构化转交记录（优先）：项目身份由主进程管理，按项目 ID 精确匹配再到真实路径。
  const handoffsBridge = (window.nioma as { handoffs?: { list?: (id: string) => Promise<ProjectHandoff[]> } } | undefined)?.handoffs
  let handoffs: ProjectHandoff[] = []
  if (handoffsBridge && typeof handoffsBridge.list === 'function') {
    try {
      const list = await handoffsBridge.list(input.sourceId)
      if (Array.isArray(list)) handoffs = list
    } catch {
      handoffs = []
    }
  }
  if (handoffs.length > 0) {
    const matched = findProjectHandoff(
      handoffs,
      { projectId: input.projectId ?? null, projectRoot: input.projectRoot ?? null },
      platform,
    )
    if (matched) {
      return {
        kind: 'structured',
        ...(matched.source ? { source: matched.source } : {}),
        text: formatStructuredHandoff(header, matched),
      }
    }
    // 会话里已有带项目 ID 的结构化记录却没匹配到目标项目：不能降级到按名称解析旧报告。
    if (hasIdentifiedHandoffs(handoffs)) {
      const source = getSessionChat(input.sourceId)
      return {
        kind: 'conversation',
        note: '本会话的结构化转交记录里没有这个项目；未按项目名猜测其他项目的内容。以下为最近一轮对话，请检查后再发送。',
        text: buildHandoffSummary(input.sourceTitle, source?.messages ?? []),
      }
    }
  }

  // 2) 旧版 Markdown 报告（没有结构化记录时的兼容路径）：按名称匹配，需用户确认。
  const ref: HandoffProjectRef = {
    ...(input.projectId ? { id: input.projectId } : {}),
    name: input.projectName,
    ...(input.projectRoot ? { root: input.projectRoot } : {}),
  }

  const sessionBridge = window.nioma?.session as
    | {
        listWorkspaceFiles?: (sessionId: string) => Promise<Array<{ path: string; size: number; modifiedAt: number }>>
        readWorkspaceFile?: (sessionId: string, path: string) => Promise<{ path: string; text: string } | null>
      }
    | undefined
  const listWorkspaceFiles = sessionBridge?.listWorkspaceFiles
  const readWorkspaceFile = sessionBridge?.readWorkspaceFile

  const hasIdentity = Boolean(ref.id || ref.root || (ref.name ?? '').trim())
  if (typeof listWorkspaceFiles === 'function' && typeof readWorkspaceFile === 'function' && hasIdentity) {
    try {
      const files = await listWorkspaceFiles(input.sourceId)
      const reports = files
        .filter((file) => /\.(md|markdown)$/i.test(file.path))
        .sort((a, b) => b.modifiedAt - a.modifiedAt)
        .slice(0, 3)
      for (const report of reports) {
        const content = await readWorkspaceFile(input.sourceId, report.path).catch(() => null)
        if (!content) continue
        const extracted = extractProjectSummary(content.text, ref)
        if (extracted) {
          return {
            kind: 'legacy-report',
            requiresConfirm: true,
            source: report.path,
            text: `${header}\n\n来源报告：${report.path}（旧报告没有项目 ID，按项目名称匹配「${input.projectName || input.projectId || input.projectRoot || ''}」；请确认内容属于该项目）\n\n${extracted}`,
          }
        }
      }
    } catch {
      // 读报告失败：回退到对话摘要。
    }
  }

  const source = getSessionChat(input.sourceId)
  return {
    kind: 'conversation',
    text: buildHandoffSummary(input.sourceTitle, source?.messages ?? []),
  }
}

interface GitInspection {
  known: boolean
  isRepo: boolean
  branch?: string
  head?: string
  staged: number
  unstaged: number
  untracked: number
}

const UNKNOWN_GIT: GitInspection = { known: false, isRepo: false, staged: 0, unstaged: 0, untracked: 0 }

export function HandoffDialog({ open, onClose }: { open: boolean; onClose: () => void }): React.JSX.Element {
  const sourceId = useAtomValue(activeSessionIdAtom)
  const sessions = useAtomValue(sessionsAtom)
  const setSessions = useSetAtom(sessionsAtom)
  const setActiveSession = useSetAtom(activeSessionIdAtom)
  const setActiveProject = useSetAtom(activeProjectIdAtom)
  const setMode = useSetAtom(modeAtom)
  const setDrafts = useSetAtom(draftsAtom)
  const refreshProjects = useSetAtom(refreshProjectsAtom)

  const [projects, setProjects] = useState<ProjectInfo[] | null>(null)
  const [projectId, setProjectId] = useState('')
  const [git, setGit] = useState<GitInspection | null>(null)
  const [gitLoading, setGitLoading] = useState(false)
  const [busy, setBusy] = useState<'project' | 'worktree' | null>(null)
  const [error, setError] = useState('')
  /** 转交内容：由报告/对话生成初值，用户可编辑后再确认。 */
  const [summary, setSummary] = useState('')
  const [summaryKind, setSummaryKind] = useState<HandoffSummary['kind'] | null>(null)
  const [summarySource, setSummarySource] = useState<string | undefined>(undefined)
  const [summaryNote, setSummaryNote] = useState<string | undefined>(undefined)
  const [summaryLoading, setSummaryLoading] = useState(false)
  /** 摘要对应哪个目标项目：切换项目的瞬间（effect 尚未跑完）也能禁用转交按钮。 */
  const [summaryFor, setSummaryFor] = useState('')

  const sourceTitle = sessions.find((item) => item.id === sourceId)?.title ?? ''

  useEffect(() => {
    if (!open) return
    setError('')
    setBusy(null)
    let cancelled = false
    void window.nioma.projects
      .list()
      .then((list) => {
        if (cancelled) return
        setProjects(list)
        setProjectId((current) =>
          current && list.some((item) => item.id === current) ? current : (list[0]?.id ?? ''),
        )
      })
      .catch(() => {
        if (!cancelled) setProjects([])
      })
    return () => {
      cancelled = true
    }
  }, [open])

  useEffect(() => {
    if (!open || !projectId) {
      setGit(null)
      return
    }
    let cancelled = false
    setGitLoading(true)
    setGit(null)
    void (async () => {
      try {
        const status = await window.nioma.git.status(projectId)
        let head: string | undefined
        if (status.repo.isRepo) {
          try {
            const log = await window.nioma.git.log(projectId, 1)
            const latest = log[0]
            head = latest ? `${latest.short} ${latest.subject}` : undefined
          } catch {
            head = undefined
          }
        }
        if (cancelled) return
        setGit({
          known: true,
          isRepo: status.repo.isRepo,
          ...(status.repo.branch ? { branch: status.repo.branch } : {}),
          ...(head ? { head } : {}),
          staged: status.counts.staged,
          unstaged: status.counts.unstaged,
          untracked: status.counts.untracked,
        })
      } catch {
        // 检测失败：显示未知，不假装干净。
        if (!cancelled) setGit(UNKNOWN_GIT)
      } finally {
        if (!cancelled) setGitLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, projectId])

  const selected = projects?.find((item) => item.id === projectId) ?? null
  const selectedName = selected?.name ?? ''
  const selectedRoot = selected?.root

  // 目标项目变化时重新生成转交内容（报告优先，只提取本项目相关条目）。
  useEffect(() => {
    if (!open || !sourceId || !projectId) {
      setSummary('')
      setSummaryKind(null)
      setSummarySource(undefined)
      setSummaryLoading(false)
      setSummaryFor('')
      return
    }
    let cancelled = false
    setSummaryLoading(true)
    setSummaryFor('')
    // 切换目标项目时立刻清空旧摘要：避免旧项目的内容在加载期间残留并可被提交。
    setSummary('')
    setSummaryKind(null)
    setSummarySource(undefined)
    setSummaryNote(undefined)
    void loadHandoffSummary({
      sourceId,
      sourceTitle,
      projectId,
      projectName: selectedName,
      ...(selectedRoot ? { projectRoot: selectedRoot } : {}),
    })
      .then((result) => {
        if (cancelled) return
        setSummary(result.text)
        setSummaryKind(result.kind)
        setSummarySource(result.source)
        setSummaryNote(result.note)
        setSummaryFor(projectId)
      })
      .finally(() => {
        if (!cancelled) setSummaryLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, sourceId, projectId, selectedName, selectedRoot, sourceTitle])

  const runningTasks = sessions.filter(
    (session) => session.projectId === projectId && session.status === 'running',
  ).length
  const dirty =
    git?.known === true &&
    git.isRepo &&
    git.staged + git.unstaged + git.untracked > 0
  const recommendWorktree = dirty || runningTasks > 0
  const worktreeAvailable = git?.known === true && git.isRepo

  async function prefillAndOpen(targetProjectId: string): Promise<boolean> {
    // 只使用弹层里当前的内容（用户可能编辑过或主动清空）：不再自动回填对话摘要，
    // 否则「清空后提交」会被悄悄换回整段最近对话。
    const text = summary
    try {
      const session = await window.nioma.session.create({
        mode: 'agent',
        scope: 'project',
        projectId: targetProjectId,
      })
      setDrafts((previous) => ({ ...previous, [session.id]: text }))
      persistDraft(session.id, text)
      setSessions(await window.nioma.session.list())
      setActiveProject(targetProjectId)
      setActiveSession(session.id)
      setMode('agent')
      notify.success({
        title: '已预填到项目会话草稿',
        description: '检查后由你发送，不会自动开始；来源会话保留。',
      })
      return true
    } catch (cause) {
      setError(formatIpcError(cause, '创建项目会话失败'))
      return false
    }
  }

  async function handoffToProject(): Promise<void> {
    if (!projectId || busy) return
    setBusy('project')
    setError('')
    const ok = await prefillAndOpen(projectId)
    setBusy(null)
    if (ok) onClose()
  }

  async function handoffToWorktree(): Promise<void> {
    if (!projectId || busy || !worktreeAvailable) return
    setBusy('worktree')
    setError('')
    try {
      // 复用现有 Git Worktree 流程：用户在原生选择器里确认存放位置与分支。
      const branch = `nioma/handoff-${Date.now().toString(36)}`
      const created = await window.nioma.git.worktree(projectId, branch)
      // 用户在选择位置时取消：不创建任何会话，也不回退到原目录写入。
      if (!created) return
      await refreshProjects()
      const ok = await prefillAndOpen(created.id)
      if (ok) onClose()
    } catch (cause) {
      setError(
        `${formatIpcError(cause, '创建独立工作区失败')}；原项目未被修改，也不会自动回退到原目录写入。`,
      )
    } finally {
      setBusy(null)
    }
  }

  const projectOptions = (projects ?? []).map((project) => ({
    value: project.id,
    label: project.name,
  }))

  const footer = (
    <div className="handoff-actions">
      <Button variant="ghost" onClick={onClose} disabled={busy !== null}>
        仅分析
      </Button>
      <Button variant="ghost" onClick={onClose} disabled={busy !== null}>
        取消
      </Button>
      <Button
        variant="ghost"
        onClick={() => void handoffToProject()}
        disabled={
          !projectId || busy !== null || projects === null || summaryLoading || summaryFor !== projectId
        }
      >
        在项目中新建 Agent 会话
      </Button>
      <Button
        variant="primary"
        onClick={() => void handoffToWorktree()}
        disabled={
          !projectId || busy !== null || !worktreeAvailable || summaryLoading || summaryFor !== projectId
        }
      >
        创建独立工作区
      </Button>
    </div>
  )

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="转交到项目"
      description="只处理一个目标项目：把任务摘要与建议预填到目标会话草稿，由你检查后发送。"
      size="md"
      footer={footer}
    >
      <div className="handoff-dialog">
        {projects === null ? (
          <p className="muted">正在读取项目列表…</p>
        ) : projects.length === 0 ? (
          <p className="muted">还没有已登记的项目。先到 Agent 标签导入项目，再回来转交。</p>
        ) : (
          <>
            <label className="handoff-field">
              <span>目标项目</span>
              <Select
                aria-label="目标项目"
                value={projectId}
                options={projectOptions}
                onChange={(value) => setProjectId(value)}
              />
            </label>

            {selected ? (
              <div className="handoff-facts">
                <div>
                  <span className="muted">工作区路径</span>
                  <span className="handoff-path">{redactHomePath(selected.root)}</span>
                </div>
                <div>
                  <span className="muted">运行中任务</span>
                  <span>{runningTasks > 0 ? `${runningTasks} 个` : '无'}</span>
                </div>
                <div>
                  <span className="muted">Git 状态</span>
                  {gitLoading ? (
                    <span>正在检测…</span>
                  ) : git === null || !git.known ? (
                    <span>未知（检测失败）</span>
                  ) : !git.isRepo ? (
                    <span>不是 Git 仓库</span>
                  ) : (
                    <span>
                      {git.branch ?? '（分离 HEAD）'} · 已暂存 {git.staged} · 未暂存 {git.unstaged} · 未跟踪{' '}
                      {git.untracked}
                    </span>
                  )}
                </div>
                {git?.known && git.isRepo && git.head ? (
                  <div>
                    <span className="muted">基准提交</span>
                    <span>{git.head}</span>
                  </div>
                ) : null}
              </div>
            ) : null}

            {recommendWorktree ? (
              <p className="handoff-warn">
                {dirty
                  ? '该项目有未提交修改：转交到原目录会与这些修改混在一起，建议创建独立工作区。'
                  : '该项目有任务在运行：建议创建独立工作区，避免互相影响。'}
              </p>
            ) : null}

            <label className="handoff-field handoff-summary-field">
              <span>转交内容（可编辑，确认后只预填到目标会话草稿）</span>
              <Textarea
                aria-label="转交内容"
                rows={10}
                value={summary}
                onChange={(value) => setSummary(value)}
                disabled={busy !== null}
              />
            </label>
            <p className="muted handoff-source" role="status">
              {summaryLoading
                ? '正在提取本项目相关内容…'
                : summaryNote
                  ? summaryNote
                  : summaryKind === 'structured'
                    ? `已按项目 ID 匹配到结构化转交记录${summarySource ? `（来源：${summarySource}）` : ''}。`
                    : summaryKind === 'legacy-report'
                      ? `旧报告没有项目 ID，按项目名称匹配（${summarySource ?? ''}）；请确认内容属于该项目后再发送。`
                      : summaryKind === 'conversation'
                        ? '没有找到包含本项目的结构化报告：以下是最近一轮对话的摘要，可能含其他项目的内容，请检查后再发送。'
                        : ''}
            </p>

            <ul className="handoff-notes">
              <li>在项目中新建 Agent 会话：与原目录共享同一份文件，无法隔离改动。</li>
              <li>
                创建独立工作区：基于当前提交新建分支与目录；未提交修改不会自动带入，若分析依赖这些修改，请在新工作区重新核对。
              </li>
              <li>
                {git?.known && !git.isRepo
                  ? '该项目不是 Git 仓库，无法创建独立工作区；可先初始化 Git，或取消。'
                  : '创建独立工作区时需要选择存放位置；取消选择不会创建任务，也不会回退到原目录写入。'}
              </li>
              <li>转交只预填草稿，不自动发送、不复制授权或审批；取消不产生任何任务。</li>
            </ul>

            {error ? <p className="alert error">{error}</p> : null}
          </>
        )}
      </div>
    </Modal>
  )
}
