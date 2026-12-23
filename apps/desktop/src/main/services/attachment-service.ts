import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, extname, join, resolve as resolvePath } from 'node:path'
import { mediaKindFromMime } from '@nioma/protocol'
import type {
  AttachmentInfo,
  AttachmentPreview,
  FileNode,
  FilePreview,
  RuntimeAttachment,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'
import { FileService } from './file-service'
import { assertInsideGrant } from './workspace'

const MAX_ATTACHMENTS = 8
const MAX_FILE_BYTES = 20 * 1024 * 1024
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_PASTE_BYTES = 2 * 1024 * 1024
const MAX_INLINE_TEXT_BYTES = 64 * 1024
const MAX_BASENAME_LENGTH = 160

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

const TEXT_MIME_BY_EXTENSION: Record<string, string> = {
  '.txt': 'text/plain',
  '.text': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.jsx': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.json': 'application/json',
  '.jsonc': 'application/json',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.sql': 'application/sql',
  '.sh': 'application/x-sh',
  '.py': 'text/x-python',
  '.java': 'text/x-java-source',
  '.c': 'text/x-c',
  '.h': 'text/x-c',
  '.cpp': 'text/x-c++',
  '.hpp': 'text/x-c++',
  '.cs': 'text/x-csharp',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.rb': 'text/x-ruby',
  '.vue': 'text/x-vue',
  '.toml': 'text/x-toml',
  '.ini': 'text/plain',
  '.cfg': 'text/plain',
  '.conf': 'text/plain',
}

const TEXTUAL_MIME_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/yaml',
  'application/sql',
  'application/x-sh',
])

interface Fingerprint {
  sha256: string
  ctimeMs: number
}

interface StoreShape {
  fingerprints?: Record<string, Fingerprint>
  version: 1
  items: AttachmentInfo[]
}

interface SourceCandidate {
  path: string
  name: string
  size: number
  imageMime?: string
}

function validateSessionId(sessionId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) {
    throw new Error('无效的会话 ID')
  }
}

function safeFileName(name: string): string {
  const cleaned = basename(name)
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
    .normalize('NFC')
    .trim()
    .replace(/[. ]+$/g, '')

  if (!cleaned || cleaned === '.' || cleaned === '..') return 'attachment'
  if (cleaned.length <= MAX_BASENAME_LENGTH) return cleaned

  const extension = extname(cleaned).slice(0, 16)
  return `${cleaned.slice(0, MAX_BASENAME_LENGTH - extension.length)}${extension}`
}

function detectImageSignature(data: Buffer): string | undefined {
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg'
  }
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'))) {
    return 'image/gif'
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }

  return undefined
}

/** Signature first; the extension is only a hint for files we did not create. */
function detectImageMime(name: string, data: Buffer): string | undefined {
  return detectImageSignature(data) ?? IMAGE_MIME_BY_EXTENSION[extname(name).toLowerCase()]
}

function decodeBase64Image(value: string): Buffer {
  if (typeof value !== 'string' || !value) throw new Error('图片数据不能为空')
  // Reject before allocation when the encoded payload cannot possibly fit.
  if (value.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) {
    throw new Error('图片不能超过 10MB')
  }
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new Error('图片 base64 数据无效')
  }
  const data = Buffer.from(value, 'base64')
  if (data.toString('base64') !== value) throw new Error('图片 base64 数据无效')
  return data
}

function decodeBase64File(value: string): Buffer {
  if (typeof value !== 'string' || !value) throw new Error('附件数据不能为空')
  // Reject before allocation when the encoded payload cannot possibly fit.
  if (value.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4) {
    throw new Error('文件不能超过 20MB')
  }
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new Error('附件 base64 数据无效')
  }
  const data = Buffer.from(value, 'base64')
  if (data.toString('base64') !== value) throw new Error('附件 base64 数据无效')
  return data
}

const MIME_PATTERN = /^[\w.+-]+\/[\w.+-]+$/

function isBinary(data: Buffer): boolean {
  return data.includes(0) || !isUtf8(data)
}

