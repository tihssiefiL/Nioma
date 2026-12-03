import { useEffect, useState } from 'react'
import { useAtomValue } from 'jotai'
import type { FileNode, FilePreview } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败'
}

export function FilePanel(): React.JSX.Element {
  const projects = useAtomValue(projectsAtom)
  const activeId = useAtomValue(activeProjectIdAtom)
  const project = projects.find((item) => item.id === activeId) ?? null

  const [tree, setTree] = useState<FileNode[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [preview, setPreview] = useState<FilePreview | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!project) {
      setTree([])
      setPreview(null)
      return
    }

    let cancelled = false
    setLoading(true)
    setPreview(null)

    void window.nioma.files
      .tree(project.id)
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
  }, [project])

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
              <span className="tree-caret">{open ? '▾' : '▸'}</span>
              {node.name}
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
          style={{ paddingLeft: 20 + depth * 12 }}
          onClick={() => void openFile(node.path)}
        >
          {node.name}
        </button>
      )
    })
  }

  return (
    <aside className="file-panel">
      <header className="file-panel-header">
        <span>文件</span>
        <span className="muted">{project ? project.name : '未选择项目'}</span>
      </header>

      {!project ? (
        <p className="muted file-hint">左侧选择一个项目。</p>
      ) : loading ? (
        <p className="muted file-hint">加载中…</p>
      ) : (
        <div className="file-tree">
          {tree.length === 0 ? <p className="muted file-hint">项目为空。</p> : renderNodes(tree, 0)}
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
      ) : null}

      {error ? <div className="alert error file-error">{error}</div> : null}
    </aside>
  )
}
