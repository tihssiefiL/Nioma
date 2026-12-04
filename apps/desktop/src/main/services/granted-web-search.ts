import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { WebSearchResult } from '@nioma/protocol'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')

export type SearchFn = (query: string, maxResults?: number) => Promise<WebSearchResult[]>

/** Pure: render results as a compact numbered list for the model. */
export function formatResults(query: string, results: WebSearchResult[]): string {
  if (results.length === 0) return `搜索「${query}」未找到相关结果。`
  const lines = results.map(
    (item, index) =>
      `${index + 1}. ${item.title}\n   ${item.url}` + (item.snippet ? `\n   ${item.snippet}` : ''),
  )
  return `搜索「${query}」的结果：\n\n${lines.join('\n\n')}\n\n需要全文时用 web_fetch 读取对应 URL。`
}

/**
 * Web search tool. The actual search runs in the main process (hidden
 * BrowserWindow); this factory only formats and delegates through the
 * injected SearchFn, so it stays pure and statically importable.
 */
export function createWebSearchTool(
  pi: PiModule,
  Type: TypeBoxModule,
  search: SearchFn,
): ToolDefinition {
  return pi.defineTool({
    name: 'web_search',
    label: '联网搜索',
    description:
      '联网搜索关键词，返回结果列表（标题、URL、摘要）。' +
      '适合查资料、找文档、了解最新信息；需要页面全文时再用 web_fetch 读取结果中的 URL。',
    promptSnippet: 'web_search(query) — 联网搜索，返回标题/URL/摘要列表',
    parameters: Type.Object({
      query: Type.String({ description: '搜索关键词' }),
      maxResults: Type.Optional(Type.Number({ description: '最多返回条数，默认 8，上限 20' })),
    }),
    async execute(_toolCallId, params) {
      const query = String(params.query ?? '').trim()
      const maxResults =
        typeof params.maxResults === 'number' && Number.isFinite(params.maxResults)
          ? Math.max(1, Math.min(Math.floor(params.maxResults), 20))
          : undefined

      if (!query) {
        return {
          content: [{ type: 'text' as const, text: '搜索词不能为空。' }],
          details: { query: '', count: 0 },
          isError: true,
        }
      }

      try {
        const results = await search(query, maxResults)
        return {
          content: [{ type: 'text' as const, text: formatResults(query, results) }],
          details: { query, count: results.length },
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `搜索失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          details: { query, count: 0 },
          isError: true,
        }
      }
    },
  })
}