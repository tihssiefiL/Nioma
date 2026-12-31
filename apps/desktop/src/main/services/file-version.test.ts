import { setFixtureMode } from '../test-permissions'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat as fsLstat, open as fsOpen, realpath as fsRealpath, stat as fsStat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canCreateSymlink } from '../../testing/symlink'
import {
  FILE_VERSION_MAX_BYTES,
  hashFileVersions,
  type FileVersionIo,
} from './file-version'
import { markGrantRevoked, type WorkspaceGrant } from './workspace'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-version-'))
  dirs.push(dir)
  return dir
}

function grant(root: string, overrides: Partial<WorkspaceGrant> = {}): WorkspaceGrant[] {
  return [
    {
      root,
      mode: 'read',
      source: 'project',
      grantedAt: Date.now(),
      ...overrides,
    },
  ]
}

/** 实际 IO 包装 + 记录读取调用，用于证明未授权目标没有被读取内容。 */
function spyIo(): FileVersionIo & { reads: string[]; lstatCalls: string[]; statCalls: string[] } {
  const reads: string[] = []
  const lstatCalls: string[] = []
  const statCalls: string[] = []
  return {
    reads,
    lstatCalls,
    statCalls,
    async realpath(path) {
      return fsRealpath(path)
    },
    async lstat(path) {
      lstatCalls.push(path)
      const info = await fsLstat(path)
      return {
        isSymbolicLink: () => info.isSymbolicLink(),
        isFile: () => info.isFile(),
        isDirectory: () => info.isDirectory(),
      }
    },
    async stat(path) {
      statCalls.push(path)
      const info = await fsStat(path)
      return { isFile: () => info.isFile(), size: info.size, mtimeMs: info.mtimeMs }
    },
    async readBounded(path, maxBytes) {
      reads.push(path)
      let handle: Awaited<ReturnType<typeof fsOpen>> | null = null
      try {
        handle = await fsOpen(path, 'r')
        const info = await handle.stat()
        if (!info.isFile()) return { ok: false, reason: 'not-file' }
        if (info.size > maxBytes) return { ok: false, reason: 'too-large' }
        const buffer = Buffer.allocUnsafe(Math.min(Math.max(info.size + 1, 1), maxBytes + 1))
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
        if (bytesRead > maxBytes) return { ok: false, reason: 'too-large' }
        return { ok: true as const, buffer: buffer.subarray(0, bytesRead) }
      } catch {
        return { ok: false as const, reason: 'unreadable' as const }
      } finally {
        await handle?.close().catch(() => undefined)
      }
    },
  }
}

