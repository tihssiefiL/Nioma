import { useEffect, useState } from 'react'
import { atom, useAtomValue, useSetAtom } from 'jotai'
import type { ChangeHistoryEntry, ChangedFile, RevertFilePlan } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { sessionChatsAtom } from '../atoms/chat-atoms'
import { openPreviewTabAtom } from '../atoms/preview-atoms'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { changedFilePreviewTab } from '../lib/change-preview'
import {
  openPreviewTabWithSystem,
  revealPreviewTabInFileManager,
} from '../lib/preview-actions'
import { useGeneratedRoot } from '../lib/use-generated-root'
import { gitTargetsAtom } from '../atoms/git-atoms'
import { gitReviewFilterAtom, sidePanelTabAtom } from '../atoms/ui-atoms'
import { Button, confirm, notify, type MenuItem } from '../ui'
import { subscribeAgentEvents } from '../lib/agent-events'
import { notifyAttachmentsChanged } from '../lib/attachments'
import { formatIpcError } from '../lib/ipc-error'
import { ChangeItems } from './ChangeItems'
import { RevertConflictDialog } from './RevertConflictDialog'
import { useRevalidatePreviews } from './PreviewTabs'

/**
 * 进行中轮次的实时改动：流式期间 ChangesTab 的唯一实时来源。
 *
 * 主进程在每次写入/编辑工具结束后推送 `run.change`（带真实增删行数与 diff），
 * 这里只负责把该会话缓存里的列表取出来；轮次一结束就为空，面板自然切回
 * 「第 N 轮」的正式记录。
 */
const liveChangesAtom = atom<ChangedFile[]>((get) => {
  const sessionId = get(activeSessionIdAtom)
  if (!sessionId) return []
  const chat = get(sessionChatsAtom).get(sessionId)
  if (!chat || chat.status !== 'streaming') return []
  return chat.liveChanges
})

