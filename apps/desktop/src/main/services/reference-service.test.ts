import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canCreateSymlink } from '../../testing/symlink'
import { MAX_REFERENCES, REFERENCE_IPC } from '@nioma/protocol'
import { ReferenceService, probeAccess } from './reference-service'

let tempDir: string | null = null

function fixture(): { service: ReferenceService; sessionsDir: string; sourcesDir: string } {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-references-'))
  const sessionsDir = join(tempDir, 'sessions')
  const sourcesDir = join(tempDir, 'sources')
  mkdirSync(sourcesDir, { recursive: true })
  return { service: new ReferenceService(sessionsDir), sessionsDir, sourcesDir }
}

function sourceFile(name: string, data = 'content'): string {
  const path = join(tempDir as string, 'sources', name)
  writeFileSync(path, data)
  return path
}

function sourceDir(name: string): string {
  const path = join(tempDir as string, 'sources', name)
  mkdirSync(path, { recursive: true })
  return path
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('REFERENCE_IPC', () => {
  it('names one channel per operation', () => {
    expect(REFERENCE_IPC).toEqual({
      LIST: 'references:list',
      PICK: 'references:pick',
      ADD_PATHS: 'references:addPaths',
      REMOVE: 'references:remove',
      TREE: 'references:tree',
      PREVIEW: 'references:preview',
      OPEN_IN_FILE_MANAGER: 'references:openInFileManager',
    })
  })
})

describe('ReferenceService.addPaths', () => {
  it('stores realpath-normalized file and directory references', () => {
    const { service } = fixture()
    const file = sourceFile('note.md')
    const dir = sourceDir('design')

    const added = service.addPaths('s1', [file, dir])

    expect(added).toHaveLength(2)
    const fileRef = added.find((item) => item.kind === 'file')
    const dirRef = added.find((item) => item.kind === 'dir')
    expect(fileRef?.path).toBe(realpathSync.native(file))
    expect(fileRef?.name).toBe('note.md')
    expect(dirRef?.path).toBe(realpathSync.native(dir))
    expect(added.every((item) => item.available)).toBe(true)
    expect(added.every((item) => item.permissions !== undefined)).toBe(true)
  })

  // Windows 创建 symlink 需要开发者模式/管理员权限，拿不到权限时跳过。
  it.skipIf(!canCreateSymlink())('normalizes a symlink to its target and dedupes repeats', () => {
    const { service } = fixture()
    const target = sourceDir('real')
    const link = join(tempDir as string, 'link')
    symlinkSync(target, link)

    const first = service.addPaths('s1', [link])
    const second = service.addPaths('s1', [link, target])

    expect(first).toHaveLength(1)
    expect(first[0]?.path).toBe(realpathSync.native(target))
    expect(second).toHaveLength(1)
  })

  it('rejects paths that do not exist', () => {
    const { service } = fixture()
    const missing = join(tempDir as string, 'sources', 'missing.txt')
    expect(() => service.addPaths('s1', [missing])).toThrow('REFERENCE_NOT_FOUND')
  })

  it('rejects non-string drag payloads', () => {
    const { service } = fixture()
    expect(() => service.addPaths('s1', [42])).toThrow('REFERENCE_NO_LOCAL_PATH')
    expect(() => service.addPaths('s1', undefined as unknown as unknown[])).toThrow(
      'REFERENCE_NO_LOCAL_PATH',
    )
  })

  it('rejects filesystem roots and the home directory itself', () => {
    const { service } = fixture()
    expect(() => service.addPaths('s1', ['/'])).toThrow('REFERENCE_ROOT_FORBIDDEN')
    expect(() => service.addPaths('s1', [homedir()])).toThrow('REFERENCE_ROOT_FORBIDDEN')
  })

  it(`caps one session at ${MAX_REFERENCES} references`, () => {
    const { service } = fixture()
    const paths = Array.from({ length: MAX_REFERENCES + 1 }, (_, index) =>
      sourceFile(`f${index}.txt`),
    )
    expect(() => service.addPaths('s1', paths)).toThrow('REFERENCE_LIMIT')
    expect(service.list('s1')).toHaveLength(0)
  })

  it('keeps sessions isolated', () => {
    const { service } = fixture()
    service.addPaths('s1', [sourceFile('a.txt')])
    service.addPaths('s2', [sourceFile('b.txt')])

    expect(service.list('s1').map((item) => item.name)).toEqual(['a.txt'])
    expect(service.list('s2').map((item) => item.name)).toEqual(['b.txt'])
  })
})

describe('ReferenceService.list and remove', () => {
  it('marks a deleted target unavailable without rewriting the record', () => {
    const { service, sessionsDir } = fixture()
    const file = sourceFile('temp.txt')
    const [ref] = service.addPaths('s1', [file])

    rmSync(file)
    const listed = service.list('s1')

    expect(listed[0]?.available).toBe(false)
    expect(listed[0]?.permissions).toBeUndefined()
    const raw = JSON.parse(readFileSync(join(sessionsDir, 's1', 'references.json'), 'utf8'))
    expect(raw.items[0].available).toBeUndefined()
    expect(raw.items[0].permissions).toBeUndefined()
    expect(ref?.id).toBe(listed[0]?.id)
  })

  it('removes only the record, never the file on disk', () => {
    const { service } = fixture()
    const file = sourceFile('keep.txt')
    const [ref] = service.addPaths('s1', [file])

    const left = service.remove('s1', ref!.id)

    expect(left).toHaveLength(0)
    expect(() => readFileSync(file)).not.toThrow()
  })

  it('starts from an empty list when the store is missing or corrupt', () => {
    const { service, sessionsDir } = fixture()
    expect(service.list('s1')).toEqual([])

    mkdirSync(join(sessionsDir, 's2'), { recursive: true })
    writeFileSync(join(sessionsDir, 's2', 'references.json'), '{not json')
    expect(service.list('s2')).toEqual([])
  })
})

describe('ReferenceService.tree and preview', () => {
  it('lists one level with directories first and permission snapshots', () => {
    const { service } = fixture()
    const dir = sourceDir('docs')
    writeFileSync(join(dir, 'b.md'), '# b')
    mkdirSync(join(dir, 'nested'))
    mkdirSync(join(dir, 'nested', 'deep'))

    const [ref] = service.addPaths('s1', [dir])
    const entries = service.tree('s1', ref!.id)

    expect(entries.map((entry) => entry.name)).toEqual(['nested', 'b.md'])
    expect(entries[0]?.type).toBe('dir')
    expect(entries[1]?.path).toBe('b.md')
    expect(entries.every((entry) => entry.permissions.readable)).toBe(true)
    // 懒加载：不返回更深一层。
    expect(entries[0]?.path).toBe('nested')
  })

  it('rejects traversal outside the reference root', () => {
    const { service } = fixture()
    const dir = sourceDir('safe')
    const [ref] = service.addPaths('s1', [dir])
    expect(() => service.tree('s1', ref!.id, '../')).toThrow('PATH_OUTSIDE_GRANT')
    expect(() => service.preview('s1', ref!.id, '../../etc/passwd')).toThrow('PATH_OUTSIDE_GRANT')
  })

  it('reads a referenced file and refuses to preview a directory', () => {
    const { service } = fixture()
    const dir = sourceDir('docs')
    writeFileSync(join(dir, 'a.md'), '# title')
    const [ref] = service.addPaths('s1', [dir])

    const preview = service.preview('s1', ref!.id, 'a.md')
    expect(preview.content).toBe('# title')
    expect(preview.binary).toBe(false)
    expect(() => service.preview('s1', ref!.id, 'nested')).toThrow()
  })

  it('previews a single-file reference by its base name', () => {
    const { service } = fixture()
    const file = sourceFile('single.txt', 'hello')
    const [ref] = service.addPaths('s1', [file])

    expect(service.preview('s1', ref!.id).content).toBe('hello')
  })
})

describe('ReferenceService grants and prompt paths', () => {
  it('authorizes the directory itself, or a file reference’s parent directory', () => {
    const { service } = fixture()
    const file = sourceFile('model.bin', 'x')
    const dir = sourceDir('assets')
    service.addPaths('s1', [file, dir])

    const roots = service.grantRoots('s1')
    expect(roots).toHaveLength(2)
    expect(roots).toContainEqual({ root: realpathSync.native(dir), kind: 'dir' })
    expect(roots).toContainEqual({
      root: realpathSync.native(join(tempDir as string, 'sources')),
      kind: 'file',
    })
  })

  it('skips unavailable references when building grants and prompt paths', () => {
    const { service } = fixture()
    const file = sourceFile('gone.txt')
    service.addPaths('s1', [file])
    rmSync(file)

    expect(service.grantRoots('s1')).toEqual([])
    expect(service.readablePaths('s1')).toEqual([])
  })
})

describe('probeAccess', () => {
  const posixOnly = process.platform === 'win32' ? it.skip : it

  posixOnly('reports an unreadable file as not readable', () => {
    fixture()
    const file = sourceFile('locked.txt')
    chmodSync(file, 0o000)

    expect(probeAccess(file).readable).toBe(false)
  })

  posixOnly('reports the executable bit for files and directories', () => {
    const { service } = fixture()
    const script = sourceFile('run.sh', '#!/bin/sh\n')
    chmodSync(script, 0o755)
    const dir = sourceDir('bin')
    chmodSync(dir, 0o755)

    expect(probeAccess(script).executable).toBe(true)
    expect(probeAccess(dir).executable).toBe(true)

    const [scriptRef, dirRef] = service.addPaths('s1', [script, dir])
    expect(scriptRef?.permissions?.executable).toBe(true)
    expect(dirRef?.permissions?.executable).toBe(true)
  })

  it('marks the executable bit as inapplicable on Windows', () => {
    const { service } = fixture()
    const file = sourceFile('win.txt')
    service.addPaths('s1', [file])

    expect(probeAccess(file, 'win32').executable).toBeNull()
  })
})
