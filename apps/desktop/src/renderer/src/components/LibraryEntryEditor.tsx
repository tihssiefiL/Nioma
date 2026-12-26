import { useEffect, useState } from 'react'
import type {
  LibraryEntry,
  LibraryEntryKind,
  LibraryPreviewResult,
  LibraryScopeKind,
} from '@nioma/protocol'
import { Button, Drawer, Input, Modal, Textarea, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

export interface LibraryEntryEditorProps {
  open: boolean
  kind: LibraryEntryKind
  scope: LibraryScopeKind
  projectId?: string
  entryId: string | null
  onClose: () => void
  onSaved: (entry: LibraryEntry) => void
}

/**
 * 任务/提示词详情编辑：标题、正文与附件。保存时保留原引用（按标记重算区间），
 * 附件只能移除或预览，新增附件请从输入框「保存为提示词 / 暂存为任务」。
 */
export function LibraryEntryEditor({
  open,
  kind,
  scope,
  projectId,
  entryId,
  onClose,
  onSaved,
}: LibraryEntryEditorProps): React.JSX.Element {
  const [entry, setEntry] = useState<LibraryEntry | null>(null)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [removedAssets, setRemovedAssets] = useState<string[]>([])
  const [preview, setPreview] = useState<{ name: string; result: LibraryPreviewResult } | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)

  useEffect(() => {
    if (!open || !entryId) return
    let cancelled = false
    setError('')
    setConflict(false)
    setRemovedAssets([])
    void window.nioma.library
      .get({
        kind,
        scope,
        ...(scope === 'project' && projectId ? { projectId } : {}),
        id: entryId,
      })
      .then((loaded) => {
        if (cancelled) return
        setEntry(loaded)
        setTitle(loaded.title)
        setBody(loaded.content.body)
      })
      .catch((cause) => {
        if (!cancelled) setError(formatIpcError(cause))
      })
    return () => {
      cancelled = true
    }
  }, [open, entryId, kind, scope, projectId])

  async function save(asCopy: boolean): Promise<void> {
    if (!entry || saving) return
    if (!body.trim()) {
      setError('正文不能为空')
      return
    }
    setSaving(true)
    setError('')
    try {
      const saved = await window.nioma.library.save({
        kind,
        scope,
        ...(scope === 'project' && projectId ? { projectId } : {}),
        title: title.trim() || undefined,
        body,
        ...(asCopy
          ? { asCopy: true, copyFromEntry: { kind, scope, projectId, id: entry.id } }
          : {
              id: entry.id,
              revision: entry.revision,
              preserveContent: true,
              removeAssetIds: removedAssets,
            }),
      })
      notify.success({ title: asCopy ? '已另存为新条目' : '已保存' })
      setConflict(false)
      onSaved(saved)
      onClose()
    } catch (cause) {
      const message = formatIpcError(cause)
      if (message.includes('LIBRARY_REVISION_CONFLICT')) {
        setConflict(true)
        setError('内容已在别处更新。你的修改仍在这里，可以另存为新条目。')
      } else {
        setError(message)
      }
    } finally {
      setSaving(false)
    }
  }

  async function openPreview(assetId: string, name: string): Promise<void> {
    if (!entry) return
    try {
      const result = await window.nioma.library.previewAsset({
        kind: entry.kind,
        scope: entry.scope,
        ...(entry.projectId ? { projectId: entry.projectId } : {}),
        entryId: entry.id,
        assetId,
      })
      setPreview({ name, result })
    } catch (cause) {
      notify.error({ title: '无法预览附件', description: formatIpcError(cause) })
    }
  }

  const attachments = (entry?.content.attachments ?? []).filter(
    (asset) => !removedAssets.includes(asset.id),
  )
  const refs = entry?.content.refs ?? []

  return (
    <>
      <Drawer
        open={open}
        onClose={onClose}
        title={kind === 'task' ? '编辑任务' : '编辑提示词'}
        description={scope === 'global' ? '全局可见（各项目及 Chat）' : '仅当前项目可见'}
        size={480}
        footer={
          <div className="library-editor-footer">
            {conflict ? (
              <Button onClick={() => void save(true)} disabled={saving}>
                另存为新条目
              </Button>
            ) : null}
            <span className="library-menu-spacer" />
            <Button variant="ghost" onClick={onClose} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void save(false)} disabled={saving || !entry}>
              {saving ? '保存中…' : '保存'}
            </Button>
          </div>
        }
      >
        <div className="library-editor">
          {error ? <div className="alert error file-error">{error}</div> : null}
          <label className="library-field">
            <span>标题</span>
            <Input
              aria-label="标题"
              size="sm"
              value={title}
              onChange={setTitle}
              maxLength={120}
              placeholder="不填时取正文首个非空行"
            />
          </label>
          <label className="library-field">
            <span>正文</span>
            <Textarea
              aria-label="正文"
              size="sm"
              rows={12}
              value={body}
              onChange={setBody}
              placeholder="输入内容"
            />
          </label>

          <section className="library-section" aria-label="独立附件">
            <h4>独立附件（{attachments.length}）</h4>
            {attachments.length === 0 ? (
              <p className="muted file-hint">没有独立附件。</p>
            ) : (
              <ul className="library-asset-list">
                {attachments.map((asset) => (
                  <li key={asset.id} className="library-asset-row">
                    <span className="library-asset-name">
                      {asset.name}
                      <span className="muted">
                        {' '}
                        · {asset.kind === 'image' ? '图片' : '文件'} ·{' '}
                        {asset.source === 'paste'
                          ? '粘贴副本'
                          : asset.source === 'generated'
                            ? '会话生成副本'
                            : asset.source === 'project'
                              ? '项目文件副本'
                              : '上传副本'}
                      </span>
                    </span>
                    <Button
                      variant="ghost"
                      onClick={() => void openPreview(asset.id, asset.name)}
                    >
                      预览
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => setRemovedAssets((prev) => [...prev, asset.id])}
                    >
                      移除
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {removedAssets.length > 0 ? (
              <p className="muted file-hint">保存后移除 {removedAssets.length} 个附件。</p>
            ) : null}
          </section>

          <section className="library-section" aria-label="引用">
            <h4>引用（{refs.length}）</h4>
            {refs.length === 0 ? (
              <p className="muted file-hint">没有固定引用，正文按纯文本保存。</p>
            ) : (
              <ul className="library-ref-list">
                {refs.map((ref) => (
                  <li key={ref.id} className="library-ref-row">
                    <code>{ref.token}</code>
                    <span className="muted">
                      {ref.source === 'project'
                        ? `项目 · ${ref.path}`
                        : ref.source === 'external'
                          ? `外部 · ${ref.path}`
                          : ref.source === 'generated'
                            ? `生成 · ${ref.path}`
                            : ref.source === 'quote'
                              ? '摘录'
                              : '独立附件'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </Drawer>

      <Modal
        open={preview !== null}
        onClose={() => setPreview(null)}
        title={`预览 · ${preview?.name ?? ''}`}
        size="md"
        footer={
          <Button onClick={() => setPreview(null)}>关闭</Button>
        }
      >
        {preview?.result.text !== undefined ? (
          <pre className="library-preview-text">{preview.result.text}</pre>
        ) : preview?.result.dataUrl ? (
          <img className="library-preview-image" src={preview.result.dataUrl} alt={preview.name} />
        ) : (
          <p className="muted file-hint">资源为空或类型不支持内联预览。</p>
        )}
        {preview?.result.truncated ? (
          <p className="muted file-hint">内容较长，仅显示前一部分。</p>
        ) : null}
      </Modal>
    </>
  )
}
