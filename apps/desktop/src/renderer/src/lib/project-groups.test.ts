import { describe, expect, it } from 'vitest'
import type { ProjectInfo } from '@nioma/protocol'
import { pickActiveProject, splitProjects } from './project-groups'

function project(id: string, archived?: boolean, updatedAt = 0): ProjectInfo {
  return { id, name: id, root: `/proj/${id}`, createdAt: 0, updatedAt, archived }
}

describe('splitProjects', () => {
  it('keeps recent and archived apart, preserving store order', () => {
    const { recent, archived } = splitProjects([
      project('a'),
      project('b', true),
      project('c', false),
      project('d'),
    ])
    expect(recent.map((item) => item.id)).toEqual(['a', 'c', 'd'])
    expect(archived.map((item) => item.id)).toEqual(['b'])
  })

  it('treats absent and false as recent — projects have no auto rule', () => {
    const { recent, archived } = splitProjects([project('a'), project('b', false)])
    expect(recent).toHaveLength(2)
    expect(archived).toHaveLength(0)
  })

  it('handles an empty list', () => {
    expect(splitProjects([])).toEqual({ recent: [], archived: [] })
  })
})

describe('pickActiveProject', () => {
  it('prefers a recent project over an archived one', () => {
    expect(pickActiveProject([project('a', true), project('b')])?.id).toBe('b')
  })

  it('picks the project with the latest activity, not the first imported', () => {
    const projects = [project('a', false, 1_000), project('b', false, 5_000), project('c', false, 3_000)]
    expect(pickActiveProject(projects)?.id).toBe('b')
    // 列表顺序本身不变：默认选中按活动挑，侧栏不因聊天而重排。
    expect(projects.map((item) => item.id)).toEqual(['a', 'b', 'c'])
  })

  it('ignores archived projects even when they were touched most recently', () => {
    const projects = [project('a', false, 1_000), project('b', true, 9_000)]
    expect(pickActiveProject(projects)?.id).toBe('a')
  })

  it('keeps list order when activity stamps tie', () => {
    expect(pickActiveProject([project('a', false, 7), project('b', false, 7)])?.id).toBe('a')
  })

  it('falls back to the archive group when every project is archived', () => {
    expect(pickActiveProject([project('a', true), project('b', true)])?.id).toBe('a')
  })

  it('returns undefined with no projects at all', () => {
    expect(pickActiveProject([])).toBeUndefined()
  })
})
