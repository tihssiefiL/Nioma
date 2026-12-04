import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertPublicUrl,
  extractReadable,
  fetchPage,
  isPrivateAddress,
  MAX_BYTES,
  MAX_REDIRECTS,
  truncateText,
} from './web-fetch'

// Public IP literal: passes the URL guard and skips real DNS in tests.
const PUBLIC = 'https://93.184.216.34/'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('isPrivateAddress', () => {
  it('blocks loopback, private, link-local, CGNAT and reserved IPv4', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '192.168.1.1',
      '172.16.0.1',
      '172.31.255.255',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true)
    }
  })

  it('allows public IPv4', () => {
    for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '100.128.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(false)
    }
  })

  it('blocks loopback, link-local, ULA and mapped IPv6', () => {
    for (const ip of ['::1', '::', 'fe80::1', 'fc00::1', 'fd12::34', '::ffff:127.0.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true)
    }
    expect(isPrivateAddress('2606:2800:220:1::248')).toBe(false)
  })
})

describe('assertPublicUrl', () => {
  it('rejects invalid urls and non-http schemes', () => {
    expect(() => assertPublicUrl('not a url')).toThrow('无效的 URL')
    expect(() => assertPublicUrl('file:///etc/passwd')).toThrow('只支持 http/https')
    expect(() => assertPublicUrl('ftp://example.com/')).toThrow('只支持 http/https')
  })

  it('rejects localhost and private IP literals', () => {
    expect(() => assertPublicUrl('http://localhost:8080/')).toThrow('本机地址')
    expect(() => assertPublicUrl('http://app.localhost/')).toThrow('本机地址')
    expect(() => assertPublicUrl('http://127.0.0.1/')).toThrow('内网/保留地址')
    expect(() => assertPublicUrl('http://192.168.1.1/')).toThrow('内网/保留地址')
    expect(() => assertPublicUrl('http://[::1]/')).toThrow('内网/保留地址')
  })

  it('accepts public hosts and strips trailing dots', () => {
    expect(assertPublicUrl('https://example.com./a').hostname).toBe('example.com')
    expect(assertPublicUrl(PUBLIC).hostname).toBe('93.184.216.34')
    // WHATWG URL re-adds IPv6 brackets on serialization; the guard checks the bare form.
    expect(assertPublicUrl('https://[2606:2800:220:1::248]/').hostname).toBe(
      '[2606:2800:220:1::248]',
    )
  })
})

describe('extractReadable', () => {
  it('extracts article title and text, dropping navigation noise', async () => {
    const html = `<!doctype html><html><head><title>测试文章</title></head><body>
      <nav>导航 菜单 登录</nav>
      <article><h1>测试文章</h1>
      <p>${'这是正文内容，足够长以便被识别为文章主体。'.repeat(12)}</p>
      <p>${'第二段继续展开说明细节，保持足够的文本密度。'.repeat(12)}</p>
      </article>
      <footer>页脚 版权 链接</footer>
      <script>var x = 1</script>
    </body></html>`
    const page = await extractReadable(html, PUBLIC)
    expect(page.title).toContain('测试文章')
    expect(page.text).toContain('这是正文内容')
    expect(page.text).not.toContain('var x = 1')
  })

  it('falls back to plain text for non-article pages', async () => {
    const html = '<html><head><title>短页</title><style>b{}</style></head><body><p>你好</p></body></html>'
    const page = await extractReadable(html, PUBLIC)
    expect(page.title).toBe('短页')
    expect(page.text).toContain('你好')
    expect(page.text).not.toContain('b{}')
  })
})

describe('truncateText', () => {
  it('keeps short text untouched', () => {
    expect(truncateText('abc', 10)).toEqual({ text: 'abc', truncated: false })
  })

  it('cuts at the limit and appends a note', () => {
    const result = truncateText('x'.repeat(20), 10)
    expect(result.truncated).toBe(true)
    expect(result.text.startsWith('x'.repeat(10))).toBe(true)
    expect(result.text).toContain('已截断')
  })
})

describe('fetchPage (stubbed fetch)', () => {
  function stubFetch(handler: (url: string) => Response): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => handler(String(input))),
    )
  }

  it('rejects redirects into private addresses', async () => {
    stubFetch(() => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } }))
    await expect(fetchPage(PUBLIC)).rejects.toThrow('内网/保留地址')
  })

  it('stops after the redirect limit', async () => {
    stubFetch(() => new Response(null, { status: 302, headers: { location: PUBLIC } }))
    await expect(fetchPage(PUBLIC)).rejects.toThrow(`重定向超过 ${MAX_REDIRECTS} 次上限`)
  })

  it('extracts html pages and reports final url', async () => {
    stubFetch((url) =>
      url.endsWith('/final')
        ? new Response('<html><head><title>标题</title></head><body><p>正文段落</p></body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        : new Response(null, { status: 301, headers: { location: `${PUBLIC}final` } }),
    )
    const page = await fetchPage(PUBLIC)
    expect(page.url).toBe(`${PUBLIC}final`)
    expect(page.title).toBe('标题')
    expect(page.text).toContain('正文段落')
  })

  it('passes plain text and json through without readability', async () => {
    stubFetch(
      () =>
        new Response('{"ok":true}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const page = await fetchPage(PUBLIC)
    expect(page.text).toBe('{"ok":true}')
    expect(page.title).toBe('')
  })

  it('rejects binary content types', async () => {
    stubFetch(
      () => new Response('x', { status: 200, headers: { 'content-type': 'image/png' } }),
    )
    await expect(fetchPage(PUBLIC)).rejects.toThrow('不支持的内容类型')
  })

  it('surfaces http errors', async () => {
    stubFetch(() => new Response('nope', { status: 404, statusText: 'Not Found' }))
    await expect(fetchPage(PUBLIC)).rejects.toThrow('HTTP 404')
  })

  it('accepts public IPv6 literals without DNS lookup', async () => {
    stubFetch(
      () => new Response('v6 ok', { status: 200, headers: { 'content-type': 'text/plain' } }),
    )
    const page = await fetchPage('https://[2606:2800:220:1::248]/')
    expect(page.text).toBe('v6 ok')
  })

  it('aborts bodies over the size cap', async () => {
    const chunk = new Uint8Array(1024 * 1024)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < MAX_BYTES / chunk.byteLength + 1; i++) controller.enqueue(chunk)
        controller.close()
      },
    })
    stubFetch(
      () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
    )
    await expect(fetchPage(PUBLIC)).rejects.toThrow('上限')
  })
})