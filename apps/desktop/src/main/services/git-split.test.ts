import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_GIT_PREFERENCES, type ChannelPublic } from '@nioma/protocol'
import { GitMessageService, type MessageChannelSource } from './git-message'
import type { GitService } from './git-service'
import { parseSplit } from './git-split'

describe('file grouping', () => {
  const paths = ['src/a.ts', 'b.md', 'src/b.ts']
  const git = {
    splitSnapshot: async () => ({ head: 'h', tree: 't', revision: 'snapshot', entries: new Map(paths.map((p) => [p, [p]])) }),
    splitPatch: async () => 'staged patch',
  } as unknown as GitService
  const channels: MessageChannelSource = {
    list: () => [{ id: 'c', label: 'test', provider: 'openai', hasApiKey: true, models: ['m'] } as ChannelPublic],
    getTarget: () => ({ provider: 'openai', apiKey: null, models: ['m'], baseUrl: 'https://example.com' }),
  }
  it.each([[[0], [1]], [[0, 1], [1, 2]], [[0], [1, 2, 3]], [[0, 1, 2], []]])(
    'rejects incomplete or repeated groups %j %j', (a, b) => {
      expect(() => parseSplit(JSON.stringify([{ message: 'a', files: a }, { message: 'b', files: b }]), paths))
        .toThrow('GIT_INVALID_SPLIT')
    },
  )
  it('uses the model order and never accepts paths from the model', async () => {
    const content = JSON.stringify([{ message: 'docs', files: [1] }, { message: 'code', files: [2, 0] }])
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content } }] })))
    const service = new GitMessageService(git, channels, fetchImpl as unknown as typeof fetch)
    const plan = await service.planSplit('/repo', true, DEFAULT_GIT_PREFERENCES)
    expect(plan.groups).toEqual([{ message: 'docs', paths: ['b.md'] }, { message: 'code', paths: ['src/b.ts', 'src/a.ts'] }])
    expect(plan.model).toBe('test · m')
    expect(plan.revision).toBe('snapshot')
  })
  it('keeps local grouping offline and falls back on invalid model output', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '[]' } }] })))
    const service = new GitMessageService(git, channels, fetchImpl as unknown as typeof fetch)
    const local = await service.planSplit('/repo', false, DEFAULT_GIT_PREFERENCES)
    expect(fetchImpl).not.toHaveBeenCalled()
    const fallback = await service.planSplit('/repo', true, DEFAULT_GIT_PREFERENCES)
    expect(fallback.groups).toEqual(local.groups)
    expect(fallback.note).toContain('本地')
    expect(local.groups.map((g) => g.paths)).toEqual([['src/a.ts', 'src/b.ts'], ['b.md']])
  })
})
