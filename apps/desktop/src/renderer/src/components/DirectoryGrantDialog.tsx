import { useEffect, useMemo, useState } from 'react'
import type { DirectoryGrantInfo, DirectoryGrantPreviewItem, DirectoryGrantRequestView } from '@nioma/protocol'
import { Button, Checkbox, Modal, RadioGroup, notify } from '../ui'
import { bumpGrantsRevision } from '../atoms/interaction-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { redactHomePath } from '../lib/redact-path'

/**
 * 临时目录授权弹层（P0-B1）。
 *
 * 模型只能发起请求：真正授不授权、授哪些目录、只读还是读写、有效期多长，
 * 都由用户在这里决定。已登记项目只是候选项，不会被自动授权；也可以从原生
 * 选择器添加其他目录。主进程会在答复后按最新项目登记表裁决（B1.1）：
 * 命中已登记项目的只授只读，未登记 Git 仓库确认后才授写。
 */

interface RootOption {
  root: string
  name: string
  archived?: boolean
  picked?: boolean
}

export function DirectoryGrantDialog(): React.JSX.Element | null {
  const [queue, setQueue] = useState<DirectoryGrantRequestView[]>([])
  const [selected, setSelected] = useState<Record<string, boolean>>({})
  const [picked, setPicked] = useState<RootOption[]>([])
  const [mode, setMode] = useState<'read' | 'write'>('read')
  const [scope, setScope] = useState<'turn' | 'session'>('turn')
  const [confirmGit, setConfirmGit] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  /** 授权前预览（B1.1）：选中目录的实际权限与命中的受保护项目。 */
  const [previews, setPreviews] = useState<Record<string, DirectoryGrantPreviewItem>>({})

  // 事件驱动：新请求入队，已结束的请求出队。preload 不存在（测试/浏览器）时无订阅。
  useEffect(() => {
    const grants = window.nioma?.grants
    if (!grants) return
    const offRequested = grants.onRequested((request) => {
      setQueue((current) =>
        current.some((item) => item.id === request.id) ? current : [...current, request],
      )
      setSelected({})
      setPicked([])
      // 限定文件集合的授权只能是只读（主进程独立执行同一约束）。
      setMode(request.files && request.files.length > 0 ? 'read' : request.mode)
      setScope(request.scope)
      setConfirmGit(false)
      setError('')
    })
    const offSettled = grants.onSettled((notice) => {
      setQueue((current) => current.filter((item) => item.id !== notice.id))
    })
    return () => {
      offRequested()
      offSettled()
    }
  }, [])

  const request = queue[0] ?? null
  const options = useMemo<RootOption[]>(() => {
    if (!request) return []
    const known = request.candidates.map((item) => ({
      root: item.root,
      name: item.name,
      ...(item.archived ? { archived: true } : {}),
    }))
    const seen = new Set(known.map((item) => item.root))
    return [...known, ...picked.filter((item) => !seen.has(item.root))]
  }, [request, picked])

  const requestId = request?.id ?? null

  // 选中目录 / 权限变化时向主进程要一份预览：展示实际权限（可能被降级为只读）。
  useEffect(() => {
    if (!requestId) {
      setPreviews({})
      return
    }
    const roots = options.filter((item) => selected[item.root]).map((item) => item.root)
    const preview = window.nioma?.grants?.preview
    if (roots.length === 0 || !preview) {
      setPreviews({})
      return
    }
    let cancelled = false
    void preview(roots, mode, confirmGit)
      .then((items) => {
        if (cancelled) return
        const next: Record<string, DirectoryGrantPreviewItem> = {}
        for (const item of items) next[item.root] = item
        setPreviews(next)
      })
      .catch(() => {
        if (!cancelled) setPreviews({})
      })
    return () => {
      cancelled = true
    }
  }, [requestId, options, selected, mode, confirmGit])

  if (!request) return null
  const req = request
  /** 限定文件集合：只读，界面也不提供读写选项。 */
  const filesOnly = (req.files?.length ?? 0) > 0

  const chosenRoots = options.filter((item) => selected[item.root]).map((item) => item.root)

  async function pickDirectories(): Promise<void> {
    try {
      const result = await window.nioma.grants.pick()
      if (result.roots.length === 0) return
      setPicked((current) => {
        const next = [...current]
        for (const item of result.roots) {
          if (!next.some((option) => option.root === item.root)) {
            next.push({ root: item.root, name: item.name, picked: true })
          }
        }
        return next
      })
      setSelected((current) => {
        const next = { ...current }
        for (const item of result.roots) next[item.root] = true
        return next
      })
    } catch (cause) {
      setError(formatIpcError(cause, '无法打开目录选择器'))
    }
  }

  async function approve(): Promise<void> {
    if (busy) return
    if (chosenRoots.length === 0) {
      setError('至少选择一个目录；不选就点取消')
      return
    }
    setBusy(true)
    setError('')
    try {
      const before = await window.nioma.grants.list(req.sessionId).catch(() => [])
      await window.nioma.grants.respond(req.id, {
        decision: 'approved',
        roots: chosenRoots,
        mode: filesOnly ? 'read' : mode,
        scope,
        ...(mode === 'write' && confirmGit ? { confirmUnregisteredGit: true } : {}),
      })
      // 以主进程刚创建的授权为准：命中的项目保护会在这里体现（实际权限可能只读）。
      const after = await window.nioma.grants.list(req.sessionId).catch(() => [])
      const known = new Set(before.map((grant: DirectoryGrantInfo) => grant.id))
      const created = after.filter((grant: DirectoryGrantInfo) => !known.has(grant.id))
      const protectedGrants = created.filter((grant) => grant.protection)
      if (protectedGrants.length > 0) {
        notify.warn({
          title: '已授权，但实际权限受项目保护限制',
          description: protectedGrants
            .map((grant) => grant.protection?.message ?? '')
            .filter(Boolean)
            .join('；'),
          durationMs: 9000,
        })
      } else {
        notify.success({
          title: `已授权 ${created.length || chosenRoots.length} 个目录`,
          description: mode === 'write' ? '读写权限，仅本次会话有效' : '只读权限，仅本次会话有效',
        })
      }
      bumpGrantsRevision()
      setQueue((current) => current.filter((item) => item.id !== req.id))
    } catch (cause) {
      setError(formatIpcError(cause, '授权失败'))
    } finally {
      setBusy(false)
    }
  }

  async function deny(): Promise<void> {
    if (busy) return
    setBusy(true)
    try {
      await window.nioma.grants.respond(req.id, { decision: 'cancelled' })
      setQueue((current) => current.filter((item) => item.id !== req.id))
    } catch (cause) {
      setError(formatIpcError(cause, '取消失败'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      // 宿主发起的授权请求：点外面（比如去点侧栏菜单）不算答复。
      // 只有明确的「取消 / 授权所选目录」按钮才会结束这次请求。
      closeOnBackdrop={false}
      closeOnEscape={false}
      onClose={() => void deny()}
      title="申请访问目录"
      description={`用途：${req.purpose}`}
      size="md"
      footer={
        <div className="grant-actions">
          <Button variant="ghost" onClick={() => void deny()} disabled={busy}>
            取消
          </Button>
          <Button variant="ghost" onClick={() => void pickDirectories()} disabled={busy}>
            选择其他目录…
          </Button>
          <Button variant="primary" onClick={() => void approve()} disabled={busy}>
            授权所选目录
          </Button>
        </div>
      }
    >
      <div className="directory-grant-dialog">
        {req.files && req.files.length > 0 ? (
          <p className="muted">
            仅限以下文件：{req.files.join('、')}（只读取这些文件，不会读取所在目录的其他文件）
          </p>
        ) : null}

        <section className="directory-grant-options" aria-label="可授权目录">
          {options.length === 0 ? (
            <p className="muted">
              还没有已登记的项目。可以先到 Agent 标签导入项目，或点「选择其他目录…」。
            </p>
          ) : (
            <ul className="directory-grant-list">
              {options.map((option) => (
                <li
                  key={option.root}
                  className={`directory-grant-option${selected[option.root] ? ' is-selected' : ''}`}
                >
                  <Checkbox
                    checked={selected[option.root] === true}
                    onChange={(checked) =>
                      setSelected((current) => ({ ...current, [option.root]: checked }))
                    }
                    description={
                      <span className="directory-grant-path" title={redactHomePath(option.root)}>
                        {redactHomePath(option.root)}
                      </span>
                    }
                  >
                    <span className="directory-grant-name">
                      {option.name}
                      {option.archived ? '（已归档）' : ''}
                    </span>
                  </Checkbox>
                  {selected[option.root] && previews[option.root] ? (
                    <span
                      className="directory-grant-effective"
                      data-mode={previews[option.root]!.mode}
                    >
                      {previews[option.root]!.mode === 'write' ? '实际权限：读写' : '实际权限：只读'}
                      {previews[option.root]!.protection
                        ? ` —— ${previews[option.root]!.protection!.message}`
                        : ''}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="directory-grant-controls">
          <div className="directory-grant-field">
            <span className="directory-grant-label">访问权限</span>
            {filesOnly ? (
              <span className="directory-grant-readonly">只读：仅读取上面列出的文件，不能写入</span>
            ) : (
              <RadioGroup
                aria-label="访问权限"
                direction="horizontal"
                value={mode}
                onChange={(value) => setMode(value === 'write' ? 'write' : 'read')}
                options={[
                  { value: 'read', label: '只读' },
                  { value: 'write', label: '读写（会另行确认）' },
                ]}
              />
            )}
          </div>
          <div className="directory-grant-field">
            <span className="directory-grant-label">有效期</span>
            <RadioGroup
              aria-label="授权有效期"
              direction="horizontal"
              value={scope}
              onChange={(value) => setScope(value === 'session' ? 'session' : 'turn')}
              options={[
                { value: 'turn', label: '仅本轮' },
                { value: 'session', label: '本会话（重启后失效）' },
              ]}
            />
          </div>
          {mode === 'write' ? (
            <>
              <p className="directory-grant-note">
                已登记项目即使选择读写也只授只读，需要修改请使用「转交到项目」；包含项目的父目录同理。
              </p>
              <Checkbox checked={confirmGit} onChange={setConfirmGit}>
                我确认：若所选目录是未登记的 Git 仓库，可能存在未提交的工作，仍允许写入
              </Checkbox>
            </>
          ) : null}
        </section>

        <p className="muted directory-grant-note">
          授权只在主进程内存里，重启后失效；撤销后已进入对话历史的内容不会被清除。
        </p>

        {error ? <p className="alert error">{error}</p> : null}
      </div>
    </Modal>
  )
}
