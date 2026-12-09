import { useEffect, useMemo, useState } from 'react'
import type { ChannelPublic, GitMessageLanguage, GitPreferences, GitPullStrategy } from '@nioma/protocol'
import {
  DEFAULT_GIT_PREFERENCES,
  GIT_SUBJECT_LIMIT_MAX,
  GIT_SUBJECT_LIMIT_MIN,
  providerRequiresKey,
} from '@nioma/protocol'
import { formatIpcError } from '../lib/ipc-error'
import { Checkbox, Input, Select, Textarea, notify } from '../ui'

const LANGUAGE_OPTIONS: Array<{ value: GitMessageLanguage; label: string }> = [
  { value: 'zh', label: '中文' },
  { value: 'en', label: 'English' },
]

const PULL_OPTIONS: Array<{ value: GitPullStrategy; label: string; description: string }> = [
  { value: 'ff-only', label: '仅快进', description: '有分叉就失败，历史最干净' },
  { value: 'merge', label: '合并', description: '产生合并提交' },
  { value: 'rebase', label: '变基', description: '把本地提交移到远端之上' },
]

/**
 * Git 偏好：提交规范、同步策略与生成信息用的模型。
 *
 * 每一项都是改完即存（失焦或点选后落盘），没有「保存」按钮：设置页里其它
 * 分区也是这样，用户不应该为了改一个开关再找一次提交动作。
 */
