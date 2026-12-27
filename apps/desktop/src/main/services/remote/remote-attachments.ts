import { createHash, randomBytes } from 'node:crypto'
import {
  appendFileSync,
  closeSync, constants, fstatSync, lstatSync, openSync, readSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  REMOTE_ATTACHMENT_LIMITS,
  type AttachmentInfo,
  type RemoteAttachmentReadResult,
  type RemoteAttachmentAbortResult,
  type RemoteAttachmentBeginParams,
  type RemoteAttachmentBeginResult,
  type RemoteAttachmentChunkParams,
  type RemoteAttachmentChunkResult,
  type RemoteAttachmentFinishParams,
  type RemoteAttachmentFinishResult,
} from '@nioma/protocol'
import type { AttachmentService } from '../attachment-service'
import type { ProtectedFileStorage } from '../../storage/protected-file-storage'
import { RemoteError } from './remote-error'

/** 上传会话（未完成）：只存在于内存，进程重启即丢弃并清理临时文件。 */
interface PendingUpload {
  uploadId: string
  deviceId: string
  name: string
  mimeType?: string
  /** 手机声明的原始字节数。 */
  size: number
  projectId: string
  sessionId?: string
  draftId?: string
  createdAt: number
  expiresAt: number
  /** 桌面期望的下一个块序号。 */
  nextIndex: number
  received: number
  hash: ReturnType<typeof createHash>
  /** 上一块的内容摘要：同序号同内容的重发按幂等处理，不同内容直接拒绝。 */
  lastChunk?: { index: number; sha256: string }
  path: string
}

/** 已完成的新会话草稿附件：等 `sessions/send` 把字节落入新会话。 */
interface DraftAttachment {
  id: string
  deviceId: string
  draftId: string
  info: AttachmentInfo
  expiresAt: number
  path: string
}

export interface RemoteAttachmentStoreOptions {
  /** 临时文件目录（上传中与草稿附件）；启动时清空残留。 */
  dir: string
  attachmentService: AttachmentService
  now?: () => number
  maxImageBytes?: number
  maxFileBytes?: number
  chunkSize?: number
  uploadTtlMs?: number
  maxPendingUploads?: number
  maxPendingBytes?: number
  /** 草稿附件在 finish 后的保留时间（等用户点发送）。 */
  draftTtlMs?: number
  /**
   * 加密模式临时存储（Remote 上传分块与草稿附件）。提供后不再读写明文
   * `dir/uploads` 与 `dir/drafts`，所有临时内容立即以密文落盘。
   */
  storage?: ProtectedFileStorage
}

const MAX_NAME_LENGTH = 160
const DRAFT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/i

/**
 * 远程附件分块上传的临时存储。
 *
 * - 上传绑定已认证设备与项目、会话或草稿标识；存储名由桌面生成，原名仅用于展示。
 * - 分块按序号严格递增；同序号同内容的重发幂等，冲突直接拒绝。
 * - 取消、超时、解绑、重启都会清理孤立临时文件；已被消息引用的附件由 AttachmentService 保管。
 * - 日志不写文件正文。
 */
export class RemoteAttachmentStore {
  private readonly pending = new Map<string, PendingUpload>()
  private readonly drafts = new Map<string, DraftAttachment>()
  private readonly now: () => number
  private readonly maxImageBytes: number
  private readonly maxFileBytes: number
  private readonly chunkSize: number
  private readonly uploadTtlMs: number
  private readonly maxPendingUploads: number
  private readonly maxPendingBytes: number
  private readonly draftTtlMs: number
  private readonly uploadsDir: string
  private readonly draftsDir: string
  private readonly storage: ProtectedFileStorage | undefined
  private storageInitError: unknown = null

