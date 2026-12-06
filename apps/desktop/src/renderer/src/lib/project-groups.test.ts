import { describe, expect, it } from 'vitest'
import type { ProjectInfo } from '@nioma/protocol'
import { pickActiveProject, splitProjects } from './project-groups'

function project(id: string, archived?: boolean): ProjectInfo {
  return { id, name: id, root: `/proj/${id}`, createdAt: 0, updatedAt: 0, archived }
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
  it('prefers the first recent project over an archived one', () => {
    expect(pickActiveProject([project('a', true), project('b')])?.id).toBe('b')
  })

  it('falls back to the archive group when every project is archived', () => {
    expect(pickActiveProject([project('a', true), project('b', true)])?.id).toBe('a')
  })

  it('returns undefined with no projects at all', () => {
    expect(pickActiveProject([])).toBeUndefined()
  })
})
