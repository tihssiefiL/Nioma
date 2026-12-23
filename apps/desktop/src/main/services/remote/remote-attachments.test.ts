import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { REMOTE_ATTACHMENT_LIMITS } from '@nioma/protocol'
import { AttachmentService } from '../attachment-service'
import { RemoteAttachmentStore, countTempFiles } from './remote-attachments'

let dir: string | undefined

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

function setup() {
  dir = mkdtempSync(join(tmpdir(), 'nioma-remote-attach-'))
  const attachmentService = new AttachmentService(join(dir, 'sessions'))
  const store = new RemoteAttachmentStore({ dir: join(dir, 'remote-uploads'), attachmentService })
  return { store, attachmentService }
}

const target = {
  assertProject: () => {},
  assertSession: () => {},
}

describe('remote attachment store', () => {
  it('streams multi-chunk uploads, verifies the digest and leaves no temp files', () => {
    const { store, attachmentService } = setup()
    // 300 KiB 内容：两块整块 + 一块不足的末块。
    const content = Buffer.alloc(300 * 1024, 7)
    content.write('tail-marker', content.length - 11)
    const digest = createHash('sha256').update(content).digest('hex')
    const begin = store.begin({ id: 'd1', name: 'd' }, {
      name: 'big.bin',
      size: content.length,
      projectId: 'p1',
      sessionId: 's1',
    }, target)
    expect(begin.chunkSize).toBe(REMOTE_ATTACHMENT_LIMITS.chunkSize)

    let index = 0
    for (let offset = 0; offset < content.length; offset += begin.chunkSize) {
      const slice = content.subarray(offset, Math.min(content.length, offset + begin.chunkSize))
      const result = store.chunk('d1', { uploadId: begin.uploadId, index, data: slice.toString('base64') })
      expect(result.nextIndex).toBe(index + 1)
      index += 1
    }
    expect(index).toBe(3)

    const finished = store.finish('d1', { uploadId: begin.uploadId, sha256: digest })
    expect(finished.attachment).toMatchObject({ name: 'big.bin', size: content.length, kind: 'file' })
    const path = attachmentService.filePathFor('s1', finished.attachment.id)
    expect(readFileSync(path).equals(content)).toBe(true)
    // 临时上传目录在完成后不再留有分块文件。
    expect(countTempFiles(join(dir!, 'remote-uploads', 'uploads'))).toBe(0)
    expect(store.pendingCount()).toBe(0)
  })

  it('rejects a digest mismatch and a short non-final chunk', () => {
    const { store } = setup()
    const content = Buffer.alloc(1024, 1)
    const begin = store.begin({ id: 'd1', name: 'd' }, {
      name: 'a.bin',
      size: content.length,
      projectId: 'p1',
      draftId: 'draft-1',
    }, target)
    // 非末块不足一整块：拒绝。
    expect(() =>
      store.chunk('d1', { uploadId: begin.uploadId, index: 0, data: content.subarray(0, 100).toString('base64') }),
    ).toThrowError(/分块长度不足/)
    store.chunk('d1', { uploadId: begin.uploadId, index: 0, data: content.toString('base64') })
    expect(() => store.finish('d1', { uploadId: begin.uploadId, sha256: 'a'.repeat(64) })).toThrowError(/摘要不一致/)
  })

  it('cleans orphaned temp files when a new store starts on the same directory', () => {
    const { store } = setup()
    const content = Buffer.alloc(1024, 2)
    store.begin({ id: 'd1', name: 'd' }, {
      name: 'orphan.bin',
      size: content.length,
      projectId: 'p1',
      draftId: 'draft-1',
    }, target)
    expect(countTempFiles(join(dir!, 'remote-uploads', 'uploads'))).toBe(1)
    // 模拟进程重启：新实例启动时清空上次残留。
    const restarted = new RemoteAttachmentStore({
      dir: join(dir!, 'remote-uploads'),
      attachmentService: new AttachmentService(join(dir!, 'sessions')),
    })
    expect(countTempFiles(join(dir!, 'remote-uploads', 'uploads'))).toBe(0)
    expect(restarted.pendingCount()).toBe(0)
  })

  it('caps pending uploads and rejects drafts that exceed the per-device total', () => {
    const { store } = setup()
    const small = { name: 'a.txt', size: 10, projectId: 'p1', draftId: 'draft-1' }
    for (let i = 0; i < REMOTE_ATTACHMENT_LIMITS.maxPendingUploads; i += 1) {
      store.begin({ id: 'd1', name: 'd' }, small, target)
    }
    expect(() => store.begin({ id: 'd1', name: 'd' }, small, target)).toThrowError(/同时上传的附件过多/)
    // 另一台设备不受影响。
    expect(() => store.begin({ id: 'd2', name: 'd' }, small, target)).not.toThrow()
  })
})