  constructor(private readonly options: RemoteAttachmentStoreOptions) {
    this.now = options.now ?? (() => Date.now())
    this.maxImageBytes = options.maxImageBytes ?? REMOTE_ATTACHMENT_LIMITS.maxImageBytes
    this.maxFileBytes = options.maxFileBytes ?? REMOTE_ATTACHMENT_LIMITS.maxFileBytes
    this.chunkSize = options.chunkSize ?? REMOTE_ATTACHMENT_LIMITS.chunkSize
    this.uploadTtlMs = options.uploadTtlMs ?? REMOTE_ATTACHMENT_LIMITS.uploadTtlMs
    this.maxPendingUploads = options.maxPendingUploads ?? REMOTE_ATTACHMENT_LIMITS.maxPendingUploads
    this.maxPendingBytes = options.maxPendingBytes ?? REMOTE_ATTACHMENT_LIMITS.maxPendingBytes
    this.draftTtlMs = options.draftTtlMs ?? 30 * 60 * 1000
    this.storage = options.storage
    if (this.storage) {
      // 加密模式：不触碰/不创建明文临时目录；启动时清理上次残留的密文临时文件。
      this.uploadsDir = ''
      this.draftsDir = ''
      try {
        this.clearEncryptedTempFiles()
      } catch (error) {
        // blocked 模式允许应用继续启动，但上传/草稿操作显式失败。
        this.storageInitError = error
      }
      return
    }
    this.uploadsDir = join(options.dir, 'uploads')
    this.draftsDir = join(options.dir, 'drafts')
    // 进程重启后内存状态已丢失，磁盘上的残留临时文件都是孤立的。
    rmSync(this.uploadsDir, { recursive: true, force: true })
    rmSync(this.draftsDir, { recursive: true, force: true })
    mkdirSync(this.uploadsDir, { recursive: true })
    mkdirSync(this.draftsDir, { recursive: true })
  }

  private partPath(uploadId: string): string {
    return this.storage ? `uploads/${uploadId}.part` : join(this.uploadsDir, `${uploadId}.part`)
  }

  private draftPath(uploadId: string): string {
    return this.storage ? `drafts/${uploadId}.blob` : join(this.draftsDir, `${uploadId}.bin`)
  }

  private mapStorageError(error: unknown): RemoteError {
    if (error instanceof RemoteError) return error
    const message = error instanceof Error ? error.message : String(error)
    return new RemoteError('REMOTE_ATTACHMENT_INVALID', `加密临时附件存储不可用：${message}`)
  }

  private assertStorageReady(): void {
    if (!this.storage) return
    if (this.storageInitError) throw this.mapStorageError(this.storageInitError)
  }

  private clearEncryptedTempFiles(): void {
    if (!this.storage) return
    this.storageInitError = null
    for (const prefix of ['uploads/', 'drafts/']) {
      for (const rel of this.storage.list(prefix)) {
        this.storage.deleteBlob(rel)
      }
    }
  }

  private deleteTempPath(path: string): void {
    if (this.storage) {
      try {
        this.storage.deleteBlob(path)
      } catch {
        /* 清理失败不影响内存状态回收 */
      }
      return
    }
    rmSync(path, { force: true })
  }

  limits() {
    return {
      maxPerTurn: REMOTE_ATTACHMENT_LIMITS.maxPerTurn,
      maxImageBytes: this.maxImageBytes,
      maxFileBytes: this.maxFileBytes,
      chunkSize: this.chunkSize,
      uploadTtlMs: this.uploadTtlMs,
      maxPendingUploads: this.maxPendingUploads,
      maxPendingBytes: this.maxPendingBytes,
    }
  }

