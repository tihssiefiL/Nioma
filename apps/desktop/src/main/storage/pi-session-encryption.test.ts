/**
 * 第二十轮：Pi 加密会话记录存储专项单元测试 + 故障注入。
 *
 * 覆盖：
 * - 创建/追加/提交/恢复/幂等提交/校验链/checkpoint；
 * - 崩溃恢复：未提交尾部不完整帧修复、已提交记录被截断拒绝；
 * - 故障注入：密钥不可用/不匹配、磁盘写失败、提交锚点写入失败、锁冲突；
 * - 多会话并发、大工具结果、零业务明文残留；
 * - 加密模式门禁解析（默认明文 / 隔离加密 / 状态损坏阻塞）。
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  EncryptedPiTranscriptStore,
  PiTranscriptError,
  piTranscriptPaths,
  resolvePiSessionEncryption,
  type PiTranscriptEntry,
  type PiTranscriptHeader,
} from './pi-session-encryption'
import { FileKeyProvider, KeyError, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function makeProvider(rootDir: string, rootKey: Buffer = Buffer.alloc(32, 7)): FileKeyProvider {
  return new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring: new MockSystemKeyring('nioma-encryption-experiment', rootKey),
    namespace: 'experiment',
  })
}

function makeStore(rootDir: string, extra: Partial<ConstructorParameters<typeof EncryptedPiTranscriptStore>[0]> = {}): EncryptedPiTranscriptStore {
  return new EncryptedPiTranscriptStore({
    rootDir,
    provider: makeProvider(rootDir),
    checkpointEvery: 3,
    ...extra,
  })
}

function headerFor(id: string, cwd = '/work/project'): PiTranscriptHeader {
  return {
    type: 'session',
    version: 3,
    id,
    timestamp: new Date(1700000000000).toISOString(),
    cwd,
  }
}

let entryCounter = 0
function userEntry(text: string, parentId: string | null): PiTranscriptEntry {
  entryCounter += 1
  return {
    type: 'message',
    id: `e${entryCounter}`,
    parentId,
    timestamp: new Date(1700000000000 + entryCounter).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }] },
  }
}

function expectPiError(fn: () => unknown, code: string): PiTranscriptError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(PiTranscriptError)
    const piError = error as PiTranscriptError
    expect(piError.code).toBe(code)
    return piError
  }
  throw new Error(`预期抛出 ${code}，但没有抛出`)
}


/** 解析加密追加日志文件的帧起始偏移（用于故障注入精准截断）。 */
function frameStarts(filePath: string): number[] {
  const data = readFileSync(filePath)
  let offset = data.indexOf(0x0a) + 1
  const starts: number[] = []
  while (offset + 4 <= data.length) {
    const length = data.readUInt32BE(offset)
    if (length <= 0 || offset + 4 + length > data.length) break
    starts.push(offset)
    offset += 4 + length
  }
  return starts
}

function writeTranscript(
  store: EncryptedPiTranscriptStore,
  sessionId: string,
  texts: string[],
  options: { commit?: boolean; leafId?: string | null } = {},
): { entryCount: number; recordCount: number; headerId: string; entries: PiTranscriptEntry[] } {
  const writer = store.createWriter(sessionId)
  const header = headerFor('pi-session-1')
  writer.appendHeader(header)
  const entries: PiTranscriptEntry[] = []
  let parent: string | null = null
  for (const text of texts) {
    const entry = userEntry(text, parent)
    entries.push(entry)
    parent = entry.id
  }
  writer.appendEntries(entries)
  if (options.commit !== false) writer.commit(options.leafId ?? null)
  const info = {
    entryCount: writer.entryCount,
    recordCount: writer.recordCount,
    headerId: header.id,
    entries,
  }
  writer.close()
  return info
}

