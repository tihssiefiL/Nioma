import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_GIT_PREFERENCES } from '@nioma/protocol'
import type { ChannelPublic, GitFileChange, GitLogEntry, GitStatus } from '@nioma/protocol'
import {
  GitMessageService,
  buildCommitPrompt,
  endpointCandidates,
  cleanModelMessage,
  describeChangeSummary,
  inferCommitType,
  inferScope,
  parseMessageUsage,
  pickMessageModel,
  requestCommitMessage,
  templateCommitMessage,
  type CommitMessageContext,
  type MessageChannelSource,
} from './git-message'
import type { GitService } from './git-service'

function file(path: string, state: GitFileChange['state'] = 'modified'): GitFileChange {
  const staged = state === 'added' || state === 'renamed'
  return {
    path,
    state,
    index: staged ? state.charAt(0).toUpperCase() : '',
    worktree: staged ? '' : 'M',
    staged,
    unstaged: !staged,
  }
}

function statusOf(files: GitFileChange[]): GitStatus {
  return {
    repo: { isRepo: true, branch: 'main', detached: false, ahead: 0, behind: 0, hasRemote: true },
    files,
    counts: {
      staged: files.filter((item) => item.staged).length,
      unstaged: files.filter((item) => item.unstaged && item.state !== 'untracked').length,
      untracked: files.filter((item) => item.state === 'untracked').length,
      conflicted: files.filter((item) => item.state === 'conflicted').length,
    },
    clean: files.length === 0,
  }
}

function context(files: GitFileChange[], stagedOnly = false): CommitMessageContext {
  return {
    status: statusOf(files),
    stagedOnly,
    patch: 'diff --git a/src/a.ts b/src/a.ts\n+const a = 1',
    recent: [] as GitLogEntry[],
  }
}