function isTextAttachment(attachment: AttachmentInfo, data: Buffer): boolean {
  if (attachment.kind !== 'file' || isBinary(data)) return false
  return (
    attachment.mimeType.startsWith('text/') ||
    TEXTUAL_MIME_TYPES.has(attachment.mimeType) ||
    Boolean(TEXT_MIME_BY_EXTENSION[extname(attachment.name).toLowerCase()])
  )
}

function looksLikeMarkdown(text: string): boolean {
  return (
    /^#{1,6}\s+\S/m.test(text) ||
    /^\s*(?:[-*+]|\d+\.)\s+\S/m.test(text) ||
    /^\s*>\s+\S/m.test(text) ||
    /```/.test(text) ||
    /!?\[[^\]]+\]\([^)]+\)/.test(text) ||
    /(?:\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`)/.test(text) ||
    /^\s*\|.*\|\s*$/m.test(text) ||
    /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/m.test(text)
  )
}

function isAttachmentInfo(value: unknown): value is AttachmentInfo {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Partial<AttachmentInfo>
  return (
    typeof item.id === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(item.id) &&
    typeof item.name === 'string' &&
    safeFileName(item.name) === item.name &&
    typeof item.mimeType === 'string' &&
    /^[\w.+-]+\/[\w.+-]+$/.test(item.mimeType) &&
    typeof item.size === 'number' &&
    Number.isInteger(item.size) &&
    item.size >= 0 &&
    item.size <= MAX_FILE_BYTES &&
    (item.kind === 'file' || item.kind === 'image') &&
    (item.kind !== 'image' || item.size <= MAX_IMAGE_BYTES) &&
    (item.source === 'upload' || item.source === 'paste') &&
    typeof item.createdAt === 'number' &&
    Number.isFinite(item.createdAt) &&
    item.createdAt >= 0
  )
}

export class AttachmentService {
  constructor(
    private readonly sessionsDir: string = join(getConfigDir(), 'sessions'),
    private readonly fileService: FileService = new FileService(),
  ) {}

  importPaths(sessionId: string, sourcePaths: string[]): AttachmentInfo[] {
    validateSessionId(sessionId)
    if (!Array.isArray(sourcePaths) || sourcePaths.length > MAX_ATTACHMENTS) {
      throw new Error('每次最多导入 8 个附件')
    }
    if (sourcePaths.length === 0) return []

    const existing = this.load(sessionId)
    const candidates = sourcePaths.map((sourcePath): SourceCandidate => {
      if (typeof sourcePath !== 'string' || !sourcePath) throw new Error('附件路径不能为空')
      const stat = lstatSync(sourcePath)
      if (!stat.isFile()) throw new Error('附件必须是已存在的普通文件')

      const name = safeFileName(sourcePath)
      const imageMime = IMAGE_MIME_BY_EXTENSION[extname(name).toLowerCase()]
      this.assertSize(stat.size, imageMime ? 'image' : 'file')
      return { path: sourcePath, name, size: stat.size, imageMime }
    })

    const imported: AttachmentInfo[] = []
    for (const candidate of candidates) {
      const data = readFileSync(candidate.path)
      const imageMime = detectImageMime(candidate.name, data)
      const kind = imageMime ? 'image' : 'file'
      this.assertSize(data.length, kind)

      const extension = extname(candidate.name).toLowerCase()
      const mimeType =
        imageMime ??
        (isBinary(data) ? 'application/octet-stream' : (TEXT_MIME_BY_EXTENSION[extension] ?? 'text/plain'))
      const attachment: AttachmentInfo = {
        id: randomUUID(),
        name: candidate.name,
        mimeType,
        size: data.length,
        kind,
        source: 'upload',
        createdAt: Date.now(),
      }

      const item = this.storeUpload(sessionId, existing, attachment, data)
      if (!imported.includes(item)) imported.push(item)
    }

    this.persist(sessionId, existing)
    return imported
  }

  createText(sessionId: string, text: string): AttachmentInfo {
    validateSessionId(sessionId)
    if (typeof text !== 'string' || !text.trim()) throw new Error('粘贴文本不能为空')

    const data = Buffer.from(text, 'utf8')
    if (data.length > MAX_PASTE_BYTES) throw new Error('粘贴文本不能超过 2MB')

    const existing = this.load(sessionId)
    const markdown = looksLikeMarkdown(text)
    const attachment: AttachmentInfo = {
      id: randomUUID(),
      name: markdown ? 'pasted-text.md' : 'pasted-text.txt',
      mimeType: markdown ? 'text/markdown' : 'text/plain',
      size: data.length,
      kind: 'file',
      source: 'paste',
      createdAt: Date.now(),
    }

    writeFileSync(this.uploadPath(sessionId, attachment), data, { flag: 'wx' })
    this.persist(sessionId, [...existing, attachment])
    return attachment
  }