describe('授权受限文件版本探针', () => {
  it('正常项目内文件与相对路径：内容/属性变化会改变版本，读取有界', async () => {
    const root = tempDir()
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src/a.ts'), 'const a = 1\n')
    const io = spyIo()
    const first = await hashFileVersions({
      cwd: root,
      paths: ['src/a.ts'],
      grants: grant(root),
      io,
    })
    expect(first.verifiable).toBe(true)
    expect(first.bytesRead).toBe(12)
    expect(first.entries[0]?.state).toBe('file')
    expect(io.reads).toHaveLength(1)
    expect(io.reads[0]).toBe(realpathSync(join(root, 'src/a.ts')))

    // 等价相对路径（带 ./）得到一致版本
    const same = await hashFileVersions({
      cwd: root,
      paths: ['./src/a.ts'],
      grants: grant(root),
      io: spyIo(),
    })
    expect(same.digest).toBe(first.digest)

    writeFileSync(join(root, 'src/a.ts'), 'const a = 2\n')
    const changed = await hashFileVersions({
      cwd: root,
      paths: ['src/a.ts'],
      grants: grant(root),
      io: spyIo(),
    })
    expect(changed.digest).not.toBe(first.digest)
  })

  it('未授权绝对路径与 ../ 越界：不读取内容且标记不可验证', async () => {
    const root = tempDir()
    const outer = tempDir()
    const secret = join(outer, 'secret.txt')
    writeFileSync(secret, 'TOP-SECRET-CONTENT')
    const io = spyIo()
    const result = await hashFileVersions({
      cwd: root,
      paths: [secret, '../outside.txt'],
      grants: grant(root),
      io,
    })
    expect(result.verifiable).toBe(false)
    expect(result.bytesRead).toBe(0)
    expect(result.readPaths).toEqual([])
    expect(result.entries.every((entry) => entry.state === 'outside')).toBe(true)
    expect(io.reads).toEqual([])
    expect(io.statCalls).toEqual([])
    // 仅做了路径 lstat/realpath，没有打开内容
    expect(io.lstatCalls.every((path) => !path.startsWith(outer) || path === secret)).toBe(true)
  })

  it.skipIf(!canCreateSymlink())('指向项目外的文件软链接与目录软链接：不读取外部目标', async () => {
    const root = tempDir()
    const outer = tempDir()
    writeFileSync(join(outer, 'secret.txt'), 'OUTSIDE')
    mkdirSync(join(outer, 'nested'))
    writeFileSync(join(outer, 'nested/data.txt'), 'OUTSIDE-DIR')
    symlinkSync(join(outer, 'secret.txt'), join(root, 'leak.txt'))
    symlinkSync(join(outer, 'nested'), join(root, 'dirlink'))

    const io = spyIo()
    const result = await hashFileVersions({
      cwd: root,
      paths: ['leak.txt', 'dirlink/data.txt'],
      grants: grant(root),
      io,
    })
    expect(result.verifiable).toBe(false)
    expect(result.bytesRead).toBe(0)
    expect(result.entries.map((entry) => entry.state)).toEqual(['outside', 'outside'])
    expect(io.reads).toEqual([])
    expect(io.statCalls).toEqual([])
  })

  it.skipIf(!canCreateSymlink())('悬空软链接：不读取且不可验证', async () => {
    const root = tempDir()
    symlinkSync(join(root, 'missing-target.txt'), join(root, 'dangling.txt'))
    const io = spyIo()
    const result = await hashFileVersions({
      cwd: root,
      paths: ['dangling.txt'],
      grants: grant(root),
      io,
    })
    expect(result.verifiable).toBe(false)
    expect(result.entries[0]?.state).toBe('dangling-symlink')
    expect(result.bytesRead).toBe(0)
    expect(io.reads).toEqual([])
  })

  it('文件删除及重新创建：缺失与重新出现都改变版本证据', async () => {
    const root = tempDir()
    const file = join(root, 'value.txt')
    writeFileSync(file, 'v1')
    const v1 = await hashFileVersions({ cwd: root, paths: ['value.txt'], grants: grant(root), io: spyIo() })
    unlinkSync(file)
    const missing = await hashFileVersions({ cwd: root, paths: ['value.txt'], grants: grant(root), io: spyIo() })
    expect(missing.verifiable).toBe(true)
    expect(missing.entries[0]?.state).toBe('missing')
    expect(missing.digest).not.toBe(v1.digest)
    writeFileSync(file, 'v2')
    const recreated = await hashFileVersions({ cwd: root, paths: ['value.txt'], grants: grant(root), io: spyIo() })
    expect(recreated.digest).not.toBe(missing.digest)
    expect(recreated.digest).not.toBe(v1.digest)
  })

  it('大文件在读取前被大小限制拦截；等长修改不会被当成未变化', async () => {
    const root = tempDir()
    const big = join(root, 'big.txt')
    const io = spyIo()
    writeFileSync(big, 'a'.repeat(256))
    const first = await hashFileVersions({
      cwd: root,
      paths: ['big.txt'],
      grants: grant(root),
      maxBytes: 128,
      io,
    })
    expect(first.verifiable).toBe(false)
    expect(first.entries[0]?.state).toBe('too-large')
    expect(first.bytesRead).toBe(0)
    expect(io.reads).toEqual([])

    // 等长修改：仍不可验证、不读取，调用方不得据此复用
    writeFileSync(big, `${'a'.repeat(255)}b`)
    const second = await hashFileVersions({
      cwd: root,
      paths: ['big.txt'],
      grants: grant(root),
      maxBytes: 128,
      io: spyIo(),
    })
    expect(second.verifiable).toBe(false)
    expect(second.entries[0]?.state).toBe('too-large')
    expect(FILE_VERSION_MAX_BYTES).toBeGreaterThan(128)
  })

  it('超出默认 1MB 限制的文件不会读取内容', async () => {
    const root = tempDir()
    const big = join(root, 'over-limit.bin')
    writeFileSync(big, Buffer.alloc(FILE_VERSION_MAX_BYTES + 1, 1))
    const io = spyIo()
    const result = await hashFileVersions({ cwd: root, paths: ['over-limit.bin'], grants: grant(root), io })
    expect(result.verifiable).toBe(false)
    expect(result.entries[0]?.state).toBe('too-large')
    expect(io.reads).toEqual([])
    // 文件确实存在且可读，拦截来自大小上限而非权限
    expect(readFileSync(big).length).toBe(FILE_VERSION_MAX_BYTES + 1)
  })

  it('授权过期/撤销或路径变化：不读取并禁止复用', async () => {
    const root = tempDir()
    writeFileSync(join(root, 'a.txt'), 'content')
    const io = spyIo()
    const expired = await hashFileVersions({
      cwd: root,
      paths: ['a.txt'],
      grants: grant(root, { expiresAt: Date.now() - 1000 }),
      io,
    })
    expect(expired.verifiable).toBe(false)
    expect(expired.entries[0]?.state).toBe('expired')
    expect(io.reads).toEqual([])

    markGrantRevoked('revoked-round13')
    const revokedIo = spyIo()
    const revoked = await hashFileVersions({
      cwd: root,
      paths: ['a.txt'],
      grants: grant(root, { grantId: 'revoked-round13' }),
      io: revokedIo,
    })
    expect(revoked.verifiable).toBe(false)
    expect(revoked.entries[0]?.state).toBe('expired')
    expect(revokedIo.reads).toEqual([])
  })

  it('文件不可读时禁止错误复用', async () => {
    const root = tempDir()
    const file = join(root, 'noread.txt')
    writeFileSync(file, 'data')
    const io: FileVersionIo = {
      ...spyIo(),
      readBounded: async () => ({ ok: false, reason: 'unreadable' }),
    }
    const result = await hashFileVersions({ cwd: root, paths: ['noread.txt'], grants: grant(root), io })
    expect(result.verifiable).toBe(false)
    expect(result.entries[0]?.state).toBe('unreadable')
    expect(result.bytesRead).toBe(0)
    // 真实权限拒绝路径（非 root 环境）同样不产生可复用快照
    try {
      setFixtureMode(file, 0o000)
      const denied = await hashFileVersions({ cwd: root, paths: ['noread.txt'], grants: grant(root) })
      if (process.getuid?.() !== 0) {
        expect(denied.verifiable).toBe(false)
        expect(denied.bytesRead).toBe(0)
      }
    } finally {
      setFixtureMode(file, 0o600)
    }
  })

  it('大量路径版本检查：只读取声明路径、读取量有界且耗时可控', async () => {
    const root = tempDir()
    const count = 200
    const content = Buffer.alloc(1024, 'x')
    const paths: string[] = []
    for (let i = 0; i < count; i += 1) {
      const name = `files/f-${String(i).padStart(3, '0')}.txt`
      mkdirSync(join(root, 'files'), { recursive: true })
      writeFileSync(join(root, name), content)
      paths.push(name)
    }
    writeFileSync(join(root, 'unlisted.txt'), 'must-not-be-read')
    const io = spyIo()
    const started = performance.now()
    const result = await hashFileVersions({ cwd: root, paths, grants: grant(root), io })
    const elapsed = performance.now() - started
    expect(result.verifiable).toBe(true)
    expect(result.entries).toHaveLength(count)
    expect(io.reads).toHaveLength(count)
    expect(io.reads.some((path) => path.endsWith('unlisted.txt'))).toBe(false)
    expect(result.bytesRead).toBe(count * 1024)
    expect(elapsed).toBeLessThan(5000)
  })
})