function channel(overrides: Partial<ChannelPublic>): ChannelPublic {
  return {
    id: 'c1',
    provider: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-5'],
    hasApiKey: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe('inferScope / inferCommitType', () => {
  it('uses the shared top-level directory as scope', () => {
    expect(inferScope([file('src/a.ts'), file('src/b.ts')])).toBe('src')
    expect(inferScope([file('src/a.ts'), file('docs/b.md')])).toBeUndefined()
    expect(inferScope([file('README.md')])).toBeUndefined()
  })

  it('classifies docs, tests, config, ci and feature additions', () => {
    expect(inferCommitType([file('README.md')])).toBe('docs')
    expect(inferCommitType([file('src/a.test.ts')])).toBe('test')
    expect(inferCommitType([file('package.json')])).toBe('build')
    expect(inferCommitType([file('.github/workflows/ci.yml')])).toBe('ci')
    expect(inferCommitType([file('src/new.ts', 'added')])).toBe('feat')
    expect(inferCommitType([file('src/a.ts')])).toBe('chore')
  })
})

describe('describeChangeSummary', () => {
  it('summarizes counts in both languages', () => {
    const files = [file('src/a.ts'), file('src/b.ts', 'added'), file('notes.md', 'untracked')]
    expect(describeChangeSummary(files, 'zh')).toBe('新增 1 个文件，修改 1 个文件，未跟踪 1 个文件')
    expect(describeChangeSummary(files, 'en')).toBe('added 1 file, modified 1 file, untracked 1 file')
  })
})

describe('templateCommitMessage', () => {
  const prefs = DEFAULT_GIT_PREFERENCES

  it('builds a conventional Chinese subject with scope', () => {
    const message = templateCommitMessage(context([file('src/a.ts')]), prefs)
    expect(message.split('\n')[0]).toBe('chore(src): 修改 src/a.ts')
    expect(message).toContain('- src/a.ts（修改）')
  })

  it('keeps only the subject when the body is disabled', () => {
    const message = templateCommitMessage(context([file('src/a.ts')]), {
      ...prefs,
      includeBody: false,
    })
    expect(message).toBe('chore(src): 修改 src/a.ts')
  })

  it('writes English and drops the type prefix when conventional is off', () => {
    const message = templateCommitMessage(context([file('docs/a.md')]), {
      ...prefs,
      language: 'en',
      conventional: false,
      includeBody: false,
    })
    expect(message).toBe('modified docs/a.md')
  })

  it('respects the subject limit', () => {
    const message = templateCommitMessage(context([file('src/' + 'long-name-'.repeat(12) + '.ts')]), {
      ...prefs,
      conventional: false,
      includeBody: false,
      subjectLimit: 30,
    })
    expect(message.length).toBeLessThanOrEqual(30)
  })
})

describe('buildCommitPrompt', () => {
  it('embeds the rules, the diff and the recent style', () => {
    const prompt = buildCommitPrompt(
      {
        ...context([file('src/a.ts')], true),
        recent: [
          {
            hash: 'abc',
            short: 'abc',
            subject: 'feat: 之前的提交',
            author: 'A',
            email: 'a@b',
            at: 0,
            refs: [],
          },
        ],
      },
      { ...DEFAULT_GIT_PREFERENCES, scopeRequired: true, customInstructions: 'scope 用目录名' },
    )
    expect(prompt.user).toContain('Conventional Commits')
    expect(prompt.user).toContain('必须带 scope')
    expect(prompt.user).toContain('scope 用目录名')
    expect(prompt.user).toContain('feat: 之前的提交')
    expect(prompt.user).toContain('+const a = 1')
    expect(prompt.user).toContain('暂存区')
  })

  it('asks for a one-line message when the body is disabled', () => {
    const prompt = buildCommitPrompt(context([file('src/a.ts')]), {
      ...DEFAULT_GIT_PREFERENCES,
      includeBody: false,
    })
    expect(prompt.user).toContain('只输出一行标题')
  })
})

describe('cleanModelMessage', () => {
  it('strips fences, labels, quotes and limits the subject', () => {
    const cleaned = cleanModelMessage(
      '```text\n提交信息： "feat(git): 增加 Git 面板，这是一段很长很长的说明文字"\n\n- 第一条\n```',
      { ...DEFAULT_GIT_PREFERENCES, subjectLimit: 24 },
    )
    const [subject, , ...body] = cleaned.split('\n')
    expect(subject?.startsWith('feat(git)')).toBe(true)
    expect(subject?.length).toBeLessThanOrEqual(24)
    expect(body.join('\n')).toContain('- 第一条')
  })

  it('keeps only the first line when bodies are disabled', () => {
    const cleaned = cleanModelMessage('fix: x\n\n- detail', {
      ...DEFAULT_GIT_PREFERENCES,
      includeBody: false,
    })
    expect(cleaned).toBe('fix: x')
  })
})

describe('pickMessageModel', () => {
  it('prefers the configured channel and falls back to the first usable one', () => {
    const channels = [
      channel({ id: 'a', label: 'A', hasApiKey: false, models: ['m1'] }),
      channel({ id: 'b', label: 'B', hasApiKey: true, models: ['m2', 'm3'] }),
    ]
    expect(pickMessageModel(channels, { ...DEFAULT_GIT_PREFERENCES, messageChannelId: 'b' })).toMatchObject({
      channelId: 'b',
      model: 'm2',
    })
    expect(pickMessageModel(channels, DEFAULT_GIT_PREFERENCES)).toMatchObject({
      channelId: 'b',
      model: 'm2',
    })
    expect(
      pickMessageModel(channels, { ...DEFAULT_GIT_PREFERENCES, messageChannelId: 'b', messageModelId: 'm3' })
        ?.model,
    ).toBe('m3')
  })

  it('returns null when nothing can be used', () => {
    expect(pickMessageModel([channel({ hasApiKey: false })], DEFAULT_GIT_PREFERENCES)).toBeNull()
    expect(pickMessageModel([], DEFAULT_GIT_PREFERENCES)).toBeNull()
  })
})

describe('endpointCandidates', () => {
  it('tries both versioned and unversioned shapes when the base URL has no version', () => {
    expect(
      endpointCandidates({
        provider: 'openai-compatible',
        baseUrl: 'https://gateway.example.com/go',
        models: ['m'],
        apiKey: null,
      }),
    ).toEqual([
      'https://gateway.example.com/go/chat/completions',
      'https://gateway.example.com/go/v1/chat/completions',
    ])
  })

  it('does not double the version segment', () => {
    expect(
      endpointCandidates({
        provider: 'openai',
        baseUrl: 'https://api.example.com/v1/',
        models: ['m'],
        apiKey: null,
      }),
    ).toEqual(['https://api.example.com/v1/chat/completions'])
    expect(
      endpointCandidates({
        provider: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        models: ['m'],
        apiKey: null,
      }),
    ).toEqual(['https://api.anthropic.com/v1/messages'])
  })
})

describe('requestCommitMessage', () => {
  it('parses an OpenAI chat completion', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'feat: hi' } }] }), {
        status: 200,
      }),
    ) as unknown as typeof fetch
    const { text } = await requestCommitMessage(
      { provider: 'openai', baseUrl: 'https://api.example.com/v1', models: ['m'], apiKey: 'k' },
      'm',
      'sys',
      'user',
      fetchImpl,
    )
    expect(text).toBe('feat: hi')
    const call = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]
    expect(call?.[0]).toBe('https://api.example.com/v1/chat/completions')
  })

  it('parses an Anthropic messages response', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ content: [{ type: 'text', text: 'fix: hi' }] }), { status: 200 }),
    ) as unknown as typeof fetch
    const { text } = await requestCommitMessage(
      { provider: 'anthropic', baseUrl: 'https://api.anthropic.com', models: ['m'], apiKey: 'k' },
      'm',
      'sys',
      'user',
      fetchImpl,
    )
    expect(text).toBe('fix: hi')
    const call = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]
    expect(call?.[0]).toBe('https://api.anthropic.com/v1/messages')
  })

  it('retries the versioned path on 404 and adds the gateway session header', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = []
    const fetchImpl = vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers })
      if (calls.length === 1) return new Response('not found', { status: 404 })
      return new Response(JSON.stringify({ choices: [{ message: { content: 'feat: ok' } }] }), {
        status: 200,
      })
    }) as unknown as typeof fetch

    const { text } = await requestCommitMessage(
      { provider: 'opencode-go', baseUrl: 'https://opencode.ai/inference/go', models: ['m'], apiKey: 'k' },
      'm',
      's',
      'u',
      fetchImpl,
    )
    expect(text).toBe('feat: ok')
    expect(calls.map((call) => call.url)).toEqual([
      'https://opencode.ai/inference/go/chat/completions',
      'https://opencode.ai/inference/go/v1/chat/completions',
    ])
    expect(calls[0]?.headers['x-opencode-session']).toBeTruthy()
  })

  it('reports a readable reason when every candidate is missing', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 404 })) as unknown as typeof fetch
    await expect(
      requestCommitMessage(
        { provider: 'openai-compatible', baseUrl: 'https://x/go', models: ['m'], apiKey: 'k' },
        'm',
        's',
        'u',
        fetchImpl,
      ),
    ).rejects.toThrow('检查渠道 Base URL')
  })

  it('throws with the HTTP status when the channel rejects', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 401 })) as unknown as typeof fetch
    await expect(
      requestCommitMessage(
        { provider: 'openai', baseUrl: 'https://x/v1', models: ['m'], apiKey: 'k' },
        'm',
        's',
        'u',
        fetchImpl,
      ),
    ).rejects.toThrow('HTTP 401')
  })
})

