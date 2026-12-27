/**
 * 第十八轮 P0 复现脚本：加密日志活跃持锁者超过默认 60s 阈值时的并发写入。
 *
 * 运行于任意提交（通过工作树中的 prototype 模块路径）：
 *   bun scripts/repro-lock-race.ts --out <result.json>
 *
 * 仅使用临时目录与随机测试密钥，不触碰任何真实数据。
 */
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { EncryptedAppendLog } from '../apps/desktop/src/main/storage/prototype/encrypted-append-store.ts'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider.ts'

const args = process.argv.slice(2)
const outIndex = args.indexOf('--out')
const outPath = outIndex >= 0 ? args[outIndex + 1] : null

const dir = mkdtempSync(join(tmpdir(), 'nioma-lock-race-'))
const keyringAccount = 'race-acct'
const rootKey = randomBytes(32)
const keyring = new MockSystemKeyring(keyringAccount, rootKey)
const provider = new FileKeyProvider({ dataDir: dir, keyring })
const filePath = join(dir, 'sessions', 's-race', 'events.append.enc')
const lockPath = `${filePath}.lock`
const readyFile = join(dir, 'a-ready')
const goFile = join(dir, 'a-go')

const storeImport = resolve('apps/desktop/src/main/storage/prototype/encrypted-append-store.ts')
const keyImport = resolve('apps/desktop/src/main/storage/prototype/key-provider.ts')

function writeChild(name: string, mode: 'A' | 'B'): string {
  const path = join(dir, `${name}.ts`)
  const code =
    mode === 'A'
      ? `
import { writeFileSync, existsSync } from 'node:fs'
import { EncryptedAppendLog } from ${JSON.stringify(storeImport)}
import { FileKeyProvider, MockSystemKeyring } from ${JSON.stringify(keyImport)}
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const [dataDir, filePath, account, hex, sessionId, readyFile, goFile] = process.argv.slice(2)
const keyring = new MockSystemKeyring(account!, Buffer.from(hex!, 'hex'))
const provider = new FileKeyProvider({ dataDir: dataDir!, keyring })
const out: Record<string, unknown> = { role: 'A', pid: process.pid }
try {
  const log = EncryptedAppendLog.open({ filePath: filePath!, sessionId: sessionId!, provider })
  log.append({ msg: '0' })
  writeFileSync(readyFile!, 'ready')
  const deadline = Date.now() + 15000
  while (Date.now() < deadline && !existsSync(goFile!)) sleep(20)
  try {
    log.append({ msg: 'A' })
    out.appendA = { ok: true }
  } catch (error) {
    out.appendA = { ok: false, code: (error as { code?: string }).code, message: (error as Error).message }
  }
  try { log.close() } catch (error) { out.closeError = (error as Error).message }
  out.records = log.info.recordCount
} catch (error) {
  out.openError = { code: (error as { code?: string }).code, message: (error as Error).message }
}
process.stdout.write(JSON.stringify(out))
`
      : `
import { EncryptedAppendLog } from ${JSON.stringify(storeImport)}
import { FileKeyProvider, MockSystemKeyring } from ${JSON.stringify(keyImport)}
const [dataDir, filePath, account, hex, sessionId] = process.argv.slice(2)
const keyring = new MockSystemKeyring(account!, Buffer.from(hex!, 'hex'))
const provider = new FileKeyProvider({ dataDir: dataDir!, keyring })
const out: Record<string, unknown> = { role: 'B', pid: process.pid }
try {
  const log = EncryptedAppendLog.open({ filePath: filePath!, sessionId: sessionId!, provider })
  log.append({ msg: 'B' })
  log.close()
  out.appendB = { ok: true }
} catch (error) {
  out.appendB = { ok: false, code: (error as { code?: string }).code, message: (error as Error).message }
}
process.stdout.write(JSON.stringify(out))
`
  writeFileSync(path, code)
  return path
}

function runChild(path: string, extraArgs: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [path, ...extraArgs], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => {
      stdout += String(c)
    })
    child.stderr.on('data', (c) => {
      stderr += String(c)
    })
    child.on('exit', (code) => resolveRun({ code, stdout, stderr }))
  })
}

const result: Record<string, unknown> = { worktree: resolve('.') }
try {
  const childA = writeChild('child-a', 'A')
  const childB = writeChild('child-b', 'B')
  const shared = [dir, filePath, keyringAccount, rootKey.toString('hex'), 's-race']
  const aPromise = runChild(childA, [...shared, readyFile, goFile])
  const deadline = Date.now() + 15_000
  while (!existsSync(readyFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20))
  }
  if (!existsSync(readyFile)) throw new Error('A 未就绪')
  // 模拟 A 持锁已超过默认 60 秒阈值（保持同一 token/pid/inode，仅回拨 acquiredAt）。
  const lockInfo = JSON.parse(readFileSync(lockPath, 'utf8')) as Record<string, unknown>
  const backdated = { ...lockInfo, acquiredAt: Date.now() - 120_000 }
  writeFileSync(lockPath, JSON.stringify(backdated))
  result.lockBefore = backdated
  const bOut = await runChild(childB, shared)
  result.childB = { ...bOut, json: safeParse(bOut.stdout) }
  writeFileSync(goFile, 'go')
  const aOut = await aPromise
  result.childA = { ...aOut, json: safeParse(aOut.stdout) }
  const reader = EncryptedAppendLog.open({ filePath, sessionId: 's-race', provider, access: 'read' })
  const records = reader.readLatest(reader.info.recordCount).map((item) => item.record)
  result.finalRecords = records
  result.finalMessages = records.map((record) => (record as { msg?: string }).msg)
  reader.close()
  const bSucceeded = (result.childB as { json?: { appendB?: { ok?: boolean } } }).json?.appendB?.ok === true
  const bPresent = result.finalMessages.includes('B')
  result.bSucceeded = bSucceeded
  result.bRecordPresent = bPresent
  result.dataLossObserved = bSucceeded && !bPresent
  result.lockFileExists = existsSync(lockPath)
} catch (error) {
  result.error = error instanceof Error ? error.stack ?? error.message : String(error)
} finally {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text }
  }
}

const json = JSON.stringify(result, null, 2)
if (outPath) writeFileSync(outPath, `${json}\n`)
process.stdout.write(`${json}\n`)
