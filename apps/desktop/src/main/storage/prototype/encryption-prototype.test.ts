import { runFixtureSync } from './fixture-runtime'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EncryptedStore } from './encrypted-store'
import {
  decryptRecord,
  encryptRecord,
  EnvelopeError,
  validateEnvelopeShape,
  type EncryptedEnvelope,
} from './envelope'
import { FileKeyProvider, KeyError, MockSystemKeyring } from './key-provider'

const tempDirs: string[] = []
function tempDir(prefix = 'nioma-enc-prototype-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeProvider(dir: string, keyring = new MockSystemKeyring('acct-a')) {
  return { provider: new FileKeyProvider({ dataDir: dir, keyring }), keyring }
}

describe('加密信封原型（版本化格式、认证、错误处理）', () => {
  it('写入加密文档、JSONL 与二进制：中文/特殊字符/二进制内容完整还原', () => {
    const dir = tempDir()
    const { provider } = makeProvider(dir)
    const store = new EncryptedStore({ dir: join(dir, 'encrypted'), provider })
    provider.getOrCreateKey('storage')

    const doc = {
      version: 1,
      title: '合成项目 <>&"\'',
      sessions: [{ id: 's1', note: '中文消息\n第二行' }],
    }
    store.writeJson('projects.enc', doc)
    expect(store.readJson('projects.enc')).toEqual(doc)

    const records = Array.from({ length: 20 }, (_, i) => ({
      id: `m${i}`,
      text: `第 ${i} 条消息 · 中文 <>&"'`,
      seq: i,
    }))
    store.writeJsonl('sessions/s1/events.enc', records)
    expect(store.readJsonl('sessions/s1/events.enc')).toEqual(records)
    expect(store.readJsonlRecord('sessions/s1/events.enc', 7)).toEqual(records[7])
    expect(store.readJsonlRecord('sessions/s1/events.enc', 999)).toBeNull()

    const binary = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
    store.writeFile('attachments/a.enc', binary)
    expect(store.readFileOrNull('attachments/a.enc')).toEqual(binary)

    // 文件不包含明文标记，权限 0600。
    const rawDoc = readFileSync(join(dir, 'encrypted', 'projects.enc'), 'utf8')
    expect(rawDoc).not.toContain('合成项目')
    expect(rawDoc).not.toContain('中文消息')
    const mode = statSync(join(dir, 'encrypted', 'projects.enc')).mode & 0o777
    expect(mode).toBe(process.platform === 'win32' ? 0o666 : 0o600)
    const rawJsonl = readFileSync(join(dir, 'encrypted', 'sessions/s1/events.enc'), 'utf8')
    expect(rawJsonl).not.toContain('中文')
    expect(rawJsonl.split('\n')[0]).toContain('nioma-encrypted-jsonl')
  })

  it('密钥只以系统包装形式落盘：注册表与实例文件不含明文密钥', () => {
    const dir = tempDir()
    const { provider } = makeProvider(dir)
    const key = provider.getOrCreateKey('storage')
    const registryRaw = readFileSync(join(dir, 'prototype-keys.json'), 'utf8')
    expect(registryRaw).not.toContain(key.key.toString('hex'))
    expect(registryRaw).not.toContain(key.key.toString('base64'))
    expect(registryRaw).toContain('system-keyring')
    expect(statSync(join(dir, 'prototype-keys.json')).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600)
    expect(statSync(join(dir, 'prototype-instance.json')).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600)
    expect(JSON.parse(registryRaw).keys[key.kid].wrappedKey).toBeTruthy()
  })

  it('错误密钥被拒绝：不同密钥/不同 kid 均无法解密且密文保留', () => {
    const dir = tempDir()
    const { provider } = makeProvider(dir)
    const key = provider.getOrCreateKey('storage')
    const ctx = { purpose: 'storage', instanceId: provider.instanceId, recordId: 'file:x' }
    const envelope = encryptRecord(key, '敏感正文', ctx)

    const wrongKey = { ...key, key: Buffer.alloc(32, 7) }
    expect(() => decryptRecord(envelope, () => wrongKey, ctx)).toThrowError(EnvelopeError)
    try {
      decryptRecord(envelope, () => wrongKey, ctx)
    } catch (error) {
      expect((error as EnvelopeError).code).toBe('ENVELOPE_INTEGRITY_FAILED')
      expect((error as EnvelopeError).message).not.toContain('敏感正文')
      expect((error as EnvelopeError).message).not.toContain(wrongKey.key.toString('hex'))
    }
    const missingKey = () => {
      throw new KeyError('KEY_MISSING', '密钥缺失')
    }
    expect(() => decryptRecord(envelope, missingKey, ctx)).toThrowError(KeyError)
  })

  it('数据完整性异常：篡改密文/标签/版本字段均被明确拒绝', () => {
    const dir = tempDir()
    const { provider } = makeProvider(dir)
    const key = provider.getOrCreateKey('storage')
    const ctx = { purpose: 'storage', instanceId: provider.instanceId, recordId: 'file:x' }
    const envelope = encryptRecord(key, 'original-content', ctx)
    const resolve = () => key

    const ctBuf = Buffer.from(envelope.ct, 'base64')
    ctBuf[0] = (ctBuf[0] ?? 0) ^ 0xff
    const tamperedCt = { ...envelope, ct: ctBuf.toString('base64') }
    expect(() => decryptRecord(tamperedCt, resolve, ctx)).toThrowError(EnvelopeError)

    const tamperedTag = { ...envelope, tag: Buffer.alloc(16, 9).toString('base64') }
    expect(() => decryptRecord(tamperedTag, resolve, ctx)).toThrowError(EnvelopeError)

    const tamperedIv = { ...envelope, iv: Buffer.alloc(12, 1).toString('base64') }
    expect(() => decryptRecord(tamperedIv, resolve, ctx)).toThrowError(EnvelopeError)

    // 上下文不匹配（记录被调换 / 跨用途搬运 / 跨实例搬运）都失败。
    expect(() =>
      decryptRecord(envelope, resolve, { ...ctx, recordId: 'file:y' }),
    ).toThrowError(EnvelopeError)
    expect(() =>
      decryptRecord(envelope, resolve, { ...ctx, purpose: 'backup' }),
    ).toThrowError(EnvelopeError)
    expect(() =>
      decryptRecord(envelope, resolve, { ...ctx, instanceId: 'another-instance' }),
    ).toThrowError(EnvelopeError)

    // 不支持的版本/算法：在接触密钥之前就安全退出。
    const unsupported = { ...envelope, v: 99 } as unknown as EncryptedEnvelope
    let resolverCalled = false
    try {
      validateEnvelopeShape(unsupported)
    } catch (error) {
      expect((error as EnvelopeError).code).toBe('ENVELOPE_FORMAT_UNSUPPORTED')
    }
    expect(() =>
      decryptRecord(
        unsupported,
        () => {
          resolverCalled = true
          return key
        },
        ctx,
      ),
    ).toThrowError(EnvelopeError)
    expect(resolverCalled).toBe(false)
    const badAlg = { ...envelope, alg: 'rot13' }
    expect(() => decryptRecord(badAlg, resolve, ctx)).toThrowError(EnvelopeError)
  })

  it('JSONL 逐条独立加密：篡改/交换记录能被定位且不静默返回', () => {
    const dir = tempDir()
    const { provider } = makeProvider(dir)
    const store = new EncryptedStore({ dir: join(dir, 'encrypted'), provider })
    provider.getOrCreateKey('storage')
    store.writeJsonl('events.enc', [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
    const path = join(dir, 'encrypted', 'events.enc')
    const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
    // 交换第 2、3 条记录：序号 AAD 不匹配 → 完整性失败。
    const swapped = [lines[0], lines[2], lines[1], lines[3]].join('\n')
    writeFileSync(path, `${swapped}\n`)
    expect(() => store.readJsonl('events.enc')).toThrowError(EnvelopeError)
    // 位置未变的一条记录（索引 2）仍可独立解密，说明逐条加密相互独立。
    expect(store.readJsonlRecord('events.enc', 2)).toEqual({ id: 'c' })
  })

  it('跨进程重新打开：独立进程读取同一实例密钥注册表并解密密文', () => {
    const dir = tempDir()
    const rootKey = Buffer.alloc(32, 0x5a)
    const keyring = new MockSystemKeyring('acct-a', rootKey)
    const provider = new FileKeyProvider({ dataDir: dir, keyring })
    const key = provider.getOrCreateKey('storage')
    const ctx = { purpose: 'storage', instanceId: provider.instanceId, recordId: 'file:cross' }
    const envelope = encryptRecord(key, '跨进程合成正文 <>& 中文', ctx)
    writeFileSync(join(dir, 'sample.enc'), JSON.stringify(envelope))

    // 独立子进程（不 import 被测 TS 模块）：按文档化的存储格式读取注册表并解密，
    // 验证密钥包装与信封格式可跨进程重新打开。
    const childScript = join(dir, 'child.mjs')
    writeFileSync(
      childScript,
      `
import { createDecipheriv } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
const input = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const dir = input.dataDir
const rootKey = Buffer.from(input.rootKey, 'base64')
const accountId = input.accountId
const registry = JSON.parse(readFileSync(join(dir, 'prototype-keys.json'), 'utf8'))
const entry = registry.keys[input.kid]
if (!entry) { console.log(JSON.stringify({ ok: false, reason: 'missing' })); process.exit(0) }
const wrapped = Buffer.from(entry.wrappedKey, 'base64')
if (wrapped[0] !== 1) { console.log(JSON.stringify({ ok: false, reason: 'version' })); process.exit(0) }
const iv = wrapped.subarray(1, 13)
const tag = wrapped.subarray(13, 29)
const ct = wrapped.subarray(29)
let dataKey
try {
  const d = createDecipheriv('aes-256-gcm', rootKey, iv)
  d.setAAD(Buffer.from(accountId + '|' + input.instanceId + '|' + entry.purpose + '|v' + entry.keyVersion + '|' + entry.kid, 'utf8'))
  d.setAuthTag(tag)
  dataKey = Buffer.concat([d.update(ct), d.final()])
} catch {
  console.log(JSON.stringify({ ok: false, reason: 'unwrap-failed' }))
  process.exit(0)
}
const envelope = JSON.parse(readFileSync(join(dir, 'sample.enc'), 'utf8'))
try {
  const dec = createDecipheriv('aes-256-gcm', dataKey, Buffer.from(envelope.iv, 'base64'))
  dec.setAAD(Buffer.from('nioma-envelope|v' + envelope.v + '|' + input.purpose + '|' + input.instanceId + '|' + input.recordId, 'utf8'))
  dec.setAuthTag(Buffer.from(envelope.tag, 'base64'))
  const plain = Buffer.concat([dec.update(Buffer.from(envelope.ct, 'base64')), dec.final()]).toString('utf8')
  console.log(JSON.stringify({ ok: true, plain }))
} catch {
  console.log(JSON.stringify({ ok: false, reason: 'decrypt-failed' }))
}
`,
    )
    const payload = JSON.stringify({
      dataDir: dir,
      rootKey: rootKey.toString('base64'),
      accountId: 'acct-a',
      kid: key.kid,
      instanceId: provider.instanceId,
      purpose: 'storage',
      recordId: 'file:cross',
    })
    const runChild = (input: string) => {
      const scriptPath = join(dir, 'child-input.json')
      writeFileSync(scriptPath, input)
      return runFixtureSync(childScript, [scriptPath])
    }
    const okRun = runChild(payload)
    expect(okRun.status).toBe(0)
    expect(JSON.parse(okRun.stdout.trim())).toEqual({
      ok: true,
      plain: '跨进程合成正文 <>& 中文',
    })

    // 不同系统账户（换设备/换账户）无法解开包装密钥。
    const wrongAccount = runChild(JSON.stringify({ ...JSON.parse(payload), accountId: 'acct-b' }))
    expect(wrongAccount.status).toBe(0)
    expect(JSON.parse(wrongAccount.stdout.trim())).toEqual({ ok: false, reason: 'unwrap-failed' })
  })

  it('数据目录/安装实例隔离：不同实例密钥不同、密文不能互读', () => {
    const dirA = tempDir('nioma-inst-a-')
    const dirB = tempDir('nioma-inst-b-')
    const keyring = new MockSystemKeyring('acct-a')
    const a = makeProvider(dirA, keyring).provider
    const b = makeProvider(dirB, keyring).provider
    expect(a.instanceId).not.toBe(b.instanceId)
    const keyA = a.getOrCreateKey('storage')
    const keyB = b.getOrCreateKey('storage')
    expect(keyA.key.equals(keyB.key)).toBe(false)
    expect(keyA.kid).not.toBe(keyB.kid)

    const storeA = new EncryptedStore({ dir: join(dirA, 'encrypted'), provider: a })
    storeA.writeJson('doc.enc', { secret: '实例 A 的内容' })
    // 把密文复制到实例 B 的目录：kid 在 B 的注册表中不存在 → KEY_MISSING。
    mkdirSync(join(dirB, 'encrypted'), { recursive: true })
    writeFileSync(
      join(dirB, 'encrypted', 'doc.enc'),
      readFileSync(join(dirA, 'encrypted', 'doc.enc')),
    )
    const storeB = new EncryptedStore({ dir: join(dirB, 'encrypted'), provider: b })
    expect(() => storeB.readJson('doc.enc')).toThrowError(KeyError)

    // 即使 kid 碰巧重名，AAD 里的 instanceId 也让解密失败。
    const ctxA = { purpose: 'storage', instanceId: a.instanceId, recordId: 'file:doc.enc' }
    const envelope = encryptRecord(keyA, '内容', ctxA)
    expect(() =>
      decryptRecord(envelope, () => ({ ...keyB, kid: keyA.kid }), {
        ...ctxA,
        instanceId: b.instanceId,
      }),
    ).toThrowError(EnvelopeError)
  })

  it('密钥可用性受控：锁定/不可用/用户拒绝都明确失败且不生成新密钥', () => {
    const dir = tempDir()
    const keyring = new MockSystemKeyring('acct-a')
    const provider = new FileKeyProvider({ dataDir: dir, keyring })

    keyring.setMode('locked')
    expect(() => provider.getOrCreateKey('storage')).toThrowError(KeyError)
    expect(provider.describe().keys).toHaveLength(0)
    expect(existsSync(join(dir, 'prototype-keys.json'))).toBe(false)

    keyring.setMode('denied')
    try {
      provider.getOrCreateKey('storage')
      throw new Error('should fail')
    } catch (error) {
      expect((error as KeyError).code).toBe('KEY_DENIED')
    }

    keyring.setMode('unavailable')
    try {
      provider.getOrCreateKey('storage')
      throw new Error('should fail')
    } catch (error) {
      expect((error as KeyError).code).toBe('KEY_UNAVAILABLE')
    }
    expect(existsSync(join(dir, 'prototype-keys.json'))).toBe(false)
    keyring.setMode('available')
  })

  it('已有密文时密钥不可用/缺失：绝不自动生成新密钥覆盖，解锁后可恢复读取', () => {
    const dir = tempDir()
    const keyring = new MockSystemKeyring('acct-a')
    const provider = new FileKeyProvider({ dataDir: dir, keyring })
    const store = new EncryptedStore({ dir: join(dir, 'encrypted'), provider })
    provider.getOrCreateKey('storage')
    store.writeJson('memory.enc', { entries: ['保留我'] })
    const registryBefore = readFileSync(join(dir, 'prototype-keys.json'), 'utf8')

    keyring.setMode('locked')
    const lockedProvider = new FileKeyProvider({ dataDir: dir, keyring })
    const lockedStore = new EncryptedStore({ dir: join(dir, 'encrypted'), provider: lockedProvider })
    expect(() => lockedStore.readJson('memory.enc')).toThrowError(KeyError)
    expect(readFileSync(join(dir, 'prototype-keys.json'), 'utf8')).toBe(registryBefore)
    // 即使调用 getOrCreateKey，也不会创建替代密钥。
    expect(() => lockedProvider.getOrCreateKey('storage', { create: true })).toThrowError(KeyError)
    expect(readFileSync(join(dir, 'prototype-keys.json'), 'utf8')).toBe(registryBefore)

    // 不同系统账户（换设备/换账户）：KEY_MISMATCH，不覆盖。
    const otherAccount = new FileKeyProvider({
      dataDir: dir,
      keyring: new MockSystemKeyring('acct-b'),
    })
    try {
      otherAccount.getOrCreateKey('storage')
      throw new Error('should fail')
    } catch (error) {
      expect((error as KeyError).code).toBe('KEY_MISMATCH')
    }
    expect(readFileSync(join(dir, 'prototype-keys.json'), 'utf8')).toBe(registryBefore)

    // 解锁后同一份密文可正常读取。
    keyring.setMode('available')
    expect(new EncryptedStore({ dir: join(dir, 'encrypted'), provider }).readJson('memory.enc')).toEqual({
      entries: ['保留我'],
    })
  })

  it('密钥轮换：旧密文按 kid 仍可解密，退役后拒绝且不删除密文', () => {
    const dir = tempDir()
    const { provider } = makeProvider(dir)
    const oldKey = provider.getOrCreateKey('storage')
    const ctx = { purpose: 'storage', instanceId: provider.instanceId, recordId: 'file:r' }
    const oldEnvelope = encryptRecord(oldKey, '旧密钥加密内容', ctx)

    const newKey = provider.rotateExistingKey('storage')
    expect(newKey.keyVersion).toBe(oldKey.keyVersion + 1)
    expect(newKey.kid).not.toBe(oldKey.kid)
    expect(provider.describe().keys).toHaveLength(2)

    // 旧密文仍可读（允许渐进重加密）。
    const decryptOld = decryptRecord(oldEnvelope, (kid) => provider.getKeyById(kid), ctx)
    expect(decryptOld.toString('utf8')).toBe('旧密钥加密内容')
    // 新数据使用新密钥。
    const newEnvelope = encryptRecord(newKey, '新密钥加密内容', ctx)
    expect(newEnvelope.kid).toBe(newKey.kid)
    expect(decryptRecord(newEnvelope, (kid) => provider.getKeyById(kid), ctx).toString('utf8')).toBe(
      '新密钥加密内容',
    )

    // 显式退役旧密钥后：旧密文拒绝解密（KEY_MISSING），密文本身不删除。
    provider.retireKey(oldKey.kid)
    expect(() => decryptRecord(oldEnvelope, (kid) => provider.getKeyById(kid), ctx)).toThrowError(
      KeyError,
    )
    expect(provider.describe().keys.find((item) => item.kid === oldKey.kid)?.retired).toBe(true)
    // 重新加密到新密钥后可继续读取。
    const reencrypted = encryptRecord(newKey, decryptOld, ctx)
    expect(decryptRecord(reencrypted, (kid) => provider.getKeyById(kid), ctx).toString('utf8')).toBe(
      '旧密钥加密内容',
    )
  })

  it('实例标识/注册表损坏：拒绝重新初始化，原文件保留', () => {
    const dir = tempDir()
    const { provider } = makeProvider(dir)
    provider.getOrCreateKey('storage')
    const registryRaw = readFileSync(join(dir, 'prototype-keys.json'), 'utf8')

    // 删掉实例标识但保留密钥注册表：拒绝生成新实例标识。
    rmSync(join(dir, 'prototype-instance.json'), { force: true })
    const afterDelete = new FileKeyProvider({
      dataDir: dir,
      keyring: new MockSystemKeyring('acct-a'),
    })
    expect(() => afterDelete.getOrCreateKey('storage')).toThrowError(KeyError)
    writeFileSync(
      join(dir, 'prototype-instance.json'),
      JSON.stringify({ version: 1, instanceId: provider.instanceId }),
    )

    // 注册表损坏：报 KEY_CORRUPT，不覆盖原文件。
    writeFileSync(join(dir, 'prototype-keys.json'), '{not-json')
    const afterCorrupt = new FileKeyProvider({
      dataDir: dir,
      keyring: new MockSystemKeyring('acct-a'),
    })
    try {
      afterCorrupt.getOrCreateKey('storage')
      throw new Error('should fail')
    } catch (error) {
      expect((error as KeyError).code).toBe('KEY_CORRUPT')
    }
    expect(readFileSync(join(dir, 'prototype-keys.json'), 'utf8')).toBe('{not-json')
  })

  it('密钥材料不进入错误信息或描述摘要', () => {
    const dir = tempDir()
    const { provider } = makeProvider(dir)
    const key = provider.getOrCreateKey('storage')
    const summary = JSON.stringify(provider.describe())
    expect(summary).not.toContain(key.key.toString('hex'))
    expect(summary).not.toContain(key.key.toString('base64'))
    const rawHash = createHash('sha256').update(key.key).digest('hex')
    expect(summary).not.toContain(rawHash)
  })
})
