import { describe, expect, it } from 'vitest'
import { fileManagerLabel, fileManagerName } from './file-manager'

describe('fileManagerLabel', () => {
  it('uses Finder wording on macOS', () => {
    expect(fileManagerLabel('file', 'darwin')).toBe('在访达中显示')
    expect(fileManagerLabel('dir', 'darwin')).toBe('在访达中打开')
  })

  it('uses Explorer wording on Windows', () => {
    expect(fileManagerLabel('file', 'win32')).toBe('在资源管理器中显示')
    expect(fileManagerLabel('dir', 'win32')).toBe('在资源管理器中打开')
  })

  it('falls back to the neutral wording elsewhere', () => {
    expect(fileManagerLabel('file', 'linux')).toBe('在文件管理器中显示')
    expect(fileManagerLabel('dir', '')).toBe('在文件管理器中打开')
  })
})

describe('fileManagerName', () => {
  it('names the platform file manager without a verb', () => {
    expect(fileManagerName('darwin')).toBe('访达')
    expect(fileManagerName('win32')).toBe('资源管理器')
    expect(fileManagerName('linux')).toBe('文件管理器')
    expect(fileManagerName('')).toBe('文件管理器')
  })
})
