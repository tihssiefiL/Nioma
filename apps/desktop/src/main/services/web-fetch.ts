import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')
type LinkedomDocument = ReturnType<typeof import('linkedom').parseHTML>['document']
type ReadabilityCtor = typeof import('@mozilla/readability').Readability

export const FETCH_TIMEOUT_MS = 30_000
export const MAX_BYTES = 5 * 1024 * 1024
export const MAX_REDIRECTS = 5
export const MAX_TEXT_CHARS = 20_000

/**
 * True for loopback / private / link-local / reserved addresses.
 * Nioma runs next to local middleware (databases, caches, admin panels),
 * so the fetch tool must never reach them, directly or via redirects.
 */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip)
  if (version === 4) {
    const parts = ip.split('.').map(Number)
    const [a = 0, b = 0] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
    if (a >= 224) return true // multicast + reserved
    return false
  }
  if (version === 6) {
    const lower = ip.toLowerCase()
    if (lower === '::' || lower === '::1') return true
    if (lower.startsWith('fe80')) return true // link-local
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true // ULA
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
    if (mapped?.[1]) return isPrivateAddress(mapped[1])
    return false
  }
  return false
}

/** Parse and validate scheme + host. Throws on anything non-public. */
export function assertPublicUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`FETCH_INVALID_URL: 无效的 URL: ${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`FETCH_SCHEME: 只支持 http/https，拒绝: ${url.protocol}`)
  }
  // WHATWG URL keeps IPv6 brackets and trailing dots in hostname; normalize
  // both so literal checks and downstream fetches see the bare host.
  const hostname = url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase()
  if (!hostname) throw new Error('FETCH_INVALID_URL: URL 缺少主机名')
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new Error('FETCH_PRIVATE_ADDRESS: 拒绝访问本机地址')
  }
  if (isIP(hostname) && isPrivateAddress(hostname)) {
    throw new Error(`FETCH_PRIVATE_ADDRESS: 拒绝访问内网/保留地址: ${hostname}`)
  }
  url.hostname = hostname
  return url
}

/**
 * Resolve the hostname and reject private answers. Covers decimal/octal IP
 * tricks and DNS names pointing inside. Note: a small TOCTOU window remains
 * between this check and the actual connection (DNS rebinding); acceptable
 * for the MVP, documented in the roadmap.
 */
export async function assertResolvesPublic(hostname: string): Promise<void> {
  // URL.hostname keeps IPv6 brackets; strip them before the literal check.
  const bare = hostname.replace(/^\[|\]$/g, '')
  if (isIP(bare)) return // already checked as a literal
  let addresses: Array<{ address: string }>
  try {
    addresses = await lookup(bare, { all: true })
  } catch {
    throw new Error(`FETCH_DNS: 域名无法解析: ${bare}`)
  }
  if (addresses.length === 0) throw new Error(`FETCH_DNS: 域名无法解析: ${bare}`)
  for (const { address } of addresses) {
    if (isPrivateAddress(address)) {
      throw new Error(`FETCH_DNS: 域名 ${bare} 解析到内网/保留地址，拒绝访问`)
    }
  }
}

export interface ExtractedPage {
  title: string
  text: string
}

/** Strip tags without readability; used as a fallback for non-article pages. */
function fallbackExtract(document: LinkedomDocument): ExtractedPage {
  const title = document.querySelector('title')?.textContent?.trim() ?? ''
  for (const node of document.querySelectorAll('script,style,noscript,template,svg,head')) {
    node.remove()
  }
  const text = (document.body?.textContent ?? '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim()
  return { title, text }
}

/** Readability article extraction with a plain-text fallback. */
export async function extractReadable(html: string, url: string): Promise<ExtractedPage> {
  // Dynamic imports: linkedom/readability must not be statically required
  // into the CJS runtime bundle (same lesson as the Pi SDK).
  const { parseHTML } = await import('linkedom')
  const { Readability } = await import('@mozilla/readability')

  const { document } = parseHTML(html)
  // Readability resolves relative links against the document URI.
  Object.defineProperty(document, 'documentURI', { value: url, configurable: true })

  try {
    const article = new Readability(document as unknown as ConstructorParameters<ReadabilityCtor>[0]).parse()
    if (article?.textContent && article.textContent.trim().length > 0) {
      return {
        title: article.title?.trim() ?? '',
        text: article.textContent.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim(),
      }
    }
  } catch {
    // Fall through to the plain extractor.
  }
  return fallbackExtract(document)
}

export function truncateText(text: string, maxChars: number = MAX_TEXT_CHARS): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  return {
    text: `${text.slice(0, maxChars)}\n\n[内容过长，已截断至 ${maxChars} 字符]`,
    truncated: true,
  }
}

export interface FetchPageResult {
  url: string
  status: number
  contentType: string
  title: string
  text: string
  truncated: boolean
  bytes: number
}

async function readBodyCapped(response: Response): Promise<Buffer> {
  const body = response.body
  if (!body) return Buffer.alloc(0)
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > MAX_BYTES) {
        throw new Error(`FETCH_TOO_LARGE: 响应超过 ${MAX_BYTES} 字节上限，已中止`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

function decodeBody(bytes: Buffer, contentType: string): string {
  const match = /charset=([\w-]+)/i.exec(contentType)
  const charset = match?.[1] ?? 'utf-8'
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

/** Fetch a public page, following validated redirects, and extract text. */
export async function fetchPage(rawUrl: string): Promise<FetchPageResult> {
  let url = assertPublicUrl(rawUrl)
  await assertResolvesPublic(url.hostname)

  for (let hop = 0; ; hop++) {
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; Nioma/0.1; local desktop agent)',
        accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
      },
    })

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) throw new Error(`FETCH_REDIRECT: 重定向 ${response.status} 缺少 Location`)
      if (hop >= MAX_REDIRECTS) throw new Error(`FETCH_REDIRECT: 重定向超过 ${MAX_REDIRECTS} 次上限`)
      url = assertPublicUrl(new URL(location, url).toString())
      await assertResolvesPublic(url.hostname)
      continue
    }

    if (!response.ok) {
      throw new Error(`FETCH_HTTP: HTTP ${response.status} ${response.statusText}（${url.toString()}）`)
    }

    const contentType = response.headers.get('content-type') ?? ''
    const bytes = await readBodyCapped(response)
    const isHtml = /text\/html|application\/xhtml/i.test(contentType)
    const isText = /text\/|application\/(json|xml|javascript)/i.test(contentType)
    if (!isHtml && !isText && contentType !== '') {
      throw new Error(`FETCH_CONTENT_TYPE: 不支持的内容类型: ${contentType}（只处理 HTML/文本）`)
    }

    const decoded = decodeBody(bytes, contentType)
    const extracted = isHtml || contentType === ''
      ? await extractReadable(decoded, url.toString())
      : { title: '', text: decoded.trim() }
    const { text, truncated } = truncateText(extracted.text)

    return {
      url: url.toString(),
      status: response.status,
      contentType,
      title: extracted.title,
      text,
      truncated,
      bytes: bytes.byteLength,
    }
  }
}

/**
 * Public-web fetch tool. No WorkspaceGrant needed (network, not filesystem),
 * but every hop is SSRF-checked so local middleware stays unreachable.
 */
export function createWebFetchTool(pi: PiModule, Type: TypeBoxModule): ToolDefinition {
  return pi.defineTool({
    name: 'web_fetch',
    label: '抓取网页',
    description:
      '抓取一个公网 http/https 网页并提取正文文本，返回标题与内容（超长会截断）。' +
      '拒绝内网、本机与保留地址。适合读文档、博客、新闻等公开页面。',
    promptSnippet: 'web_fetch(url) — 抓取公网网页正文',
    parameters: Type.Object({
      url: Type.String({ description: '要抓取的完整 http/https URL' }),
    }),
    async execute(_toolCallId, params) {
      const url = String(params.url ?? '').trim()
      try {
        const page = await fetchPage(url)
        const header = page.title ? `# ${page.title}\n` : ''
        return {
          content: [
            {
              type: 'text' as const,
              text: `${header}URL: ${page.url}\n\n${page.text || '（页面无正文内容）'}`,
            },
          ],
          details: {
            url: page.url,
            status: page.status,
            bytes: page.bytes,
            truncated: page.truncated,
          },
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `抓取失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          details: { url, status: 0, bytes: 0, truncated: false },
          isError: true,
        }
      }
    },
  })
}