  createImage(sessionId: string, value: string, name?: string, mimeType?: string): AttachmentInfo {
    validateSessionId(sessionId)
    const data = decodeBase64Image(value)
    this.assertSize(data.length, 'image')
    // Pasted images must carry an actual supported image signature. An
    // attacker-controlled filename or MIME string is never sufficient.
    const detectedMime = detectImageMime('', data)
    if (!detectedMime) throw new Error('仅支持 PNG、JPEG、WebP 或 GIF 图片')
    if (mimeType !== undefined && mimeType !== detectedMime) {
      throw new Error('图片内容与声明的 MIME 类型不一致')
    }

    const existing = this.load(sessionId)
    const attachment: AttachmentInfo = {
      id: randomUUID(),
      name: safeFileName(name?.trim() || 'pasted-image'),
      mimeType: detectedMime,
      size: data.length,
      kind: 'image',
      source: 'paste',
      createdAt: Date.now(),
    }
    const item = this.storeUpload(sessionId, existing, attachment, data)
    this.persist(sessionId, existing)
    return item
  }

  /**
   * 校验并归一化外部传入的附件字节（渲染层上传与远程上传共用）。
   *
   * 只信任内容：只有真实的图片签名才能升级为 image，声明了 image/* 的
   * 非图片字节直接拒绝；大小按图片 / 文件各自的限制检查。
   */
  classifyIncoming(
    data: Buffer,
    name?: string,
    mimeType?: string,
  ): { name: string; mimeType: string; kind: 'file' | 'image'; size: number } {
    if (!Buffer.isBuffer(data) || data.length === 0) throw new Error('附件内容为空')
    const safeName = safeFileName(name?.trim() || 'dropped-file')
    // Renderer bytes are untrusted: only an actual signature proves this is an
    // image, an image-looking filename must not upgrade arbitrary bytes.
    const imageMime = detectImageSignature(data)
    const declared = typeof mimeType === 'string' && MIME_PATTERN.test(mimeType) ? mimeType : undefined

    if (imageMime) {
      if (declared && declared !== imageMime) {
        throw new Error('图片内容与声明的 MIME 类型不一致')
      }
      this.assertSize(data.length, 'image')
    } else {
      if (declared?.startsWith('image/')) throw new Error('文件内容不是有效图片')
      this.assertSize(data.length, 'file')
    }

    const extension = extname(safeName).toLowerCase()
    const resolvedMime =
      imageMime ??
      declared ??
      (isBinary(data) ? 'application/octet-stream' : (TEXT_MIME_BY_EXTENSION[extension] ?? 'text/plain'))

    return { name: safeName, mimeType: resolvedMime, kind: imageMime ? 'image' : 'file', size: data.length }
  }

  /**
   * 把已校验的字节落入会话附件库（不经过 base64，供远程分块上传使用）。
   * 名称、MIME 与大小限制与 {@link createFile} 完全一致。
   */
  importBytes(sessionId: string, data: Buffer, name?: string, mimeType?: string): AttachmentInfo {
    validateSessionId(sessionId)
    const incoming = this.classifyIncoming(data, name, mimeType)
    const attachment: AttachmentInfo = {
      id: randomUUID(),
      name: incoming.name,
      mimeType: incoming.mimeType,
      size: incoming.size,
      kind: incoming.kind,
      source: 'upload',
      createdAt: Date.now(),
    }
    const existing = this.load(sessionId)
    const item = this.storeUpload(sessionId, existing, attachment, data)
    this.persist(sessionId, existing)
    return item
  }

  /**
   * Persist a renderer-supplied file (drag/drop or pasted from the clipboard).
   * The renderer sends bytes only, never a path: importing paths from the
   * renderer would turn this endpoint into an arbitrary file-read primitive.
   */
  createFile(
    sessionId: string,
    value: string,
    name?: string,
    mimeType?: string,
  ): AttachmentInfo {
    validateSessionId(sessionId)
    const data = decodeBase64File(value)
    return this.importBytes(sessionId, data, name, mimeType)
  }

