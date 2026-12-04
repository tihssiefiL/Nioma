/**
 * Reverse RPC: runtime (utilityProcess) → main (host).
 * Some capabilities only exist in the main process (e.g. hidden BrowserWindow
 * for web search, or dialogs that need the renderer). The runtime sends a
 * HostRequest over the same MessagePort and the host answers with a
 * RuntimeResponse-shaped message.
 */

import type { ApprovalPayload, AskUserPayload } from './interaction'

export const HOST_METHODS = ['webSearch', 'approval', 'askUser'] as const
export type HostMethod = (typeof HOST_METHODS)[number]

export interface HostPayloadMap {
  webSearch: { query: string; maxResults?: number }
  approval: ApprovalPayload
  askUser: AskUserPayload
}

export type HostRequest = {
  [M in HostMethod]: {
    kind: 'request'
    id: string
    method: M
    payload: HostPayloadMap[M]
  }
}[HostMethod]

/** One normalized web search hit. */
export interface WebSearchResult {
  title: string
  url: string
  snippet: string
}

export function createHostRequest<M extends HostMethod>(
  id: string,
  method: M,
  payload: HostPayloadMap[M],
): HostRequest {
  return { kind: 'request', id, method, payload } as HostRequest
}

export function isHostRequest(value: unknown): value is HostRequest {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record.kind === 'request' &&
    typeof record.id === 'string' &&
    typeof record.method === 'string' &&
    (HOST_METHODS as readonly string[]).includes(record.method)
  )
}