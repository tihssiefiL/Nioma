import { describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import * as Type from 'typebox'
import type { WebSearchResult } from '@nioma/protocol'
import { createWebSearchTool, formatResults } from './granted-web-search'
import { extractText } from './tool-events'

const hits: WebSearchResult[] = [
  { title: 'Electron 文档', url: 'https://www.electronjs.org/docs', snippet: '构建桌面应用' },
  { title: 'Bing', url: 'https://www.bing.com', snippet: '' },
]

function call(tool: ReturnType<typeof createWebSearchTool>, args: unknown) {
  return tool.execute('t1', args as never, undefined, undefined, undefined as never)
}

describe('formatResults', () => {
  it('renders a numbered list with urls and snippets', () => {
    const text = formatResults('electron', hits)
    expect(text).toContain('1. Electron 文档')
    expect(text).toContain('https://www.electronjs.org/docs')
    expect(text).toContain('构建桌面应用')
    expect(text).toContain('2. Bing')
    expect(text).toContain('web_fetch')
  })

  it('renders an empty-result message', () => {
    expect(formatResults('nothing', [])).toContain('未找到相关结果')
  })
})

describe('web_search tool', () => {
  it('delegates to the injected search fn and formats results', async () => {
    const calls: Array<{ query: string; max?: number }> = []
    const tool = createWebSearchTool(pi, Type, async (query, max) => {
      calls.push({ query, max })
      return hits
    })

    const result = await call(tool, { query: ' electron ', maxResults: 5 })

    expect(calls).toEqual([{ query: 'electron', max: 5 }])
    expect(extractText(result.content)).toContain('Electron 文档')
    expect(result.details).toEqual({ query: 'electron', count: 2 })
    expect(result.isError).toBeUndefined()
  })

  it('clamps maxResults into [1, 20]', async () => {
    let seen: number | undefined
    const tool = createWebSearchTool(pi, Type, async (_query, max) => {
      seen = max
      return hits
    })

    await call(tool, { query: 'x', maxResults: 999 })
    expect(seen).toBe(20)
    await call(tool, { query: 'x', maxResults: -3 })
    expect(seen).toBe(1)
  })

  it('rejects an empty query without calling search', async () => {
    let called = false
    const tool = createWebSearchTool(pi, Type, async () => {
      called = true
      return hits
    })

    const result = await call(tool, { query: '   ' })

    expect(called).toBe(false)
    expect(result.isError).toBe(true)
    expect(extractText(result.content)).toContain('搜索词不能为空')
  })

  it('surfaces search failures as isError with a stable shape', async () => {
    const tool = createWebSearchTool(pi, Type, async () => {
      throw new Error('SEARCH_TIMEOUT: 搜索页加载超时')
    })

    const result = await call(tool, { query: 'x' })

    expect(result.isError).toBe(true)
    expect(extractText(result.content)).toContain('SEARCH_TIMEOUT')
    expect(result.details).toEqual({ query: 'x', count: 0 })
  })

  it('handles zero results without error', async () => {
    const tool = createWebSearchTool(pi, Type, async () => [])
    const result = await call(tool, { query: 'x' })

    expect(result.isError).toBeUndefined()
    expect(extractText(result.content)).toContain('未找到相关结果')
    expect(result.details).toEqual({ query: 'x', count: 0 })
  })
})