/** 时钟戳：只显示时分，改动列表里不需要日期。 */
function formatClock(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 改动 Tab：按轮次汇总这一会话的文件改动。
 *
 * 从 SidePanel 拆出的第一个 Tab：它自带状态（拉历史、撤销、刷新），与其它 Tab
 * 没有共享变量，搬出来是纯移位。
 */
export function ChangesTab(): React.JSX.Element {
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const projects = useAtomValue(projectsAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)
  const projectRoot = projects.find((item) => item.id === activeProjectId)?.root
  const generatedRoot = useGeneratedRoot(activeSessionId)
  const setTab = useSetAtom(sidePanelTabAtom)
  const setTargets = useSetAtom(gitTargetsAtom)
  const setFilter = useSetAtom(gitReviewFilterAtom)
  const openPreview = useSetAtom(openPreviewTabAtom)
  const liveChanges = useAtomValue(liveChangesAtom)
  const [entries, setEntries] = useState<ChangeHistoryEntry[]>([])
  const [refreshAt, setRefreshAt] = useState(0)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState<{
    kind: 'file' | 'turn' | 'checkpoint'
    turnId: string
    path?: string
    plans: RevertFilePlan[]
  } | null>(null)
  const revalidatePreviews = useRevalidatePreviews()

  useEffect(() => {
    return subscribeAgentEvents((event) => {
      if (event.type === 'run.finished') setRefreshAt(Date.now())
    })
  }, [])

  useEffect(() => {
    if (!activeSessionId) {
      setEntries([])
      return
    }

    setEntries([])
    let cancelled = false
    void window.nioma.session
      .changeHistory(activeSessionId)
      .then((records) => {
        if (!cancelled) setEntries(records)
      })
      .catch((cause) => {
        // 读不动就明说：留空列表会让“版本不支持/文件损坏”看起来像“没有改动”。
        if (!cancelled) setError(formatIpcError(cause))
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId, refreshAt])

  /** 点文件名在侧栏开预览；改动 Tab 本身就在面板里，无需再展开侧栏。 */
  function openChangedFile(file: ChangedFile): boolean {
    const tab = changedFilePreviewTab(file, {
      projectId: activeProjectId,
      projectRoot,
      sessionId: activeSessionId,
      generatedRoot,
    })
    if (!tab) return false
    openPreview(tab)
    return true
  }

  /** 行尾菜单：归类不出来的路径没有可操作的目标，返回空数组即不渲染菜单。 */
  function changedFileMenu(file: ChangedFile): MenuItem[] {
    const tab = changedFilePreviewTab(file, {
      projectId: activeProjectId,
      projectRoot,
      sessionId: activeSessionId,
      generatedRoot,
    })
    if (!tab) return []
    return [
      { id: 'open', label: '用系统程序打开', onSelect: () => void openPreviewTabWithSystem(tab) },
      {
        id: 'reveal',
        label: '在文件管理器中显示',
        onSelect: () => void revealPreviewTabInFileManager(tab),
      },
    ]
  }

  async function revert(
    turnId: string,
    path: string,
    strategy?: 'overwrite' | 'merge',
  ): Promise<void> {
    if (!activeSessionId || busy) return
    setBusy(path)
    setError('')
    try {
      if (!strategy) {
        const preview = await window.nioma.session.revertPreview(activeSessionId, turnId, path)
        const plan = preview.files[0]
        if (plan && plan.status !== 'clean') {
          setConflict({ kind: 'file', turnId, path, plans: [plan] })
          return
        }
      }
      const result = await window.nioma.session.revert(
        activeSessionId,
        turnId,
        path,
        strategy ? { strategy } : {},
      )
      if (result.status !== 'reverted') {
        if (result.conflict) setConflict({ kind: 'file', turnId, path, plans: [result.conflict] })
        return
      }
      setConflict(null)
      // Reverting a generated file deletes it on disk; the conversation file
      // tree listens for this event so it does not keep showing a dead row.
      notifyAttachmentsChanged(activeSessionId)
      // 撤销可能直接删除新建文件（或被还原成另一个内容），预读不到的标签立即关掉，
      // 避免用户点回预览时只看到一句报错。
      void revalidatePreviews()
      setRefreshAt(Date.now())
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(null)
    }
  }

  async function revertTurn(turnId: string, strategy?: 'overwrite' | 'merge'): Promise<void> {
    if (!activeSessionId || busy) return
    setBusy(`turn:${turnId}`)
    setError('')
    try {
      const result = await window.nioma.session.revertTurn(
        activeSessionId,
        turnId,
        strategy ? { strategy } : {},
      )
      if (result.status !== 'reverted' && result.status !== 'nothing') {
        setConflict({
          kind: 'turn',
          turnId,
          plans: result.files.filter((plan) => plan.status !== 'clean'),
        })
        return
      }
      setConflict(null)
      notifyAttachmentsChanged(activeSessionId)
      void revalidatePreviews()
      setRefreshAt(Date.now())
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(null)
    }
  }

  async function restoreCheckpoint(
    turnId: string,
    strategy?: 'overwrite' | 'merge',
  ): Promise<void> {
    if (!activeSessionId || busy) return
    setBusy(`checkpoint:${turnId}`)
    setError('')
    try {
      if (!strategy) {
        const ok = await confirm({
          title: '恢复到这一轮之前？',
          content:
            '这一轮及之后所有未撤销的文件改动会按逆序整体还原；文件在 Agent 修改后被编辑过时会先展示差异，由你决定是否覆盖。',
          okText: '恢复检查点',
        })
        if (!ok) return
      }
      const result = await window.nioma.session.restoreCheckpoint(
        activeSessionId,
        turnId,
        strategy ? { strategy } : {},
      )
      if (result.status !== 'restored' && result.status !== 'nothing') {
        setConflict({ kind: 'checkpoint', turnId, plans: result.files })
        return
      }
      setConflict(null)
      notifyAttachmentsChanged(activeSessionId)
      void revalidatePreviews()
      setRefreshAt(Date.now())
      if (result.status === 'restored') {
        notify.success({
          title: '已恢复工作区检查点',
          description: `还原了 ${result.restoredTurnIds.length} 轮改动。`,
        })
      }
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(null)
    }
  }

  if (!activeSessionId) {
    return (
      <p className="muted file-hint">左侧选择或创建一个会话。</p>
    )
  }

  const withChanges = entries.filter((entry) => entry.turn.changes.length > 0)

  function reviewButton(files: ChangedFile[], label: string): React.ReactNode {
    if (!activeProjectId || !activeSessionId || !projectRoot) return null
    const paths = new Set<string>()
    for (const file of files) {
      if (file.reverted) continue
      const tab = changedFilePreviewTab(file, { projectId: activeProjectId, projectRoot, sessionId: activeSessionId })
      if (tab?.kind === 'project' && tab.path) paths.add(tab.path)
    }
    if (!paths.size) return null
    return (
      <Button variant="ghost" className="change-git-review" disabled={busy !== null}
        title="在 Git 中查看这些文件的当前差异，不自动暂存"
        onClick={() => {
          setTargets((prev) => ({ ...prev, [activeProjectId]: activeProjectId }))
          setFilter({ projectId: activeProjectId, sessionId: activeSessionId, paths, label })
          setTab('git')
        }}>
        {label === '本会话' ? '在 Git 中审阅本会话' : 'Git 审阅'}
      </Button>
    )
  }

  if (withChanges.length === 0 && liveChanges.length === 0) {
    return <p className="muted file-hint">还没有文件改动。Agent 修改文件后会出现在这里。</p>
  }

  return (
    <>
      {error ? <div className="alert error file-error">{error}</div> : null}
      <div className="tab-scroll">
        {reviewButton(withChanges.flatMap((entry) => entry.hidden ? [] : entry.turn.changes), '本会话')}
        {liveChanges.length > 0 ? (
          <section className="turn-changes">
            <header className="turn-changes-header">
              <span className="turn-changes-title">进行中 · {liveChanges.length} 个文件</span>
              <span className="muted">任务完成后进入正式改动记录</span>
            </header>
            <ChangeItems
              turnId="__live__"
              changes={liveChanges}
              reverting={null}
              disabled={true}
              onRevert={() => undefined}
              rootPath={projectRoot}
              onOpenFile={openChangedFile}
              onFileMenu={changedFileMenu}
            />
          </section>
        ) : null}
        {withChanges
          .slice()
          .reverse()
          .map((entry, index) => {
            const turn = entry.turn
            const number = withChanges.length - index
            return (
              <section key={turn.id} className={`turn-changes${entry.hidden ? ' hidden-branch' : ''}`}>
                <header className="turn-changes-header">
                  <span className="turn-changes-title" title={turn.input}>
                    第 {number} 轮 · {formatClock(turn.finishedAt)}
                    {entry.hidden ? ' · 已回退' : ''}
                  </span>
                  <span className="muted">{turn.changes.length} 个文件</span>
                  {!entry.hidden && reviewButton(turn.changes, `第 ${number} 轮`)}
                  {turn.changes.some((change) => !change.reverted) ? (
                    <>
                      <button
                        type="button"
                        className="change-revert change-revert-turn"
                        disabled={busy !== null}
                        onClick={() => void revertTurn(turn.id)}
                      >
                        撤销本轮
                      </button>
                      {!entry.hidden ? (
                        <button
                          type="button"
                          className="change-revert change-checkpoint"
                          disabled={busy !== null}
                          title="还原这一轮及之后所有未撤销的改动"
                          onClick={() => void restoreCheckpoint(turn.id)}
                        >
                          恢复到此前
                        </button>
                      ) : null}
                    </>
                  ) : null}
                </header>
                <ChangeItems
                  turnId={turn.id}
                  changes={turn.changes}
                  reverting={busy === null ? null : `${turn.id}:${busy}`}
                  disabled={false}
                  onRevert={(turnId, path) => void revert(turnId, path)}
                  rootPath={projectRoot}
                  onOpenFile={openChangedFile}
                  onFileMenu={changedFileMenu}
                />
              </section>
            )
          })}
      </div>
      <RevertConflictDialog
        open={conflict !== null}
        plans={conflict?.plans ?? []}
        busy={busy !== null}
        canMergeAll={
          (conflict?.plans.length ?? 0) > 0 &&
          conflict!.plans.every((plan) => plan.canMerge === true)
        }
        onClose={() => setConflict(null)}
        onOverwrite={() => {
          if (!conflict) return
          if (conflict.kind === 'checkpoint') {
            void restoreCheckpoint(conflict.turnId, 'overwrite')
          } else if (conflict.kind === 'file' && conflict.path) {
            void revert(conflict.turnId, conflict.path, 'overwrite')
          } else {
            void revertTurn(conflict.turnId, 'overwrite')
          }
        }}
        onMerge={() => {
          if (!conflict) return
          if (conflict.kind === 'checkpoint') {
            void restoreCheckpoint(conflict.turnId, 'merge')
          } else if (conflict.kind === 'file' && conflict.path) {
            void revert(conflict.turnId, conflict.path, 'merge')
          } else {
            void revertTurn(conflict.turnId, 'merge')
          }
        }}
      />
    </>
  )
}