describe('Pi 加密会话记录存储', () => {
  it('P1 创建/追加/提交后可完整恢复 header、entries、父子链与链摘要', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    const written = writeTranscript(store, 'sess-1', ['第一条消息 MARKER_ALPHA', '第二条消息 MARKER_BETA'])
    expect(written.entryCount).toBe(2)
    const loaded = store.readTranscript('sess-1')
    expect(loaded).not.toBeNull()
    expect(loaded!.header.id).toBe('pi-session-1')
    expect(loaded!.header.cwd).toBe('/work/project')
    expect(loaded!.entries.map((entry) => entry.id)).toEqual(written.entries.map((entry) => entry.id))
    expect(loaded!.entries[0]!.parentId).toBeNull()
    expect(loaded!.entries[1]!.parentId).toBe(written.entries[0]!.id)
    expect(loaded!.recordCount).toBe(written.recordCount)
    expect(loaded!.marker.state).toBe('active')
    expect(loaded!.marker.committedEntries).toBe(2)
    expect(loaded!.marker.committedChain).toBe(loaded!.chain)
    expect(loaded!.checkpoints.length).toBeGreaterThan(0)
    // marker 元数据不包含业务内容
    const markerText = readFileSync(piTranscriptPaths.marker(root, 'sess-1'), 'utf8')
    expect(markerText).not.toContain('MARKER_ALPHA')
    expect(markerText).not.toContain('MARKER_BETA')
  })

  it('P2 增量追加只追加新记录（不重写历史前缀），重复提交幂等', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    const first = writeTranscript(store, 'sess-1', ['M1', 'M2'])
    const filePath = piTranscriptPaths.file(root, 'sess-1')
    const before = readFileSync(filePath)

    const writer = store.openExistingWriter('sess-1')
    expect(writer.markerState).toBe('active')
    writer.appendEntry(userEntry('M3', writer.headerSessionId ? first.entries[1]!.id : null))
    writer.commit()
    const countAfterCommit = writer.recordCount
    writer.commit()
    writer.commit()
    expect(writer.recordCount).toBe(countAfterCommit)
    writer.close()

    const after = readFileSync(filePath)
    expect(after.length).toBeGreaterThan(before.length)
    expect(after.subarray(0, before.length).equals(before)).toBe(true)
    const loaded = store.readTranscript('sess-1')
    expect(loaded!.entries.map((entry) => (entry.message as { content: Array<{ text: string }> }).content[0]!.text)).toEqual([
      'M1',
      'M2',
      'M3',
    ])
    expect(loaded!.marker.committedEntries).toBe(3)
  })

  it('P3 每 N 条自动写 checkpoint，恢复时校验链摘要', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root, { checkpointEvery: 2 })
    writeTranscript(store, 'sess-1', ['a', 'b', 'c', 'd'])
    const loaded = store.readTranscript('sess-1')
    expect(loaded).not.toBeNull()
    const cps = loaded!.checkpoints
    expect(cps.map((cp) => cp.entries)).toEqual([2, 4])
    expect(cps.every((cp) => /^[0-9a-f]{64}$/.test(cp.chain))).toBe(true)
  })

  it('P4 已提交记录被截断/损坏时显式失败，不返回部分历史', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    writeTranscript(store, 'sess-1', ['X1', 'X2', 'X3'])
    const filePath = piTranscriptPaths.file(root, 'sess-1')
    // frames: [header, entry1, entry2, entry3, checkpoint]；截断到第三条 entry 帧中间
    const starts = frameStarts(filePath)
    expect(starts.length).toBe(5)
    truncateSync(filePath, starts[3]! + 10)
    const error = expectPiError(() => store.readTranscript('sess-1'), 'PI_TRANSCRIPT_TRUNCATED')
    expect(error.code).toBe('PI_TRANSCRIPT_TRUNCATED')
    // 写打开时修复尾部后仍检测到已提交条数不足，继续拒绝
    expectPiError(() => store.openExistingWriter('sess-1'), 'PI_TRANSCRIPT_TRUNCATED')
    // 再次读取仍失败（不会因为修复过一次就静默当正常）
    expectPiError(() => store.readTranscript('sess-1'), 'PI_TRANSCRIPT_TRUNCATED')
  })

  it('P5 未提交的尾部不完整帧可恢复：修复尾部后可继续追加', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root, { checkpointEvery: 0 })
    writeTranscript(store, 'sess-1', ['C1', 'C2'])
    // 用已有 sess-1 继续追加未提交条目
    const continuing = store.openExistingWriter('sess-1')
    const third = userEntry('C3_UNCOMMITTED', continuing.entryCount > 0 ? null : null)
    // 父 id 需要指向真实历史末条目以适应校验
    const loadedBefore = store.readTranscript('sess-1')!
    third.parentId = loadedBefore.entries[loadedBefore.entries.length - 1]!.id
    continuing.appendEntry(third)
    continuing.close()
    const filePath = piTranscriptPaths.file(root, 'sess-1')
    const size = readFileSync(filePath).length
    // 模拟崩溃：未提交帧只写入一半（截掉 30 字节）
    truncateSync(filePath, size - 30)

    // 读取：已提交锚点仍满足，返回前两条并标记尾部不完整
    const recovered = store.readTranscript('sess-1')
    expect(recovered).not.toBeNull()
    expect(recovered!.entries.length).toBe(2)
    expect(recovered!.marker.committedEntries).toBe(2)
    expect(recovered!.incompleteTail?.bytes).toBeGreaterThan(0)

    const resumed = store.openExistingWriter('sess-1')
    expect(resumed.repairedTailBytes).toBeGreaterThan(0)
    expect(resumed.entryCount).toBe(2)
    const retry = userEntry('C3_RETRIED', recovered!.entries[1]!.id)
    resumed.appendEntry(retry)
    resumed.commit()
    resumed.close()
    const final = store.readTranscript('sess-1')!
    expect(final.entries.length).toBe(3)
    expect(final.marker.committedEntries).toBe(3)
    expect((final.entries[2]!.message as { content: Array<{ text: string }> }).content[0]!.text).toBe('C3_RETRIED')
  })

  it('P6 密文被篡改/认证失败时显式报 CORRUPT 或 KEY_UNAVAILABLE，不静默', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    writeTranscript(store, 'sess-1', ['TAMPER_ME'])
    const filePath = piTranscriptPaths.file(root, 'sess-1')
    const data = readFileSync(filePath)
    const headerEnd = data.indexOf(0x0a) + 1
    // 第 1 条 entry 帧：4 字节长度 + JSON 信封；翻转载荷中的一个字节（避开长度字段）
    const flipAt = headerEnd + 4 + Math.floor((data.length - headerEnd - 8) / 2)
    const tampered = Buffer.from(data)
    tampered[flipAt] = tampered[flipAt]! ^ 0x01
    writeFileSync(filePath, tampered)
    const error = (() => {
      try {
        store.readTranscript('sess-1')
      } catch (caught) {
        return caught as PiTranscriptError
      }
      return null
    })()
    expect(error).toBeInstanceOf(PiTranscriptError)
    expect(['PI_TRANSCRIPT_CORRUPT', 'PI_TRANSCRIPT_READ_FAILED']).toContain(error!.code)
  })

  it('P7 密钥不可用/不匹配时不返回空、不回退明文、不修改旧密文', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    writeTranscript(store, 'sess-1', ['SECRET_TEXT_KEY_TEST'])
    const filePath = piTranscriptPaths.file(root, 'sess-1')
    const before = readFileSync(filePath)

    // 不同根密钥（模拟换设备/系统账户）
    const wrongKeyStore = makeStore(root, { provider: makeProvider(root, Buffer.alloc(32, 9)) })
    const error = expectPiError(() => wrongKeyStore.readTranscript('sess-1'), 'PI_TRANSCRIPT_KEY_UNAVAILABLE')
    expect(error.causeCode).toBe('KEY_MISMATCH')
    expect(readFileSync(filePath).equals(before)).toBe(true)

    // 系统钥匙串锁定
    const keyring = new MockSystemKeyring('nioma-encryption-experiment', Buffer.alloc(32, 7))
    keyring.setMode('locked')
    const lockedProvider = new FileKeyProvider({
      dataDir: join(root, 'keys'),
      keyring,
      namespace: 'experiment',
    })
    const lockedStore = new EncryptedPiTranscriptStore({ rootDir: root, provider: lockedProvider })
    const lockedError = expectPiError(() => lockedStore.readTranscript('sess-1'), 'PI_TRANSCRIPT_KEY_UNAVAILABLE')
    expect(lockedError.causeCode).toBe('KEY_UNAVAILABLE')
    expect(readFileSync(filePath).equals(before)).toBe(true)

    // 写入时密钥不可用：不产生新记录也不报成功
    const lockedWriterError = (() => {
      try {
        const writer = lockedStore.openExistingWriter('sess-1')
        writer.appendEntry(userEntry('LOCKED_WRITE', null))
        writer.commit()
        return null
      } catch (caught) {
        return caught as PiTranscriptError
      }
    })()
    expect(lockedWriterError).toBeInstanceOf(PiTranscriptError)
    expect(['PI_TRANSCRIPT_KEY_UNAVAILABLE', 'PI_TRANSCRIPT_WRITE_FAILED']).toContain(lockedWriterError!.code)
  })

  it('P8 磁盘写入失败（目录只读）显式失败，历史仍完整可读', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    writeTranscript(store, 'sess-1', ['D1', 'D2'])
    const dir = piTranscriptPaths.dir(root, 'sess-1')
    const transcriptFile = piTranscriptPaths.file(root, 'sess-1')
    const dirFd = join(dir, 'transcript.append.enc.idx')
    try {
      chmodSync(transcriptFile, 0o400)
      chmodSync(dirFd, 0o400)
      chmodSync(dir, 0o500)
      const error = (() => {
        try {
          const writer = store.openExistingWriter('sess-1')
          writer.appendEntry(userEntry('D3', null))
          writer.commit()
          writer.close()
          return null
        } catch (caught) {
          return caught as PiTranscriptError
        }
      })()
      expect(error).toBeInstanceOf(PiTranscriptError)
      expect(['PI_TRANSCRIPT_WRITE_FAILED', 'PI_TRANSCRIPT_CORRUPT']).toContain(error!.code)
    } finally {
      chmodSync(dir, 0o700)
      chmodSync(transcriptFile, 0o600)
      chmodSync(dirFd, 0o600)
    }
    const loaded = store.readTranscript('sess-1')
    expect(loaded!.entries.length).toBe(2)
    expect(loaded!.marker.committedEntries).toBe(2)
  })

  it('P7c 写入过程中密钥不可用：创建会话时无法写盘、不报告成功、不产生记录', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const keyring = new MockSystemKeyring('nioma-encryption-experiment', Buffer.alloc(32, 7))
    keyring.setMode('locked')
    const lockedProvider = new FileKeyProvider({
      dataDir: join(root, 'keys'),
      keyring,
      namespace: 'experiment',
    })
    const lockedStore = new EncryptedPiTranscriptStore({ rootDir: root, provider: lockedProvider })
    const writer = lockedStore.createWriter('sess-locked-write')
    const error = expectPiError(() => writer.appendHeader(headerFor('pi-locked')), 'PI_TRANSCRIPT_KEY_UNAVAILABLE')
    expect(error.causeCode).toBe('KEY_UNAVAILABLE')
    // 不报告成功：日志里没有任何 entry，且没有任何业务明文
    const loaded = (() => {
      try {
        return lockedStore.readTranscript('sess-locked-write')
      } catch (caught) {
        return caught
      }
    })()
    expect(loaded).toBeNull()
    try {
      writer.close()
    } catch {
      /* ignore */
    }
    const all = (() => {
      const out: string[] = []
      const walk = (dir: string): void => {
        for (const item of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, item.name)
          if (item.isDirectory()) walk(full)
          else out.push(full)
        }
      }
      walk(root)
      return out
    })()
    for (const file of all) {
      expect(readFileSync(file).includes(Buffer.from('/work/project'))).toBe(false)
    }
  })

  it('P9b checkpoint 写入失败（索引文件丢失导致所有权校验失败）不更新锚点、显式报错', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    writeTranscript(store, 'sess-cp', ['C1', 'C2'])
    const markerPath = piTranscriptPaths.marker(root, 'sess-cp')
    const markerBefore = JSON.parse(readFileSync(markerPath, 'utf8')) as {
      committedEntries: number
      committedChain: string
    }
    const writer = store.openExistingWriter('sess-cp')
    const third = userEntry('C3_UNCOMMITTED', null)
    const loadedBefore = store.readTranscript('sess-cp')!
    third.parentId = loadedBefore.entries[loadedBefore.entries.length - 1]!.id
    writer.appendEntry(third)
    // 删除索引文件：下一条记录（commit 的 checkpoint）追加时所有权校验失败
    unlinkSync(`${piTranscriptPaths.file(root, 'sess-cp')}.idx`)
    const error = expectPiError(() => writer.commit(), 'PI_TRANSCRIPT_WRITE_FAILED')
    expect(error.code).toBe('PI_TRANSCRIPT_WRITE_FAILED')
    try {
      writer.close()
    } catch {
      /* ignore */
    }
    const markerAfter = JSON.parse(readFileSync(markerPath, 'utf8')) as {
      committedEntries: number
      committedChain: string
    }
    // 锚点保持在上一次成功提交，不把失败写入标记为已确认
    expect(markerAfter.committedEntries).toBe(markerBefore.committedEntries)
    expect(markerAfter.committedChain).toBe(markerBefore.committedChain)
    // 重新只读恢复：已提交前缀仍完整可校验；未提交的完整记录可见但不被当作已提交
    const recovered = store.readTranscript('sess-cp')!
    expect(recovered.marker.committedEntries).toBe(2)
    expect(recovered.entries.length).toBeGreaterThanOrEqual(2)
    expect(recovered.entries[0]!.id).toBe(loadedBefore.entries[0]!.id)
  })

  it('P9 提交锚点（marker）写入失败时不报告成功，且不会静默当新会话', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    const writer = store.createWriter('sess-anchor')
    writer.appendHeader(headerFor('pi-anchor'))
    writer.appendEntry(userEntry('ANCHOR_FAIL_MARKER', null))
    const markerPath = piTranscriptPaths.marker(root, 'sess-anchor')
    // 破坏 marker 路径：删除文件并换成目录，写 marker 必然失败
    unlinkSync(markerPath)
    mkdirSync(markerPath)
    const error = expectPiError(() => writer.commit(), 'PI_TRANSCRIPT_WRITE_FAILED')
    expect(error.code).toBe('PI_TRANSCRIPT_WRITE_FAILED')
    try {
      writer.close()
    } catch {
      /* ignore */
    }
    // 标记失效后读取显式失败（不会当作新会话返回空）
    const failState = (() => {
      try {
        return store.readTranscript('sess-anchor')
      } catch (caught) {
        return caught as PiTranscriptError
      }
    })()
    expect(failState).toBeInstanceOf(PiTranscriptError)
  })

  it('P10 同一会话并发写者被锁拒绝，多会话并发互不影响', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    const first = store.createWriter('sess-1')
    first.appendHeader(headerFor('pi-1'))
    first.appendEntry(userEntry('LOCK_HOLDER', null))
    first.commit()
    expectPiError(() => store.createWriter('sess-1'), 'PI_TRANSCRIPT_CORRUPT')
    expectPiError(() => store.openExistingWriter('sess-1'), 'PI_TRANSCRIPT_LOCKED')
    first.close()

    // 多会话同时持有写入器并交替追加
    const writers = ['sess-a', 'sess-b', 'sess-c'].map((id) => {
      const writer = store.createWriter(id)
      writer.appendHeader(headerFor(`pi-${id}`))
      return writer
    })
    for (let round = 0; round < 5; round += 1) {
      writers.forEach((writer, index) => {
        writer.appendEntry(userEntry(`${writer.sessionId}-round-${round}`, null))
      })
    }
    writers.forEach((writer) => {
      writer.commit()
      writer.close()
    })
    for (const id of ['sess-a', 'sess-b', 'sess-c']) {
      const loaded = store.readTranscript(id)!
      expect(loaded.entries.length).toBe(5)
      expect((loaded.entries[0]!.message as { content: Array<{ text: string }> }).content[0]!.text).toBe(
        `${id}-round-0`,
      )
    }
  })

  it('P11 大体积工具结果可加密追加并完整恢复（最大帧限制内）', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    const big = 'BIG_TOOL_RESULT_'.repeat(120_000) // ~2MB
    const writer = store.createWriter('sess-big')
    writer.appendHeader(headerFor('pi-big'))
    const entry: PiTranscriptEntry = {
      type: 'message',
      id: 'big-1',
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'read',
        content: [{ type: 'text', text: big }],
        isError: false,
        timestamp: Date.now(),
      },
    }
    writer.appendEntry(entry)
    writer.commit()
    writer.close()
    const loaded = store.readTranscript('sess-big')!
    expect(loaded.entries.length).toBe(1)
    const content = (loaded.entries[0]!.message as { content: Array<{ text: string }> }).content[0]!.text
    expect(content.length).toBe(big.length)
    expect(content).toBe(big)
    // 磁盘占用 > 明文，但有限（约 1.0~1.2x + 信封开销）
    const files = [piTranscriptPaths.file(root, 'sess-big'), `${piTranscriptPaths.file(root, 'sess-big')}.idx`]
    const totalBytes = files.reduce((sum, path) => sum + readFileSync(path).length, 0)
    expect(totalBytes).toBeGreaterThan(big.length)
    expect(totalBytes).toBeLessThan(big.length * 1.6)
  })

  it('P12 磁盘文件不包含任何业务明文（标题、消息、工具参数/结果、压缩摘要）', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    const markers = [
      'RESIDUE_USER_MARKER',
      'RESIDUE_ASSISTANT_MARKER',
      'RESIDUE_TOOL_ARG_MARKER',
      'RESIDUE_TOOL_RESULT_MARKER',
      'RESIDUE_COMPACTION_MARKER',
    ]
    const writer = store.createWriter('sess-residue')
    writer.appendHeader({ ...headerFor('pi-residue'), cwd: '/work/RESIDUE_CWD_MARKER' })
    writer.appendEntry({
      type: 'message',
      id: 'r1',
      parentId: null,
      message: { role: 'user', content: [{ type: 'text', text: markers[0] }] },
    })
    writer.appendEntry({
      type: 'message',
      id: 'r2',
      parentId: 'r1',
      message: { role: 'assistant', content: [{ type: 'text', text: markers[1] }] },
    })
    writer.appendEntry({
      type: 'message',
      id: 'r3',
      parentId: 'r2',
      message: {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'c1', name: 'write', arguments: { text: markers[2] } },
        ],
      },
    })
    writer.appendEntry({
      type: 'message',
      id: 'r4',
      parentId: 'r3',
      message: {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'write',
        content: [{ type: 'text', text: markers[3] }],
        isError: false,
        timestamp: Date.now(),
      },
    })
    writer.appendEntry({
      type: 'compaction',
      id: 'r5',
      parentId: 'r4',
      summary: markers[4],
      firstKeptEntryId: 'r4',
      tokensBefore: 10,
    })
    writer.commit()
    writer.close()

    const allFiles: string[] = []
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, name.name)
        if (name.isDirectory()) walk(full)
        else allFiles.push(full)
      }
    }
    walk(root)
    for (const file of allFiles) {
      const buffer = readFileSync(file)
      for (const marker of markers) {
        expect(buffer.includes(Buffer.from(marker, 'utf8')), `${file} 不应包含 ${marker}`).toBe(false)
      }
    }
    // cwd 也是 header 内的业务路径，同样不应明文落盘
    for (const file of allFiles) {
      expect(readFileSync(file).includes(Buffer.from('RESIDUE_CWD_MARKER'))).toBe(false)
    }
  })

  it('P13 缺失/损坏标记与缺失记录目录均显式失败（不静默创建空会话）', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    writeTranscript(store, 'sess-1', ['M1'])
    const filePath = piTranscriptPaths.file(root, 'sess-1')
    const markerPath = piTranscriptPaths.marker(root, 'sess-1')

    // active marker 但记录文件被删
    const backup = readFileSync(filePath)
    unlinkSync(filePath)
    expect(store.inspect('sess-1').presence).toBe('missing')
    expectPiError(() => store.readTranscript('sess-1'), 'PI_TRANSCRIPT_MISSING')
    expectPiError(() => store.openExistingWriter('sess-1'), 'PI_TRANSCRIPT_MISSING')
    writeFileSync(filePath, backup)

    // marker 损坏
    const markerRaw = readFileSync(markerPath)
    writeFileSync(markerPath, '{not-json')
    expectPiError(() => store.readTranscript('sess-1'), 'PI_TRANSCRIPT_CORRUPT')
    writeFileSync(markerPath, markerRaw)

    // marker 缺失但记录存在
    unlinkSync(markerPath)
    const status = store.inspect('sess-1')
    expect(status.presence).toBe('inconsistent')
    expectPiError(() => store.readTranscript('sess-1'), 'PI_TRANSCRIPT_CORRUPT')

    // 会话记录从未存在：合法新会话返回 null，不创建文件
    expect(store.readTranscript('sess-never')).toBeNull()
    expect(existsSync(piTranscriptPaths.file(root, 'sess-never'))).toBe(false)
  })

  it('P14 pending 空日志（创建后未写入 header）可重新创建，不误判损坏', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    const initial = store.createWriter('sess-pending')
    initial.close()
    expect(store.inspect('sess-pending').presence).toBe('pending-empty')
    expect(store.readTranscript('sess-pending')).toBeNull()
    const writer = store.createWriter('sess-pending')
    writer.appendHeader(headerFor('pi-pending'))
    writer.appendEntry(userEntry('AFTER_RETRY', null))
    writer.commit()
    writer.close()
    const loaded = store.readTranscript('sess-pending')!
    expect(loaded.entries.length).toBe(1)
    expect(loaded.marker.state).toBe('active')
  })

  it('P15 分叉目标写入（writeNewTranscript）与立即读取一致，拒绝覆盖已有记录', () => {
    const root = makeTempDir('nioma-pi-enc-')
    const store = makeStore(root)
    const entries = [userEntry('FORK_U1', null), userEntry('FORK_U2', null)]
    entries[1]!.parentId = entries[0]!.id
    const header = headerFor('pi-fork-target')
    const written = store.writeNewTranscript('sess-fork', header, entries)
    expect(written.entryCount).toBe(2)
    const loaded = store.readTranscript('sess-fork')!
    expect(loaded.header.id).toBe('pi-fork-target')
    expect(loaded.entries.map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id))
    expect(loaded.entries[1]!.parentId).toBe(entries[0]!.id)
    expectPiError(() => store.writeNewTranscript('sess-fork', header, entries), 'PI_TRANSCRIPT_CORRUPT')
  })
})

