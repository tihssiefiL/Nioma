import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ATTACHMENT_IPC } from '@nioma/protocol'
import { AttachmentService } from './attachment-service'

let tempDir: string | null = null

function fixture(): { service: AttachmentService; sessionsDir: string; sourcesDir: string } {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-attachments-'))
  const sessionsDir = join(tempDir, 'sessions')
  const sourcesDir = join(tempDir, 'sources')
  mkdirSync(sourcesDir, { recursive: true })
  return { service: new AttachmentService(sessionsDir), sessionsDir, sourcesDir }
}

function sourceFile(name: string, data: string | Buffer): string {
  const path = join(tempDir as string, 'sources', name)
  writeFileSync(path, data)
  return path
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('AttachmentService', () => {
  it('defines the attachment IPC channels', () => {
    expect(ATTACHMENT_IPC).toEqual({
      PICK: 'attachments:pick',
      CREATE_TEXT: 'attachments:createText',
      CREATE_IMAGE: 'attachments:createImage',
      CREATE_CLIPBOARD_IMAGE: 'attachments:createClipboardImage',
      CREATE_CLIPBOARD_FILES: 'attachments:createClipboardFiles',
      CREATE_FILE: 'attachments:createFile',
      LIST: 'attachments:list',
      PREVIEW: 'attachments:preview',
      REMOVE: 'attachments:remove',
      GENERATED_TREE: 'attachments:generatedTree',
      GENERATED_READ: 'attachments:generatedRead',
      GENERATED_ROOT: 'attachments:generatedRoot',
      REMOVE_GENERATED: 'attachments:removeGenerated',
      IMPORT_PROJECT_FILE: 'attachments:importProjectFile',
      OPEN: 'attachments:open',
      OPEN_GENERATED: 'attachments:openGenerated',
      OPEN_IN_FILE_MANAGER: 'attachments:openInFileManager',
      OPEN_GENERATED_IN_FILE_MANAGER: 'attachments:openGeneratedInFileManager',
      PAGE_URL: 'attachments:pageUrl',
    })
  })

  it('imports text and images, persists metadata, and resolves controlled content', () => {
    const { service } = fixture()
    const textData = '# 附件标题\n\n正文\n'
    const imageData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const imported = service.importPaths('s1', [
      sourceFile('note.md', textData),
      sourceFile('pixel.png', imageData),
    ])
    const text = imported[0]!
    const image = imported[1]!

    expect(text).toMatchObject({
      name: 'note.md',
      mimeType: 'text/markdown',
      size: Buffer.byteLength(textData),
      kind: 'file',
      source: 'upload',
    })
    expect(image).toMatchObject({
      name: 'pixel.png',
      mimeType: 'image/png',
      size: imageData.length,
      kind: 'image',
      source: 'upload',
    })
    expect(service.list('s1')).toEqual(imported)

    const resolved = service.resolve('s1', [text.id, image.id, text.id])
    expect(resolved).toHaveLength(2)
    const runtimeText = resolved[0]!
    const runtimeImage = resolved[1]!
    expect(runtimeText.text).toBe(textData)
    expect(runtimeText.truncated).toBe(false)
    expect(runtimeImage.data).toBe(imageData.toString('base64'))

    const uploadRoot = service.uploadRoot('s1')
    expect(isAbsolute(runtimeText.path)).toBe(true)
    expect(runtimeText.path.startsWith(`${uploadRoot}${sep}`)).toBe(true)
    expect(basename(runtimeText.path)).toBe(`${text.id}-note.md`)
    expect(service.preview('s1', image.id)).toMatchObject({
      attachment: image,
      media: { kind: 'image', mimeType: image.mimeType },
      truncated: false,
    })
  })

  it('recognizes jpeg, webp and gif images without decoding them', () => {
    const { service } = fixture()
    const imported = service.importPaths('s1', [
      sourceFile('tiny.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
      sourceFile('tiny.webp', Buffer.from('RIFF\x04\x00\x00\x00WEBP', 'binary')),
      sourceFile('tiny.gif', Buffer.from('GIF89a', 'ascii')),
    ])

    expect(imported.map((item) => item.mimeType)).toEqual(['image/jpeg', 'image/webp', 'image/gif'])
    expect(imported.every((item) => item.kind === 'image')).toBe(true)
  })

  it('creates markdown and long plain-text paste attachments with 64KB truncation', () => {
    const { service } = fixture()
    const longText = 'x'.repeat(64 * 1024 + 128)
    const pasted = service.createText('s1', longText)
    const markdown = service.createText('s1', '# 标题\n\n**重点**\n')

    expect(pasted).toMatchObject({
      name: 'pasted-text.txt',
      mimeType: 'text/plain',
      size: Buffer.byteLength(longText),
      kind: 'file',
      source: 'paste',
    })
    expect(markdown).toMatchObject({ name: 'pasted-text.md', mimeType: 'text/markdown' })

    const runtime = service.resolve('s1', [pasted.id])[0]!
    expect(runtime.truncated).toBe(true)
    expect(runtime.text).toHaveLength(64 * 1024)
    expect(runtime.text).toBe(longText.slice(0, 64 * 1024))

    const preview = service.preview('s1', pasted.id)
    expect(preview.truncated).toBe(true)
    expect(preview.text).toHaveLength(64 * 1024)
    expect(service.resolve('s1', [markdown.id])[0]?.text).toBe('# 标题\n\n**重点**\n')
  })

  it('内联文本只读取上限前缀，大二进制附件不整份读入文本', () => {
    const { service } = fixture()
    const longText = 'y'.repeat(64 * 1024 + 512)
    const binaryData = Buffer.concat([Buffer.from([0, 1, 2, 3]), Buffer.alloc(3 * 1024 * 1024, 0)])
    const imported = service.importPaths('s1', [
      sourceFile('big.log', Buffer.from(longText)),
      sourceFile('big.bin', binaryData),
    ])
    const resolved = service.resolve('s1', imported.map((item) => item.id))
    expect(resolved[0]?.truncated).toBe(true)
    expect(resolved[0]?.text).toBe(longText.slice(0, 64 * 1024))
    expect(resolved[1]?.text).toBeUndefined()
    expect(resolved[1]?.data).toBeUndefined()
  })

  it('creates pasted images from validated base64 and preserves their actual MIME type', () => {
    const { service } = fixture()
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const image = service.createImage('s1', png.toString('base64'), 'clipboard.png', 'image/png')

    expect(image).toMatchObject({
      name: 'clipboard.png',
      mimeType: 'image/png',
      size: png.length,
      kind: 'image',
      source: 'paste',
    })
    expect(service.resolve('s1', [image.id])[0]).toMatchObject({
      id: image.id,
      data: png.toString('base64'),
    })
    expect(service.preview('s1', image.id)).not.toHaveProperty('data')
  })

  it('keeps the detected MIME for extensionless images and enforces session ownership', () => {
    const { service } = fixture()
    const image = service.createImage('s1', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'clipboard')
    expect(service.fileFor('s1', image.id).mimeType).toBe('image/png')
    expect(service.preview('s1', image.id).media).toEqual({ kind: 'image', mimeType: 'image/png' })
    expect(() => service.fileFor('s2', image.id)).toThrow('不属于当前会话')
  })

  it('rejects malformed, non-image, oversized and MIME-mismatched pasted images', () => {
    const { service } = fixture()
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

    expect(() => service.createImage('s1', '')).toThrow('图片数据不能为空')
    expect(() => service.createImage('s1', 'not base64!')).toThrow('base64')
    expect(() => service.createImage('s1', Buffer.from('plain text').toString('base64'))).toThrow(
      '仅支持 PNG',
    )
    expect(() => service.createImage('s1', png.toString('base64'), 'x.png', 'image/jpeg')).toThrow(
      'MIME 类型不一致',
    )

    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1)
    png.copy(oversized)
    expect(() => service.createImage('s1', oversized.toString('base64'))).toThrow('10MB')
    expect(service.list('s1')).toEqual([])
  })

  it('resolves pasted images larger than the 2MB text-paste limit', () => {
    const { service } = fixture()
    const data = Buffer.alloc(2 * 1024 * 1024 + 1, 7)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data)
    const image = service.createImage('s1', data.toString('base64'), 'large-paste.png')

    const resolved = service.resolve('s1', [image.id])[0]!
    expect(resolved.size).toBe(data.length)
    expect(resolved.data).toBe(data.toString('base64'))
  })

  it('rejects empty and oversized pasted text', () => {    const { service } = fixture()
    expect(() => service.createText('s1', '   \n')).toThrow('粘贴文本不能为空')
    expect(() => service.createText('s1', 'x'.repeat(2 * 1024 * 1024 + 1))).toThrow('2MB')
    expect(service.list('s1')).toEqual([])
  })

  it('persists dropped files from renderer bytes and keeps text readable', () => {
    const { service } = fixture()
    const text = '# 拖入的文件\n\n正文\n'
    const dropped = service.createFile(
      's1',
      Buffer.from(text).toString('base64'),
      '../拖入.md',
      'text/markdown',
    )

    expect(dropped).toMatchObject({
      name: '拖入.md',
      mimeType: 'text/markdown',
      size: Buffer.byteLength(text),
      kind: 'file',
      source: 'upload',
    })
    expect(service.resolve('s1', [dropped.id])[0]?.text).toBe(text)
  })

  it('detects an image dropped as bytes and rejects mime or size mismatches', () => {
    const { service } = fixture()
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9])
    const image = service.createFile('s1', png.toString('base64'), 'drop.png', 'image/png')

    expect(image).toMatchObject({ name: 'drop.png', mimeType: 'image/png', kind: 'image' })
    expect(service.preview('s1', image.id)).not.toHaveProperty('data')

    expect(() => service.createFile('s1', png.toString('base64'), 'x.png', 'image/jpeg')).toThrow(
      'MIME 类型不一致',
    )
    expect(() =>
      service.createFile('s1', Buffer.from('plain text').toString('base64'), 'fake.png', 'image/png'),
    ).toThrow('不是有效图片')
    expect(() => service.createFile('s1', '', 'empty.txt')).toThrow('附件数据不能为空')
    expect(() => service.createFile('s1', 'not base64!', 'x.txt')).toThrow('base64')

    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1)
    png.copy(oversized)
    expect(() => service.createFile('s1', oversized.toString('base64'), 'big.png')).toThrow('10MB')
    expect(service.list('s1')).toHaveLength(1)
  })

  it('falls back to the extension when a dropped file declares no mime type', () => {
    const { service } = fixture()
    const json = service.createFile('s1', Buffer.from('{"a":1}').toString('base64'), 'data.json')
    const binary = service.createFile(
      's1',
      Buffer.from([0x00, 0x01, 0x02]).toString('base64'),
      'blob.bin',
    )

    expect(json).toMatchObject({ name: 'data.json', mimeType: 'application/json', kind: 'file' })
    expect(binary.mimeType).toBe('application/octet-stream')
  })

  it('rejects ids owned by another session', () => {
    const { service } = fixture()
    const owned = service.createText('s1', 'session one only')

    expect(service.list('s2')).toEqual([])
    expect(() => service.resolve('s2', [owned.id])).toThrow('不属于当前会话')
    expect(() => service.preview('s2', owned.id)).toThrow('不属于当前会话')
    expect(service.resolve('s1', [owned.id])[0]?.text).toBe('session one only')
  })

  it('rejects path traversal and invalid session ids in every public entry point', () => {
    const { service } = fixture()
    const invalidIds = ['../escape', '..\\escape', 'a/b', 'a\\b', '', '.', '..', '/absolute']

    for (const sessionId of invalidIds) {
      expect(() => service.importPaths(sessionId, [])).toThrow('无效的会话 ID')
      expect(() => service.createText(sessionId, 'x')).toThrow('无效的会话 ID')
      expect(() => service.createImage(sessionId, 'eA==')).toThrow('无效的会话 ID')
      expect(() => service.createFile(sessionId, 'eA==')).toThrow('无效的会话 ID')
      expect(() => service.list(sessionId)).toThrow('无效的会话 ID')
      expect(() => service.resolve(sessionId, ['id'])).toThrow('无效的会话 ID')
      expect(() => service.preview(sessionId, 'id')).toThrow('无效的会话 ID')
      expect(() => service.generatedRoot(sessionId)).toThrow('无效的会话 ID')
      expect(() => service.uploadRoot(sessionId)).toThrow('无效的会话 ID')
      expect(() => service.generatedTree(sessionId)).toThrow('无效的会话 ID')
      expect(() => service.readGenerated(sessionId, 'file.txt')).toThrow('无效的会话 ID')
    }
  })

  it('enforces source count, file size, image size and regular-file checks', () => {
    const { service } = fixture()
    const tooMany = Array.from({ length: 9 }, (_, index) => sourceFile(`many-${index}.txt`, 'x'))
    expect(() => service.importPaths('s1', tooMany)).toThrow('最多导入 8 个')
    expect(service.list('s1')).toEqual([])

    const largeFile = sourceFile('large.bin', 'x')
    truncateSync(largeFile, 20 * 1024 * 1024 + 1)
    expect(() => service.importPaths('s1', [largeFile])).toThrow('20MB')

    const largeImage = sourceFile('large.png', 'x')
    truncateSync(largeImage, 10 * 1024 * 1024 + 1)
    expect(() => service.importPaths('s1', [largeImage])).toThrow('10MB')

    const directory = join(tempDir as string, 'sources', 'directory')
    mkdirSync(directory)
    expect(() => service.importPaths('s1', [directory])).toThrow('普通文件')
    expect(() => service.importPaths('s1', [join(directory, 'missing.txt')])).toThrow()
  })

  it('limits each resolve call to eight unique ids', () => {
    const { service } = fixture()
    const items = Array.from({ length: 9 }, (_, index) => service.createText('s1', `text ${index}`))
    const ids = items.map((item) => item.id)

    expect(() => service.resolve('s1', ids)).toThrow('最多解析 8 个')
    expect(service.resolve('s1', [ids[0]!, ids[0]!])).toHaveLength(1)
  })

  it('never overwrites same-named imports', () => {
    const { service, sourcesDir } = fixture()
    mkdirSync(join(sourcesDir, 'a'))
    mkdirSync(join(sourcesDir, 'b'))
    const firstPath = join(sourcesDir, 'a', 'same.txt')
    const secondPath = join(sourcesDir, 'b', 'same.txt')
    writeFileSync(firstPath, 'first')
    writeFileSync(secondPath, 'second')

    const first = service.importPaths('s1', [firstPath])[0]!
    const second = service.importPaths('s1', [secondPath])[0]!
    const firstRuntime = service.resolve('s1', [first.id])[0]!
    const secondRuntime = service.resolve('s1', [second.id])[0]!

    expect(first.name).toBe('same.txt')
    expect(second.name).toBe('same.txt')
    expect(firstRuntime.path).not.toBe(secondRuntime.path)
    expect(firstRuntime.text).toBe('first')
    expect(secondRuntime.text).toBe('second')
    expect(readFileSync(firstPath, 'utf8')).toBe('first')
    expect(readFileSync(secondPath, 'utf8')).toBe('second')
  })

  it('returns only a path for non-text binary files', () => {
    const { service } = fixture()
    const binary = service.importPaths('s1', [sourceFile('payload.bin', Buffer.from([0, 1, 2, 3]))])[0]!
    const runtime = service.resolve('s1', [binary.id])[0]!

    expect(binary).toMatchObject({ kind: 'file', mimeType: 'application/octet-stream' })
    expect(runtime.path).toBeTruthy()
    expect(runtime.text).toBeUndefined()
    expect(runtime.data).toBeUndefined()
    expect(service.preview('s1', binary.id).truncated).toBe(false)
  })

  it('ignores corrupt metadata records while retaining valid attachments', () => {
    const { service, sessionsDir } = fixture()
    const valid = service.createText('s1', 'valid')
    const metadataPath = join(sessionsDir, 's1', 'attachments.json')
    const stored = JSON.parse(readFileSync(metadataPath, 'utf8')) as { items: unknown[] }
    stored.items.push(null, { ...valid, id: '../escape' }, { ...valid, size: 'bad' })
    writeFileSync(metadataPath, JSON.stringify(stored))

    expect(service.list('s1')).toEqual([valid])
    writeFileSync(metadataPath, '{broken')
    expect(service.list('s1')).toEqual([])
  })

  it('isolates generated trees and reads by session and generated root', () => {
    const { service } = fixture()
    const generatedOne = service.generatedRoot('s1')
    const generatedTwo = service.generatedRoot('s2')
    writeFileSync(join(generatedOne, 'answer.txt'), 'from s1')
    writeFileSync(join(generatedTwo, 'other.txt'), 'from s2')
    const upload = service.createText('s1', 'upload only')
    const uploadPath = service.resolve('s1', [upload.id])[0]!.path

    expect(generatedOne).toBe(realpathSync(generatedOne))
    expect(generatedTwo).not.toBe(generatedOne)
    expect(JSON.stringify(service.generatedTree('s1'))).toContain('answer.txt')
    expect(JSON.stringify(service.generatedTree('s1'))).not.toContain('other.txt')
    expect(service.readGenerated('s1', 'answer.txt')).toMatchObject({
      path: 'answer.txt',
      content: 'from s1',
      binary: false,
    })
    expect(service.readGenerated('s2', 'other.txt').content).toBe('from s2')
    expect(() => service.readGenerated('s1', relative(generatedOne, uploadPath))).toThrow()
    expect(() => service.readGenerated('s1', '../../s2/generated/other.txt')).toThrow()
  })
})

