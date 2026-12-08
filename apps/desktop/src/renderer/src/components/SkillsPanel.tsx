import { useEffect, useMemo, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import type {
  ProjectInfo,
  SkillDetail,
  SkillImportPreview,
  SkillInfo,
  SkillSource,
} from '@nioma/protocol'
import { Checkbox, Input, Modal, Select, Upload, confirm, notify } from '../ui'
import { refreshSkillsAtom, skillsSnapshotAtom } from '../atoms/skill-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { detectLanguage } from '../lib/syntax-highlight'
import { CodeBlock, MarkdownPreview } from './FilePreview'

const SOURCE_LABEL: Record<SkillSource, string> = {
  builtin: '内置',
  user: '用户',
  'project-legacy': '项目遗留',
}

function formatLastUsed(at: number): string {
  const date = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

interface ImportDraft {
  preview: SkillImportPreview
  global: boolean
  projectIds: string[]
  /** 同名冲突的处理方式；builtin 冲突只能改名。 */
  policy: 'rename' | 'overwrite'
  newName: string
  busy: boolean
}

interface EditDraft {
  name: string
  category: string
  /** 逗号分隔的标签文本，保存时拆分。 */
  tags: string
  busy: boolean
}

function formatBytes(size: number): string {
  return size >= 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`
}

/** 详情元信息行（label/value 布局）。 */
function DetailRow({
  label,
  value,
  mono,
}: {
  label: string
  value: string
  mono?: boolean
}): React.JSX.Element {
  return (
    <div className="skill-detail-row">
      <span className="skill-detail-label">{label}</span>
      <span className={`skill-detail-value${mono ? ' mono' : ''}`}>{value}</span>
    </div>
  )
}

/**
 * 技能库管理页：唯一实体层（内置 + 用户），项目/对话只做引用。
 *
 * 导入是「解析 → 全文预览 → 确认安装」三段：预览定位为 prompt 注入审查，
 * 用户必须看到将要进入上下文的完整正文后才落盘；任何失败/取消都不写盘。
 */
export function SkillsPanel(): React.JSX.Element {
  const skills = useAtomValue(skillsSnapshotAtom).skills
  const setSkillsSnapshot = useSetAtom(skillsSnapshotAtom)
  const refreshSkills = useSetAtom(refreshSkillsAtom)
  const [projects, setProjects] = useState<ProjectInfo[]>([])
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [draft, setDraft] = useState<ImportDraft | null>(null)
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null)
  const [detail, setDetail] = useState<{ name: string; data: SkillDetail | null } | null>(null)
  const [detailTab, setDetailTab] = useState<'body' | 'files'>('body')
  const [resourceView, setResourceView] = useState<{ path: string; content: string } | null>(null)
  const [resourceBusy, setResourceBusy] = useState(false)
  const [migrating, setMigrating] = useState(false)
  const [busyName, setBusyName] = useState<string | null>(null)

  useEffect(() => {
    void refreshSkills().catch(() => undefined)
    void window.nioma.projects
      .list()
      .then(setProjects)
      .catch(() => undefined)
  }, [refreshSkills])

  const categories = useMemo(
    () => [...new Set(skills.map((s) => s.category).filter((c): c is string => Boolean(c)))].sort(),
    [skills],
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return skills.filter((skill) => {
      if (category && skill.category !== category) return false
      if (!q) return true
      return (
        skill.name.toLowerCase().includes(q) ||
        skill.description.toLowerCase().includes(q) ||
        (skill.tags ?? []).some((tag) => tag.toLowerCase().includes(q))
      )
    })
  }, [skills, query, category])

  // 当前是否处于筛选态：筛选时不渲染空组的提示文案，否则每次搜索都会
  // 在旁边冒出一段“还没有自己的技能”。
  const filtering = query.trim() !== '' || category !== ''

  /** 按来源分组：内置只读、用户可管理、遗留待迁移。 */
  const groups = useMemo(
    () => ({
      user: filtered.filter((skill) => skill.source === 'user'),
      builtin: filtered.filter((skill) => skill.source === 'builtin'),
      legacy: filtered.filter((skill) => skill.source === 'project-legacy'),
    }),
    [filtered],
  )

  async function startImport(file: File): Promise<void> {
    const path = window.nioma.files.getPathForFile(file)
    if (!path) {
      notify.error({ title: '无法读取文件路径', description: '请重试，或把文件放到本地磁盘后再选择。' })
      return
    }
    try {
      const preview = await window.nioma.skills.importParse(path)
      setDraft({
        preview,
        global: true,
        projectIds: [],
        policy: 'rename',
        newName: '',
        busy: false,
      })
    } catch (cause) {
      notify.error({ title: '技能文件校验失败', description: formatIpcError(cause) })
    }
  }

  async function installDraft(): Promise<void> {
    if (!draft || draft.busy) return
    const { preview } = draft
    if (preview.conflict !== 'none' && draft.policy === 'rename' && !draft.newName.trim()) {
      notify.warn({ title: '请填写新名称', description: '同名冲突时改名安装需要一个不同的技能名。' })
      return
    }
    setDraft({ ...draft, busy: true })
    try {
      const installed = await window.nioma.skills.importInstall({
        path: preview.sourcePath,
        global: draft.global,
        projectIds: draft.projectIds,
        ...(preview.conflict !== 'none'
          ? {
              conflict: draft.policy,
              ...(draft.policy === 'rename' ? { newName: draft.newName.trim() } : {}),
            }
          : {}),
      })
      notify.success({
        title: `已安装技能 ${installed.name}`,
        description: draft.global ? '已全局启用，所有 Agent 会话可见。' : '未全局启用，可在项目或会话中引用。',
      })
      setDraft(null)
      void refreshSkills().catch(() => undefined)
    } catch (cause) {
      notify.error({ title: '安装失败', description: formatIpcError(cause) })
      setDraft((current) => (current ? { ...current, busy: false } : current))
    }
  }

  async function toggleGlobal(skill: SkillInfo, checked: boolean): Promise<void> {
    setBusyName(skill.name)
    // 乐观更新：开关态立即反映，避免受控 Checkbox 在 IPC 往返间回跳闪烁；
    // 失败回滚，成功后 refreshSkills 与宿主真相对账。
    const patch = (global: boolean) => (current: { skills: SkillInfo[]; loaded: boolean }) => ({
      ...current,
      skills: current.skills.map((item) =>
        item.name === skill.name && item.source === skill.source ? { ...item, global } : item,
      ),
    })
    setSkillsSnapshot(patch(checked))
    try {
      await window.nioma.skills.setGlobal(skill.name, checked)
    } catch (cause) {
      setSkillsSnapshot(patch(!checked))
      notify.error({ title: '切换全局启用失败', description: formatIpcError(cause) })
    } finally {
      setBusyName(null)
      void refreshSkills().catch(() => undefined)
    }
  }

  async function removeSkill(skill: SkillInfo): Promise<void> {
    const ok = await confirm({
      title: `删除技能 ${skill.name}`,
      content: '将删除技能文件，并清理所有项目引用与会话指定。此操作不可撤销。',
      tone: 'danger',
      okText: '删除',
    })
    if (!ok) return
    setBusyName(skill.name)
    try {
      await window.nioma.skills.remove(skill.name)
      notify.success({ title: `已删除技能 ${skill.name}` })
    } catch (cause) {
      notify.error({ title: '删除失败', description: formatIpcError(cause) })
    } finally {
      setBusyName(null)
      void refreshSkills().catch(() => undefined)
    }
  }

  /** 遗留项目技能迁入库：走同一条导入管线（预览 + 确认），原目录保留只读。 */
  async function migrateLegacy(skill: SkillInfo): Promise<void> {
    try {
      const preview = await window.nioma.skills.importParse(skill.location)
      setDraft({
        preview,
        global: true,
        projectIds: [],
        policy: 'rename',
        newName: '',
        busy: false,
      })
    } catch (cause) {
      notify.error({ title: '迁移失败', description: formatIpcError(cause) })
    }
  }

  /** 批量迁移：逐个走导入管线；同名冲突跳过并汇报，不静默覆盖。 */
  async function migrateAllLegacy(): Promise<void> {
    const legacy = skills.filter((skill) => skill.source === 'project-legacy')
    if (legacy.length === 0 || migrating) return
    const ok = await confirm({
      title: `迁移 ${legacy.length} 个遗留技能`,
      content:
        '将逐个导入技能库（默认全局启用），原项目目录保留只读。与库内或内置同名的会跳过并汇报。',
      okText: '开始迁移',
    })
    if (!ok) return
    setMigrating(true)
    const migrated: string[] = []
    const skipped: string[] = []
    try {
      for (const skill of legacy) {
        try {
          const preview = await window.nioma.skills.importParse(skill.location)
          if (preview.conflict !== 'none') {
            skipped.push(skill.name)
            continue
          }
          await window.nioma.skills.importInstall({ path: skill.location, global: true })
          migrated.push(skill.name)
        } catch {
          skipped.push(skill.name)
        }
      }
      if (skipped.length === 0) {
        notify.success({ title: `已迁移 ${migrated.length} 个技能入库` })
      } else {
        notify.warn({
          title: `迁移完成：${migrated.length} 个入库，${skipped.length} 个跳过`,
          description: `跳过（同名冲突或校验失败）：${skipped.join('、')}。可用单个「迁入库」改名安装。`,
        })
      }
    } finally {
      setMigrating(false)
      void refreshSkills().catch(() => undefined)
    }
  }

  /** 只读详情：安装后随时复查全文（注入审计），含资源清单。 */
  async function openDetail(skill: SkillInfo): Promise<void> {
    setDetail({ name: skill.name, data: null })
    setDetailTab('body')
    setResourceView(null)
    try {
      const data = await window.nioma.skills.detail(skill.name)
      setDetail((current) => (current?.name === skill.name ? { name: skill.name, data } : current))
    } catch (cause) {
      notify.error({ title: '读取详情失败', description: formatIpcError(cause) })
      setDetail(null)
    }
  }

  /** 资源内容预览：宿主 mediated 只读，与 Agent 运行时同一条读取链路。 */
  async function openResource(path: string): Promise<void> {
    if (!detail || resourceBusy) return
    setResourceBusy(true)
    try {
      const content = await window.nioma.skills.readResource(detail.name, path)
      setResourceView({ path, content })
    } catch (cause) {
      notify.error({ title: '读取资源失败', description: formatIpcError(cause) })
    } finally {
      setResourceBusy(false)
    }
  }

  async function saveMeta(): Promise<void> {
    if (!editDraft || editDraft.busy) return
    setEditDraft({ ...editDraft, busy: true })
    try {
      await window.nioma.skills.setMeta(editDraft.name, {
        category: editDraft.category.trim(),
        tags: editDraft.tags
          .split(/[,，]/)
          .map((tag) => tag.trim())
          .filter(Boolean),
      })
      notify.success({ title: `已更新 ${editDraft.name} 的分类与标签` })
      setEditDraft(null)
    } catch (cause) {
      notify.error({ title: '保存失败', description: formatIpcError(cause) })
      setEditDraft((current) => (current ? { ...current, busy: false } : current))
      return
    }
    void refreshSkills().catch(() => undefined)
  }

  /** 单行技能：来源由所在分组表达，行内不再重复徽标。 */
  function skillRow(skill: SkillInfo): React.JSX.Element {
    return (
      <li key={`${skill.source}:${skill.name}`} className="skill-item">
        <div className="skill-item-main">
          <div className="skill-name">
            {skill.name}
            {skill.category ? <span className="skill-category">{skill.category}</span> : null}
            {skill.stale ? <span className="skill-stale">30 天未用</span> : null}
          </div>
          <div className="skill-desc">{skill.description || '（无描述）'}</div>
          <div className="skill-usage">
            {skill.usage
              ? `已用 ${skill.usage.count} 次 · 最近 ${formatLastUsed(skill.usage.lastUsed)}`
              : '未使用'}
            {skill.resources && skill.resources.length > 0
              ? ` · ${skill.resources.length} 个资源`
              : ''}
          </div>
        </div>
        <div className="skill-item-actions">
          <button type="button" className="ghost" onClick={() => void openDetail(skill)}>
            详情
          </button>
          {skill.source === 'user' ? (
            <>
              <Checkbox
                checked={skill.global}
                disabled={busyName === skill.name}
                onChange={(checked) => void toggleGlobal(skill, checked)}
                aria-label={`全局启用 ${skill.name}`}
              >
                全局启用
              </Checkbox>
              <button
                type="button"
                className="ghost"
                disabled={busyName === skill.name}
                onClick={() =>
                  setEditDraft({
                    name: skill.name,
                    category: skill.category ?? '',
                    tags: (skill.tags ?? []).join(', '),
                    busy: false,
                  })
                }
              >
                分类
              </button>
              <button
                type="button"
                className="ghost danger"
                disabled={busyName === skill.name}
                onClick={() => void removeSkill(skill)}
              >
                删除
              </button>
            </>
          ) : skill.source === 'builtin' ? (
            <Checkbox
              checked={skill.global}
              disabled={busyName === skill.name}
              onChange={(checked) => void toggleGlobal(skill, checked)}
              aria-label={`全局启用 ${skill.name}`}
            >
              全局启用
            </Checkbox>
          ) : (
            <>
              <span className="muted skill-fixed-note">随项目自动可见</span>
              <button
                type="button"
                className="ghost"
                disabled={busyName === skill.name}
                onClick={() => void migrateLegacy(skill)}
              >
                迁入库
              </button>
            </>
          )}
        </div>
      </li>
    )
  }

  const conflict = draft?.preview.conflict ?? 'none'

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>技能库</h2>
          <p className="muted">
            技能实体只存一份：内置技能随应用分发（只读），上传的技能存
            <code>~/.nioma/skills/名称/SKILL.md</code>。项目与会话通过引用激活技能，
            不复制文件；目录注入上下文后，Agent 按需调用 skill 工具加载正文并记录使用率。
          </p>
        </div>
        <div className="skill-header-actions">
          {skills.some((skill) => skill.source === 'project-legacy') ? (
            <button
              type="button"
              className="ghost"
              disabled={migrating}
              onClick={() => void migrateAllLegacy()}
            >
              {migrating ? '迁移中…' : '一键迁移遗留技能'}
            </button>
          ) : null}
          <Upload accept=".md,.zip" onFiles={(files) => void startImport(files[0] as File)}>
            导入 SKILL.md / zip
          </Upload>
          <button type="button" className="ghost" onClick={() => void refreshSkills()}>
            刷新
          </button>
        </div>
      </header>

      <div className="skill-toolbar">
        <Input
          type="search"
          size="sm"
          placeholder="搜索名称、描述或标签"
          value={query}
          onChange={setQuery}
          aria-label="搜索技能"
        />
        <Select
          size="sm"
          placeholder="全部分类"
          clearable
          value={category || undefined}
          onChange={(value) => setCategory(value ?? '')}
          options={categories.map((c) => ({ value: c, label: c }))}
          aria-label="按分类筛选"
          emptyText="还没有分类"
        />
      </div>

      {skills.length === 0 ? (
        <div className="empty">
          <p>技能库还是空的。</p>
          <p className="muted">点「导入 SKILL.md」上传技能文件；也可以把技能目录放到 ~/.nioma/skills 后刷新。</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="empty">
          <p>没有匹配的技能。</p>
          <p className="muted">换个关键词，或清除分类筛选。</p>
        </div>
      ) : (
        <div className="skill-groups">
          {/* 用户组始终存在：即使一个技能都没有，这里也是“怎么放进来、怎么删”
              的地方，而不是让整页看起来只有内置技能。 */}
          <section className="skill-group" aria-labelledby="skill-group-user">
            <div className="skill-group-head">
              <h3 id="skill-group-user">我的技能</h3>
              <span className="muted">
                {groups.user.length} 个 · 可删除、可改分类、可全局启用
              </span>
            </div>
            {groups.user.length > 0 ? (
              <ul className="skill-list">{groups.user.map((skill) => skillRow(skill))}</ul>
            ) : filtering ? (
              <p className="muted skill-group-empty">没有匹配的自己的技能。</p>
            ) : (
              <p className="muted skill-group-empty">
                还没有自己的技能：点右上角「导入 SKILL.md / zip」，或把技能目录放到
                <code>~/.nioma/skills</code> 后刷新。导入的技能可以随时删除。
              </p>
            )}
          </section>

          {groups.builtin.length > 0 ? (
            <section className="skill-group" aria-labelledby="skill-group-builtin">
              <div className="skill-group-head">
                <h3 id="skill-group-builtin">内置技能</h3>
                <span className="muted">{groups.builtin.length} 个 · 随应用分发，只读</span>
              </div>
              <ul className="skill-list">
                {groups.builtin.map((skill) => skillRow(skill))}
              </ul>
            </section>
          ) : null}

          {groups.legacy.length > 0 ? (
            <section className="skill-group" aria-labelledby="skill-group-legacy">
              <div className="skill-group-head">
                <h3 id="skill-group-legacy">项目遗留技能</h3>
                <span className="muted">
                  {groups.legacy.length} 个 · 旧目录只读，迁入库后可统一管理
                </span>
              </div>
              <ul className="skill-list">
                {groups.legacy.map((skill) => skillRow(skill))}
              </ul>
            </section>
          ) : null}
        </div>
      )}

      <Modal
        open={draft !== null}
        onClose={() => {
          if (draft && !draft.busy) setDraft(null)
        }}
        title="导入技能"
        description={
          draft
            ? `来源：${draft.preview.sourcePath}。请审查以下完整正文——它将作为提示注入 Agent 上下文。`
            : undefined
        }
        size="lg"
        footer={
          <>
            <button
              type="button"
              className="ui-button ui-button-ghost"
              disabled={draft?.busy}
              onClick={() => setDraft(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="ui-button ui-button-primary"
              disabled={draft?.busy}
              onClick={() => void installDraft()}
            >
              {draft?.busy ? '安装中…' : '确认安装'}
            </button>
          </>
        }
      >
        {draft ? (
          <div className="skill-import">
            <div className="skill-import-meta">
              <strong>{draft.preview.name}</strong>
              <span className="muted">{draft.preview.description}</span>
            </div>

            {conflict !== 'none' ? (
              <div className="alert warn skill-import-conflict">
                {conflict === 'builtin'
                  ? '与内置技能同名：内置技能不可覆盖，请改名安装。'
                  : '库中已有同名技能：改名安装会保留原技能；覆盖将替换其正文（二次确认即本按钮）。'}
              </div>
            ) : null}

            <pre className="skill-import-body">{draft.preview.body}</pre>

            {draft.preview.resources && draft.preview.resources.length > 0 ? (
              <div className="skill-import-resources">
                <strong>伴随资源（{draft.preview.resources.length}）</strong>
                <ul>
                  {draft.preview.resources.map((resource) => (
                    <li key={resource.path}>
                      <code>{resource.path}</code>
                      <span className="muted">{formatBytes(resource.size)}</span>
                    </li>
                  ))}
                </ul>
                <p className="muted">
                  资源随技能落盘，Agent 经 skill 工具在技能目录内读取（仅文本、单文件 ≤ 1 MB）。
                </p>
              </div>
            ) : null}

            <div className="skill-import-options">
              {conflict !== 'none' ? (
                <div className="skill-import-row">
                  <Select
                    size="sm"
                    value={draft.policy}
                    onChange={(value) =>
                      setDraft({ ...draft, policy: value === 'overwrite' ? 'overwrite' : 'rename' })
                    }
                    options={
                      conflict === 'builtin'
                        ? [{ value: 'rename', label: '改名安装' }]
                        : [
                            { value: 'rename', label: '改名安装' },
                            { value: 'overwrite', label: '覆盖现有' },
                          ]
                    }
                    aria-label="同名冲突处理"
                  />
                  {draft.policy === 'rename' ? (
                    <Input
                      size="sm"
                      placeholder="新技能名（字母/数字/-/_）"
                      value={draft.newName}
                      onChange={(value) => setDraft({ ...draft, newName: value })}
                      aria-label="新技能名"
                    />
                  ) : null}
                </div>
              ) : null}
              <Checkbox
                checked={draft.global}
                onChange={(checked) => setDraft({ ...draft, global: checked })}
                description="所有 Agent 会话默认可见；关闭后仍可在项目或会话中引用。"
              >
                全局启用
              </Checkbox>
              <Select
                multiple
                size="sm"
                placeholder="同时引用到项目（可多选）"
                value={draft.projectIds}
                onChange={(value) => setDraft({ ...draft, projectIds: value })}
                options={projects.map((p) => ({ value: p.id, label: p.name }))}
                aria-label="引用到项目"
                emptyText="还没有项目"
              />
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={editDraft !== null}
        onClose={() => {
          if (editDraft && !editDraft.busy) setEditDraft(null)
        }}
        title="编辑分类与标签"
        description={editDraft ? `技能：${editDraft.name}。只改库索引，不改 SKILL.md 本体。` : undefined}
        size="sm"
        footer={
          <>
            <button
              type="button"
              className="ui-button ui-button-ghost"
              disabled={editDraft?.busy}
              onClick={() => setEditDraft(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="ui-button ui-button-primary"
              disabled={editDraft?.busy}
              onClick={() => void saveMeta()}
            >
              {editDraft?.busy ? '保存中…' : '保存'}
            </button>
          </>
        }
      >
        {editDraft ? (
          <div className="skill-import-options">
            <Input
              size="sm"
              placeholder="分类（留空清除，最长 64 字符）"
              value={editDraft.category}
              onChange={(value) => setEditDraft({ ...editDraft, category: value })}
              aria-label="技能分类"
            />
            <Input
              size="sm"
              placeholder="标签，逗号分隔（最多 20 个）"
              value={editDraft.tags}
              onChange={(value) => setEditDraft({ ...editDraft, tags: value })}
              aria-label="技能标签"
            />
          </div>
        ) : null}
      </Modal>

      <Modal
        open={detail !== null}
        onClose={() => setDetail(null)}
        title={detail ? `技能详情：${detail.name}` : '技能详情'}
        description={detail?.data?.info.description || undefined}
        size="lg"
        footer={
          <button type="button" className="ui-button ui-button-ghost" onClick={() => setDetail(null)}>
            关闭
          </button>
        }
      >
        {detail?.data ? (
          <div className="skill-detail">
            <div className="skill-detail-rows">
              <DetailRow label="来源" value={SOURCE_LABEL[detail.data.info.source]} />
              <DetailRow label="全局启用" value={detail.data.info.global ? '是' : '否'} />
              {detail.data.info.category ? (
                <DetailRow label="分类" value={detail.data.info.category} />
              ) : null}
              {detail.data.info.tags && detail.data.info.tags.length > 0 ? (
                <DetailRow label="标签" value={detail.data.info.tags.join('、')} />
              ) : null}
              {detail.data.info.skillVersion ? (
                <DetailRow label="版本" value={detail.data.info.skillVersion} />
              ) : null}
              <DetailRow
                label="使用"
                value={
                  detail.data.info.usage
                    ? `${detail.data.info.usage.count} 次 · 最近 ${formatLastUsed(detail.data.info.usage.lastUsed)}`
                    : '未使用'
                }
              />
              <DetailRow label="位置" value={detail.data.info.location} mono />
            </div>

            <div className="skill-detail-tabs" role="group" aria-label="详情视图">
              <button
                type="button"
                className={`md-view-option${detailTab === 'body' ? ' active' : ''}`}
                aria-pressed={detailTab === 'body'}
                onClick={() => setDetailTab('body')}
              >
                说明
              </button>
              <button
                type="button"
                className={`md-view-option${detailTab === 'files' ? ' active' : ''}`}
                aria-pressed={detailTab === 'files'}
                onClick={() => setDetailTab('files')}
              >
                资源文件{detail.data.resources.length > 0 ? `（${detail.data.resources.length}）` : ''}
              </button>
            </div>

            {detailTab === 'body' ? (
              /* 渲染去 frontmatter 的正文；源码视图展示含 frontmatter 的完整原文（审计）。 */
              <MarkdownPreview
                content={detail.data.body}
                sourceContent={detail.data.content}
                name="SKILL.md"
              />
            ) : resourceView ? (
              <div className="skill-resource-view">
                <button type="button" className="ghost" onClick={() => setResourceView(null)}>
                  ← 返回资源列表
                </button>
                <div className="skill-resource-path">
                  <code>{resourceView.path}</code>
                </div>
                {detectLanguage(resourceView.path) === 'markdown' ? (
                  <MarkdownPreview content={resourceView.content} name={resourceView.path} />
                ) : (
                  <CodeBlock content={resourceView.content} name={resourceView.path} />
                )}
              </div>
            ) : detail.data.resources.length === 0 ? (
              <p className="muted">无伴随资源。</p>
            ) : (
              <ul className="skill-resource-list">
                {detail.data.resources.map((resource) => (
                  <li key={resource.path}>
                    <code>{resource.path}</code>
                    <span className="muted">{formatBytes(resource.size)}</span>
                    <button
                      type="button"
                      className="ghost"
                      disabled={resourceBusy}
                      onClick={() => void openResource(resource.path)}
                    >
                      查看
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <p className="muted">加载中…</p>
        )}
      </Modal>
    </section>
  )
}