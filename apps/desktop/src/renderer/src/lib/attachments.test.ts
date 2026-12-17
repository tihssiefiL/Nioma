import { describe, expect, it } from 'vitest'
import { splitTransferFiles, wechatDropHint } from './attachments'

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
})

it('gives destination-specific guidance without exposing WeChat paths', () => {
  const path = '/Library/Containers/com.tencent.xinWeChat/Data/private-id/temp/a.png'
  expect(wechatDropHint(path)).toContain('粘贴')
  expect(wechatDropHint('EPERM: copyfile ' + path, true)).toContain('拖入项目')
  expect(wechatDropHint(path)).not.toContain('private-id')
  expect(wechatDropHint('/tmp/a.png')).toBeUndefined()
})
