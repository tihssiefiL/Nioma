import { useEffect, useMemo, useState } from 'react'
import { useSetAtom, useAtomValue } from 'jotai'
import type { ChannelPublic, ExpertProfile, ProjectInfo, ProjectStack } from '@nioma/protocol'
import { MAX_EXPERTS_PER_ANALYSIS, ANALYSIS_REQUIREMENT_LIMIT } from '@nioma/protocol'
import { Modal, Select, Textarea, notify } from '../ui'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { appViewAtom, settingsSectionAtom } from '../atoms/app-view-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import { recommendExperts } from '../lib/expert-match'
import { ExpertPicker } from './ExpertPicker'
import { ModelSelector } from './ModelSelector'

export interface AnalysisStartModalProps {
  open: boolean
  onClose: () => void
}

/**
 * 需求分析入口：先写需求，再看建议阵容。
 *
 * 顺序是有意的：用户不该在还没说清要做什么之前先决定「该找哪位专家」。需求
 * 写完后按能力标签推荐一个默认阵容，用户可改；专家选人不再挡在需求前面。
 *
 * 提交后立即创建会话并跳到那只会话，专家评估在后台跑——一轮评估是几次模型
 * 调用，不能让用户对着一个转圈的表单等。
 */
export function AnalysisStartModal({ open, onClose }: AnalysisStartModalProps): React.JSX.Element {
  const setMode = useSetAtom(modeAtom)
  const setSessions = useSetAtom(sessionsAtom)
  const setActiveSessionId = useSetAtom(activeSessionIdAtom)
  const setAppView = useSetAtom(appViewAtom)
  const setSettingsSection = useSetAtom(settingsSectionAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)

  const [experts, setExperts] = useState<ExpertProfile[] | null>(null)
  const [projects, setProjects] = useState<ProjectInfo[]>([])
  const [projectId, setProjectId] = useState<string>('')
  const [channels, setChannels] = useState<ChannelPublic[] | null>(null)
  /** null 表示跟随默认渠道（渠道列表第一个）；用户选过之后固定。 */
  const [channelId, setChannelId] = useState<string | null>(null)
  const [modelId, setModelId] = useState<string | null>(null)
  /** null 表示跟随推荐；用户手动增删后变为固定选择。 */
  const [manualSelection, setManualSelection] = useState<string[] | null>(null)
  const [requirement, setRequirement] = useState('')
  /** 项目技术栈画像：推荐阵容的第二路信号，读不到时退回只看需求。 */
  const [stack, setStack] = useState<ProjectStack | null>(null)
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

  // 渠道列表单独加载：模型选择是可选增强，拉取失败不该阻塞创建。
  useEffect(() => {
    if (!open) return
    let cancelled = false
    void window.nioma.channels
      .list()
      .then((list) => {
        if (!cancelled) setChannels(list)
      })
      .catch(() => {
        if (!cancelled) setChannels([])
      })
    return () => {
      cancelled = true
    }
  }, [open])

  // 项目画像单独加载：它是推荐的增强信号，读失败不该挡住创建分析。
  // 换项目就重读——画像是项目级事实，沿用上一个项目的栈会把阵容推错。
  useEffect(() => {
    if (!open || !projectId) {
      setStack(null)
      return
    }
    let cancelled = false
    void window.nioma.analysis.experts
      .projectStack(projectId)
      .then((result) => {
        if (!cancelled) setStack(result)
      })
      .catch(() => {
        if (!cancelled) setStack(null)
      })
    return () => {
      cancelled = true
    }
  }, [open, projectId])

  const enabledExperts = useMemo(() => experts ?? [], [experts])
  const recommendations = useMemo(
    () => recommendExperts(requirement, enabledExperts, stack ?? undefined),
    [requirement, enabledExperts, stack],
  )
  const recommended = useMemo(() => recommendations.map((item) => item.id), [recommendations])
  /** 卡片上的「为什么推荐」：命中的需求词与项目栈事实。 */
  const reasons = useMemo(
    () => Object.fromEntries(recommendations.map((item) => [item.id, item.reasons])),
    [recommendations],
  )
  const selected = manualSelection ?? recommended
  const selectedExperts = useMemo(
    () => enabledExperts.filter((expert) => selected.includes(expert.id)),
    [enabledExperts, selected],
  )

  /** 提交按钮为什么不能点：一次说清缺什么，而不是给一个没有理由的置灰按钮。 */
  const blocker = useMemo(() => {
    if (projects.length === 0) return '先导入项目'
    if (!projectId) return '先选择项目'
    if (!requirement.trim()) return '先写需求'
    if (selected.length === 0) return enabledExperts.length === 0 ? '先启用专家' : '至少选择一位专家'
    return null
  }, [projects.length, projectId, requirement, selected.length, enabledExperts.length])

  const canSubmit = !blocker && !submitting

  // 没选时跟随默认渠道，与服务端的缺省规则一致；选过就固定。
  const effectiveChannelId = channelId ?? channels?.[0]?.id ?? null
  const effectiveChannel = channels?.find((channel) => channel.id === effectiveChannelId)
  const effectiveModelId =
    modelId ??
    (channelId && effectiveChannel ? (effectiveChannel.models[0] ?? null) : null)

  function toggleExpert(id: string, checked: boolean): void {
    const next = checked
      ? selected.includes(id) || selected.length >= MAX_EXPERTS_PER_ANALYSIS
        ? selected
        : [...selected, id]
      : selected.filter((item) => item !== id)
    setManualSelection(next)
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
        // 未选时交给服务端缺省（渠道列表第一个）；选了就锁定到这次分析。
        ...(channelId && effectiveChannelId
          ? { channelId: effectiveChannelId, ...(effectiveModelId ? { modelId: effectiveModelId } : {}) }
          : {}),
      })
      // 侧栏与主区都按会话记录走：先把新会话拉进来，再切过去。
      setSessions(await window.nioma.session.list())
      setMode('agent')
      setActiveSessionId(created.sessionId)
      setRequirement('')
      setManualSelection(null)
      onClose()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
      notify.error({ title: '需求分析未能开始', description: formatIpcError(failure) })
    } finally {
      setSubmitting(false)
    }
  }

  function openExpertSettings(): void {
    onClose()
    setSettingsSection('experts')
    setAppView('settings')
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="需求分析"
      description="先写清要解决什么，再选谁来评。专家会各自评估，再由协调者汇总成一份可审阅的实施计划；分析阶段不会修改项目文件。"
      size="lg"
      footer={
        <div className="analysis-start-footer">
          {blocker ? <span className="muted">{blocker}</span> : null}
          <button type="button" className="ghost" onClick={onClose} disabled={submitting}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => void submit()}
            disabled={!canSubmit}
            title={blocker ?? undefined}
          >
            {submitting ? '正在开始…' : '开始分析'}
          </button>
        </div>
      }
    >
      <div className="analysis-start">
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
          <span className="analysis-field-label">模型</span>
          <ModelSelector
            channels={channels}
            selectedChannelId={effectiveChannelId}
            selectedModelId={effectiveModelId}
            disabled={submitting}
            onSelect={(nextChannelId, nextModelId) => {
              setChannelId(nextChannelId)
              setModelId(nextModelId)
            }}
          />
          <span className="analysis-field-hint muted">
            专家评估与计划汇总都用这个模型；一次分析会有多次调用，模型质量直接影响结论。
          </span>
        </div>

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
            <>
              <ExpertPicker
                experts={experts}
                selected={selected}
                recommendedIds={recommended}
                reasons={reasons}
                onChange={(next) => setManualSelection(next)}
                onManage={openExpertSettings}
                disabled={submitting}
              />
              <span className="analysis-field-hint muted">
                {manualSelection !== null
                  ? '已按你的选择固定阵容；清空需求或点「恢复推荐」可回到建议阵容。'
                  : recommended.length > 0
                    ? stack && stack.signals.length > 0
                      ? '按需求关键词与项目实际技术栈建议了这几位，卡片上写了依据，可以改。'
                      : '根据需求里的关键词建议了这几位，可以改。'
                    : '还没有可推荐的阵容：勾选你想让谁参与。'}
                {manualSelection !== null && recommended.length > 0 ? (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => setManualSelection(null)}
                      disabled={submitting}
                    >
                      恢复推荐
                    </button>
                  </>
                ) : null}
              </span>
              {selectedExperts.length > 0 ? (
                <p className="muted analysis-start-roster">
                  参与：{selectedExperts.map((expert) => expert.name).join('、')}
                </p>
              ) : null}
            </>
          )}
        </div>

        {error ? <p className="analysis-error">{error}</p> : null}
      </div>
    </Modal>
  )
}
