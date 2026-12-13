import { useEffect, useMemo, useState } from 'react'
import {
  EXPERT_CATEGORY_LABELS,
  EXPERT_DESCRIPTION_LIMIT,
  EXPERT_NAME_LIMIT,
  EXPERT_READONLY_TOOLS,
  type ExpertCategory,
  type ExpertInput,
  type ExpertProfile,
  type ExpertWriteScope,
} from '@nioma/protocol'
import { Checkbox, CheckboxGroup, Input, Modal, Select, StringList, Textarea, confirm, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'
import { EXPERT_CATEGORY_OPTIONS, categoryRank, groupExpertsByCategory } from '../lib/expert-groups'

/** 表单草稿：与 ExpertInput 同形，但允许在编辑过程中是空串。 */
interface Draft {
  id?: string
  name: string
  description: string
  category: ExpertCategory
  systemPrompt: string
  capabilities: string[]
  limitations: string[]
  allowedTools: string[]
  writeScope: ExpertWriteScope
  enabled: boolean
  builtin: boolean
}

/** 工具名的中文说明：让「能用什么」可读，而不是一串英文标识符。 */
const TOOL_HINT: Record<string, string> = {
  read: '读文件',
  grep: '搜索文件内容',
  find: '按名查找文件',
  web_search: '联网搜索',
  web_fetch: '抓取网页',
  skill: '调用技能',
}

const TOOL_OPTIONS = EXPERT_READONLY_TOOLS.map((tool) => ({
  value: tool,
  label: tool,
  description: TOOL_HINT[tool] ?? undefined,
}))

function toDraft(expert?: ExpertProfile): Draft {
  if (!expert) {
    return {
      name: '',
      description: '',
      category: 'general',
      systemPrompt: '',
      capabilities: [],
      limitations: [],
      allowedTools: ['read', 'grep', 'find'],
      writeScope: 'readonly',
      enabled: true,
      builtin: false,
    }
  }
  return {
    id: expert.id,
    name: expert.name,
    description: expert.description,
    category: expert.category,
    systemPrompt: expert.systemPrompt,
    capabilities: [...expert.capabilities],
    limitations: [...expert.limitations],
    allowedTools: [...expert.allowedTools],
    writeScope: expert.writeScope,
    enabled: expert.enabled,
    builtin: Boolean(expert.builtin),
  }
}

function toInput(draft: Draft): ExpertInput {
  return {
    ...(draft.id ? { id: draft.id } : {}),
    name: draft.name.trim(),
    description: draft.description.trim(),
    category: draft.category,
    systemPrompt: draft.systemPrompt.trim(),
    capabilities: draft.capabilities.map((item) => item.trim()).filter(Boolean),
    limitations: draft.limitations.map((item) => item.trim()).filter(Boolean),
    allowedTools: draft.allowedTools,
    writeScope: draft.writeScope,
    enabled: draft.enabled,
  }
}

/**
 * 专家（数字员工）管理。
 *
 * 此前只有读接口接到界面：入口里的「设置 → 专家」指向一个不存在的分区，
 * 用户既不能停用不相关的内置角色，也不能新建贴合自己项目的角色。这个面板补上
 * 写路径，并把「分析阶段只读」写进工具选项——可选工具就是实际生效的工具。
 */
export function ExpertPanel(): React.JSX.Element {
  const [experts, setExperts] = useState<ExpertProfile[] | null>(null)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    void refresh()
  }, [])

  async function refresh(): Promise<void> {
    try {
      setExperts(await window.nioma.analysis.experts.list())
      setError('')
    } catch (failure) {
      setError(formatIpcError(failure, '读取专家配置失败'))
    }
  }

  async function persist(input: ExpertInput): Promise<void> {
    setSaving(true)
    try {
      await window.nioma.analysis.experts.save(input)
      await refresh()
      setDraft(null)
      setError('')
    } catch (failure) {
      const message = formatIpcError(failure, '保存失败')
      setError(message)
      notify.error({ title: '专家未能保存', description: message })
    } finally {
      setSaving(false)
    }
  }

  async function toggleEnabled(expert: ExpertProfile, enabled: boolean): Promise<void> {
    await persist({ ...toInput(toDraft(expert)), enabled })
  }

  async function remove(expert: ExpertProfile): Promise<void> {
    const ok = await confirm({
      title: `删除「${expert.name}」？`,
      content: '只影响之后新建的分析；已经产生的提案与计划不会改变。',
      okText: '删除',
      tone: 'danger',
    })
    if (!ok) return
    try {
      await window.nioma.analysis.experts.remove(expert.id)
      await refresh()
    } catch (failure) {
      setError(formatIpcError(failure, '删除失败'))
    }
  }

  // 组内按分类排序：内置/自定义是「谁维护的」，分类是「它属于哪一类」，两个维度分开看。
  const groups = useMemo(() => {
    const sorted = [...(experts ?? [])].sort(
      (a, b) => categoryRank(a.category) - categoryRank(b.category),
    )
    return {
      builtin: sorted.filter((expert) => expert.builtin),
      custom: sorted.filter((expert) => !expert.builtin),
    }
  }, [experts])

  /** 顶部只说一个总数看不出「哪一类缺人」，按分类给启用/总数更容易判断该启用谁。 */
  const categorySummary = useMemo(() => {
    const list = experts ?? []
    const enabled = list.filter((expert) => expert.enabled).length
    const parts = groupExpertsByCategory(list).map(
      (group) => `${group.label} ${group.experts.filter((expert) => expert.enabled).length}/${group.experts.length}`,
    )
    return `当前启用 ${enabled}/${list.length}${parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}`
  }, [experts])

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>专家</h2>
          <p className="muted">
            需求分析里参与评估的角色。分析阶段一律只读：可以读代码与搜索，不会修改项目文件。
            {experts ? ` ${categorySummary}。` : ''}
          </p>
        </div>
        <button type="button" className="primary" onClick={() => setDraft(toDraft())}>
          新建专家
        </button>
      </header>

      {error ? <div className="alert error">{error}</div> : null}

      {experts === null ? (
        <p className="muted">正在读取专家配置…</p>
      ) : experts.length === 0 ? (
        <div className="empty">
          <p>还没有专家。</p>
          <p className="muted">新建一位角色，或等待内置模板重新种入。</p>
        </div>
      ) : (
        <>
          <ExpertGroup
            title="内置模板"
            hint="可停用、可编辑内容；不能删除。编辑过的条目不会被模板升级覆盖。"
            experts={groups.builtin}
            onToggle={toggleEnabled}
            onEdit={(expert) => setDraft(toDraft(expert))}
          />
          <ExpertGroup
            title="自定义"
            hint="按你的项目与技术栈写的角色。"
            experts={groups.custom}
            onToggle={toggleEnabled}
            onEdit={(expert) => setDraft(toDraft(expert))}
            onRemove={remove}
          />
        </>
      )}

      <Modal
        open={draft !== null}
        onClose={() => setDraft(null)}
        title={draft?.id ? '编辑专家' : '新建专家'}
        description="角色指令决定它关注什么；工具列表决定它能看什么。分析阶段不会获得写权限。"
        size="lg"
        footer={
          <>
            <button type="button" className="ui-button ui-button-ghost" onClick={() => setDraft(null)}>
              取消
            </button>
            <button
              type="button"
              className="ui-button ui-button-primary"
              disabled={
                saving ||
                !draft ||
                !draft.name.trim() ||
                !draft.description.trim() ||
                !draft.systemPrompt.trim()
              }
              onClick={() => {
                if (draft) void persist(toInput(draft))
              }}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </>
        }
      >
        {draft ? (
          <div className="expert-form">
            <label className="analysis-field">
              <span className="analysis-field-label">名称</span>
              <Input
                value={draft.name}
                onChange={(value) => setDraft({ ...draft, name: value })}
                maxLength={EXPERT_NAME_LIMIT}
                placeholder="如：前端与交互专家"
                disabled={saving}
              />
            </label>

            <label className="analysis-field">
              <span className="analysis-field-label">角色说明</span>
              <Input
                value={draft.description}
                onChange={(value) => setDraft({ ...draft, description: value })}
                maxLength={EXPERT_DESCRIPTION_LIMIT}
                placeholder="一句话说清它负责什么、不负责什么"
                disabled={saving}
              />
            </label>

            <label className="analysis-field">
              <span className="analysis-field-label">分类</span>
              <Select
                options={EXPERT_CATEGORY_OPTIONS}
                value={draft.category}
                onChange={(value) => {
                  if (value) setDraft({ ...draft, category: value as ExpertCategory })
                }}
                disabled={saving || draft.builtin}
                aria-label="分类"
              />
              <span className="analysis-field-hint muted">
                {draft.builtin
                  ? '内置模板的分类随模板定义，不单独修改。'
                  : '只影响选择列表与设置页的分组，不参与推荐打分。'}
              </span>
            </label>

            <label className="analysis-field">
              <span className="analysis-field-label">角色指令</span>
              <Textarea
                value={draft.systemPrompt}
                onChange={(value) => setDraft({ ...draft, systemPrompt: value })}
                rows={6}
                placeholder="像给新同事交代职责一样写：先读什么、关注什么、不要做什么。"
                disabled={saving}
              />
            </label>

            <div className="analysis-field">
              <span className="analysis-field-label">能力标签</span>
              <StringList
                value={draft.capabilities}
                onChange={(capabilities) => setDraft({ ...draft, capabilities })}
                placeholder="如 frontend"
                addLabel="添加标签"
                disabled={saving}
              />
              <span className="analysis-field-hint muted">
                用于输入需求后推荐阵容：标签命中越多的专家越可能被预选。
              </span>
            </div>

            <div className="analysis-field">
              <span className="analysis-field-label">已知不擅长</span>
              <StringList
                value={draft.limitations}
                onChange={(limitations) => setDraft({ ...draft, limitations })}
                placeholder="如 不做数据库性能评估"
                addLabel="添加一项"
                disabled={saving}
              />
            </div>

            <div className="analysis-field">
              <span className="analysis-field-label">可用工具</span>
              <CheckboxGroup
                options={TOOL_OPTIONS}
                value={draft.allowedTools}
                onChange={(allowedTools) => setDraft({ ...draft, allowedTools })}
                disabled={saving || draft.builtin}
                aria-label="可用工具"
              />
              {draft.builtin ? (
                <span className="analysis-field-hint muted">
                  内置模板的工具集不可改：它是模板的一部分，改动等于换了一个角色。
                </span>
              ) : null}
            </div>

            <Checkbox
              checked={draft.enabled}
              onChange={(enabled) => setDraft({ ...draft, enabled })}
              disabled={saving}
              description="停用后不出现在新建分析的选择列表里，历史会话不受影响。"
            >
              可被新的分析选择
            </Checkbox>
          </div>
        ) : null}
      </Modal>
    </section>
  )
}

