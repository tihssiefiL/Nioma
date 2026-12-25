import { useEffect, useState } from 'react'
import { useSetAtom } from 'jotai'
import type { GitAction, GitBranch, GitConflict, GitInspection, GitLogEntry, GitOverview, GitPreferences, GitStatus, GitWorkspace } from '@nioma/protocol'
import { activeProjectIdAtom, refreshProjectsAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom, modeAtom } from '../atoms/session-atoms'
import { Button, Input, Modal, Select, confirm, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'
import { GitConflictEditor } from './GitConflictEditor'

const tabs = ['验收', '贮藏', '分支管理', '远端', '提交操作'] as const
export type ManagerPage = typeof tabs[number] | '解决冲突' | '行历史'
export interface ManagerTarget { page: ManagerPage; path?: string; hash?: string }

export function GitManager({ project, target, status, branches, log, prefs, close, reload }: {
  project: string
  target: ManagerTarget
  status: GitStatus
  branches: GitBranch[]
  log: GitLogEntry[]
  prefs: GitPreferences
  close: () => void
  reload: () => Promise<void>
}) {
  const [page, setPage] = useState(target.page)
  const [info, setInfo] = useState<GitOverview | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState('')
  const [showLoading, setShowLoading] = useState(false)
  const [conflict, setConflict] = useState<GitConflict | null>(null)
  const [message, setMessage] = useState('')
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [editing, setEditing] = useState(false)
  const [branch, setBranch] = useState('')
  const [track, setTrack] = useState('')
  const [from, setFrom] = useState(target.hash ?? '')
  const [to, setTo] = useState('')
  const setMode = useSetAtom(modeAtom)
  const setProject = useSetAtom(activeProjectIdAtom)
  const setSession = useSetAtom(activeSessionIdAtom)
  const refreshProjects = useSetAtom(refreshProjectsAtom)
  const [version, setVersion] = useState(0)
  const api = window.nioma.git

  useEffect(() => {
    let cancelled = false
    async function load() {
      const [data, file] = await Promise.all([
        api.overview(project),
        target.path && target.page === '解决冲突' ? api.conflict(project, target.path) : null,
      ])
      if (cancelled) return
      setInfo(data)
      setFrom((old) => old || data.head)
      setTo((old) => old || data.head)
      setConflict(file)
      if (target.path && target.page === '行历史') {
        const content = await api.inspect(project, { kind: 'blame', path: target.path })
        if (!cancelled) setPreview(content || '没有行历史')
      }
    }
    void load().catch((cause) => { if (!cancelled) setError(formatIpcError(cause)) })
    return () => { cancelled = true }
  }, [api, project, target, version])

  // 快速读取直接显示完整编辑器，慢请求才展示可关闭的等高加载框。
  const loadingConflict = page === '解决冲突' && !conflict && !error
  useEffect(() => {
    if (!loadingConflict) return
    const timer = window.setTimeout(() => setShowLoading(true), 180)
    return () => window.clearTimeout(timer)
  }, [loadingConflict])

  async function inspect(input: GitInspection) {
    setBusy(true)
    setError('')
    try { setPreview(await api.inspect(project, input) || '没有差异') }
    catch (cause) { setError(formatIpcError(cause)) }
    finally { setBusy(false) }
  }

  async function act(input: GitAction, title: string, content: string, danger = false) {
    if (!info || busy) return
    if (!await confirm({ title, content, okText: '确认', tone: danger ? 'danger' : 'default' })) return
    setBusy(true)
    setError('')
    try {
      const result = await api.action(project, input, info.head, info.branch)
      notify.success({ title: result.message })
      if (input.kind === 'cleanup') await refreshProjects()
      if (['merge', 'integrate', 'track', 'resolve', 'continue', 'abort', 'apply', 'revert', 'cherry-pick', 'undo'].includes(input.kind)) close()
      setEditing(false)
      setName('')
      setUrl('')
      setBranch('')
      setMessage('')
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      await reload().catch((cause) => setError(formatIpcError(cause)))
      if (page !== '解决冲突') setVersion((n) => n + 1)
      setBusy(false)
    }
  }

  async function forcePush(): Promise<void> {
    if (!info || busy) return
    if (!await confirm({
      title: `强制推送 ${info.branch || 'HEAD'}？`,
      content: '会覆盖远端分支上不在本地的提交。使用 --force-with-lease，远端被别人更新过时会失败。',
      okText: '强制推送',
      tone: 'danger',
    })) return
    setBusy(true)
    setError('')
    try {
      const result = await api.push(project, { force: true })
      notify.success({ title: result.message })
      await reload().catch((cause) => setError(formatIpcError(cause)))
      setVersion((n) => n + 1)
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(false)
    }
  }

  function enter(work: GitWorkspace) {
    setMode('agent')
    setProject(work.id)
    setSession(work.sessionId ?? null)
    close()
  }

  const current = info?.branch || 'HEAD'
  const refs = log.map((item) => ({ label: item.short + ' · ' + item.subject, value: item.hash }))
  const canUndo = info?.branch && info.head && !status.repo.operation
  const operation = status.repo.operation
  if (loadingConflict && !showLoading) return null
  const special = page === '解决冲突' || page === '行历史'
  return <Modal open size="lg" className={page === '解决冲突' ? 'git-merge-modal' : ''} title={special ? page : 'Git 管理 · ' + current}
    onClose={() => { if (!busy) close() }} footer={null} showClose={!busy}>
    <div className="git-tools">
      {!special && <div className="git-tools-row">
        {tabs.map((key) => <Button key={key} variant={page === key ? 'primary' : 'ghost'} disabled={busy}
          onClick={() => { setPage(key); setPreview(''); setError(''); setName(''); setEditing(false); setUrl(''); setBranch('') }}>{key}</Button>)}
        <Button variant="ghost" disabled={busy} onClick={() => { setVersion((n) => n + 1); void reload().catch((e) => setError(formatIpcError(e))) }}>刷新</Button>
      </div>}
      {error && <div className="alert error" role="alert">{error}</div>}
      {busy && <p role="status">正在处理…</p>}
      {!info && !error && <p>正在读取仓库…</p>}
      {preview ? <>
        {!special && <Button variant="ghost" onClick={() => setPreview('')}>返回列表</Button>}
        <pre className="git-inspection">{preview}</pre>
      </> : info && <>
        {page === '解决冲突' && conflict && <GitConflictEditor key={conflict.revision} operation={operation} file={conflict} project={project} busy={busy}
          save={(text) => void act({ kind: 'resolve', path: conflict.path, revision: conflict.revision, text },
            '写入并暂存合并结果？', conflict.path + ' 的工作区内容将被替换为当前预览。', true)} />}
        {page === '验收' && <>
          <p className="muted">对照当前分支 {current} · 审阅显示分叉后的已提交差异。未提交内容请进入对应项目查看。</p>
          {!info.workspaces.length && <p>暂无其他已登记的独立工作区。可从「分支」新建。</p>}
          {info.workspaces.map((work) => <section className="git-tool-card" key={work.id}>
            <strong>{work.branch} · {work.running ? 'Agent 运行中' : work.dirty ? '有未提交改动' : work.merged ? '已合入' : '待验收'}</strong>
            <span className="muted">{work.path}</span>
            <span>领先 {work.ahead} · 落后 {work.behind} · {work.dirty} 个文件未提交</span>
            {work.cleanupReason && <span className="muted">{work.cleanupReason}</span>}
            <div className="git-tools-row">
              <Button disabled={busy} onClick={() => enter(work)}>{work.sessionId ? '进入会话' : '打开项目'}</Button>
              <Button disabled={busy} onClick={() => void window.nioma.projects.openInFileManager(work.id).catch((e) => setError(formatIpcError(e)))}>定位目录</Button>
              <Button disabled={busy} onClick={() => void inspect({ kind: 'compare', from: info.head, to: work.head, mergeBase: true })}>审阅差异</Button>
              <Button variant="primary" disabled={busy || work.running || !!work.dirty || work.merged || !info.branch}
                onClick={() => void act({ kind: 'integrate', id: work.id, hash: work.head }, '合入 ' + current + '？', work.branch + ' · ' + work.head.slice(0, 8) + ' 将合入当前分支，冲突需手动处理。')}>合入 {current}</Button>
              <Button variant="danger" disabled={busy || !work.removable} title="仅允许清理已合并、干净、未锁定、没有忽略文件和运行中任务的附加工作区"
                onClick={() => void act({ kind: 'cleanup', id: work.id, hash: work.head }, '清理工作区并归档项目？',
                  '将删除目录 ' + work.path + '。保留分支与历史会话，重新使用需恢复工作区。', true)}>清理工作区</Button>
            </div>
          </section>)}
        </>}
        {page === '贮藏' && <>
          <div className="git-tools-row">
            <Input aria-label="贮藏说明" placeholder="贮藏说明（可选）" value={message} onChange={setMessage} />
            <Button disabled={busy || status.clean} variant="primary" onClick={() => void act({ kind: 'stash', message },
              '贮藏当前改动？', '暂存、未暂存和未跟踪文件会移入贮藏，忽略文件不受影响。')}>贮藏改动</Button>
          </div>
          {!info.stashes.length && <p className="muted">还没有贮藏。</p>}
          {info.stashes.map((s) => <div className="git-tool-card" key={s.ref}>
            <strong>{s.ref} · {s.subject}</strong>
            <div className="git-tools-row">
              <Button disabled={busy} onClick={() => void inspect({ kind: 'stash', hash: s.hash })}>查看差异</Button>
              <Button disabled={busy} onClick={() => void act({ kind: 'apply', hash: s.hash }, '恢复 ' + s.ref + '？', '恢复工作区和暂存区，保留原贮藏。')}>恢复</Button>
              <Button variant="danger" disabled={busy} onClick={() => void act({ kind: 'drop', hash: s.hash }, '删除 ' + s.ref + '？', s.subject + ' 将从贮藏列表移除，无法直接撤销。', true)}>删除</Button>
            </div>
          </div>)}
        </>}
        {page === '分支管理' && <>
          {branches.map((b) => <section key={b.name} className="git-tool-card">
            <div className="git-tools-row">
              <strong>{b.name}{b.current ? ' · 当前' : ''}</strong>
              <Button disabled={busy} onClick={() => { setBranch(b.name); setName(b.name) }}>重命名</Button>
              {!b.current && b.hash && <>
                <Button disabled={busy} onClick={() => void inspect({ kind: 'compare', from: info.head, to: b.hash!, mergeBase: true })}>对比</Button>
                <Button disabled={busy} onClick={() => void act({ kind: 'merge', branch: b.name, hash: b.hash! }, '合并分支？', b.name + ' → ' + current)}>合并</Button>
                <Button variant="danger" disabled={busy} onClick={() => void act({ kind: 'delete', branch: b.name, hash: b.hash! }, '删除本地分支？', '仅删除已合并分支 ' + b.name + '，不影响远端。', true)}>删除</Button>
              </>}
            </div>
            {branch === b.name && <div className="git-tools-row"><Input aria-label="新名称" value={name} onChange={setName} />
              <Button disabled={busy || !name || name === b.name} onClick={() => void act({ kind: 'rename', branch, name }, '重命名分支？', b.name + ' → ' + name)}>保存名称</Button>
            </div>}
          </section>)}
          <strong>检出远端分支</strong>
          <div className="git-tools-row">
            <Select searchable aria-label="远端分支" placeholder="选择已获取的分支" value={track}
              options={info.tracking.map((value) => ({ value, label: value }))}
              onChange={(value) => { setTrack(value); setBranch(''); setName(value.split('/').slice(1).join('/')) }} />
            <Input aria-label="本地分支名称" placeholder="本地分支名称" value={branch ? '' : name} onChange={(v) => { setBranch(''); setName(v) }} />
            <Button disabled={busy || !track || !name || !!branch} onClick={() => void act({ kind: 'track', remoteRef: track, name }, '创建并切换本地分支？', name + ' 将跟踪 ' + track)}>检出</Button>
          </div>
        </>}
        {page === '远端' && <>
          {info.remotes.map((r) => <section className="git-tool-card" key={r.name}>
            <strong>{r.name}</strong><code>{r.url}</code>
            {r.pushUrl && r.pushUrl !== r.url && <code>独立推送地址 · {r.pushUrl}</code>}
            <div className="git-tools-row">
              <Button disabled={busy} onClick={() => { setEditing(true); setUrl(r.url); setName(r.name) }}>修改地址</Button>
              <Button variant="danger" disabled={busy} onClick={() => void act({ kind: 'remote-remove', name: r.name }, '移除远端 ' + r.name + '？', '移除本地配置与远端跟踪引用，服务器上的仓库不变。', true)}>移除</Button>
            </div>
          </section>)}
          <Input aria-label="远端名称" placeholder="origin" value={name} disabled={editing} onChange={setName} />
          <Input aria-label="远端地址" placeholder="仓库地址" value={url} onChange={setUrl} />
          <div className="git-tools-row">
            <Button variant="primary" disabled={busy || !name || !url} onClick={() => void act({ kind: editing ? 'remote-set' : 'remote-add', name, url },
              editing ? '修改远端地址？' : '添加远端？', name + ' → ' + url)}>保存远端</Button>
            {editing && <Button onClick={() => { setEditing(false); setName(''); setUrl('') }}>取消修改</Button>}
          </div>
          <section className="git-tool-card">
            <strong>强制推送 {current}</strong>
            <span className="muted">覆盖远端分支上不在本地的提交。使用 --force-with-lease，远端被别人更新过时会失败。</span>
            {!prefs.allowForcePush && <span className="muted">先在 设置 → Git 里允许强制推送。</span>}
            <div className="git-tools-row">
              <Button variant="danger" disabled={busy || !prefs.allowForcePush || !status.repo.hasRemote || status.repo.detached}
                onClick={() => void forcePush()}>强制推送</Button>
            </div>
          </section>
        </>}
        {page === '提交操作' && <>
          {operation && operation !== 'bisect' && <div className="git-tools-row">
            <strong>进行中 · {operation}</strong>
            <Button disabled={busy || status.counts.conflicted > 0} onClick={() => void act({ kind: 'continue', operation }, '继续 ' + operation + '？', '请先检查已暂存的解决结果。')}>继续</Button>
            <Button variant="danger" disabled={busy} onClick={() => void act({ kind: 'abort', operation }, '中止 ' + operation + '？', '将尝试恢复操作前状态，已完成的冲突编辑可能丢失。', true)}>中止</Button>
          </div>}
          <Button disabled={busy || !canUndo} onClick={() => void act({ kind: 'undo', head: info.head }, '撤销最近一次提交？',
            current + ' 将退回 ' + info.head.slice(0, 8) + ' 的第一父提交，改动留在暂存区。若已推送，建议改用反向提交。', true)}>撤销最近提交，保留改动</Button>
          <strong>选择提交</strong>
          <Select searchable aria-label="源提交" options={refs} value={from} onChange={setFrom} />
          <div className="git-tools-row">
            <Button disabled={busy || !from} onClick={() => void act({ kind: 'revert', hash: from }, '创建反向提交？', '在 ' + current + ' 上反向应用 ' + from.slice(0, 8))}>反向提交</Button>
            <Button disabled={busy || !from} onClick={() => void act({ kind: 'cherry-pick', hash: from }, '摘取提交？', '将 ' + from.slice(0, 8) + ' 应用到 ' + current)}>摘取提交</Button>
          </div>
          <strong>与另一个版本对比</strong>
          <Select searchable aria-label="目标提交" options={refs} value={to} onChange={setTo} />
          <Button disabled={busy || !from || !to || from === to} onClick={() => void inspect({ kind: 'compare', from, to })}>对比选中版本</Button>
        </>}
      </>}
    </div>
  </Modal>
}
