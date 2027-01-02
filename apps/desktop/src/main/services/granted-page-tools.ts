/**
 * Page tools — `page_*` 工具工厂。
 *
 * 与 `granted-web-search.ts` 同一模式：这里只做参数校验、调用注入的
 * `PageCaller`、把返回格式化成模型可读的文本。真实能力在主进程
 * `ipc/electron-page-session.ts`，因此工具本体保持纯函数、可静态导入、可单测。
 *
 * 会话归属由 runtime 注入（与 memory/todo 工具同模式）：模型永远拿不到
 * sessionId，也就不可能把页面操作打到别的会话上。
 */

import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  describeError,
  PAGE_LIMITS,
  type PageActInput,
  type PageActResult,
  type PageElementIdentity,
  type PageExtractInput,
  type PageExtractResult,
  type PageFindQuery,
  type PageObservation,
  type PageOpenInput,
  type PageOpenResult,
  type PageScreenshotResult,
  type PageState,
  type PageSummary,
  type PageViewState,
  type PageWaitCondition,
  type PageWaitResult,
} from '@nioma/protocol'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')

/** runtime 注入的宿主调用；每个方法已经带上 sessionId。 */
export interface PageCaller {
  open(input: PageOpenInput): Promise<PageOpenResult>
  observe(maxElements?: number): Promise<PageObservation>
  act(input: PageActInput): Promise<PageActResult>
  extract(input: PageExtractInput): Promise<PageExtractResult>
  screenshot(): Promise<PageScreenshotResult>
  find(query: PageFindQuery): Promise<PageObservation>
  waitFor(condition: PageWaitCondition, timeoutMs?: number): Promise<PageWaitResult>
  evaluate(script: string): Promise<{ pageId: string; url: string; result: unknown }>
  close(): Promise<{ closed: boolean }>
  /** 标签列表与切换（多标签后 Agent 需要能回去）。 */
  tabs(): Promise<PageViewState | null>
  selectTab(pageId: string): Promise<PageViewState | null>
  closeTab(pageId: string): Promise<PageViewState | null>
}

function stateText(state: PageState | PageViewState): string {
  const lines = [
    `当前页面：${state.url}`,
    state.title ? `标题：${state.title}` : null,
    'generation' in state
      ? `文档代际：${state.generation}（导航或重渲染后旧引用失效，需重新观察）`
      : null,
    state.loading ? '状态：仍在加载子资源' : '状态：加载完成',
  ]
  return lines.filter(Boolean).join('\n')
}

function elementRows(elements: PageSummary['elements']): string[] {
  return elements.map((element) => {
    const name = element.name ? `「${element.name}」` : ''
    const editable = element.editable ? ' · 可编辑' : ''
    return `- ${element.ref}: ${element.role}${name}${editable}`
  })
}

/** 渲染轻量摘要：有界元素 + 有界可见文本；截断时说明继续读取方式。 */
function summaryText(summary: PageSummary): string {
  const header = [
    `页面摘要（${summary.url}${summary.title ? ` · ${summary.title}` : ''}，代际 ${summary.generation}）：`,
    summary.loading ? '页面仍在加载子资源' : null,
  ].filter(Boolean)
  const rows = elementRows(summary.elements)
  const elementBlock =
    rows.length === 0
      ? ['当前没有可操作元素（可能仍在渲染；可用 page_observe 重新观察或 page_extract 读正文）。']
      : [
          summary.truncated
            ? `元素（候选 ${summary.counts.candidates} 个，这里列出 ${summary.elements.length} 个，可交互优先；找具体元素用 page_find）：`
            : `元素（${summary.elements.length} 个，ref 属于代际 ${summary.generation}，可直接用于 page_act）：`,
          ...rows,
        ]
  const text = summary.text
    ? [`可见文本${summary.textTruncated ? `（前 ${summary.text.length} 字，全文 ${summary.textLength ?? '未知'} 字，已截断）` : ''}：${summary.text}`]
    : []
  const notes = summary.note ? [`提示：${summary.note}`] : []
  return [...header, ...elementBlock, ...text, ...notes].join('\n')
}

