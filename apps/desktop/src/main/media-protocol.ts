import { createReadStream, existsSync, statSync } from 'node:fs'
import { Readable } from 'node:stream'
import { protocol } from 'electron'
import {
  MEDIA_SCHEME,
  mediaKindFromPath,
  parseMediaUrl,
  type MediaReference,
} from '@nioma/protocol'
import { parseByteRange } from './media-range'

/**
 * 媒体协议：把项目文件、会话生成文件、附件里的图片/视频/音频流式交给渲染层。
 *
 * 为什么不用 IPC 内联 base64：视频动辄几十 MB，编码+传输会让面板明显卡住，
 * 而且 `<video>` 无法对 data URL 做 Range 定位（拖进度条会失败）。
 *
 * 安全边界：URL 里只有「作用域 + 标识 + 相对路径」，真实路径由主进程用当前
 * 项目/会话授权重新解析，并校验仍在允许的根目录内；渲染层无法借此读取任意文件。
 */

export interface ResolvedMedia {
  /** 已校验、确认在允许根目录内的绝对路径（明文模式/生成文件/工作区文件）。 */
  path?: string
  mimeType: string
  /** 加密附件：不提供明文物理路径，通过受控区间/流式读取返回内容。 */
  size?: number
  readRange?: (start: number, endExclusive: number) => Buffer
  createReadStream?: () => Readable
}

export type MediaResolver = (reference: MediaReference) => ResolvedMedia | null

/** 必须在 app ready 之前调用，否则自定义协议不会被当作标准协议处理。 */
export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
      },
    },
  ])
}

function errorResponse(status: number, message: string): Response {
  return new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}

export function registerMediaProtocol(resolve: MediaResolver): void {
  protocol.handle(MEDIA_SCHEME, (request) => {
    const reference = parseMediaUrl(request.url)
    if (!reference) return errorResponse(400, '无效的媒体地址')

    const resolved = resolve(reference)
    if (!resolved) return errorResponse(404, '文件不存在或不在允许范围内')

    const headers: Record<string, string> = {
      'Content-Type': resolved.mimeType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    }

    if (typeof resolved.path === 'string') {
      let size = 0
      try {
        const stat = statSync(resolved.path)
        if (!stat.isFile()) return errorResponse(404, '不是文件')
        size = stat.size
      } catch {
        // 文件可能在标签打开后被删掉：明确 404，让 <img>/<video> 走 onError。
        return errorResponse(404, '文件不存在')
      }
      const range = parseByteRange(request.headers.get('Range'), size)
      if (!range) {
        return new Response(
          Readable.toWeb(createReadStream(resolved.path)) as ReadableStream,
          { status: 200, headers: { ...headers, 'Content-Length': String(size) } },
        )
      }
      const chunkSize = range.end - range.start + 1
      return new Response(
        Readable.toWeb(createReadStream(resolved.path, { start: range.start, end: range.end })) as ReadableStream,
        {
          status: 206,
          headers: {
            ...headers,
            'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
            'Content-Length': String(chunkSize),
          },
        },
      )
    }

    const size = resolved.size
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      return errorResponse(404, '文件不存在')
    }
    const range = parseByteRange(request.headers.get('Range'), size)
    try {
      if (!range) {
        if (resolved.createReadStream) {
          return new Response(
            Readable.toWeb(resolved.createReadStream()) as ReadableStream,
            { status: 200, headers: { ...headers, 'Content-Length': String(size) } },
          )
        }
        if (!resolved.readRange) return errorResponse(500, '读取失败')
        return new Response(new Uint8Array(resolved.readRange(0, size)), {
          status: 200,
          headers: { ...headers, 'Content-Length': String(size) },
        })
      }
      if (!resolved.readRange) return errorResponse(500, '读取失败')
      const chunkSize = range.end - range.start + 1
      const data = resolved.readRange(range.start, range.end + 1)
      return new Response(new Uint8Array(data), {
        status: 206,
        headers: {
          ...headers,
          'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
          'Content-Length': String(chunkSize),
        },
      })
    } catch {
      return errorResponse(404, '文件不存在或无法解密')
    }
  })
}

/** 生成文件与附件都按内容判别：扩展名不可靠时（如无后缀）仍能给出 MIME。 */
export function guessMediaMime(path: string, fallback: string): string {
  return mediaKindFromPath(path)?.mimeType ?? fallback
}

/** 供校验用：路径存在且是普通文件。 */
export function isReadableFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile()
  } catch {
    return false
  }
}