export function GitPreferencesPanel(): React.JSX.Element {
  const [prefs, setPrefs] = useState<GitPreferences | null>(null)
  const [channels, setChannels] = useState<ChannelPublic[]>([])
  const [error, setError] = useState('')
  const [limitText, setLimitText] = useState('')
  const [instructions, setInstructions] = useState('')

  useEffect(() => {
    let cancelled = false
    void Promise.all([window.nioma.git.prefs(), window.nioma.channels.list()])
      .then(([value, list]) => {
        if (cancelled) return
        setPrefs(value)
        setChannels(list)
        setLimitText(String(value.subjectLimit))
        setInstructions(value.customInstructions)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(formatIpcError(cause))
      })
    return () => {
      cancelled = true
    }
  }, [])

  async function save(patch: Partial<GitPreferences>): Promise<void> {
    setPrefs((prev) => (prev ? { ...prev, ...patch } : prev))
    setError('')
    try {
      const next = await window.nioma.git.setPrefs(patch)
      setPrefs(next)
      setLimitText(String(next.subjectLimit))
      setInstructions(next.customInstructions)
    } catch (cause) {
      setError(formatIpcError(cause))
      // 写失败时回到磁盘上的真实值，避免界面显示一份没生效的配置。
      try {
        setPrefs(await window.nioma.git.prefs())
      } catch {
        /* 读也失败就保留原样，错误已经显示 */
      }
    }
  }

  const selectedChannel = useMemo(
    () => channels.find((channel) => channel.id === prefs?.messageChannelId) ?? null,
    [channels, prefs?.messageChannelId],
  )

  if (!prefs) {
    return (
      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>Git</h2>
            <p className="muted">正在读取 Git 偏好…</p>
          </div>
        </header>
        {error ? <div className="alert error">{error}</div> : null}
      </section>
    )
  }

  const example = prefs.conventional ? 'feat(git): 增加提交信息生成' : '增加提交信息生成'

  return (
    <>
      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>提交规范</h2>
            <p className="muted">
              这些规则会写进「生成信息」的提示词，提交表单的默认选项也取自这里。生成结果始终可以手动修改。
            </p>
          </div>
        </header>

        {error ? <div className="alert error">{error}</div> : null}

        <div className="git-rule-preview">
          <span className="muted">标题示例</span>
          <code>{example}</code>
        </div>

        <div className="setting-rows">
          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">Conventional Commits</div>
              <div className="setting-row-hint">
                使用 `type(scope): 标题` 格式；type 取 feat / fix / docs / refactor 等。
              </div>
            </div>
            <div className="setting-row-actions">
              <Checkbox
                checked={prefs.conventional}
                onChange={(checked) => void save({ conventional: checked })}
                aria-label="启用 Conventional Commits"
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">提交信息语言</div>
              <div className="setting-row-hint">只影响生成结果与模板，不影响已有提交。</div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="提交信息语言"
                options={LANGUAGE_OPTIONS}
                value={prefs.language}
                onChange={(value) => void save({ language: value as GitMessageLanguage })}
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">必须带 scope</div>
              <div className="setting-row-hint">
                改动集中在单一目录时才加 scope；没有天然 scope 时要求模型补一个。
              </div>
            </div>
            <div className="setting-row-actions">
              <Checkbox
                checked={prefs.scopeRequired}
                onChange={(checked) => void save({ scopeRequired: checked })}
                aria-label="要求提交信息带 scope"
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">标题长度上限</div>
              <div className="setting-row-hint">
                {GIT_SUBJECT_LIMIT_MIN}–{GIT_SUBJECT_LIMIT_MAX} 个字符，超出会被截断。
              </div>
            </div>
            <div className="setting-row-actions">
              <Input
                size="sm"
                inputMode="numeric"
                value={limitText}
                className="git-limit-input"
                aria-label="提交标题长度上限"
                onChange={setLimitText}
                onBlur={() => {
                  const parsed = Number(limitText)
                  if (
                    !Number.isInteger(parsed) ||
                    parsed < GIT_SUBJECT_LIMIT_MIN ||
                    parsed > GIT_SUBJECT_LIMIT_MAX
                  ) {
                    setError(`标题长度需要在 ${GIT_SUBJECT_LIMIT_MIN}–${GIT_SUBJECT_LIMIT_MAX} 之间`)
                    setLimitText(String(prefs.subjectLimit))
                    return
                  }
                  if (parsed !== prefs.subjectLimit) void save({ subjectLimit: parsed })
                }}
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">生成正文</div>
              <div className="setting-row-hint">标题后追加改动要点；关闭则只生成一行标题。</div>
            </div>
            <div className="setting-row-actions">
              <Checkbox
                checked={prefs.includeBody}
                onChange={(checked) => void save({ includeBody: checked })}
                aria-label="生成提交信息正文"
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">提交时追加 Signed-off-by</div>
              <div className="setting-row-hint">表单里的同名选项默认取这个值。</div>
            </div>
            <div className="setting-row-actions">
              <Checkbox
                checked={prefs.signOff}
                onChange={(checked) => void save({ signOff: checked })}
                aria-label="提交时追加 Signed-off-by"
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">运行提交钩子</div>
              <div className="setting-row-hint">
                关闭后提交会带 `--no-verify`，跳过 pre-commit、commit-msg 等钩子。
              </div>
            </div>
            <div className="setting-row-actions">
              <Checkbox
                checked={prefs.runHooks}
                onChange={(checked) => void save({ runHooks: checked })}
                aria-label="提交时运行 Git 钩子"
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">提交前自动暂存全部改动</div>
              <div className="setting-row-hint">表单里的「提交全部改动」默认勾选状态。</div>
            </div>
            <div className="setting-row-actions">
              <Checkbox
                checked={prefs.commitStageAll}
                onChange={(checked) => void save({ commitStageAll: checked })}
                aria-label="提交前自动暂存全部改动"
              />
            </div>
          </div>
        </div>

        <div className="setting-row setting-row-stack">
          <div className="setting-row-text">
            <div className="setting-row-title">补充规范</div>
            <div className="setting-row-hint">
              例如「scope 用目录名、正文用中文列点」。会原样拼进生成提示词，最多 2000 字。
            </div>
          </div>
          <Textarea
            value={instructions}
            onChange={setInstructions}
            onBlur={() => {
              if (instructions !== prefs.customInstructions) void save({ customInstructions: instructions })
            }}
            rows={3}
            size="sm"
            placeholder="补充提交规范（可留空）"
            aria-label="补充提交规范"
          />
        </div>

        <div className="git-prefs-footer">
          <button
            type="button"
            className="ghost"
            onClick={() => {
              void save({
                conventional: DEFAULT_GIT_PREFERENCES.conventional,
                language: DEFAULT_GIT_PREFERENCES.language,
                scopeRequired: DEFAULT_GIT_PREFERENCES.scopeRequired,
                subjectLimit: DEFAULT_GIT_PREFERENCES.subjectLimit,
                includeBody: DEFAULT_GIT_PREFERENCES.includeBody,
                signOff: DEFAULT_GIT_PREFERENCES.signOff,
                runHooks: DEFAULT_GIT_PREFERENCES.runHooks,
                commitStageAll: DEFAULT_GIT_PREFERENCES.commitStageAll,
                customInstructions: DEFAULT_GIT_PREFERENCES.customInstructions,
              }).then(() => notify.success({ title: '提交规范已恢复默认' }))
            }}
          >
            恢复默认提交规范
          </button>
        </div>
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>同步</h2>
            <p className="muted">拉取策略与推送行为；需要远端凭据时请在终端完成一次登录，面板不会弹出系统密码框。</p>
          </div>
        </header>

        <div className="setting-rows">
          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">拉取策略</div>
              <div className="setting-row-hint">
                {PULL_OPTIONS.find((option) => option.value === prefs.pullStrategy)?.description}
              </div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="拉取策略"
                options={PULL_OPTIONS}
                value={prefs.pullStrategy}
                onChange={(value) => void save({ pullStrategy: value as GitPullStrategy })}
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">首次推送自动设置上游</div>
              <div className="setting-row-hint">
                分支没有上游时用 `push -u &lt;remote&gt; &lt;branch&gt;`，之后直接推送。
              </div>
            </div>
            <div className="setting-row-actions">
              <Checkbox
                checked={prefs.pushSetUpstream}
                onChange={(checked) => void save({ pushSetUpstream: checked })}
                aria-label="首次推送自动设置上游"
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">允许强制推送</div>
              <div className="setting-row-hint">
                开启后推送菜单才会提供 `--force-with-lease`；仍然会先做二次确认。
              </div>
            </div>
            <div className="setting-row-actions">
              <Checkbox
                checked={prefs.allowForcePush}
                onChange={(checked) => void save({ allowForcePush: checked })}
                aria-label="允许强制推送"
              />
            </div>
          </div>
        </div>
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>提交信息生成</h2>
            <p className="muted">
              选一个渠道给「生成信息」用。没有可用渠道或调用失败时，会退回本地模板，并把原因显示在面板里。
            </p>
          </div>
        </header>

        <div className="setting-rows">
          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">渠道</div>
              <div className="setting-row-hint">
                只列出已配置 Key（或不需要 Key）的渠道；「自动」取第一个可用渠道。
              </div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="生成提交信息的渠道"
                options={[
                  { value: '', label: '自动' },
                  ...channels.map((channel) => ({
                    value: channel.id,
                    label: channel.label,
                    description: channel.models.slice(0, 2).join(' / '),
                    disabled: providerRequiresKey(channel.provider) && !channel.hasApiKey,
                  })),
                ]}
                value={prefs.messageChannelId ?? ''}
                onChange={(value) => void save({ messageChannelId: value || undefined, messageModelId: undefined })}
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">模型</div>
              <div className="setting-row-hint">
                {selectedChannel ? '该渠道内的模型；「自动」用第一个。' : '选择具体渠道后才能指定模型。'}
              </div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="生成提交信息的模型"
                disabled={!selectedChannel}
                options={[
                  { value: '', label: '自动' },
                  ...(selectedChannel?.models ?? []).map((model) => ({ value: model, label: model })),
                ]}
                value={prefs.messageModelId ?? ''}
                onChange={(value) => void save({ messageModelId: value || undefined })}
              />
            </div>
          </div>
        </div>
      </section>
    </>
  )
}
