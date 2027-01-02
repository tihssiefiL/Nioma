import { describe, expect, it } from 'vitest'
import {
  bytesToBase64,
  clipboardFileHint,
  encodeBytesAsBase64Chunked,
  splitTransferFiles,
  wechatDropHint,
} from './attachments'

describe('splitTransferFiles', () => {
  it('keeps empty files and ignores text items when matching directory entries', () => {
    const empty = { name: 'empty', size: 0 }
    const folder = { name: 'project', size: 0 }
    const image = { name: 'image.png', size: 80 }
    const transfer = {
      files: [empty, folder, image],
      items: [
        { kind: 'string' },
        { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }) },
        { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) },
        { kind: 'file', webkitGetAsEntry: () => null },
      ],
    } as unknown as DataTransfer
    expect(splitTransferFiles(transfer)).toEqual({ files: [empty, image], directories: [folder] })
  })

  it('preserves clipboard files without entry metadata', () => {
    const files = [{ name: 'screenshot.png' }]
    expect(splitTransferFiles({ files } as unknown as DataTransfer)).toEqual({ files, directories: [] })
  })

  it('falls back to file items when the clipboard files list is empty', () => {
    const image = { name: 'screenshot.png', type: 'image/png' }
    const transfer = {
      files: [],
      items: [
        { kind: 'string', getAsFile: () => null },
        { kind: 'file', getAsFile: () => image, webkitGetAsEntry: () => null },
        { kind: 'file', getAsFile: () => null },
      ],
    } as unknown as DataTransfer
    expect(splitTransferFiles(transfer)).toEqual({ files: [image], directories: [] })
  })
})

describe('clipboardFileHint', () => {
  it('recognizes copied file URLs without mistaking web links or text', () => {
    const fileTransfer = {
      types: ['text/uri-list'],
      getData: () => 'file:///tmp/report.pdf\r\nfile:///tmp/notes.txt',
    } as unknown as DataTransfer
    const linkTransfer = {
      types: ['text/uri-list', 'text/plain'],
      getData: () => 'https://example.com',
    } as unknown as DataTransfer
    const textTransfer = {
      types: ['text/plain'],
      getData: () => 'file:///tmp/a.txt',
    } as unknown as DataTransfer
    expect(clipboardFileHint(fileTransfer)).toBe(true)
    expect(clipboardFileHint({ types: ['Files'], getData: () => '' } as unknown as DataTransfer)).toBe(true)
    expect(clipboardFileHint(linkTransfer)).toBe(false)
    expect(clipboardFileHint(textTransfer)).toBe(false)
  })
})

it('gives destination-specific guidance without exposing WeChat paths', () => {
  const path = '/Library/Containers/com.tencent.xinWeChat/Data/private-id/temp/a.png'
  expect(wechatDropHint(path)).toContain('粘贴')
  expect(wechatDropHint('EPERM: copyfile ' + path, true)).toContain('拖入项目')
  expect(wechatDropHint(path)).not.toContain('private-id')
  expect(wechatDropHint('/tmp/a.png')).toBeUndefined()
})


describe('base64 分块编码（O7 草稿附件读取）', () => {
  it('不同长度（含跨分块边界）与标准 base64 编码逐字符一致', () => {
    const sizes = [0, 1, 2, 3, 24_575, 24_576, 24_577, 100_000]
    for (const size of sizes) {
      const bytes = new Uint8Array(size)
      for (let i = 0; i < size; i += 1) bytes[i] = (i * 37 + 11) % 256
      const expected = Buffer.from(bytes).toString('base64')
      expect(bytesToBase64(bytes)).toBe(expected)
      expect(encodeBytesAsBase64Chunked(bytes)).toBe(expected)
    }
  })
})
