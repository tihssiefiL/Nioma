import { describe, expect, it } from 'vitest'
import * as Type from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { createPageTools, type PageCaller } from './granted-page-tools'
import type { PageActResult, PageExtractResult, PageOpenResult, PageWaitResult } from '@nioma/protocol'

const pi = { defineTool: <T>(definition: T): T => definition } as unknown as Parameters<typeof createPageTools>[0]

function makeTools(call: Partial<PageCaller>): Map<string, ToolDefinition> {
  const stub = new Proxy(call as PageCaller, {
    get(target, key) {
      const value = (target as unknown as Record<PropertyKey, unknown>)[key]
      if (typeof value === 'function') return value
      return async () => {
        throw new Error(`unexpected call: ${String(key)}`)
      }
    },
  })
  const tools = createPageTools(pi, Type, stub)
  return new Map(tools.map((tool) => [tool.name, tool]))
}

async function runTool(tool: ToolDefinition, params: Record<string, unknown>): Promise<{
  text: string
  images: number
  isError: boolean
  details: unknown
}> {
  const execute = tool.execute as (
    id: string,
    params: Record<string, unknown>,
  ) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean }>
  const result = await execute('call-1', params)
  const text = result.content
    .filter((item) => item.type === 'text')
    .map((item) => item.text ?? '')
    .join('\n')
  return {
    text,
    images: result.content.filter((item) => item.type === 'image').length,
    isError: result.isError === true,
    details: result.details,
  }
}

const summary = {
  pageId: 'page-1',
  url: 'http://localhost:3000/export',
  title: '导出管理',
  generation: 7,
  loading: false,
  elements: [
    { ref: 'r7-1', role: 'heading', name: '导出管理' },
    { ref: 'r7-2', role: 'button', name: '导出' },
  ],
  truncated: false,
  counts: { candidates: 2, interactive: 2, context: 0 },
  text: '导出管理 点击导出按钮',
  textTruncated: false,
  textLength: 12,
}

describe('Round 24.3.7 页面工具返回结果（摘要 / 变化 / 组合截图）', () => {
  it('page_open 直接返回元素引用与可见文本摘要', async () => {
    const openResult: PageOpenResult = {
      pageId: 'page-1',
      url: summary.url,
      title: summary.title,
      generation: summary.generation,
      loading: false,
      summary,
      reusedTab: false,
    }
    const tools = makeTools({ open: async () => openResult })
    const out = await runTool(tools.get('page_open')!, { url: summary.url })
    expect(out.isError).toBe(false)
    expect(out.text).toContain('r7-1')
    expect(out.text).toContain('r7-2')
    expect(out.text).toContain('button「导出」')
    expect(out.text).toContain('可见文本')
    expect(out.text).toContain('代际 7')
  })

  it('page_act 返回代际、导航、元素变化、pending 与新代际引用', async () => {
    const actResult: PageActResult = {
      pageId: 'page-1',
      url: summary.url,
      title: summary.title,
      generation: 8,
      loading: false,
      action: 'click',
      generationBefore: 7,
      change: {
        navigated: true,
        added: [{ role: 'button', name: '导出' }],
        removed: [{ role: 'link', name: '导出管理' }],
        truncated: false,
      },
      summary: {
        ...summary,
        generation: 8,
        elements: [
          { ref: 'r8-1', role: 'heading', name: '导出管理' },
          { ref: 'r8-2', role: 'button', name: '导出' },
        ],
        text: '正在导出…',
      },
      pending: true,
    }
    const tools = makeTools({ act: async () => actResult })
    const out = await runTool(tools.get('page_act')!, { action: 'click', ref: 'r7-1' })
    expect(out.text).toContain('操作前代际 7，当前代际 8')
    expect(out.text).toContain('发生了导航')
    expect(out.text).toContain('新增元素')
    expect(out.text).toContain('消失元素')
    expect(out.text).toContain('page_wait')
    expect(out.text).toContain('r8-2')
  })

  it('page_wait 命中时返回证据与摘要，超时时返回可见文本片段与 isError', async () => {
    const matched: PageWaitResult = {
      pageId: 'page-1',
      url: summary.url,
      matched: true,
      waitedMs: 320,
      condition: { kind: 'text', value: '导出完成' },
      generation: 9,
      loading: false,
      evidence: '命中文本：…导出完成：2 条记录…',
      summary: { ...summary, generation: 9, text: '导出完成：2 条记录（rec-1、rec-2）' },
      timedOut: false,
    }
    const tools = makeTools({ waitFor: async () => matched })
    const ok = await runTool(tools.get('page_wait')!, { kind: 'text', value: '导出完成' })
    expect(ok.isError).toBe(false)
    expect(ok.text).toContain('证据：命中文本')
    expect(ok.text).toContain('导出完成：2 条记录')
    expect(ok.text).toContain('r7-1')

    const timeout: PageWaitResult = {
      pageId: 'page-1',
      url: summary.url,
      matched: false,
      waitedMs: 1000,
      condition: { kind: 'text', value: '导出完成' },
      generation: 7,
      loading: true,
      evidence: '页面仍显示 正在导出…',
      timedOut: true,
      error: '等待 1000ms 后条件「导出完成」仍未满足',
    }
    const tools2 = makeTools({ waitFor: async () => timeout })
    const failed = await runTool(tools2.get('page_wait')!, { kind: 'text', value: '导出完成' })
    expect(failed.isError).toBe(true)
    expect(failed.text).toContain('当前可见文本片段')
    expect(failed.text).toContain('正在导出')
  })

  it('page_extract 支持 screenshot 参数：一致时返回图片内容块，失败时保留文本', async () => {
    const withShot: PageExtractResult = {
      pageId: 'page-1',
      url: summary.url,
      mode: 'text',
      selector: 'body',
      text: '导出完成：2 条记录（rec-1、rec-2）',
      truncated: false,
      generation: 9,
      consistency: 'same_state',
      screenshot: {
        pageId: 'page-1',
        url: summary.url,
        mimeType: 'image/png',
        base64: Buffer.from('fake-png').toString('base64'),
        bytes: 1024,
        width: 1280,
        height: 900,
        file: 'screenshots/shot-1.png',
      },
    }
    const tools = makeTools({ extract: async (input) => withShot })
    const out = await runTool(tools.get('page_extract')!, { mode: 'text', screenshot: true })
    expect(out.images).toBe(1)
    expect(out.text).toContain('导出完成')
    expect(out.text).toContain('已同时截取当前页面')
    expect(out.text).toContain('screenshots/shot-1.png')
    const details = out.details as { result: { screenshot?: { base64: string } } }
    // details 里不保留 base64（只随图片内容块给模型）。
    expect(details.result.screenshot?.base64).toBe('')

    const partial: PageExtractResult = {
      ...withShot,
      consistency: 'skipped_loading',
      screenshot: undefined,
      screenshotError: '页面仍在异步处理中',
    }
    const tools2 = makeTools({ extract: async () => partial })
    const out2 = await runTool(tools2.get('page_extract')!, { mode: 'text', screenshot: true })
    expect(out2.isError).toBe(false)
    expect(out2.images).toBe(0)
    expect(out2.text).toContain('导出完成')
    expect(out2.text).toContain('截图未完成')
    expect(out2.text).toContain('仍然有效')
  })

  it('page_extract 的 schema 暴露 screenshot 布尔参数', () => {
    const tools = makeTools({})
    const schema = tools.get('page_extract')!.parameters as {
      properties: Record<string, { type?: string }>
    }
    expect(schema.properties.screenshot?.type).toBe('boolean')
  })
})
