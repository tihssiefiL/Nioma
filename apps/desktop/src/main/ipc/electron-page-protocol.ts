import { pathToFileURL } from 'node:url'
/**
 * `nioma-page://` 协议接线：注册 + 每浏览器会话安装 handler。
 *
 * 纯逻辑（路径解析、token 表、包含性校验）在 `page-local.ts`，这里只做
 * Electron API 的薄封装。必须在 app ready 之前 `registerPageScheme()`，
 * 否则自定义协议不会被当作标准协议处理（相对路径、fetch 全都会废）。
 */

import { net, protocol, type Session } from 'electron'
import { PAGE_SCHEME, lookupPageToken, resolvePageRequestPath } from '../services/page-local'

const installedSessions = new WeakSet<Session>()

export function registerPageScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: PAGE_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ])
}

function notFound(): Response {
  return new Response('Not Found', { status: 404 })
}

function forbidden(): Response {
  return new Response('Forbidden', { status: 403 })
}

/** 单文件 token 只允许根路径；目录 token 解析相对路径并校验边界。 */
export async function handlePageRequest(request: Request): Promise<Response> {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return notFound()
  }

  const root = lookupPageToken(url.hostname)
  if (!root) return notFound()

  const target = resolvePageRequestPath(root, url.pathname)
  if (!target) return forbidden()

  // MIME、Range、缓存全部交给 Chromium 原生文件加载器，不自己手写流。
  return net.fetch(pathToFileURL(target).href)
}

/** 给页面用的浏览器会话安装 handler；同一 Session 只装一次。 */
export function installPageProtocol(session: Session): void {
  if (installedSessions.has(session)) return
  session.protocol.handle(PAGE_SCHEME, handlePageRequest)
  installedSessions.add(session)
}
