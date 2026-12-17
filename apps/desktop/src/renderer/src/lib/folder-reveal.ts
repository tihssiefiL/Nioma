import { atom, useAtom } from 'jotai'
import { useCallback, useEffect } from 'react'
import type { Dispatch, SetStateAction } from 'react'

export interface FolderTarget {
  source: 'project' | 'generated' | 'reference'
  scope: string
  path: string
  referenceId?: string
}

export const folderTargetAtom = atom<FolderTarget | null>(null)

export function folderChain(path: string): string[] {
  const parts = path.split('/')
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'))
}

export function useFolderTarget(
  source: FolderTarget['source'], scope: string | null,
  setExpanded: Dispatch<SetStateAction<Set<string>>>,
) {
  const [request, setRequest] = useAtom(folderTargetAtom)
  const target = request?.source === source && request.scope === scope ? request : null
  useEffect(() => {
    if (!target) return
    const chain = folderChain(target.path)
    const keys = source === 'reference'
      ? ['', ...chain].map(path => target.referenceId + '\0' + path)
      : chain
    setExpanded(previous => new Set([...previous, ...keys]))
  }, [target, source, setExpanded])

  // 侧栏可能正在挂载，等目标行展开并出现在 DOM 中再滚动。
  const reveal = useCallback((row: HTMLDivElement | null) => {
    if (!row || !target) return
    const frame = requestAnimationFrame(() => {
      row.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      row.animate?.([{ backgroundColor: 'var(--bg-info-soft)' }, { backgroundColor: 'transparent' }], 2000)
      setRequest(current => current === target ? null : current)
    })
    return () => cancelAnimationFrame(frame)
  }, [target, setRequest])
  return { target, reveal }
}