describe('GitMessageService', () => {
  const git = {
    status: async () => statusOf([file('src/a.ts')]),
    combinedPatch: async () => ({ patch: 'diff\n+const a = 1', truncated: false }),
    log: async () => [] as GitLogEntry[],
  } as unknown as GitService

  it('excludes unrelated files and uses the index state for the staged template', async () => {
    const mixed = { ...file('src/new.ts', 'added'), state: 'modified' as const, unstaged: true, worktree: 'M' }
    const service = new GitMessageService({
      ...git,
      status: async () => statusOf([mixed, file('other.md')]),
    } as unknown as GitService, { list: () => [], getTarget: () => null })
    const result = await service.suggest('/repo', 'staged', DEFAULT_GIT_PREFERENCES)
    expect(result.message).toContain('src/new.ts')
    expect(result.message).toContain('feat')
    expect(result.message).not.toContain('other.md')
  })

  it('reviews only staged content, reports truncation and rejects stale responses', async () => {
    const channels: MessageChannelSource = {
      list: () => [channel({})],
      getTarget: () => ({ provider: 'openai', baseUrl: 'https://example.com', apiKey: null, models: ['gpt-5'] }),
    }
    const combinedPatch = vi.fn(async () => ({ patch: 'selected', truncated: true }))
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).messages[1].content).toBe('selected')
      return new Response(JSON.stringify({ choices: [{ message: { content: '建议补充测试' } }] }))
    })
    const service = new GitMessageService({ combinedPatch } as unknown as GitService, channels, fetchImpl as unknown as typeof fetch)
    expect(await service.reviewStaged('/repo', DEFAULT_GIT_PREFERENCES))
      .toMatchObject({ text: '建议补充测试', truncated: true })
    expect(combinedPatch).toHaveBeenCalledWith('/repo', true)
    combinedPatch.mockResolvedValueOnce({ patch: 'selected', truncated: false })
      .mockResolvedValueOnce({ patch: 'changed', truncated: false })
    await expect(service.reviewStaged('/repo', DEFAULT_GIT_PREFERENCES)).rejects.toThrow('GIT_STALE_DIFF')
  })

  it('only accepts complete merge suggestions and does not write any files', async () => {
    const channels: MessageChannelSource = {
      list: () => [channel({})],
      getTarget: () => ({ provider: 'openai', baseUrl: 'https://example.com', apiKey: null, models: ['gpt-5'] }),
    }
    let content = JSON.stringify(['combined\n'])
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content } }] })))
    const service = new GitMessageService(git, channels, fetchImpl as unknown as typeof fetch)
    const conflict = { path: 'a.txt', base: 'base', ours: 'a', theirs: 'b', working: 'conflict', revision: '1' }
    const suggestion = await service.suggestMerge(conflict, DEFAULT_GIT_PREFERENCES)
    expect(JSON.parse(suggestion.text)).toEqual(['combined\n'])
    content = '["truncated'
    await expect(service.suggestMerge(conflict, DEFAULT_GIT_PREFERENCES)).rejects.toThrow('未返回完整')
    expect(conflict.working).toBe('conflict')
  })

  it('never fabricates a review without a model', async () => {
    const service = new GitMessageService(git, { list: () => [], getTarget: () => null })
    await expect(service.reviewStaged('/repo', DEFAULT_GIT_PREFERENCES)).rejects.toThrow('GIT_REVIEW_FAILED')
  })

  it('falls back to the template when no channel is usable', async () => {
    const channels: MessageChannelSource = {
      list: () => [],
      getTarget: () => null,
    }
    const suggestion = await new GitMessageService(git, channels).suggest(
      '/repo',
      'auto',
      DEFAULT_GIT_PREFERENCES,
    )
    expect(suggestion.source).toBe('template')
    expect(suggestion.message).toContain('chore(src)')
    expect(suggestion.note).toContain('没有可用的模型渠道')
  })

  it('uses the model when a channel answers', async () => {
    const channels: MessageChannelSource = {
      list: () => [channel({})],
      getTarget: () => ({
        provider: 'openai',
        baseUrl: 'https://api.example.com/v1',
        models: ['gpt-5'],
        apiKey: 'k',
      }),
    }
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'feat: 模型结果' } }] }), {
        status: 200,
      }),
    ) as unknown as typeof fetch
    const suggestion = await new GitMessageService(git, channels, fetchImpl).suggest(
      '/repo',
      'all',
      DEFAULT_GIT_PREFERENCES,
    )
    expect(suggestion).toMatchObject({ source: 'model', message: 'feat: 模型结果' })
  })

  it('falls back with the failure note when the model call throws', async () => {
    const channels: MessageChannelSource = {
      list: () => [channel({})],
      getTarget: () => ({
        provider: 'openai',
        baseUrl: 'https://api.example.com/v1',
        models: ['gpt-5'],
        apiKey: 'k',
      }),
    }
    const fetchImpl = vi.fn(async () => {
      throw new Error('network down')
    }) as unknown as typeof fetch
    const suggestion = await new GitMessageService(git, channels, fetchImpl).suggest(
      '/repo',
      'auto',
      DEFAULT_GIT_PREFERENCES,
    )
    expect(suggestion.source).toBe('template')
    expect(suggestion.note).toContain('network down')
    expect(suggestion.note).toContain('本地模板')
    expect(suggestion.model).toContain('gpt-5')
  })

  it('rejects when there is nothing to describe', async () => {
    const emptyGit = {
      status: async () => statusOf([]),
      combinedPatch: async () => ({ patch: '', truncated: false }),
      log: async () => [],
    } as unknown as GitService
    const channels: MessageChannelSource = { list: () => [], getTarget: () => null }
    await expect(
      new GitMessageService(emptyGit, channels).suggest('/repo', 'auto', DEFAULT_GIT_PREFERENCES),
    ).rejects.toThrow('没有可提交的改动')
  })
})

describe('parseMessageUsage', () => {
  it('reads OpenAI and Anthropic usage shapes and ignores missing fields', () => {
    expect(
      parseMessageUsage({
        usage: {
          prompt_tokens: 120,
          completion_tokens: 30,
          prompt_tokens_details: { cached_tokens: 40 },
        },
      }),
    ).toEqual({ input: 120, output: 30, cacheRead: 40, cacheWrite: 0 })
    expect(
      parseMessageUsage({
        usage: {
          input_tokens: 200,
          output_tokens: 50,
          cache_read_input_tokens: 60,
          cache_creation_input_tokens: 10,
        },
      }),
    ).toEqual({ input: 200, output: 50, cacheRead: 60, cacheWrite: 10 })
    expect(parseMessageUsage({ usage: {} })).toBeNull()
    expect(parseMessageUsage({})).toBeNull()
  })
})
