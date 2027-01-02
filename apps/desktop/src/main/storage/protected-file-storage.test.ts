import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BLOB_CHUNK_SIZE,
  ProtectedStorageError,
  createBlockedFileStorage,
  createEncryptedFileStorage,
  createPlaintextFileStorage,
} from './protected-file-storage'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-pfs-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const rootDir = tempDir()
  const keyring = new MockSystemKeyring('pfs-acct', randomBytes(32))
  const provider = new FileKeyProvider({ dataDir: join(rootDir, 'keys'), keyring, namespace: 'pfs' })
  const now = () => 1_700_000_000_000
  createInitialStorageState({ rootDir, installationId: provider.instanceId, now })
  const storage = createEncryptedFileStorage({
    rootDir,
    dir: join(rootDir, 'files'),
    provider,
    purpose: 'pfs-test',
    now,
  })
  return { rootDir, keyring, provider, storage }
}

function scan(dir: string, marker: string): string[] {
  const hits: string[] = []
  if (!existsSync(dir)) return hits
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const full = join(d, name)
      const st = statSync(full)
      if (st.isDirectory()) walk(full)
      else if (readFileSync(full).includes(Buffer.from(marker, 'utf8'))) hits.push(full)
    }
  }
  walk(dir)
  return hits
}

describe('ProtectedFileStorage', () => {
  it('keeps plaintext compatibility and blocked fail-closed', () => {
    const dir = tempDir()
    const plain = createPlaintextFileStorage(dir)
    plain.writeJson('a.json', { marker: 'PLAIN_DOC_1' })
    expect(plain.readJson<{ marker: string }>('a.json').marker).toBe('PLAIN_DOC_1')
    plain.writeBlob('bin.dat', Buffer.from('PLAIN_BLOB_1'))
    expect(plain.readBlob('bin.dat').toString()).toBe('PLAIN_BLOB_1')
    plain.delete('a.json')
    expect(plain.exists('a.json')).toBe(false)

    const blocked = createBlockedFileStorage(dir, 'blocked-for-test')
    expect(() => blocked.readJson('a.json')).toThrow(ProtectedStorageError)
    expect(() => blocked.writeText('a.json', 'x')).toThrow(ProtectedStorageError)
    expect(() => blocked.readBlob('bin.dat')).toThrow(ProtectedStorageError)
  })

  it('round-trips encrypted documents/blobs, chunks, range, stream and leaves no plaintext', () => {
    const { rootDir, storage } = setup()
    storage.writeJson('docs/note.json', { marker: 'PFS_DOC_MARKER' })
    storage.writeText('docs/text.txt', 'PFS_TEXT_MARKER')
    storage.write('docs/raw.bin', Buffer.from('PFS_RAW_MARKER'))

    const big = Buffer.alloc(BLOB_CHUNK_SIZE * 2 + 1234, 0)
    big.write('PFS_BIG_HEAD', 0)
    big.write('PFS_BIG_MID', BLOB_CHUNK_SIZE - 4)
    big.write('PFS_BIG_TAIL', big.length - 12)
    storage.writeBlob('blobs/big.bin', big)

    expect(storage.readJson<{ marker: string }>('docs/note.json').marker).toBe('PFS_DOC_MARKER')
    expect(storage.readText('docs/text.txt')).toBe('PFS_TEXT_MARKER')
    expect(storage.read('docs/raw.bin').toString()).toBe('PFS_RAW_MARKER')
    expect(storage.stat('docs/raw.bin')).toEqual({ size: 14 })
    expect(storage.blobSize('blobs/big.bin')).toBe(big.length)
    expect(storage.readBlob('blobs/big.bin').equals(big)).toBe(true)
    expect(storage.readBlobRange('blobs/big.bin', BLOB_CHUNK_SIZE - 4, 11).toString()).toBe('PFS_BIG_MID')
    expect(storage.verify('docs/note.json')).toBe(true)
    expect(storage.verifyBlob('blobs/big.bin')).toBe(true)
    expect(storage.list()).toEqual([
      'blobs/big.bin',
      'docs/note.json',
      'docs/raw.bin',
      'docs/text.txt',
    ])

    // 文件只含密文，不出现业务明文标记
    expect(scan(rootDir, 'PFS_DOC_MARKER')).toEqual([])
    expect(scan(rootDir, 'PFS_TEXT_MARKER')).toEqual([])
    expect(scan(rootDir, 'PFS_BIG_HEAD')).toEqual([])
    expect(scan(rootDir, 'PFS_BIG_TAIL')).toEqual([])

    storage.writeJson('docs/note.json', { marker: 'PFS_DOC_MARKER_2' })
    expect(storage.readJson<{ marker: string }>('docs/note.json').marker).toBe('PFS_DOC_MARKER_2')

    storage.deleteBlob('blobs/big.bin')
    storage.delete('docs/raw.bin')
    expect(storage.exists('docs/raw.bin')).toBe(false)
  })

  it('supports streaming reads and append-chunk blobs (Remote temp path)', async () => {
    const { storage } = setup()
    const data = Buffer.concat([
      Buffer.from('STREAM_HEAD_'),
      Buffer.alloc(200_000, 7),
      Buffer.from('_STREAM_TAIL'),
    ])
    storage.writeBlob('stream.bin', data)
    const chunks: Buffer[] = []
    for await (const chunk of storage.readBlobStream('stream.bin')) chunks.push(Buffer.from(chunk))
    expect(Buffer.concat(chunks).equals(data)).toBe(true)

    storage.createAppendBlob('part.bin')
    storage.appendBlobChunk('part.bin', 0, Buffer.from('CHUNK_A_MARK'))
    storage.appendBlobChunk('part.bin', 1, Buffer.from('CHUNK_B_MARK'))
    expect(storage.readBlob('part.bin').toString()).toBe('CHUNK_A_MARKCHUNK_B_MARK')
    expect(storage.readBlobRange('part.bin', 12, 7).toString()).toBe('CHUNK_B')
    expect(storage.blobSize('part.bin')).toBe(24)
    const scanDir = join(setupRoot(storage), 'files')
    expect(scan(scanDir, 'CHUNK_A_MARK')).toEqual([])
    expect(scan(scanDir, 'CHUNK_B_MARK')).toEqual([])
  })

  it('fails closed on tamper, corrupted existing file and keyring lock', () => {
    const { rootDir, keyring, storage } = setup()
    storage.writeJson('a.json', { marker: 'TAMPER_DOC' })
    const path = join(rootDir, 'files', 'a.json')
    const envelope = JSON.parse(readFileSync(path, 'utf8')) as { ct: string }
    const ct = Buffer.from(envelope.ct, 'base64')
    ct[0] = ct[0]! ^ 0xff
    envelope.ct = ct.toString('base64')
    writeFileSync(path, JSON.stringify(envelope))
    const before = readFileSync(path)
    expect(storage.verify('a.json')).toBe(false)
    expect(() => storage.readJson('a.json')).toThrow(ProtectedStorageError)
    expect(() => storage.writeJson('a.json', { marker: 'SHOULD_NOT_OVERWRITE' })).toThrow(ProtectedStorageError)
    expect(readFileSync(path).equals(before)).toBe(true)

    storage.writeBlob('b.bin', Buffer.from('BEFORE_LOCK'))
    keyring.setMode('locked')
    expect(() => storage.readBlob('b.bin')).toThrow(ProtectedStorageError)
    expect(() => storage.writeText('c.txt', 'LOCKED_WRITE')).toThrow(ProtectedStorageError)
    expect(existsSync(join(rootDir, 'files', 'c.txt'))).toBe(false)
    keyring.setMode('available')
    expect(storage.readBlob('b.bin').toString()).toBe('BEFORE_LOCK')
  })
})

