import type { WebSearchResult } from '@nioma/protocol'

export const SEARCH_TIMEOUT_MS = 25_000
export const DEFAULT_MAX_RESULTS = 8

/** Chrome-like UA: the default Electron UA gets degraded/blocked results. */
export const USER_AGENT =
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
export const EXTRACT_SCRIPT = `(() => {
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