  /** 开始一次上传：校验参数、配额并返回 uploadId、块大小与过期时间。 */
  begin(
    device: { id: string; name: string },
    params: unknown,
    target: {
      assertProject: (projectId: string) => void
      assertSession: (sessionId: string, projectId: string) => void
    },
  ): RemoteAttachmentBeginResult {
    this.prune()
    const input = (params ?? {}) as Partial<RemoteAttachmentBeginParams>
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > MAX_NAME_LENGTH) throw new RemoteError('REMOTE_ATTACHMENT_INVALID', 'name')
    const mimeType = typeof input.mimeType === 'string' && input.mimeType.trim() ? input.mimeType.trim() : undefined
    if (mimeType && !/^[\w.+-]+\/[\w.+-]+$/.test(mimeType)) {
      throw new RemoteError('REMOTE_ATTACHMENT_INVALID', 'mimeType')
    }
    if (typeof input.size !== 'number' || !Number.isInteger(input.size) || input.size <= 0) {
      throw new RemoteError('REMOTE_ATTACHMENT_INVALID', 'size')
    }
    if (input.size > this.maxFileBytes) throw new RemoteError('REMOTE_ATTACHMENT_TOO_LARGE', '文件不能超过 20MB')
    if (typeof input.projectId !== 'string' || !input.projectId) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'projectId')
    }
    target.assertProject(input.projectId)
    const sessionId = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : undefined
    const draftId = typeof input.draftId === 'string' && input.draftId ? input.draftId : undefined
    if (sessionId) {
      if (draftId) throw new RemoteError('REMOTE_INVALID_INPUT', 'sessionId 与 draftId 只能提供一个')
      target.assertSession(sessionId, input.projectId)
    } else if (!draftId || !DRAFT_ID_PATTERN.test(draftId)) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'draftId')
    }

    const own = [...this.pending.values()].filter((item) => item.deviceId === device.id)
    if (own.length >= this.maxPendingUploads) {
      throw new RemoteError('REMOTE_ATTACHMENT_LIMIT', '同时上传的附件过多，请等待完成或取消')
    }
    const pendingBytes = own.reduce((sum, item) => sum + item.size, 0)
    if (pendingBytes + input.size > this.maxPendingBytes) {
      throw new RemoteError('REMOTE_ATTACHMENT_LIMIT', '待上传附件总量超过上限')
    }

    const uploadId = `ra-${this.now().toString(36)}-${randomBytes(6).toString('hex')}`
    const path = this.partPath(uploadId)
    const now = this.now()
    if (this.storage) {
      try {
        this.assertStorageReady()
        this.storage.createAppendBlob(path)
      } catch (error) {
        throw this.mapStorageError(error)
      }
    } else {
      writeFileSync(path, Buffer.alloc(0), { flag: 'wx' })
    }
    this.pending.set(uploadId, {
      uploadId,
      deviceId: device.id,
      name,
      ...(mimeType ? { mimeType } : {}),
      size: input.size,
      projectId: input.projectId,
      ...(sessionId ? { sessionId } : {}),
      ...(draftId ? { draftId } : {}),
      createdAt: now,
      expiresAt: now + this.uploadTtlMs,
      nextIndex: 0,
      received: 0,
      hash: createHash('sha256'),
      path,
    })
    return { uploadId, chunkSize: this.chunkSize, expiresAt: now + this.uploadTtlMs }
  }

  /** 接收一块数据：序号必须递增；同序号同内容重发幂等，冲突拒绝。 */
  chunk(deviceId: string, params: unknown): RemoteAttachmentChunkResult {
    const input = (params ?? {}) as Partial<RemoteAttachmentChunkParams>
    const uploadId = typeof input.uploadId === 'string' ? input.uploadId : ''
    const upload = this.ownedPending(deviceId, uploadId)
    const index = input.index
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'index')
    }
    if (typeof input.data !== 'string' || !input.data) throw new RemoteError('REMOTE_INVALID_INPUT', 'data')
    const data = decodeChunk(input.data)
    if (data.length > this.chunkSize) throw new RemoteError('REMOTE_ATTACHMENT_INVALID', '分块超过大小上限')

    if (index === upload.nextIndex - 1 && upload.lastChunk?.index === index) {
      const digest = sha256Hex(data)
      if (digest === upload.lastChunk.sha256) return { nextIndex: upload.nextIndex }
      throw new RemoteError('REMOTE_ATTACHMENT_CONFLICT')
    }
    if (index !== upload.nextIndex) {
      throw new RemoteError('REMOTE_ATTACHMENT_CONFLICT', `期望分块 ${upload.nextIndex}，收到 ${index}`)
    }
    if (upload.received + data.length > upload.size) {
      throw new RemoteError('REMOTE_ATTACHMENT_TOO_LARGE', '超过声明的大小')
    }
    // 非末块必须正好是一整块；末块可以更小。
    const remaining = upload.size - upload.received
    if (data.length < this.chunkSize && data.length < remaining) {
      throw new RemoteError('REMOTE_ATTACHMENT_INVALID', '分块长度不足')
    }
    if (this.storage) {
      try {
        this.storage.appendBlobChunk(upload.path, index, data)
      } catch (error) {
        throw this.mapStorageError(error)
      }
    } else {
      appendFileSync(upload.path, data)
    }
    upload.hash.update(data)
    upload.received += data.length
    upload.nextIndex += 1
    upload.lastChunk = { index, sha256: sha256Hex(data) }
    return { nextIndex: upload.nextIndex }
  }

  /** 校验总长度与摘要后落库：已有会话直接成为会话附件，新会话先暂存为草稿附件。 */
  finish(deviceId: string, params: unknown): RemoteAttachmentFinishResult {
    const input = (params ?? {}) as Partial<RemoteAttachmentFinishParams>
    const uploadId = typeof input.uploadId === 'string' ? input.uploadId : ''
    const upload = this.ownedPending(deviceId, uploadId)
    if (upload.received !== upload.size) {
      throw new RemoteError('REMOTE_ATTACHMENT_INVALID', '附件尚未上传完成')
    }
    let data: Buffer
    try {
      data = this.storage ? this.storage.readBlob(upload.path) : readFileSync(upload.path)
    } catch (error) {
      throw this.mapStorageError(error)
    }
    if (data.length !== upload.size) throw new RemoteError('REMOTE_ATTACHMENT_INVALID', '附件长度不一致')
    if (input.sha256 !== undefined) {
      const expected = typeof input.sha256 === 'string' ? normalizeSha256(input.sha256) : undefined
      if (!expected) throw new RemoteError('REMOTE_INVALID_INPUT', 'sha256')
      const actual = sha256Hex(data)
      if (actual !== expected) throw new RemoteError('REMOTE_ATTACHMENT_INVALID', '附件摘要不一致')
    }
    this.dropPending(upload)

    if (upload.sessionId) {
      const attachment = this.importIntoSession(upload.sessionId, data, upload.name, upload.mimeType)
      return { attachment }
    }
    // 新会话草稿：按同样的规则校验字节（图片签名、大小上限），再暂存等发送。
    const incoming = this.classifyDraft(data, upload.name, upload.mimeType)
    if (incoming.kind === 'image' && incoming.size > this.maxImageBytes) {
      throw new RemoteError('REMOTE_ATTACHMENT_TOO_LARGE', '图片不能超过 10MB')
    }
    const attachment: AttachmentInfo = {
      id: upload.uploadId,
      name: incoming.name,
      mimeType: incoming.mimeType,
      size: incoming.size,
      kind: incoming.kind,
      source: 'upload',
      createdAt: this.now(),
    }
    const draftPath = this.draftPath(upload.uploadId)
    if (this.storage) {
      try {
        this.storage.writeBlob(draftPath, data)
      } catch (error) {
        throw this.mapStorageError(error)
      }
    } else {
      writeFileSync(draftPath, data, { flag: 'wx' })
    }
    this.drafts.set(upload.uploadId, {
      id: upload.uploadId,
      deviceId: upload.deviceId,
      draftId: upload.draftId ?? '',
      info: attachment,
      expiresAt: this.now() + this.draftTtlMs,
      path: draftPath,
    })
    return { attachment }
  }

  /** 取消一次上传并清理临时文件；已完成的附件不受影响。 */
  abort(deviceId: string, uploadId: unknown): RemoteAttachmentAbortResult {
    const id = typeof uploadId === 'string' ? uploadId : ''
    const upload = this.pending.get(id)
    if (!upload || upload.deviceId !== deviceId) {
      const draft = this.drafts.get(id)
      if (draft && draft.deviceId === deviceId) {
        this.dropDraft(draft)
        return { uploadId: id, aborted: true }
      }
      return { uploadId: id, aborted: false }
    }
    this.dropPending(upload)
    return { uploadId: id, aborted: true }
  }

  /** 校验已有会话附件 id 归属：全部属于该会话时返回去重后的 id 列表。 */
  assertSessionAttachments(sessionId: string, ids: unknown): string[] {
    const list = this.parseIds(ids)
    if (!list.length) return []
    const known = new Set(this.options.attachmentService.list(sessionId).map((item) => item.id))
    for (const id of list) {
      if (!known.has(id)) throw new RemoteError('REMOTE_ATTACHMENT_MISSING', '附件不属于当前会话')
    }
    return list
  }

  /** 仅从本轮已登记的附件读取固定大小的数据块，不接受远端文件路径。 */
  readChunk(sessionId: string, item: AttachmentInfo, offset: number): RemoteAttachmentReadResult {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= item.size) {
      throw new RemoteError('REMOTE_INVALID_INPUT')
    }
    if (item.size > (item.kind === 'image' ? this.maxImageBytes : this.maxFileBytes)) {
      throw new RemoteError('REMOTE_ATTACHMENT_TOO_LARGE')
    }
    const service = this.options.attachmentService
    try {
      const length = Math.min(this.chunkSize, item.size - offset)
      const bytes = service.readRange(sessionId, item.id, offset, length)
      if (bytes.length !== length) throw new Error()
      return { offset, size: item.size, data: bytes.toString('base64') }
    } catch {
      throw new RemoteError('REMOTE_ATTACHMENT_MISSING')
    }
  }

  /** 校验新会话草稿附件：全部属于该设备与草稿标识时才允许发送。 */
  assertDraftAttachments(deviceId: string, draftId: string | undefined, ids: unknown): string[] {
    this.prune()
    const list = this.parseIds(ids)
    if (!list.length) return []
    if (!draftId) throw new RemoteError('REMOTE_INVALID_INPUT', 'draftId')
    for (const id of list) {
      const draft = this.drafts.get(id)
      if (!draft || draft.deviceId !== deviceId || draft.draftId !== draftId) {
        throw new RemoteError('REMOTE_ATTACHMENT_MISSING', '附件不属于当前草稿')
      }
    }
    return list
  }

  /**
   * 把草稿附件落入已创建的会话；非草稿 id 原样返回（调用方已校验过会话归属）。
   * 返回可传给 `sessions/send` 的附件 id 列表。
   */
  materialize(sessionId: string, ids: string[]): string[] {
    const result: string[] = []
    for (const id of ids) {
      const draft = this.drafts.get(id)
      if (!draft) {
        result.push(id)
        continue
      }
      let data: Buffer
      try {
        data = this.storage ? this.storage.readBlob(draft.path) : readFileSync(draft.path)
      } catch (error) {
        throw this.mapStorageError(error)
      }
      const attachment = this.importIntoSession(sessionId, data, draft.info.name, draft.info.mimeType)
      this.dropDraft(draft)
      result.push(attachment.id)
    }
    return result
  }

  /** 解绑设备：丢弃它的未完成上传与草稿附件。 */
  revoke(deviceId: string): void {
    for (const upload of [...this.pending.values()]) {
      if (upload.deviceId === deviceId) this.dropPending(upload)
    }
    for (const draft of [...this.drafts.values()]) {
      if (draft.deviceId === deviceId) this.dropDraft(draft)
    }
  }

  /** 清理超时的上传与草稿附件（惰性调用）。 */
  prune(): void {
    const now = this.now()
    for (const upload of [...this.pending.values()]) {
      if (upload.expiresAt <= now) this.dropPending(upload)
    }
    for (const draft of [...this.drafts.values()]) {
      if (draft.expiresAt <= now) this.dropDraft(draft)
    }
  }

  /** 当前未完成上传数（诊断与测试用）。 */
  pendingCount(): number {
    return this.pending.size
  }

  /** 当前草稿附件数（诊断与测试用）。 */
  draftCount(): number {
    return this.drafts.size
  }

  /** 清理目录残留（进程退出或测试回收用）。 */
  dispose(): void {
    for (const upload of [...this.pending.values()]) this.dropPending(upload)
    for (const draft of [...this.drafts.values()]) this.dropDraft(draft)
    if (this.storage) {
      try {
        this.clearEncryptedTempFiles()
      } catch {
        /* 退出清理失败不影响内存回收，下次启动继续清理 */
      }
      return
    }
    rmSync(this.uploadsDir, { recursive: true, force: true })
    rmSync(this.draftsDir, { recursive: true, force: true })
  }

  private ownedPending(deviceId: string, uploadId: string): PendingUpload {
    this.prune()
    const upload = this.pending.get(uploadId)
    if (!upload || upload.deviceId !== deviceId) {
      throw new RemoteError('REMOTE_ATTACHMENT_MISSING')
    }
    return upload
  }

  private importIntoSession(sessionId: string, data: Buffer, name: string, mimeType?: string): AttachmentInfo {
    try {
      return this.options.attachmentService.importBytes(sessionId, data, name, mimeType)
    } catch (error) {
      throw this.mapAttachmentError(error)
    }
  }

  private classifyDraft(
    data: Buffer,
    name: string,
    mimeType?: string,
  ): ReturnType<AttachmentService['classifyIncoming']> {
    try {
      return this.options.attachmentService.classifyIncoming(data, name, mimeType)
    } catch (error) {
      throw this.mapAttachmentError(error)
    }
  }

  private mapAttachmentError(error: unknown): RemoteError {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('不能超过')) return new RemoteError('REMOTE_ATTACHMENT_TOO_LARGE', message)
    return new RemoteError('REMOTE_ATTACHMENT_INVALID', message)
  }

  private parseIds(ids: unknown): string[] {
    if (ids === undefined || ids === null) return []
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && id.trim())) {
      throw new RemoteError('REMOTE_INVALID_INPUT', 'attachmentIds')
    }
    const unique = [...new Set(ids as string[])]
    if (unique.length > REMOTE_ATTACHMENT_LIMITS.maxPerTurn) {
      throw new RemoteError('REMOTE_ATTACHMENT_LIMIT', '每轮最多 8 个附件')
    }
    return unique
  }

  private dropPending(upload: PendingUpload): void {
    this.pending.delete(upload.uploadId)
    this.deleteTempPath(upload.path)
  }

  private dropDraft(draft: DraftAttachment): void {
    this.drafts.delete(draft.id)
    this.deleteTempPath(draft.path)
  }
}

function decodeChunk(value: string): Buffer {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new RemoteError('REMOTE_INVALID_INPUT', 'data')
  }
  const data = Buffer.from(value, 'base64')
  if (data.toString('base64') !== value) throw new RemoteError('REMOTE_INVALID_INPUT', 'data')
  return data
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function normalizeSha256(value: string): string | undefined {
  const trimmed = value.trim()
  if (SHA256_PATTERN.test(trimmed)) return trimmed.toLowerCase()
  // 允许 base64url（43 字符无填充）。
  if (/^[A-Za-z0-9_-]{43}$/.test(trimmed)) {
    const hex = Buffer.from(trimmed, 'base64url').toString('hex')
    return hex.length === 64 ? hex : undefined
  }
  return undefined
}

/** 目录残留检查（测试与诊断用）：返回临时目录中的文件数。 */
export function countTempFiles(dir: string): number {
  if (!existsSync(dir)) return 0
  let count = 0
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isFile()) count += 1
  }
  return count
}
