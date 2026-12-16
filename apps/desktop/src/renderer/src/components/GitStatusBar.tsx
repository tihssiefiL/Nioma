import { useCallback, useEffect } from 'react'
import { atom, useAtom, useAtomValue, useSetAtom } from 'jotai'
import type { GitStatus } from '@nioma/protocol'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import { clearActivePreviewAtom } from '../atoms/preview-atoms'
import { modeAtom } from '../atoms/session-atoms'
import { sidePanelCollapsedAtom, sidePanelTabAtom } from '../atoms/ui-atoms'
import { Button } from '../ui'

export const repoStatusAtom = atom<{ project: string; status: GitStatus } | null>(null)

export function GitStatusBar() {
  const project = useAtomValue(activeProjectIdAtom)
  const mode = useAtomValue(modeAtom)
  const [snapshot, setSnapshot] = useAtom(repoStatusAtom)
  const setTab = useSetAtom(sidePanelTabAtom)
  const setCollapsed = useSetAtom(sidePanelCollapsedAtom)
  const clearPreview = useSetAtom(clearActivePreviewAtom)
  const show = useCallback(() => {
    clearPreview()
    setCollapsed(false)
    setTab('git')
  }, [clearPreview, setCollapsed, setTab])
  useEffect(() => {
    if (!project || mode !== 'agent') return
    let timer: number | undefined
    let version = 0
    function refresh() {
      if (!project) return
      const seq = ++version
      void window.nioma.git.status(project).then((status) => {
        if (seq === version) setSnapshot({ project, status })
      }).catch(() => { if (seq === version) setSnapshot(null) })
    }
    function key(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'g' &&
          !event.defaultPrevented && !document.querySelector('[aria-modal="true"]') &&
          !document.activeElement?.closest('.terminal-dock')) {
        event.preventDefault()
        show()
      }
    }
    const off = window.nioma.files.onChanged((notice) => {
      if (notice.projectId !== project) return
      window.clearTimeout(timer)
      timer = window.setTimeout(refresh, 450)
    })
    refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('keydown', key)
    return () => {
      version++
      off()
      window.clearTimeout(timer)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('keydown', key)
    }
  }, [project, mode, show, setSnapshot])
  if (!snapshot || snapshot.project !== project || mode !== 'agent' || !snapshot.status.repo.isRepo) return null
  const { repo, files, counts } = snapshot.status
  return <div className="git-statusbar">
    <Button variant="ghost" onClick={show} title="打开 Git · Ctrl/⌘ Shift G" aria-label="打开 Git 面板">
      <strong>⑂ {repo.branch || 'detached HEAD'}</strong>
      <span>{files.length ? files.length + ' 个改动' : '工作区干净'}</span>
      {counts.conflicted > 0 && <span className="git-del">{counts.conflicted} 个冲突</span>}
      {repo.operation && <span>{repo.operation}</span>}
      {repo.upstream && <span>↑ {repo.ahead} ↓ {repo.behind}</span>}
    </Button>
  </div>
}
