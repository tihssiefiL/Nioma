import { BrowserWindow } from 'electron'
import { describeError, type WebSearchResult } from '@nioma/protocol'

const SEARCH_TIMEOUT_MS = 25_000
const DEFAULT_MAX_RESULTS = 8

/** Chrome-like UA: the default Electron UA gets degraded/blocked results. */
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

/** Pure: build the Bing search URL for a query. */
export function buildSearchUrl(query: string): string {
  return `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-hans`
}

/**
 * Pure: normalize raw extraction output into clean results.
 * Drops entries without title/url, non-http(s) urls, duplicates; caps count.
 */
export function normalizeResults(raw: unknown, max: number): WebSearchResult[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: WebSearchResult[] = []

  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const title = typeof record.title === 'string' ? record.title.trim() : ''
    const url = typeof record.url === 'string' ? record.url.trim() : ''
    const snippet = typeof record.snippet === 'string' ? record.snippet.trim() : ''
    if (!title || !url) continue
    if (!/^https?:\/\//i.test(url)) continue
    if (seen.has(url)) continue
    seen.add(url)
    out.push({ title, url, snippet })
    if (out.length >= max) break
  }
  return out
}

/** Runs in the search page: pull organic results out of Bing's DOM. */
const EXTRACT_SCRIPT = `(() => {
  const items = Array.from(document.querySelectorAll('li.b_algo'));
  return items.map((li) => {
    const a = li.querySelector('h2 a');
    const p = li.querySelector('.b_caption p') || li.querySelector('p');
    if (!a) return null;
    return {
      title: (a.textContent || '').trim(),
      url: a.href || '',
      snippet: p ? (p.textContent || '').trim() : '',
    };
  }).filter(Boolean);
})()`

/** Serialize searches: only one hidden window at a time. */
let queue: Promise<unknown> = Promise.resolve()

/**
 * Search the web with a hidden BrowserWindow (main-process only capability;
 * the runtime reaches this through the HostRequest reverse RPC).
 * Best-effort MVP: if Bing shows a captcha/consent wall we surface an error
 * instead of pretending to have results.
 */
export function webSearch(query: string, maxResults = DEFAULT_MAX_RESULTS): Promise<WebSearchResult[]> {
  const task = queue.then(() => searchOnce(query, maxResults))
  // Keep the chain alive even when a search fails.
  queue = task.catch(() => undefined)
  return task
}

async function searchOnce(query: string, maxResults: number): Promise<WebSearchResult[]> {
  const trimmed = query.trim()
  if (!trimmed) throw new Error(describeError('SEARCH_EMPTY_QUERY'))

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: {
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
    },
  })

  try {
    win.webContents.setUserAgent(USER_AGENT)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

    await loadWithTimeout(win, buildSearchUrl(trimmed))

    const raw: unknown = await win.webContents.executeJavaScript(EXTRACT_SCRIPT, true)
    const results = normalizeResults(raw, Math.max(1, Math.min(maxResults, 20)))
    if (results.length === 0) {
      throw new Error(describeError('SEARCH_EMPTY'))
    }
    return results
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}

function loadWithTimeout(win: BrowserWindow, url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(describeError('SEARCH_TIMEOUT')))
    }, SEARCH_TIMEOUT_MS)

    const onFinish = () => {
      cleanup()
      resolve()
    }
    const onFail = (
      _event: unknown,
      code: number,
      description: string,
      _url: string,
      isMainFrame: boolean,
    ) => {
      // Ignore subresource failures and aborted loads (redirect churn).
      if (!isMainFrame || code === -3) return
      cleanup()
      reject(new Error(describeError('SEARCH_FAILED', `${code} ${description}`)))
    }
    const cleanup = () => {
      clearTimeout(timer)
      win.webContents.removeListener('did-finish-load', onFinish)
      win.webContents.removeListener('did-fail-load', onFail)
    }

    win.webContents.once('did-finish-load', onFinish)
    win.webContents.once('did-fail-load', onFail)
    void win.loadURL(url).catch((error: unknown) => {
      cleanup()
      reject(new Error(describeError('SEARCH_FAILED', error instanceof Error ? error.message : String(error))))
    })
  })
}