// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { getDefaultStore, useAtomValue } from 'jotai'
import type { ProjectInfo, SkillInfo } from '@nioma/protocol'
import { projectsAtom } from '../atoms/project-atoms'
import { skillsSnapshotAtom } from '../atoms/skill-atoms'
import { ProjectSkills } from './ProjectSkills'

const project: ProjectInfo = {
  id: 'p1',
  name: '项目一',
  root: '/tmp/p1',
  createdAt: 1,
  updatedAt: 1,
  skillRefs: ['refd', 'gone'],
}

function skill(name: string, overrides: Partial<SkillInfo> = {}): SkillInfo {
  return {
    name,
    description: `${name} 描述`,
    location: `/home/.nioma/skills/${name}/SKILL.md`,
    source: 'user',
    global: false,
    usage: null,
    stale: false,
    ...overrides,
  }
}

const glob = skill('glob', { global: true })
const refd = skill('refd')
const free = skill('free', { source: 'builtin' })
const legacy = skill('legacy', {
  source: 'project-legacy',
  location: '/tmp/p1/.nioma/skills/legacy/SKILL.md',
})

function installBridge() {
  const setSkillRefs = vi.fn(async (_id: string, refs: string[]) => ({
    ...project,
    skillRefs: refs,
  }))
  const list = vi.fn(async () => [glob, refd, free, legacy])
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      skills: { list },
      projects: { setSkillRefs },
    },
  })
  return { setSkillRefs, list }
}

beforeEach(() => {
  const store = getDefaultStore()
  store.set(projectsAtom, [project])
  store.set(skillsSnapshotAtom, { skills: [], loaded: false })
})

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('ProjectSkills tab', () => {
  it('shows three activation states; global skills have no reference toggle', async () => {
    installBridge()
    render(<ProjectSkills project={project} />)

    expect(await screen.findByText('glob')).toBeTruthy()
    expect(screen.getByText('全局已启用')).toBeTruthy()
    expect(screen.getByText('内置')).toBeTruthy()
    // 全局启用的行没有引用开关；未全局启用的有。
    expect(screen.queryByLabelText('引用 glob')).toBeNull()
    expect((screen.getByLabelText('引用 refd') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('引用 free') as HTMLInputElement).checked).toBe(false)
    // 遗留技能不进候选，只提示自动可见。
    expect(screen.queryByLabelText('引用 legacy')).toBeNull()
    expect(screen.getByText(/1 个遗留技能随项目自动可见/)).toBeTruthy()
  })

  it('adds a reference through the host, keeping dangling names', async () => {
    const { setSkillRefs } = installBridge()
    render(<ProjectSkills project={project} />)

    fireEvent.click(await screen.findByLabelText('引用 free'))
    await waitFor(() =>
      expect(setSkillRefs).toHaveBeenCalledWith('p1', ['refd', 'free', 'gone']),
    )
  })

  it('removes a reference without touching dangling names', async () => {
    const { setSkillRefs } = installBridge()
    render(<ProjectSkills project={project} />)

    fireEvent.click(await screen.findByLabelText('引用 refd'))
    await waitFor(() => expect(setSkillRefs).toHaveBeenCalledWith('p1', ['gone']))
  })

  it('clears dangling refs only on explicit action', async () => {
    const { setSkillRefs } = installBridge()
    render(<ProjectSkills project={project} />)

    expect(await screen.findByText(/1 个引用已失效（gone）/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '清除' }))
    await waitFor(() => expect(setSkillRefs).toHaveBeenCalledWith('p1', ['refd']))
  })

  it('filters by name or description', async () => {
    installBridge()
    render(<ProjectSkills project={project} />)
    await screen.findByText('glob')

    fireEvent.change(screen.getByLabelText('搜索项目技能'), { target: { value: 'fre' } })
    expect(screen.queryByText('glob')).toBeNull()
    expect(screen.getByText('free')).toBeTruthy()
  })

  it('reflects the toggle optimistically before the IPC resolves', async () => {
    // 真实接线：SidePanel 从 projectsAtom 取 project 传入，乐观更新才能回流到 prop。
    function Harness(): React.JSX.Element {
      const projects = useAtomValue(projectsAtom)
      const current = projects.find((item) => item.id === 'p1')
      return current ? <ProjectSkills project={current} /> : <p>no project</p>
    }
    let resolveIpc: (value: ProjectInfo) => void = () => {}
    const setSkillRefs = vi.fn(
      () => new Promise<ProjectInfo>((resolve) => { resolveIpc = resolve }),
    )
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: {
        skills: { list: vi.fn(async () => [glob, refd, free, legacy]) },
        projects: { setSkillRefs },
      },
    })
    render(<Harness />)

    fireEvent.click(await screen.findByLabelText('引用 free'))
    // IPC 尚未返回，勾选态已立即生效（不回跳闪烁）。
    await waitFor(() =>
      expect((screen.getByLabelText('引用 free') as HTMLInputElement).checked).toBe(true),
    )
    expect(getDefaultStore().get(projectsAtom)[0]?.skillRefs).toContain('free')

    resolveIpc({ ...project, skillRefs: ['refd', 'free', 'gone'] })
    await waitFor(() => expect(setSkillRefs).toHaveBeenCalledTimes(1))
    expect((screen.getByLabelText('引用 free') as HTMLInputElement).checked).toBe(true)
  })
})