import { describe, expect, it } from 'vitest'
import { redactHomePath } from './redact-path'

describe('redactHomePath', () => {
  it('把本机用户主目录缩写成 ~', () => {
    expect(redactHomePath('/Users/yangyang/LZ/研发云')).toBe('~/LZ/研发云')
    expect(redactHomePath('/Users/yangyang')).toBe('~')
    expect(redactHomePath('/home/alice/proj')).toBe('~/proj')
    expect(redactHomePath('C:\\Users\\bob\\proj')).toBe('~\\proj')
  })

  it('其他路径原样返回', () => {
    expect(redactHomePath('/proj/demo')).toBe('/proj/demo')
    expect(redactHomePath('/mnt/data/Users/demo')).toBe('/mnt/data/Users/demo')
  })
})
