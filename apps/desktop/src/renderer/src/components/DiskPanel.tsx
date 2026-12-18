import { useEffect, useRef, useState } from 'react'
import type { DiskFile, DiskReport, DiskTrashResult } from '@nioma/protocol'
import { Button, Select, confirm, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'
import { formatFileSize as size } from '../lib/attachments'

const colors = ['accent', 'ok', 'warn', 'code-literal', 'code-function', 'dot-failed', 'text-muted', 'code-number']

export function fileType(file: DiskFile): string {
  const path = file.path.toLowerCase()
  if (/\.(png|jpe?g|gif|webp|svg|heic|avif|bmp)$/.test(path)) return '图片'
  if (/\.(mp[34]|mov|wav|m4a|webm|flac|avi)$/.test(path)) return '音视频'
  if (/\.(zip|rar|7z|tar|gz|xz)$/.test(path)) return '压缩包'
  if (/\.(pdf|docx?|xlsx?|pptx?|md|txt|csv|rtf)$/.test(path)) return '文档'
  if (/\.(tsx?|jsx?|py|html?|css|rs|go|java|sh|cpp|vue)$/.test(path)) return '代码'
  if (/\.(jsonl|log)$/.test(path)) return '日志'
  if (/\.(json|db|sqlite|ya?ml)$/.test(path)) return '数据'
  return '其他'
}

function total(files: DiskFile[]): number {
  return files.reduce((sum, f) => sum + f.bytes, 0)
}

async function undoTrash(id: string, count: number) {
  try {
    const restored = await window.nioma.disk.undo(id)
    if (restored === count) {
      notify.success({ title: `已撤回，${restored} 个文件已恢复到原位置` })
    } else {
      notify.warn({
        title: `已恢复 ${restored} 个文件，${count - restored} 个未恢复`,
        description: '撤回可能已过期、原目录已变化或有同名文件。请在废纸篓中查看。',
      })
    }
    window.dispatchEvent(new Event('nioma-disk-restored'))
  } catch (error) {
    notify.error({ title: '撤回失败', description: formatIpcError(error) })
  }
}

const UNDO_WINDOW_MS = 5000

function showTrashResult({ moved, bytes, undoId }: DiskTrashResult, requested: number): string | undefined {
  if (!moved || !undoId) {
    notify.warn({ title: '未移到废纸篓', description: '文件已变化、正在使用或暂时无法移动，请稍后刷新重试。' })
    return
  }
  const skipped = requested - moved
  return notify.open({
    tone: skipped ? 'warn' : 'success',
    title: `已移到废纸篓 · ${moved} 个文件 · ${size(bytes)}`,
    description: (skipped ? `${skipped} 个文件未移动，请稍后重试。` : '') + '可在 5 秒内撤回，恢复副本到原位置。',
    durationMs: 60000,
    progressMs: UNDO_WINDOW_MS,
    action: { label: '撤回', onClick: () => void undoTrash(undoId, moved) },
  })
}

export function DiskPanel(): React.JSX.Element {
  const [report, setReport] = useState<DiskReport>({ groups: [], skipped: 0 })
  const [busy, setBusy] = useState(true)
  const revision = useRef(0)
  const [project, setProject] = useState('')
  const [session, setSession] = useState('')
  const [source, setSource] = useState('')
  const [type, setType] = useState('')
  const [limit, setLimit] = useState(30)

  async function refresh(ids: string[] = []) {
    setBusy(true)
    const current = ++revision.current
    try {
      if (ids.length) {
        const result = await window.nioma.disk.trash(ids)
        const id = showTrashResult(result, ids.length)
        // 撤回过期后把通知按钮换成「打开废纸篓」；通知已关或未生成时静默跳过。
        if (result.moved && result.undoId && id) {
          setTimeout(() => {
            notify.update(id, {
              description: '撤回已过期，同名文件不会覆盖。可在系统废纸篓中手动恢复。',
              action: { label: '打开废纸篓', onClick: () => void window.nioma.disk.openTrash() },
              // 过期后进度条重启，显示卡片剩余的停留时间（总时长减去撤回窗口）。
              progressMs: 60000 - UNDO_WINDOW_MS,
              progressKey: Date.now(),
            })
          }, UNDO_WINDOW_MS)
        }
      }
      if (current !== revision.current) return
      const next = await window.nioma.disk.scan()
      if (current !== revision.current) return
      setReport(next)
      setProject(value => next.groups.some(g => g.projectId === value) ? value : '')
      setSession(value => next.groups.some(g => g.sessionId === value) ? value : '')
    } catch (error) {
      notify.error({ title: '磁盘操作失败', description: formatIpcError(error) })
    } finally {
      if (current === revision.current) setBusy(false)
    }
  }
  useEffect(() => {
    const reload = () => void refresh()
    reload()
    window.addEventListener('nioma-disk-restored', reload)
    return () => {
      revision.current++
      window.removeEventListener('nioma-disk-restored', reload)
    }
  }, [])

  const projects = new Map<string, { name: string; bytes: number }>()
  for (const g of report.groups) {
    projects.set(g.projectId, { name: g.project, bytes: (projects.get(g.projectId)?.bytes ?? 0) + total(g.files) })
  }
  const groups = report.groups.filter(g => !project || project === g.projectId)
  const files = groups.filter(g => !session || g.sessionId === session)
    .flatMap(g => g.files.map(f => ({ ...f, owner: g.sessionId ? g.project + ' / ' + g.title : g.project })))
    .sort((a, b) => b.bytes - a.bytes)
  const scoped = files.filter(f => !source || f.source === source)
  const bytes = total(scoped)
  const types = new Map<string, number>()
  for (const f of scoped) types.set(fileType(f), (types.get(fileType(f)) ?? 0) + f.bytes)
  let offset = 0
  const slices = [...types].sort((a,b) => b[1] - a[1]).map(([name, value], i) => {
    const start = offset
    const percent = bytes ? value / bytes * 100 : 0
    offset += percent
    const color = 'var(--' + colors[i] + ')'
    return { name, value, percent, color, stop: color + ' ' + start + '% ' + offset + '%' }
  })
  const shown = scoped.filter(f => !type || fileType(f) === type)
  const cache = shown.filter(f => f.source === '工具缓存' && f.trashId)
  async function openFile(file: DiskFile, action: 'open' | 'reveal') {
    const title = action === 'open' ? '无法打开文件' : '无法定位文件'
    try {
      if (!await window.nioma.disk[action](file.fileId)) {
        notify.warn({ title, description: '文件已移动、被替换或列表已过期，请刷新后重试。' })
      } else if (action === 'open') {
        notify.info({ title: '已请求默认应用打开文件', description: file.path })
      }
    } catch (error) {
      notify.error({ title, description: formatIpcError(error) })
    }
  }

  async function trash(items: typeof files, batch = false) {
    if (await confirm({
      title: batch ? '确认清理旧缓存？' : '移到废纸篓？',
      tone: 'danger',
      okText: '移到废纸篓',
      content: <div className="disk-confirm">
        <strong>{items.length} 个{batch ? '超过 24 小时的工具缓存' : '文件'}，共 {size(total(items))}</strong>
        <ul aria-label="待清理文件">{items.map(file => <li key={file.fileId}>
          <div>{file.path}<small className="muted">{file.owner} · {new Date(file.modified).toLocaleString()}</small></div>
          <span>{size(file.bytes)}</span>
        </li>)}</ul>
        <p>历史会话可能无法再打开这些文件。清空废纸篓后才会释放空间。</p>
      </div>,
    })) await refresh(items.flatMap(f => f.trashId ? [f.trashId] : []))
  }
  function reset() { setSource(''); setType(''); setLimit(30) }
  return <section className="settings-block disk-panel">
    <header className="settings-block-header">
      <div><h2>磁盘管理</h2><p className="muted">统计本机会话文件、工具缓存和终端日志的文件大小。项目源码和外部引用不计入。</p></div>
      <Button disabled={busy} onClick={() => void refresh()}>{busy ? '处理中…' : '刷新'}</Button>
    </header>
    <div className="usage-filters">
      <Select aria-label="项目" placeholder="全部项目与共享数据" value={project} onChange={v => { setProject(String(v)); setSession(''); reset() }}
        options={[{value:'', label:'全部项目与共享数据'}, ...[...projects].sort((a,b) => b[1].bytes-a[1].bytes)
          .map(([value,p]) => ({value, label:p.name + ' · ' + size(p.bytes)}))]} />
      <Select aria-label="会话" placeholder="全部会话" value={session} onChange={v => { setSession(String(v)); reset() }}
        options={[{value:'', label:'全部会话'}, ...groups.filter(g => g.sessionId).map(g => ({
          value:g.sessionId, label:(project ? '' : g.project + ' / ') + g.title + ' · ' + size(total(g.files)),
        }))]} />
      <Select aria-label="来源" placeholder="全部来源" value={source} onChange={v => { setSource(String(v)); setType(''); setLimit(30) }}
        options={[{value:'', label:'全部来源'}, ...[...new Set([...files.map(f => f.source), ...(source ? [source] : [])])]
          .map(value => ({value, label:value + ' · ' + size(total(files.filter(f => f.source === value)))}))]} />
    </div>
    {!!report.skipped && <p className="muted">已跳过 {report.skipped} 个链接、特殊文件或不可读项。</p>}
    <div className="disk-summary">
      <div className="disk-ring" style={{background: bytes ? 'conic-gradient(' + slices.map(s => s.stop).join(',') + ')' : 'var(--border)'}}>
        <div><strong>{size(bytes)}</strong><span className="muted">{scoped.length} 个文件</span></div>
      </div>
      <div className="disk-legend">{slices.map(s => <Button key={s.name} variant="ghost" aria-pressed={type === s.name}
        onClick={() => { setType(type === s.name ? '' : s.name); setLimit(30) }}>
        <i style={{background:s.color}}/>{s.name}<span>{size(s.value)}</span><small>{s.percent.toFixed(1)}%</small>
      </Button>)}{!busy && !scoped.length && '没有匹配的文件'}</div>
    </div>
    <div className="disk-head"><strong>{type || '全部文件'} · {shown.length} 项 · 占用 {size(total(shown))}</strong>
      {type && <Button variant="ghost" onClick={() => setType('')}>清除类型筛选</Button>}
      {!!cache.length && <Button disabled={busy} onClick={() => void trash(cache, true)}>清理旧缓存 · {size(total(cache))}</Button>}
    </div>
    <p className="muted">按大小降序。可清理空闲会话的生成文件，以及超过 24 小时的工具缓存和终端日志。附件和会话记录受保护。</p>
    {shown.slice(0, limit).map(f => <div className="disk-row" key={f.fileId}>
      <div><div title={f.path}>{f.path}</div><small className="muted" title={f.owner}>{f.source} · {new Date(f.modified).toLocaleDateString()} · {f.owner}</small></div>
      <strong title={f.bytes.toLocaleString() + ' 字节'}>{size(f.bytes)}</strong>
      <div className="disk-actions">
        <Button disabled={busy} variant="ghost" onClick={() => void openFile(f, 'reveal')}>在资源管理器中显示</Button>
        <Button disabled={busy} variant="ghost" onClick={() => void openFile(f, 'open')}>用默认应用打开</Button>
        {f.trashId ? <Button disabled={busy} variant="ghost" onClick={() => void trash([f])}>移到废纸篓</Button> : <small className="muted">只读</small>}
      </div>
    </div>)}
    {limit < shown.length && <Button onClick={() => setLimit(limit + 30)}>显示更多</Button>}
  </section>
}
