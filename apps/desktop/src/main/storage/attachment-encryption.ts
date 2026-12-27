import type { Readable } from 'node:stream'
import {
  ProtectedStorageError,
  type ProtectedFileStorage,
} from './protected-file-storage.ts'
import type {
  AttachmentPersistence,
  AttachmentStoreShape,
  AttachmentMetadataReadResult,
} from '../services/attachment-service.ts'

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

function segment(value: string, label: string): string {
  if (typeof value !== 'string' || !SEGMENT.test(value)) {
    throw new ProtectedStorageError('ATTACHMENT_ID_INVALID', `${label}无效`)
  }
  return value
}

function metaPath(sessionId: string): string {
  return `meta/${segment(sessionId, '会话 ID')}.json`
}

function blobPath(sessionId: string, attachmentId: string): string {
  return `files/${segment(sessionId, '会话 ID')}/${segment(attachmentId, '附件 ID')}.blob`
}

function mapError(error: unknown): ProtectedStorageError {
  if (error instanceof ProtectedStorageError) return error
  if (error instanceof SyntaxError) {
    return new ProtectedStorageError('ATTACHMENT_METADATA_CORRUPT', '加密附件索引格式无效', {
      recoveryRequired: true,
    })
  }
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) {
    return new ProtectedStorageError(`ATTACHMENT_IO_${code}`, `附件存储 IO 失败（${code}）`, {
      retryable: true,
    })
  }
  return new ProtectedStorageError(
    'ATTACHMENT_STORAGE_FAILED',
    `附件存储操作失败：${error instanceof Error ? error.message : String(error)}`,
    { retryable: true },
  )
}

/**
 * 加密附件持久化：索引整份信封加密，正文按 256KB 分块信封加密。
 * 文件仅用随机会话 ID / 附件 ID 命名，原始文件名、MIME、路径只存在密文索引内。
 */
export function createAttachmentPersistence(storage: ProtectedFileStorage): AttachmentPersistence {
  return {
    rootDir: storage.rootDir,
    readMetadata(sessionId: string): AttachmentMetadataReadResult {
      try {
        const value = storage.readJsonOrNull<AttachmentStoreShape>(metaPath(sessionId))
        if (value === null) return { kind: 'missing' }
        return { kind: 'ok', value }
      } catch (error) {
        const mapped = mapError(error)
        return {
          kind: 'error',
          error: {
            code: mapped.code,
            message: mapped.message,
            retryable: mapped.retryable,
            recoveryRequired: mapped.recoveryRequired,
          },
        }
      }
    },
    writeMetadata(sessionId: string, value: AttachmentStoreShape): void {
      try {
        storage.writeJson(metaPath(sessionId), value)
      } catch (error) {
        throw mapError(error)
      }
    },
    blobExists(sessionId: string, attachmentId: string): boolean {
      try {
        return storage.exists(blobPath(sessionId, attachmentId))
      } catch (error) {
        throw mapError(error)
      }
    },
    blobSize(sessionId: string, attachmentId: string): number {
      try {
        return storage.blobSize(blobPath(sessionId, attachmentId))
      } catch (error) {
        throw mapError(error)
      }
    },
    writeBlob(sessionId: string, attachmentId: string, data: Buffer): void {
      try {
        storage.writeBlob(blobPath(sessionId, attachmentId), data)
      } catch (error) {
        throw mapError(error)
      }
    },
    readBlob(sessionId: string, attachmentId: string): Buffer {
      try {
        return storage.readBlob(blobPath(sessionId, attachmentId))
      } catch (error) {
        throw mapError(error)
      }
    },
    readBlobRange(sessionId: string, attachmentId: string, offset: number, length: number): Buffer {
      try {
        return storage.readBlobRange(blobPath(sessionId, attachmentId), offset, length)
      } catch (error) {
        throw mapError(error)
      }
    },
    createBlobStream(sessionId: string, attachmentId: string): Readable {
      try {
        return storage.readBlobStream(blobPath(sessionId, attachmentId))
      } catch (error) {
        throw mapError(error)
      }
    },
    iterateBlobChunks(sessionId: string, attachmentId: string): Iterable<Buffer> {
      try {
        return storage.iterateBlobChunks(blobPath(sessionId, attachmentId))
      } catch (error) {
        throw mapError(error)
      }
    },
    createBlobSink(sessionId: string, attachmentId: string) {
      try {
        return storage.createBlobSink(blobPath(sessionId, attachmentId))
      } catch (error) {
        throw mapError(error)
      }
    },
    deleteBlob(sessionId: string, attachmentId: string): void {
      try {
        storage.deleteBlob(blobPath(sessionId, attachmentId))
      } catch (error) {
        throw mapError(error)
      }
    },
    copyBlob(
      sourceSessionId: string,
      sourceAttachmentId: string,
      targetSessionId: string,
      targetAttachmentId: string,
    ): void {
      try {
        const data = storage.readBlob(blobPath(sourceSessionId, sourceAttachmentId))
        storage.writeBlob(blobPath(targetSessionId, targetAttachmentId), data)
      } catch (error) {
        throw mapError(error)
      }
    },
    deleteSession(sessionId: string): void {
      try {
        const prefix = `files/${segment(sessionId, '会话 ID')}/`
        for (const rel of storage.listBlobPaths(prefix)) {
          storage.deleteBlob(rel)
        }
        storage.delete(metaPath(sessionId))
      } catch (error) {
        throw mapError(error)
      }
    },
  }
}

export function createBlockedAttachmentPersistence(
  storage: ProtectedFileStorage,
): AttachmentPersistence {
  const fail = (): never => {
    try {
      void storage.list()
    } catch (error) {
      throw mapError(error)
    }
    throw new ProtectedStorageError('STORAGE_BLOCKED', '加密存储启动门禁已阻止访问附件')
  }
  return {
    readMetadata(): AttachmentMetadataReadResult {
      let mapped: ProtectedStorageError
      try {
        storage.list()
        mapped = new ProtectedStorageError('STORAGE_BLOCKED', '加密存储启动门禁已阻止访问附件', {
          recoveryRequired: true,
        })
      } catch (error) {
        mapped = mapError(error)
      }
      return {
        kind: 'error',
        error: {
          code: mapped.code,
          message: mapped.message,
          retryable: mapped.retryable,
          recoveryRequired: mapped.recoveryRequired,
        },
      }
    },
    writeMetadata: fail,
    blobExists: fail,
    blobSize: fail,
    writeBlob: fail,
    readBlob: fail,
    readBlobRange: fail,
    createBlobStream: fail,
    iterateBlobChunks: fail,
    createBlobSink: fail,
    deleteBlob: fail,
    copyBlob: fail,
    deleteSession: fail,
  }
}
