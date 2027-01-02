import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { UpdateDownloadPush } from '@nioma/protocol'

/**
 * 安装包下载到 ~/Downloads。
 *
 * 用 Electron 的 net.fetch（走系统会话、跟随 GitHub 的 S3 重定向），流式写盘，
 * 每 256ms 或每 2MB 推一次进度。不装 electron-updater：未签名应用没有静默更新
 * 通路，下载完让用户自己跑安装器是最诚实的路径。
 *
 * 同一时间只允许一个下载：第二次 START 直接拒绝（返回 null），UI 上按钮禁用即可。
 */

/** 进度推送的最小间隔；下载太快也不把渲染层刷爆。 */
const PUSH_INTERVAL_MS = 256

export interface ActiveDownload {
  assetName: string
  push: (push: UpdateDownloadPush) => void
}

let active: ActiveDownload | null = null

export function activeDownload(): ActiveDownload | null {
  return active
}

/** 覆盖已有推送通道（比如窗口重载后渲染层重新订阅）。 */
export function setPushChannel(push: (push: UpdateDownloadPush) => void): void {
  if (active) active.push = push
}

export function clearPushChannel(): void {
  if (active) active.push = () => undefined
}

export interface UpdateDownloadRuntime {
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  downloadsDir: string
}

export interface DownloadInput {
  url: string
  assetName: string
  push: (push: UpdateDownloadPush) => void
  /** 平台能力：网络请求与下载目录（Electron 壳/Headless 注入）。 */
  runtime: UpdateDownloadRuntime
}

export interface DownloadHandle {
  downloadId: string
  /** 下载结束（成功或失败）后 resolve；并发请求返回 null。 */
  done: Promise<void>
}

export function startDownload(input: DownloadInput): DownloadHandle | null {
  if (active) return null

  const downloadId = `dl-${Date.now().toString(36)}`
  active = { assetName: input.assetName, push: input.push }

  const push = (push: UpdateDownloadPush): void => {
    if (active && active.assetName === input.assetName) active.push(push)
  }
  const release = (): void => {
    if (active && active.assetName === input.assetName) active = null
  }

  const done = (async (): Promise<void> => {
    const total = 0
    try {
      const response = await input.runtime.fetch(input.url, {
        headers: { Accept: 'application/octet-stream' },
        signal: AbortSignal.timeout(600_000),
      })
      if (!response.ok || !response.body) {
        throw new Error(`下载地址返回了 ${response.status}`)
      }

      const downloadsDir = input.runtime.downloadsDir
      await mkdir(downloadsDir, { recursive: true })
      // 先写临时名，成功后改名：中断的半成品不会被当成完整安装包。
      const target = join(downloadsDir, input.assetName)
      const partial = `${target}.nioma-part`

      const received = { value: 0 }
      const contentLength = Number(response.headers.get('content-length') ?? 0)
      let lastPush = 0

      const track = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received.value += chunk.byteLength
          controller.enqueue(chunk)
          const now = Date.now()
          if (now - lastPush >= PUSH_INTERVAL_MS) {
            lastPush = now
            push({
              type: 'progress',
              downloadId,
              received: received.value,
              total: contentLength || total || 0,
            })
          }
        },
      })
      await pipeline(response.body.pipeThrough(track), createWriteStream(partial))

      await rm(target, { force: true })
      await rename(partial, target)
      push({ type: 'done', downloadId, received: received.value, total: received.value, path: target })
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause)
      push({ type: 'failed', downloadId, received: 0, total: 0, reason: `下载失败：${reason}` })
    } finally {
      release()
    }
  })()

  return { downloadId, done }
}
