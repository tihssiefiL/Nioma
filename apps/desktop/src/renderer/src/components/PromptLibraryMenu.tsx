import { useEffect, useMemo, useState } from 'react'
import type { LibraryEntrySummary, SessionMode } from '@nioma/protocol'
import { Button, Input, Modal, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'
import { filterPromptTemplates } from '../lib/library-content'

export interface PromptLibraryMenuProps {
  open: boolean
  onClose: () => void
  mode: SessionMode
  projectId: string | null
  hasDraft: boolean
  onInsert: (entry: LibraryEntrySummary) => void
  onSaveAsTemplate: (scope: 'project' | 'global') => Promise<void>
  onStashAsTask: () => Promise<void>
  onManage: () => void
}

/**
 * 输入框工具栏的「提示词」入口：列出全局（以及当前项目）的提示词模板，
 * 支持搜索、插入、把当前输入另存为提示词或暂存为任务。
 */
export function PromptLibraryMenu({
  open,
  onClose,
  mode,
  projectId,
  hasDraft,
  onInsert,
  onSaveAsTemplate,
  onStashAsTask,
  onManage,
}: PromptLibraryMenuProps): React.JSX.Element {
  const [entries, setEntries] = useState<LibraryEntrySummary[]>([])
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState<'template-project' | 'template-global' | 'task' | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setError('')
    const load = async (): Promise<LibraryEntrySummary[]> => {
      const global = await window.nioma.library.list({ kind: 'template', scope: 'global' })
      if (mode === 'agent' && projectId) {
        const project = await window.nioma.library.list({
          kind: 'template',
          scope: 'project',
          projectId,
        })
        return [...project, ...global]
      }
      return global
    }
    void load()
      .then((list) => {
        if (!cancelled) setEntries(list)
      })
      .catch((cause) => {
        if (!cancelled) setError(formatIpcError(cause))
      })
    return () => {
      cancelled = true
    }
  }, [open, mode, projectId])

  const rows = useMemo(() => filterPromptTemplates(entries, query), [entries, query])

  async function run(kind: 'template-project' | 'template-global' | 'task'): Promise<void> {
    if (busy) return
    setBusy(kind)
    setError('')
    try {
      if (kind === 'task') await onStashAsTask()
      else await onSaveAsTemplate(kind === 'template-project' ? 'project' : 'global')
    } catch (cause) {
      const message = formatIpcError(cause)
      setError(message)
      notify.error({ title: '保存失败', description: message, durationMs: 6000 })
    } finally {
      setBusy(null)
    }
  }

  const canProject = mode === 'agent' && Boolean(projectId)

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="提示词"
      description="插入到当前输入框（不发送）；也可以在输入框行首或空白后输入 // 快速唤起。"
      size="md"
      footer={
        <div className="library-menu-footer">
          <Button variant="ghost" onClick={onManage}>
            打开任务库
          </Button>
          <span className="library-menu-spacer" />
          {canProject ? (
            <Button
              variant="ghost"
              disabled={!hasDraft || busy !== null}
              onClick={() => void run('task')}
            >
              {busy === 'task' ? '暂存中…' : '暂存为任务'}
            </Button>
          ) : null}
          {canProject ? (
            <Button
              disabled={!hasDraft || busy !== null}
              onClick={() => void run('template-project')}
            >
              {busy === 'template-project' ? '保存中…' : '存为项目提示词'}
            </Button>
          ) : null}
          <Button
            variant="primary"
            disabled={!hasDraft || busy !== null}
            onClick={() => void run('template-global')}
          >
            {busy === 'template-global' ? '保存中…' : '存为全局提示词'}
          </Button>
        </div>
      }
    >
      <div className="library-menu">
        <Input
          aria-label="搜索提示词"
          size="sm"
          value={query}
          onChange={setQuery}
          placeholder="搜索标题、正文或附件名…"
          autoFocus
        />
        {error ? <div className="alert error file-error">{error}</div> : null}
        {rows.length === 0 ? (
          <p className="muted file-hint">
            {query.trim()
              ? '没有匹配的提示词。'
              : '还没有提示词。写好一段需求后点「存为全局提示词」或存为当前项目提示词。'}
          </p>
        ) : (
          <ul className="library-prompt-list" aria-label="提示词列表">
            {rows.map((entry) => (
              <li key={`${entry.scope}:${entry.id}`} className="library-prompt-row">
                <div className="library-prompt-main">
                  <span className="library-prompt-title">{entry.title}</span>
                  <span className="library-prompt-scope">
                    {entry.scope === 'global' ? '全局' : '项目'}
                    {entry.pinned ? ' · 置顶' : ''}
                  </span>
                  {entry.excerpt ? (
                    <span className="library-prompt-excerpt">{entry.excerpt}</span>
                  ) : null}
                </div>
                <Button onClick={() => onInsert(entry)}>
                  插入
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  )
}
