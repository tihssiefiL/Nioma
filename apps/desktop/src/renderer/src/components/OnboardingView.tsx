import { useEffect, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { createEmptyForm } from '../lib/channel-presets'
import { addProjectAtom, projectsAtom, refreshProjectsAtom } from '../atoms/project-atoms'
import { ChannelForm } from './ChannelForm'

interface OnboardingViewProps {
  /** Called when the wizard finishes; the parent re-checks channels. */
  onDone: () => void
}

const STEP_TITLES = ['配置模型渠道', '导入项目目录', '准备就绪'] as const

/**
 * First-run wizard shown when no model channel exists. Three steps:
 * channel (required) -> project import (skippable) -> start chatting.
 */
export function OnboardingView({ onDone }: OnboardingViewProps): React.JSX.Element {
  const [step, setStep] = useState<1 | 2 | 3>(1)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // 计数直接读共用原子：引导界面上导入的项目要同时出现在左侧边栏，
  // 两处各存一份状态就会再次出现“引导里导入完、侧栏还是空”的分叉。
  const projects = useAtomValue(projectsAtom)
  const refreshProjects = useSetAtom(refreshProjectsAtom)
  const importProject = useSetAtom(addProjectAtom)
  const projectCount = projects.length

  useEffect(() => {
    void refreshProjects()
  }, [refreshProjects])

  async function addProject(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const added = await importProject()
      // A cancelled native dialog keeps the user on this step.
      if (added || projectCount > 0) setStep(3)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '导入失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="onboarding">
      <header className="onboarding-header">
        <h1>欢迎使用 Nioma</h1>
        <p className="muted">
          第 {step} / 3 步 · {STEP_TITLES[step - 1]}
        </p>
      </header>

      {error ? <div className="alert error">{error}</div> : null}

      {step === 1 ? (
        <div className="onboarding-step">
          <p className="muted">
            先配置一个模型渠道。API Key 用本地密钥加密保存在本机，不会上传，也不会回显。
          </p>
          <ChannelForm
            initial={createEmptyForm()}
            title="添加模型渠道"
            onSaved={() => setStep(2)}
          />
        </div>
      ) : null}

      {step === 2 ? (
        <div className="onboarding-step">
          <p className="muted">
            Agent 的文件与命令工具只能访问你授权的项目目录。导入一个项目开始，
            也可以稍后在左侧边栏导入。
          </p>
          {projectCount > 0 ? (
            <p>已检测到 {projectCount} 个项目。</p>
          ) : null}
          <div className="form-actions">
            <button type="button" onClick={() => setStep(3)}>
              跳过
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void addProject()}
            >
              {busy ? '导入中…' : projectCount > 0 ? '继续' : '导入项目目录'}
            </button>
          </div>
        </div>
      ) : null}

      {step === 3 ? (
        <div className="onboarding-step">
          <p>渠道已配置，随时可以开始对话。</p>
          {projectCount === 0 ? (
            <p className="muted">
              还没有导入项目：文件与命令工具暂不可用，可在左侧边栏「项目」处导入。
            </p>
          ) : (
            <p className="muted">已授权 {projectCount} 个项目目录。</p>
          )}
          <div className="form-actions">
            <button type="button" className="primary" onClick={onDone}>
              开始对话
            </button>
          </div>
        </div>
      ) : null}
    </section>
  )
}