// helper used above only to locate storage root without exposing internals
function setupRoot(_storage: unknown): string {
  // 测试中通过最后一个临时目录确定 root：由 guard 关闭时清理不足以保证顺序，
  // 因此从 storage 对象自身读取只读 rootDir 字段。
  const root = (_storage as { rootDir?: string }).rootDir
  if (!root) throw new Error('storage root missing')
  return root
}


it('可选文本追加批量缓冲：默认立即落盘，开启后 flush/读取前合并整份写入（O6 保守优化）', () => {
  const prev = process.env.NIOMA_PROTECTED_TEXT_BATCH_MS
  try {
    delete process.env.NIOMA_PROTECTED_TEXT_BATCH_MS
    const immediate = setup()
    immediate.storage.appendText('logs/a.jsonl', 'one\n')
    // 默认（未开启批量）：appendText 立即生成密文文件。
    expect(readdirSync(join(immediate.rootDir, 'files', 'logs'))).toContain('a.jsonl')

    process.env.NIOMA_PROTECTED_TEXT_BATCH_MS = '5000'
    const rootDir = tempDir()
    const keyring = new MockSystemKeyring('pfs-batch', randomBytes(32))
    const provider = new FileKeyProvider({ dataDir: join(rootDir, 'keys'), keyring, namespace: 'pfs-batch' })
    createInitialStorageState({ rootDir, installationId: provider.instanceId, now: () => 1_700_000_000_000 })
    const storage = createEncryptedFileStorage({
      rootDir,
      dir: join(rootDir, 'files'),
      provider,
      purpose: 'pfs-batch-test',
    })
    storage.appendText('logs/b.jsonl', 'line-1\n')
    storage.appendText('logs/b.jsonl', 'line-2\n')
    // 批量缓冲期间尚未落盘。
    expect(existsSync(join(rootDir, 'files', 'logs', 'b.jsonl'))).toBe(false)
    storage.flushTextAppends?.()
    expect(existsSync(join(rootDir, 'files', 'logs', 'b.jsonl'))).toBe(true)
    expect(storage.readTextOrNull('logs/b.jsonl')).toBe('line-1\nline-2\n')

    // 读取前自动刷出同一文件的缓冲，保证 read-your-writes。
    storage.appendText('logs/b.jsonl', 'line-3\n')
    expect(storage.readTextOrNull('logs/b.jsonl')).toBe('line-1\nline-2\nline-3\n')
  } finally {
    if (prev === undefined) delete process.env.NIOMA_PROTECTED_TEXT_BATCH_MS
    else process.env.NIOMA_PROTECTED_TEXT_BATCH_MS = prev
  }
})