describe('Pi 会话加密模式门禁', () => {
  const keyHex = Buffer.alloc(32, 5).toString('hex')

  it('G1 默认环境（无实验开关）解析为明文模式，保持现有路径不变', () => {
    const config = makeTempDir('nioma-config-')
    const resolved = resolvePiSessionEncryption({ env: {}, configDir: config })
    expect(resolved.mode).toBe('plaintext')
  })

  it('G2 隔离 NIOMA_HOME + isolated-test + 有效根密钥 + 状态文件 → 加密模式', () => {
    const home = makeTempDir('nioma-home-')
    const root = join(home, 'encrypted-experiment')
    mkdirSync(join(home, 'encrypted-experiment'), { recursive: true })
    createInitialStorageState({
      rootDir: root,
      installationId: 'install-test-123456',
      now: () => 1700000000000,
    })
    const env = {
      NIOMA_HOME: home,
      NIOMA_ENCRYPTION_EXPERIMENT: '1',
      NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
      NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: keyHex,
    }
    const resolved = resolvePiSessionEncryption({ env, configDir: home })
    expect(resolved.mode).toBe('encrypted')
    expect(resolved.rootDir).toBe(realpathSync(root))
    expect(resolved.provider).toBeDefined()
  })

  it('G3 状态文件损坏 / 迁移未完成 → 阻塞（fail-closed）', () => {
    const home = makeTempDir('nioma-home-')
    const root = join(home, 'encrypted-experiment')
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(join(root, 'state', 'storage-state.json'), '{"format":"wrong"}')
    const env = {
      NIOMA_HOME: home,
      NIOMA_ENCRYPTION_EXPERIMENT: '1',
      NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
      NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: keyHex,
    }
    expect(resolvePiSessionEncryption({ env, configDir: home }).mode).toBe('blocked')

    const home2 = makeTempDir('nioma-home-')
    const root2 = join(home2, 'encrypted-experiment')
    mkdirSync(root2, { recursive: true })
    createInitialStorageState({ rootDir: root2, installationId: 'install-2-123456', now: () => 1700000000000 })
    writeFileSync(join(root2, 'migration-state.json'), JSON.stringify({ state: 'copying' }))
    const env2 = { ...env, NIOMA_HOME: home2 }
    const blocked = resolvePiSessionEncryption({ env: env2, configDir: home2 })
    expect(blocked.mode).toBe('blocked')
    expect(blocked.code).toBe('MIGRATION_INCOMPLETE')
  })

  it('G4 缺少测试根密钥 / 模式不是 isolated-test → 不启用加密（默认明文或阻塞，绝不半启用）', () => {
    const home = makeTempDir('nioma-home-')
    const root = join(home, 'encrypted-experiment')
    mkdirSync(root, { recursive: true })
    createInitialStorageState({ rootDir: root, installationId: 'install-3-123456', now: () => 1700000000000 })
    const missingKey = resolvePiSessionEncryption({
      env: {
        NIOMA_HOME: home,
        NIOMA_ENCRYPTION_EXPERIMENT: '1',
        NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
      },
      configDir: home,
    })
    expect(missingKey.mode).toBe('blocked')
    const wrongMode = resolvePiSessionEncryption({
      env: {
        NIOMA_HOME: home,
        NIOMA_ENCRYPTION_EXPERIMENT: '1',
        NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'production',
        NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: keyHex,
      },
      configDir: home,
    })
    expect(wrongMode.mode).toBe('blocked')
  })
})

// 用于确认测试自身不会遗留临时目录
process.on('exit', () => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})
