/**
 * 第二十五轮：加密分块二进制流式写入器/分块读取的基础正确性与失败清理。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedFileStorage } from './protected-file-storage'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'nioma-r25-stream-blob-'))
  dirs.push(root)
  const provider = new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring: new MockSystemKeyring('nioma-r25-stream', randomBytes(32)),
    namespace: 'experiment',
  })
  createInitialStorageState({
    rootDir: root,
    installationId: provider.instanceId,
    now: () => 1_700_000_000_000,
  })
  const storage = createEncryptedFileStorage({
    rootDir: root,
    dir: join(root, 'library'),
    provider,
    purpose: 'library',
  })
  return { root, provider, storage }
}

describe('round25 streaming encrypted blob sink', () => {
  it('writes/reads multi-chunk blobs incrementally and supports range/abort without corrupting existing data', () => {
    const { storage } = setup()
    const rel = 'assets/stream.bin'
    const payload = randomBytes(5 * 1024 * 1024 + 137)
    const sink = storage.createBlobSink(rel)
    for (let off = 0; off < payload.length; off += 700_000) {
      sink.write(payload.subarray(off, Math.min(payload.length, off + 700_000)))
    }
    sink.finish()
    expect(storage.blobSize(rel)).toBe(payload.length)
    const chunks = [...storage.iterateBlobChunks(rel)]
    expect(chunks.length).toBeGreaterThan(1)
    expect(Buffer.concat(chunks).equals(payload)).toBe(true)
    expect(storage.readBlob(rel).equals(payload)).toBe(true)
    expect(storage.readBlobRange(rel, 100, 50).equals(payload.subarray(100, 150))).toBe(true)

    // 覆盖写入中途 abort：原有内容保持不变，临时文件被清理。
    const sink2 = storage.createBlobSink(rel)
    sink2.write(randomBytes(300_000))
    sink2.write(randomBytes(300_000))
    sink2.abort()
    expect(storage.readBlob(rel).equals(payload)).toBe(true)
    expect(
      storage.list().some((entry) => entry.includes('.tmp')),
    ).toBe(false)

    // 覆盖写入中途抛错不破坏旧文件；finish 后原子替换。
    const replacement = randomBytes(1024 * 1024)
    const sink3 = storage.createBlobSink(rel)
    sink3.write(replacement.subarray(0, 500_000))
    sink3.write(replacement.subarray(500_000))
    sink3.finish()
    expect(storage.readBlob(rel).equals(replacement)).toBe(true)
    const entries = readdirSync(join(storage.rootDir, 'library', 'assets'))
    expect(entries.some((name) => name.endsWith('.tmp'))).toBe(false)
    expect(existsSync(join(storage.rootDir, 'library', 'assets', 'stream.bin'))).toBe(true)
  })
})
