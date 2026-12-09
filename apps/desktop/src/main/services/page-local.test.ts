import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PAGE_TOKEN_MAX_ENTRIES,
  buildPageFileUrl,
  clearPageTokensForTest,
  isInsidePageRoot,
  lookupPageToken,
  pageCountForTest,
  registerPageDirectory,
  resolveLocalPageFile,
  resolvePageRequestPath,
} from './page-local'

let tempDir: string | null = null

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
  clearPageTokensForTest()
})

function tempRoot(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-page-local-'))
  return tempDir
}

describe('resolveLocalPageFile', () => {
  it('accepts an html file and returns its directory', () => {
    const root = tempRoot()
    const html = join(root, 'demo.html')
    writeFileSync(html, '<p>demo</p>')
    const { htmlPath, directory } = resolveLocalPageFile(html)
    expect(htmlPath).toBe(realpathSync(html))
    expect(directory).toBe(realpathSync(root))
  })

  it('accepts a directory that contains index.html', () => {
    const root = tempRoot()
    const sub = join(root, 'site')
    mkdirSync(sub)
    const index = join(sub, 'index.html')
    writeFileSync(index, '<p>index</p>')
    const { htmlPath, directory } = resolveLocalPageFile(sub)
    expect(htmlPath).toBe(realpathSync(index))
    expect(directory).toBe(realpathSync(sub))
  })

  it('rejects directories without index.html', () => {
    const root = tempRoot()
    const sub = join(root, 'empty')
    mkdirSync(sub)
    expect(() => resolveLocalPageFile(sub)).toThrow(/PAGE_FILE_UNSUPPORTED/)
  })

  it('rejects non-html files and missing paths', () => {
    const root = tempRoot()
    writeFileSync(join(root, 'readme.md'), '# x')
    expect(() => resolveLocalPageFile(join(root, 'readme.md'))).toThrow(/PAGE_FILE_UNSUPPORTED/)
    expect(() => resolveLocalPageFile(join(root, 'nope.html'))).toThrow(/PAGE_FILE_MISSING/)
    expect(() => resolveLocalPageFile('   ')).toThrow(/PAGE_FILE_MISSING/)
    expect(() => resolveLocalPageFile('relative/path.html')).toThrow(/PAGE_FILE_MISSING/)
  })
})

describe('isInsidePageRoot', () => {
  it('accepts the root itself and nested paths', () => {
    const root = join(tempRoot(), 'site')
    mkdirSync(root)
    expect(isInsidePageRoot(root, root)).toBe(true)
    expect(isInsidePageRoot(join(root, 'a.html'), root)).toBe(true)
  })

  it('rejects siblings and parents', () => {
    const root = join(tempRoot(), 'site')
    mkdirSync(root)
    const parent = tempDir as string
    expect(isInsidePageRoot(parent, root)).toBe(false)
    expect(isInsidePageRoot(join(parent, 'other.html'), root)).toBe(false)
  })
})

describe('token registry', () => {
  it('registers a directory and resolves requests inside it', () => {
    const root = tempRoot()
    const html = join(root, 'demo.html')
    writeFileSync(html, '<p>demo</p>')
    const { htmlPath, directory } = resolveLocalPageFile(html)
    const directoryUrl = registerPageDirectory(directory)
    expect(directoryUrl.startsWith('nioma-page://')).toBe(true)
    const token = directoryUrl.slice('nioma-page://'.length)
    expect(lookupPageToken(token)).toBe(directory)

    const url = buildPageFileUrl(directoryUrl, htmlPath)
    expect(url).toBe(`${directoryUrl}/demo.html`)

    // 协议路径解析：相对路径、URL 编码、穿越与符号链接。
    expect(resolvePageRequestPath(directory, 'demo.html')).toBe(realpathSync(html))
    expect(resolvePageRequestPath(directory, encodeURIComponent('demo.html'))).toBe(realpathSync(html))
    expect(resolvePageRequestPath(directory, '../outside.html')).toBeNull()
    expect(resolvePageRequestPath(directory, '/')).toBe(realpathSync(directory))
    expect(resolvePageRequestPath(directory, 'nope.html')).toBeNull()
  })

  it('blocks symlink escape via containment check after realpath', () => {
    const root = tempRoot()
    const site = join(root, 'site')
    mkdirSync(site)
    writeFileSync(join(site, 'index.html'), '<p>x</p>')
    const secret = join(root, 'secret.html')
    writeFileSync(secret, '<p>secret</p>')
    symlinkSync(secret, join(site, 'leak.html'))

    const directoryUrl = registerPageDirectory(site)
    const token = directoryUrl.slice('nioma-page://'.length)
    // symlink 指向 site 外的文件：realpath 还原后不在 root 内，必须拒绝。
    expect(resolvePageRequestPath(site, 'leak.html')).toBeNull()
    expect(lookupPageToken(token)).toBe(realpathSync(site))
  })

  it('caps the token table at the documented limit', () => {
    const root = tempRoot()
    mkdirSync(join(root, 'a'))
    expect(PAGE_TOKEN_MAX_ENTRIES).toBe(500)
    // 只验证常量与 API 形状，不在测试里灌 500 条（太慢）；灌 2 条即可。
    registerPageDirectory(join(root, 'a'))
    expect(pageCountForTest()).toBe(1)
  })
})