it('reuses matching bytes within one session across drop, picker and paste', () => {
  const { service } = fixture()
  const path = sourceFile('logo.png', Buffer.from('89504e470d0a1a0a00000000', 'hex'))
  const data = readFileSync(path).toString('base64')
  const first = service.createFile('s1', data, 'logo.png')
  expect(service.importPaths('s1', [path, path])).toEqual([first])
  expect(service.createImage('s1', data, 'logo.png')).toEqual(first)
  expect(service.list('s1')).toEqual([first])
  expect(service.createFile('s2', data, 'logo.png').id).not.toBe(first.id)
  const changed = Buffer.from('89504e470d0a1a0a00000001', 'hex')
  expect(service.createFile('s1', changed.toString('base64'), 'logo.png').id).not.toBe(first.id)
  expect(service.list('s1')).toHaveLength(2)
})

it('backfills old upload hashes and checks the stored file again after edits', () => {
  const { service, sessionsDir } = fixture()
  const input = Buffer.from('hello').toString('base64')
  const first = service.createFile('s1', input, 'a.txt')
  const metadata = join(sessionsDir, 's1', 'attachments.json')
  writeFileSync(metadata, JSON.stringify({ version: 1, items: [first] }))
  expect(service.createFile('s1', input, 'a.txt')).toEqual(first)
  const index = JSON.parse(readFileSync(metadata, 'utf8'))
  expect(index.fingerprints[first.id].sha256).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  writeFileSync(join(service.uploadRoot('s1'), first.id + '-a.txt'), 'world')
  expect(service.createFile('s1', input, 'a.txt').id).not.toBe(first.id)
})

