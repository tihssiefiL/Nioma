import { useEffect, useMemo, useState } from 'react'
import { useSetAtom, useAtomValue } from 'jotai'
import type { ExpertProfile, ProjectInfo } from '@nioma/protocol'
import { MAX_EXPERTS_PER_ANALYSIS, ANALYSIS_REQUIREMENT_LIMIT } from '@nioma/protocol'
import { Modal, Select, Textarea, notify } from '../ui'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import { ExpertPicker } from './ExpertPicker'

export interface AnalysisStartModalProps {
  open: boolean
  onClose: () => void
}

/**
 * 需求分析入口：选专家 + 写需求。
 *
 * 提交后立即创建会话并跳到那只会话，专家评估在后台跑——一轮评估是几次模型
 * 调用，不能让用户对着一个转圈的表单等。
 */
export function AnalysisStartModal({ open, onClose }: AnalysisStartModalProps): React.JSX.Element {
  const setMode = useSetAtom(modeAtom)
  const setSessions = useSetAtom(sessionsAtom)
  const setActiveSessionId = useSetAtom(activeSessionIdAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)

  const [experts, setExperts] = useState<ExpertProfile[] | null>(null)
  const [projects, setProjects] = useState<ProjectInfo[]>([])
  const [projectId, setProjectId] = useState<string>('')
  const [selected, setSelected] = useState<string[]>([])
  const [requirement, setRequirement] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void (async () => {
      try {
        const [list, projectList] = await Promise.all([
          window.nioma.analysis.experts.list(),
          window.nioma.projects.list(),
        ])
        if (cancelled) return
        setExperts(list.filter((expert) => expert.enabled))
        // 归档项目不出现在最近列表，这里也只列未归档的，避免新分析落到看不见的地方。
        const visible = projectList.filter((project) => !project.archived)
        setProjects(visible)
        setProjectId((current) => current || activeProjectId || visible[0]?.id || '')
      } catch (failure) {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, activeProjectId])

  const canSubmit = useMemo(
    () => Boolean(projectId) && selected.length > 0 && requirement.trim().length > 0 && !submitting,
    [projectId, selected, requirement, submitting],
  )

  function toggleExpert(id: string, checked: boolean): void {
    setSelected((current) => {
      if (checked) {
        if (current.includes(id) || current.length >= MAX_EXPERTS_PER_ANALYSIS) return current
        return [...current, id]
      }
      return current.filter((item) => item !== id)
    })
  }

  async function submit(): Promise<void> {
    if (!canSubmit) return
    setSubmitting(true)
    setError(null)
    try {
      const created = await window.nioma.analysis.create({
        projectId,
        requirement: requirement.trim(),
        expertIds: selected,
      })
      // 侧栏与主区都按会话记录走：先把新会话拉进来，再切过去。
      setSessions(await window.nioma.session.list())
      setMode('agent')
      setActiveSessionId(created.sessionId)
      setRequirement('')
      setSelected([])
      onClose()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
      notify.error({ title: '需求分析未能开始', description: formatIpcError(failure) })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="需求分析"
      description="选择专家并描述需求。专家会各自评估，再由协调者汇总成一份可审阅的实施计划；分析阶段不会修改项目文件。"
      size="lg"
      footer={
        <div className="analysis-start-footer">
          <button type="button" className="ghost" onClick={onClose} disabled={submitting}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => void submit()}
            disabled={!canSubmit}
            title={selected.length === 0 ? '至少选择一位专家' : undefined}
          >
            {submitting ? '正在开始…' : '开始分析'}
          </button>
        </div>
      }
    >
      <div className="analysis-start">
        <label className="analysis-field">
          <span className="analysis-field-label">项目</span>
          <Select
            options={projects.map((project) => ({ value: project.id, label: project.name }))}
            value={projectId}
            onChange={(value) => setProjectId(value)}
            placeholder={projects.length === 0 ? '还没有项目' : '选择项目'}
            disabled={submitting || projects.length === 0}
            aria-label="项目"
          />
        </label>

        <div className="analysis-field">
          <span className="analysis-field-label analysis-field-row">
            <span>参与专家</span>
            <span className="muted">
              已选 {selected.length} / {MAX_EXPERTS_PER_ANALYSIS}
            </span>
          </span>
          {experts === null ? (
            <p className="muted">正在读取专家配置…</p>
          ) : (
            <ExpertPicker
              experts={experts}
              selected={selected}
              onChange={setSelected}
              disabled={submitting}
            />
          )}
        </div>

        <label className="analysis-field">
          <span className="analysis-field-label analysis-field-row">
            <span>需求</span>
            <span className="muted">
              {requirement.trim().length}/{ANALYSIS_REQUIREMENT_LIMIT}
            </span>
          </span>
          <Textarea
            value={requirement}
            onChange={(value) => setRequirement(value)}
            placeholder="描述要解决的问题、预期结果和不做的事。写得具体一点，专家才能给出可用的分工建议。"
            rows={6}
            maxLength={ANALYSIS_REQUIREMENT_LIMIT}
            disabled={submitting}
          />
          <span className="analysis-field-hint muted">
            专家会各自独立评估，再由协调者汇总成实施计划；分析阶段不改动项目文件。
          </span>
        </label>

        {error ? <p className="analysis-error">{error}</p> : null}
      </div>
    </Modal>
  )
}