  list(sessionId: string): AttachmentInfo[] {
    return this.load(sessionId)
  }

  resolve(sessionId: string, ids: string[]): RuntimeAttachment[] {
    const records = this.load(sessionId)
    if (!Array.isArray(ids)) throw new Error('附件 ID 列表无效')
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length > MAX_ATTACHMENTS) throw new Error('每次最多解析 8 个附件')

    return uniqueIds.map((id) => {
      const attachment = records.find((item) => item.id === id)
      if (!attachment) throw new Error('附件不存在或不属于当前会话')
      return this.materialize(sessionId, attachment)
    })
  }

  preview(sessionId: string, id: string): AttachmentPreview {
    validateSessionId(sessionId)
    const attachment = this.load(sessionId).find((item) => item.id === id)
    if (!attachment) throw new Error('附件不存在或不属于当前会话')

    const info: AttachmentInfo = {
      id: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.size,
      kind: attachment.kind,
      source: attachment.source,
      createdAt: attachment.createdAt,
    }

    // 只有模型输入需要内联图片，界面通过媒体协议读取。
    const media = mediaKindFromMime(attachment.mimeType)
    if (media) {
      return { attachment: info, truncated: false, media }
    }

    const runtime = this.materialize(sessionId, attachment)
    return {
      attachment: info,
      text: runtime.text,
      truncated: runtime.truncated ?? false,
    }
  }

  filePathFor(sessionId: string, id: string): string {
    return this.fileFor(sessionId, id).path
  }

  /** 先校验会话归属，再返回落盘路径和附件登记的媒体类型。 */
  fileFor(sessionId: string, id: string): { path: string; mimeType: string } {
    validateSessionId(sessionId)
    const attachment = this.load(sessionId).find((item) => item.id === id)
    if (!attachment) throw new Error('附件不存在或不属于当前会话')
    const path = this.uploadPath(sessionId, attachment)
    if (!existsSync(path)) throw new Error('附件文件不存在')
    return { path, mimeType: attachment.mimeType }
  }

  /**
   * 媒体协议用的生成文件路径。
   * 用 assertInsideGrant 校验：会话 ID 与相对路径都来自 URL，不能只做 join。
   */
  generatedFilePath(sessionId: string, path: string): string {
    const root = this.generatedRoot(sessionId)
    const grant = { root, mode: 'read' as const, source: 'project' as const, grantedAt: Date.now() }
    return assertInsideGrant(resolvePath(root, path), [grant]).absolute
  }

  generatedRoot(sessionId: string): string {
    return this.createRoot(sessionId, 'generated')
  }

  uploadRoot(sessionId: string): string {
    return this.createRoot(sessionId, 'uploads')
  }

  generatedTree(sessionId: string): FileNode[] {
    return this.fileService.list(this.generatedRoot(sessionId))
  }

  readGenerated(sessionId: string, path: string): FilePreview {
    return this.fileService.read(this.generatedRoot(sessionId), path)
  }

  remove(sessionId: string, id: string): void {
    validateSessionId(sessionId)
    if (typeof id !== 'string' || !id) throw new Error('附件 ID 无效')
    const records = this.load(sessionId)
    const attachment = records.find((item) => item.id === id)
    if (!attachment) throw new Error('附件不存在或不属于当前会话')

    const path = this.uploadPath(sessionId, attachment)
    if (existsSync(path)) unlinkSync(path)
    this.persist(sessionId, records.filter((item) => item.id !== id))
  }

  removeGenerated(sessionId: string, path: string): void {
    validateSessionId(sessionId)
    if (typeof path !== 'string' || !path) throw new Error('文件路径无效')
    this.fileService.delete(this.generatedRoot(sessionId), path)
  }

  private sessionDir(sessionId: string): string {
    validateSessionId(sessionId)
    return join(this.sessionsDir, sessionId)
  }

  private metadataPath(sessionId: string): string {
    return join(this.sessionDir(sessionId), 'attachments.json')
  }

  private createRoot(sessionId: string, directory: 'uploads' | 'generated'): string {
    const root = join(this.sessionDir(sessionId), directory)
    mkdirSync(root, { recursive: true })
    return realpathSync(root)
  }

  private uploadPath(sessionId: string, attachment: AttachmentInfo): string {
    const storedName = `${attachment.id}-${safeFileName(attachment.name)}`
    return resolvePath(this.uploadRoot(sessionId), storedName)
  }

  private assertSize(size: number, kind: 'file' | 'image' | 'paste'): void {
    if (kind === 'image' && size > MAX_IMAGE_BYTES) throw new Error('图片不能超过 10MB')
    if (kind === 'paste' && size > MAX_PASTE_BYTES) throw new Error('粘贴文本不能超过 2MB')
    if (kind === 'file' && size > MAX_FILE_BYTES) throw new Error('文件不能超过 20MB')
  }

  // 仅在附件索引中缓存校验信息，不把内部文件状态传入 IPC 或模型。
  private readonly fingerprints = new WeakMap<AttachmentInfo, Fingerprint>()

  private storeUpload(
    sessionId: string, items: AttachmentInfo[], incoming: AttachmentInfo, data: Buffer,
  ): AttachmentInfo {
    const sha256 = createHash('sha256').update(data).digest('hex')
    for (const item of items) {
      if (item.name !== incoming.name || item.size !== data.length || item.kind !== incoming.kind) continue
      try {
        const path = this.uploadPath(sessionId, item)
        const stat = lstatSync(path)
        if (!stat.isFile() || stat.size !== data.length) continue
        let cached = this.fingerprints.get(item)
        if (!cached || cached.ctimeMs !== stat.ctimeMs) {
          cached = {
            sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
            ctimeMs: stat.ctimeMs,
          }
          this.fingerprints.set(item, cached)
        }
        if (cached.sha256 === sha256) return item
      } catch {
        // 已删除或不可读的旧附件不能代替本次上传。
        continue
      }
    }
    const path = this.uploadPath(sessionId, incoming)
    writeFileSync(path, data, { flag: 'wx' })
    this.fingerprints.set(incoming, { sha256, ctimeMs: lstatSync(path).ctimeMs })
    items.push(incoming)
    return incoming
  }

  private materialize(sessionId: string, attachment: AttachmentInfo): RuntimeAttachment {
    const path = this.uploadPath(sessionId, attachment)
    const stat = lstatSync(path)
    if (!stat.isFile()) throw new Error('附件落盘文件不是普通文件')
    this.assertSize(
      stat.size,
      attachment.kind === 'image' ? 'image' : attachment.source === 'paste' ? 'paste' : 'file',
    )

    const data = readFileSync(path)
    this.assertSize(
      data.length,
      attachment.kind === 'image' ? 'image' : attachment.source === 'paste' ? 'paste' : 'file',
    )
    const runtime: RuntimeAttachment = { ...attachment, path }

    if (attachment.kind === 'image') return { ...runtime, data: data.toString('base64') }
    if (!isTextAttachment(attachment, data)) return runtime

    const truncated = data.length > MAX_INLINE_TEXT_BYTES
    return {
      ...runtime,
      text: data.subarray(0, MAX_INLINE_TEXT_BYTES).toString('utf8'),
      truncated,
    }
  }

  private load(sessionId: string): AttachmentInfo[] {
    const path = this.metadataPath(sessionId)
    if (!existsSync(path)) return []

    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return []
      const items = (parsed as Partial<StoreShape>).items
      if (!Array.isArray(items)) return []
      const fingerprints = (parsed as StoreShape).fingerprints
      return items.filter(isAttachmentInfo).map(item => {
        const cached = fingerprints?.[item.id]
        if (cached && typeof cached.ctimeMs === 'number' && /^[a-f0-9]{64}$/.test(cached.sha256)) {
          this.fingerprints.set(item, cached)
        }
        return item
      })
    } catch {
      return []
    }
  }

  private persist(sessionId: string, items: AttachmentInfo[]): void {
    const fingerprints = Object.fromEntries(items.map(item => [item.id, this.fingerprints.get(item)]))
    writeJsonFileAtomic(this.metadataPath(sessionId), { version: 1, items, fingerprints })
  }
}