it('拒绝尾位非零的非规范 base64，并接受规范编码', () => {
  const { service } = fixture()
  expect(service.createFile('s1', Buffer.from('hello').toString('base64'), 'a.txt').name).toBe('a.txt')
  // 'aGVsbG8=' 最后有效字符改为 '9'：解码出的字节相同，但属于非规范编码。
  expect(() => service.createFile('s1', 'aGVsbG9=', 'b.txt')).toThrow('base64')
  // 'QR==' 与规范 'QQ==' 解码同为单字节，但尾位非零应拒绝。
  expect(() => service.createFile('s1', 'QR==', 'c.txt')).toThrow('base64')
  expect(service.createFile('s1', 'QQ==', 'd.txt').size).toBe(1)
  expect(() => service.createFile('s1', 'QQ=', 'e.txt')).toThrow('base64')
  // 无填充（长度 3 的倍数）的全部合法编码都应接受。
  expect(service.createFile('s1', 'QUJD', 'f.txt').size).toBe(3)
})


it('内联图片优化器：成功时用优化后的字节，抛错时回退原图（O7）', () => {
  const temp = mkdtempSync(join(tmpdir(), 'nioma-att-opt-'))
  tempDir = temp
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  let calls = 0
  const optimizer = () => {
    calls += 1
    return { data: Buffer.from('optimized-bytes'), mimeType: 'image/png' }
  }
  const service = new AttachmentService(join(temp, 'sessions'), undefined, undefined, optimizer)
  const image = service.createImage('s1', png.toString('base64'), 'pixel.png', 'image/png')
  const resolved = service.resolve('s1', [image.id])
  expect(calls).toBe(1)
  expect(resolved[0]?.data).toBe(Buffer.from('optimized-bytes').toString('base64'))
  expect(resolved[0]?.mimeType).toBe('image/png')

  const throwing = () => {
    throw new Error('decode failed')
  }
  const fallback = new AttachmentService(join(temp, 'sessions'), undefined, undefined, throwing)
  expect(fallback.resolve('s1', [image.id])[0]?.data).toBe(png.toString('base64'))
})