function ExpertGroup({
  title,
  hint,
  experts,
  onToggle,
  onEdit,
  onRemove,
}: {
  title: string
  hint: string
  experts: ExpertProfile[]
  onToggle: (expert: ExpertProfile, enabled: boolean) => Promise<void>
  onEdit: (expert: ExpertProfile) => void
  onRemove?: (expert: ExpertProfile) => Promise<void>
}): React.JSX.Element {
  if (experts.length === 0) return <></>
  return (
    <div className="expert-admin-group">
      <div className="expert-admin-group-head">
        <h3>{title}</h3>
        <p className="muted">{hint}</p>
      </div>
      <div className="expert-admin-list">
        {experts.map((expert) => (
          <article
            key={expert.id}
            className={`expert-admin-card${expert.enabled ? '' : ' is-disabled'}`}
          >
            <div className="expert-admin-main">
              <div className="expert-admin-title">
                <strong>{expert.name}</strong>
                <span className="badge expert-admin-category">
                  {EXPERT_CATEGORY_LABELS[expert.category] ?? '通用'}
                </span>
                {expert.builtin ? <span className="badge">内置</span> : null}
                {expert.enabled ? null : <span className="badge">已停用</span>}
              </div>
              <p className="expert-admin-desc">{expert.description || '未填写说明'}</p>
              <p className="muted expert-admin-meta">
                能力：{expert.capabilities.length > 0 ? expert.capabilities.join(' · ') : '未声明'}
                {'　'}工具：{expert.allowedTools.length > 0 ? expert.allowedTools.join(' · ') : '未声明'}
              </p>
            </div>
            <div className="expert-admin-actions">
              <Checkbox
                checked={expert.enabled}
                onChange={(enabled) => void onToggle(expert, enabled)}
                aria-label={`${expert.name} 是否可被选择`}
              >
                启用
              </Checkbox>
              <button type="button" onClick={() => onEdit(expert)}>
                编辑
              </button>
              {onRemove ? (
                <button type="button" className="danger" onClick={() => void onRemove(expert)}>
                  删除
                </button>
              ) : null}
            </div>
          </article>
        ))}
      </div>
    </div>
  )
}