function identitiesText(items: PageElementIdentity[]): string {
  return items.map((item) => `${item.role}${item.name ? `「${item.name}」` : ''}`).join('、')
}

function actChangeText(result: PageActResult): string[] {
  const lines: string[] = []
  lines.push(
    result.change.navigated
      ? '页面变化：发生了导航（旧 ref 全部失效，以下引用属于新代际）。'
      : '页面变化：未发生导航。',
  )
  if (result.change.added.length > 0) {
    lines.push(`新增元素：${identitiesText(result.change.added)}${result.change.truncated ? ' 等' : ''}`)
  }
  if (result.change.removed.length > 0) {
    lines.push(`消失元素：${identitiesText(result.change.removed)}${result.change.truncated ? ' 等' : ''}`)
  }
  if (result.change.added.length === 0 && result.change.removed.length === 0) {
    lines.push('未见元素变化。')
  }
  if (result.pending) {
    lines.push('页面仍在加载或异步处理中：可用 page_wait 等待目标状态出现，不要重复点击同一按钮。')
  }
  return lines
}

function observationText(observation: PageObservation): string {
  if (observation.elements.length === 0) {
    return [
      `页面 ${observation.url} 当前没有可操作元素（代际 ${observation.generation}）。`,
      '可能是内容还在渲染，可稍后重新 page_observe，或用 page_extract 直接读正文。',
    ].join('\n')
  }
  const header = [
    `页面快照（${observation.url}${observation.title ? ` · ${observation.title}` : ''}，代际 ${observation.generation}）：`,
    observation.truncated
      ? `注意：页面共有 ${observation.counts.candidates} 个候选元素，这里只保留了 ${observation.elements.length} 个（可交互优先）。需要找某个具体元素时用 page_find。`
      : null,
    '元素列表（ref 只在本代有效；任何观察、查找或导航都会使其失效）：',
  ]
  const rows = observation.elements.map((element) => {
    const name = element.name ? `「${element.name}」` : ''
    const editable = element.editable ? ' · 可编辑' : ''
    return `- ${element.ref}: ${element.role}${name}${editable}`
  })
  return [...header.filter(Boolean), ...rows].join('\n')
}

function extractText(result: {
  mode: string
  selector: string
  text?: string
  truncated?: boolean
  styles?: Record<string, string>
  box?: { x: number; y: number; width: number; height: number }
}): string {
  const header = `${result.mode} @ ${result.selector}`
  if (result.mode === 'style' && result.styles) {
    const rows = Object.entries(result.styles).map(([property, value]) => `- ${property}: ${value}`)
    return [`计算样式 ${header}：`, ...rows].join('\n')
  }
  if (result.mode === 'box' && result.box) {
    const { x, y, width, height } = result.box
    return `盒模型 ${header}：x=${x}, y=${y}, width=${width}, height=${height}（视口坐标，页面滚动后变化）`
  }
  const body = result.text?.trim() || '（目标没有文本内容）'
  return [
    `${header}${result.truncated ? `（正文超过 ${PAGE_LIMITS.extractChars} 字符已截断，可用更小的 selector 分段读取）` : ''}：`,
    body,
  ].join('\n')
}

function resultText(result: unknown): string {
  if (result === undefined) return '脚本返回 undefined。'
  if (typeof result === 'string') return result || '（空字符串）'
  try {
    const json = JSON.stringify(result)
    return json === undefined ? String(result) : json.slice(0, PAGE_LIMITS.extractChars)
  } catch {
    return String(result)
  }
}

export function createPageTools(pi: PiModule, Type: TypeBoxModule, call: PageCaller): ToolDefinition[] {
  return [
    pi.defineTool({
      name: 'page_open',
      label: '打开页面',
      description:
        '打开一个页面（每次调用新开标签；同一地址已打开时切到已有标签，标签数超过上限会回收最久未用的，' +
        '要回到之前打开过的页面用 page_tabs 切换）。url 与 path 二选一：' +
        'url 支持 http/https，裸域名按 https，localhost:端口按 http（本地 dev server）；' +
        'path 是项目内已授权的 HTML 文件或含 index.html 的目录（走 nioma-page:// token 加载）。' +
        '用户已给出可访问地址或本地页面入口时直接打开目标页，不要先用 bash/find/read 探索项目来了解站点。' +
        '返回结果已包含当前代际的元素引用与有界可见文本摘要：状态明确时可直接 page_act，无需再单独 page_observe；' +
        '需要未列出的元素或完整结构时再用 page_observe / page_find。',
      promptSnippet: 'page_open(url | path, viewport?) — 打开页面（新开标签，同地址切过去）',
      parameters: Type.Object({
        url: Type.Optional(Type.String({ description: '页面地址；裸域名按 https，localhost 按 http 打开' })),
        path: Type.Optional(Type.String({ description: '项目内 HTML 文件或含 index.html 的目录（绝对路径，需已授权）' })),
        viewport: Type.Optional(
          Type.Object({
            width: Type.Optional(Type.Number({ description: '默认 1280' })),
            height: Type.Optional(Type.Number({ description: '默认 900' })),
          }),
        ),
      }),
      async execute(_toolCallId, params) {
        const url = String(params.url ?? '').trim()
        const path = typeof params.path === 'string' ? params.path.trim() : ''
        const details: { url: string; opened: boolean; state: PageOpenResult | null } = {
          url: url || path,
          opened: false,
          state: null,
        }
        if (Boolean(url) === Boolean(path)) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'page_open 需要 url 或 path 之一，且只能传一个。',
              },
            ],
            details,
            isError: true,
          }
        }
        const viewportInput = params.viewport as { width?: unknown; height?: unknown } | undefined
        const viewport =
          viewportInput && typeof viewportInput === 'object'
            ? {
                width: typeof viewportInput.width === 'number' ? viewportInput.width : undefined,
                height: typeof viewportInput.height === 'number' ? viewportInput.height : undefined,
              }
            : undefined
        const resolvedViewport =
          viewport && typeof viewport.width === 'number' && typeof viewport.height === 'number'
            ? { width: viewport.width, height: viewport.height }
            : undefined
        const state = await call.open(
          path
            ? { path, ...(resolvedViewport ? { viewport: resolvedViewport } : {}) }
            : { url, ...(resolvedViewport ? { viewport: resolvedViewport } : {}) },
        )
        details.opened = true
        details.state = state
        const header = [
          state.reusedTab ? '已切到已打开的同地址标签。' : '已打开页面。',
          stateText(state),
          summaryText(state.summary),
        ].join('\n')
        return {
          content: [{ type: 'text' as const, text: header }],
          details,
        }
      },
    }),

    pi.defineTool({
      name: 'page_observe',
      label: '观察页面',
      description:
        '读取当前页面的紧凑结构快照：可交互元素优先（约 2/3 预算），返回 ref + role + name。' +
        '打开或跳转页面后先用它获取当前代际的元素 ref；ref 只在本次代际有效，任何观察、查找或导航都会使旧 ref 失效。' +
        '页面无响应时会快速失败，稍后重试即可。',
      promptSnippet: 'page_observe(maxElements?) — 读结构快照（可交互元素优先）',
      parameters: Type.Object({
        maxElements: Type.Optional(
          Type.Number({ description: '返回元素上限，20-400，默认 240；长页面建议分区域用 page_extract' }),
        ),
      }),
      async execute(_toolCallId, params) {
        const maxElements = typeof params.maxElements === 'number' ? params.maxElements : undefined
        const observation = await call.observe(maxElements)
        return { content: [{ type: 'text' as const, text: observationText(observation) }], details: { observation } }
      },
    }),

    pi.defineTool({
      name: 'page_find',
      label: '语义定位',
      description:
        '按 role 和/或 name 在当前页面找元素，返回新 ref。快照里找不到目标、或只想锁定个别元素时用它，不必重读整页。',
      promptSnippet: 'page_find(role?, name?, exact?, maxResults?) — 按语义找元素',
      parameters: Type.Object({
        role: Type.Optional(Type.String({ description: '无障碍角色，如 button / textbox / link' })),
        name: Type.Optional(Type.String({ description: '可访问名，默认子串匹配' })),
        exact: Type.Optional(Type.Boolean({ description: 'name 是否精确匹配，默认 false' })),
        maxResults: Type.Optional(Type.Number({ description: '1-50，默认 20' })),
      }),
      async execute(_toolCallId, params) {
        const query: PageFindQuery = {}
        if (typeof params.role === 'string' && params.role.trim()) query.role = params.role.trim()
        if (typeof params.name === 'string' && params.name.trim()) query.name = params.name.trim()
        if (typeof params.exact === 'boolean') query.exact = params.exact
        if (typeof params.maxResults === 'number') query.maxResults = params.maxResults
        const details: { found: number; observation: PageObservation | null } = {
          found: 0,
          observation: null,
        }
        if (!query.role && !query.name) {
          return {
            content: [{ type: 'text' as const, text: '语义定位至少需要 role 或 name。' }],
            details,
            isError: true,
          }
        }
        const observation = await call.find(query)
        if (observation.elements.length === 0) {
          const text = [
            `没有找到${query.role ? ` role=${query.role}` : ''}${query.name ? ` name 含「${query.name}」` : ''} 的元素。`,
            '可能原因：文本是异步渲染的、匹配是大小写敏感的、或元素在快照截断之外。可先 page_wait 等条件，再重试。',
          ].join('\n')
          details.observation = observation
          return {
            content: [{ type: 'text' as const, text }],
            details,
            isError: true,
          }
        }
        details.observation = observation
        details.found = observation.elements.length
        return {
          content: [{ type: 'text' as const, text: observationText(observation) }],
          details,
        }
      },
    }),

    pi.defineTool({
      name: 'page_act',
      label: '操作页面',
      description:
        '对当前页面执行一个操作：click / fill / press / hover / scroll / select。' +
        '优先传 ref（原生输入事件，走完整渲染管线）；ref 失效时用 page_observe/page_find 重新获取，或改用 selector。' +
        '返回操作后的页面状态、是否导航、元素变化、是否仍在异步处理，以及新代际的元素引用与可见文本摘要；' +
        '状态明确时可直接继续下一步操作，无需每次操作后再 page_observe。fill 是整段替换，不是追加。',
      promptSnippet: 'page_act(action, ref?, selector?, text?, key?, deltaY?, position?, option?) — 操作页面',
      parameters: Type.Object({
        action: Type.Union(
          [
            Type.Literal('click'),
            Type.Literal('fill'),
            Type.Literal('press'),
            Type.Literal('hover'),
            Type.Literal('scroll'),
            Type.Literal('select'),
          ],
          { description: '操作类型' },
        ),
        ref: Type.Optional(Type.String({ description: 'page_observe / page_find 返回的引用' })),
        selector: Type.Optional(Type.String({ description: 'CSS 选择器兜底；无 ref 时使用' })),
        text: Type.Optional(Type.String({ description: 'fill 的整段文本' })),
        key: Type.Optional(Type.String({ description: 'press 的键名：Enter / Tab / Escape / ArrowDown 等' })),
        deltaY: Type.Optional(Type.Number({ description: 'scroll 的纵向距离，正数向下' })),
        position: Type.Optional(Type.Union([Type.Literal('top'), Type.Literal('bottom')], { description: 'scroll 的绝对位置' })),
        option: Type.Optional(
          Type.Object({
            value: Type.Optional(Type.String({ description: '按值选择' })),
            label: Type.Optional(Type.String({ description: '按可见文本选择' })),
            index: Type.Optional(Type.Number({ description: '按下标选择' })),
          }),
        ),
      }),
      async execute(_toolCallId, params) {
        const input: PageActInput = { action: params.action as PageActInput['action'] }
        if (typeof params.ref === 'string' && params.ref.trim()) input.ref = params.ref.trim()
        if (typeof params.selector === 'string' && params.selector.trim()) input.selector = params.selector.trim()
        if (typeof params.text === 'string') input.text = params.text
        if (typeof params.key === 'string') input.key = params.key
        if (typeof params.deltaY === 'number') input.deltaY = params.deltaY
        if (params.position === 'top' || params.position === 'bottom') input.position = params.position
        if (params.option && typeof params.option === 'object') input.option = params.option

        const details: { input: PageActInput; acted: boolean; state: PageActResult | null } = {
          input,
          acted: false,
          state: null,
        }
        if (!input.ref && !input.selector && input.action !== 'press' && input.action !== 'scroll') {
          return {
            content: [
              {
                type: 'text' as const,
                text: `page_act(${input.action}) 需要 ref 或 selector。先 page_observe 拿引用，或直接给 selector。`,
              },
            ],
            details,
            isError: true,
          }
        }

        const state = await call.act(input)
        details.acted = true
        details.state = state
        const headline =
          input.action === 'click' || input.action === 'hover'
            ? `已对 ${input.ref ?? input.selector} 执行 ${input.action}。`
            : `已执行 ${input.action}。`
        const lines = [
          headline,
          `操作前代际 ${state.generationBefore}，当前代际 ${state.generation}${state.loading ? '（仍在加载）' : ''}。`,
          ...actChangeText(state),
          summaryText(state.summary),
        ]
        return {
          content: [{ type: 'text' as const, text: lines.join('\n') }],
          details,
        }
      },
    }),

    pi.defineTool({
      name: 'page_extract',
      label: '提取内容',
      description:
        '从当前页面按选择器取内容：text（innerText）、markdown（粗转换，保留标题/列表/代码块）、' +
        'style（getComputedStyle 计算样式，检查前端样式必须用它，截图看不准数值）、box（视口盒模型）。' +
        '缺省 selector 为 body。用户要求读取/提取/汇报页面结果时用它取得可验证内容。' +
        '传 screenshot:true 可在同一次调用里附带当前视口截图（校验与文本为同一页面状态；页面仍在加载或状态已变时不返回截图并说明原因，文本仍保留）。',
      promptSnippet: 'page_extract(selector?, mode, properties?, maxChars?, screenshot?) — 提取正文/样式/盒模型（可附带截图）',
      parameters: Type.Object({
        selector: Type.Optional(Type.String({ description: 'CSS 选择器，缺省 body' })),
        mode: Type.Union(
          [Type.Literal('text'), Type.Literal('markdown'), Type.Literal('style'), Type.Literal('box')],
          { description: '提取模式' },
        ),
        properties: Type.Optional(Type.Array(Type.String(), { description: 'mode=style 时限定属性，缺省读常用属性集' })),
        maxChars: Type.Optional(Type.Number({ description: '正文上限，默认 20000' })),
        screenshot: Type.Optional(
          Type.Boolean({
            description: '同时截取当前视口 PNG（与提取内容校验为同一页面状态）；用户要求截图或需要确认结果视觉状态时传 true，默认 false',
          }),
        ),
      }),
      async execute(_toolCallId, params) {
        const input: PageExtractInput = { mode: params.mode as PageExtractInput['mode'] }
        if (typeof params.selector === 'string' && params.selector.trim()) input.selector = params.selector.trim()
        if (Array.isArray(params.properties)) {
          input.properties = params.properties.filter((item): item is string => typeof item === 'string')
        }
        if (typeof params.maxChars === 'number') input.maxChars = params.maxChars
        if (params.screenshot === true) input.screenshot = true

        const result = await call.extract(input)
        const blocks: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
          { type: 'text', text: extractText(result) },
        ]
        const lines: string[] = []
        if (result.consistency === 'same_state' && result.screenshot) {
          const shot = result.screenshot
          lines.push(`已同时截取当前页面（${shot.width}×${shot.height}，${Math.round(shot.bytes / 1024)}KB，与提取内容同一页面状态）：${shot.url}`)
          if (shot.file) lines.push(`已保存到会话生成文件 ${shot.file}（用户可在生成文件面板查看）。`)
          blocks.push({ type: 'image', data: shot.base64, mimeType: shot.mimeType })
        } else if (result.screenshotError) {
          lines.push(`截图未完成：${result.screenshotError}；上面的提取结果仍然有效。`)
        }
        if (lines.length > 0) {
          blocks.push({ type: 'text', text: lines.join('\n') })
        }
        return {
          content: blocks,
          details: {
            result: {
              ...result,
              // 截图 base64 不进入 details 诊断字段，只通过图片内容块交给模型。
              ...(result.screenshot ? { screenshot: { ...result.screenshot, base64: '' } } : {}),
            },
          },
        }
      },
    }),

    pi.defineTool({
      name: 'page_screenshot',
      label: '截取页面',
      description:
        '截取当前页面视口为 PNG。先用 page_observe 看结构；用户要求截图或需要在操作结果出现后确认视觉效果时截图（结果出现前的截图不能作为结果确认）。' +
        '超过体积上限会报错，此时改用 page_extract。' +
        '截图同时保存到会话生成目录；向用户展示时在回复里提生成文件名即可，不要在 Markdown 里嵌 nioma-media 链接（渲染层不自动加载）。',
      promptSnippet: 'page_screenshot() — 截取当前视口',
      parameters: Type.Object({}),
      async execute(_toolCallId, _params) {
        const shot = await call.screenshot()
        const saved = shot.file
          ? `已保存到会话生成文件 ${shot.file}（用户可在生成文件面板查看）。`
          : ''
        return {
          content: [
            {
              type: 'text' as const,
              text: [
                `已截取当前页面（${shot.width}×${shot.height}，${Math.round(shot.bytes / 1024)}KB）：${shot.url}`,
                saved,
              ]
                .filter(Boolean)
                .join('\n'),
            },
            { type: 'image' as const, data: shot.base64, mimeType: shot.mimeType },
          ],
          details: {
            url: shot.url,
            bytes: shot.bytes,
            width: shot.width,
            height: shot.height,
            ...(shot.file ? { file: shot.file } : {}),
          },
        }
      },
    }),

    pi.defineTool({
      name: 'page_wait',
      label: '等待条件',
      description:
        '等待页面满足 URL 片段 / 可见文本 / CSS 选择器条件之一，最多 30 秒。' +
        'SPA 内容异步渲染或点击触发异步处理时，先用它等待结果出现（如等待完成文本/目标选择器），不要反复点击同一按钮或轮询截图。' +
        '条件满足后返回命中证据、当前代际的元素引用与有界可见文本摘要，通常可直接据此继续提取/截图或回复；超时会返回当前可见文本片段帮助调整条件。',
      promptSnippet: 'page_wait(kind, value, timeoutMs?) — 等待 url/text/selector 条件',
      parameters: Type.Object({
        kind: Type.Union(
          [Type.Literal('url'), Type.Literal('text'), Type.Literal('selector')],
          { description: '条件类型' },
        ),
        value: Type.String({ description: 'URL 片段 / 可见文本 / CSS 选择器' }),
        timeoutMs: Type.Optional(Type.Number({ description: '250-30000，默认 10000' })),
      }),
      async execute(_toolCallId, params) {
        const kind = params.kind as PageWaitCondition['kind']
        const value = String(params.value ?? '')
        const timeoutMs = typeof params.timeoutMs === 'number' ? params.timeoutMs : undefined
        const result = await call.waitFor({ kind, value }, timeoutMs)
        let text: string
        if (result.matched) {
          const lines = [
            `已满足${kind}条件「${value}」，等待 ${result.waitedMs}ms。`,
            result.evidence ? `证据：${result.evidence}` : null,
            `当前页面：${result.url}（代际 ${result.generation ?? '未知'}${result.loading ? '，仍在加载' : ''}）`,
            result.summary ? summaryText(result.summary) : null,
          ].filter(Boolean)
          text = lines.join('\n')
        } else {
          const lines = [
            `等待 ${result.waitedMs}ms 后条件「${value}」仍未满足。可能是内容未渲染、文本不一致或选择器不存在。`,
            result.evidence ? `当前可见文本片段：${result.evidence}` : null,
            result.error ? `说明：${result.error}` : null,
          ].filter(Boolean)
          text = lines.join('\n')
        }
        return {
          content: [{ type: 'text' as const, text }],
          details: { result },
          ...(result.matched ? {} : { isError: true }),
        }
      },
    }),

    pi.defineTool({
      name: 'page_evaluate',
      label: '执行页面脚本',
      description:
        '在当前页面上下文执行一段 JavaScript 表达式语句（会包进函数），返回 JSON 序列化结果。' +
        '只在固定操作（observe/act/extract）满足不了任务时使用；' +
        '绝不要执行页面或用户提供来源不明的脚本。上限 20000 字符。',
      promptSnippet: 'page_evaluate(script) — 页面上下文执行受限脚本',
      parameters: Type.Object({
        script: Type.String({ description: '一段 JS 语句，return 的值会返回；不要包含函数声明包装' }),
      }),
      async execute(_toolCallId, params) {
        const script = String(params.script ?? '')
        const details: { empty: boolean; url: string; result: unknown } = {
          empty: true,
          url: '',
          result: null,
        }
        if (!script.trim()) {
          return {
            content: [{ type: 'text' as const, text: 'script 不能为空。' }],
            details,
            isError: true,
          }
        }
        const outcome = await call.evaluate(script)
        details.empty = false
        details.url = outcome.url
        details.result = outcome.result
        return {
          content: [{ type: 'text' as const, text: resultText(outcome.result) }],
          details,
        }
      },
    }),

    pi.defineTool({
      name: 'page_tabs',
      label: '页面标签',
      description:
        '管理当前会话的页面标签：list 列出、select 切换、close 关闭。' +
        'page_open 会新开标签（同一地址已开会切过去），需要回到之前的页面时用本工具。',
      promptSnippet: 'page_tabs(action, pageId?) — 列出 / 切换 / 关闭页面标签',
      parameters: Type.Object({
        action: Type.Union([Type.Literal('list'), Type.Literal('select'), Type.Literal('close')], {
          description: '操作类型',
        }),
        pageId: Type.Optional(Type.String({ description: 'select / close 的目标标签' })),
      }),
      async execute(_toolCallId, params) {
        const action = params.action as 'list' | 'select' | 'close'
        const details: {
          action: 'list' | 'select' | 'close'
          pageId: string | null
          tabs: PageViewState['tabs']
        } = { action, pageId: null, tabs: [] }

        if (action === 'list') {
          const state = await call.tabs()
          details.tabs = state?.tabs ?? []
          const lines = (state?.tabs ?? []).map(
            (tab) => `${tab.active ? '●' : '○'} ${tab.pageId} ${tab.title || tab.url}`,
          )
          return {
            content: [{ type: 'text' as const, text: lines.join('\n') || '当前没有打开的标签。' }],
            details,
          }
        }

        const pageId = typeof params.pageId === 'string' ? params.pageId.trim() : ''
        if (!pageId) {
          return {
            content: [{ type: 'text' as const, text: `page_tabs(${action}) 需要 pageId。先 list 看有哪些。` }],
            details,
            isError: true,
          }
        }
        details.pageId = pageId
        const next = action === 'select' ? await call.selectTab(pageId) : await call.closeTab(pageId)
        details.tabs = next?.tabs ?? []
        const summary = action === 'select' ? `已切到 ${pageId}` : `已关闭 ${pageId}`
        return {
          content: [
            { type: 'text' as const, text: `${summary}。\n${next ? stateText(next) : '当前会话没有打开的页面了。'}` },
          ],
          details,
        }
      },
    }),

    pi.defineTool({
      name: 'page_close',
      label: '关闭页面',
      description: '关闭当前会话的页面并释放隐藏窗口。会话结束会自动关闭；这个工具用于主动提前释放。',
      promptSnippet: 'page_close() — 关闭当前页面',
      parameters: Type.Object({}),
      async execute(_toolCallId, _params) {
        const outcome = await call.close()
        return {
          content: [
            {
              type: 'text' as const,
              text: outcome.closed ? '页面已关闭。' : '当前会话本来就没有打开的页面。',
            },
          ],
          details: { closed: outcome.closed },
        }
      },
    }),
  ]
}
