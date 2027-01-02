/**
 * R1 协议契约测试：TS（@nioma/protocol）↔ 共享 contract.json ↔ Rust 真实进程，
 * 避免 TS 与 Rust 维护两套漂移的协议与错误码。
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ERROR_CODES,
  RUST_CORE_CAPABILITIES,
  RUST_CORE_ERROR_CODES,
  RUST_CORE_METHODS,
  RUST_CORE_NATIVE_METHODS,
  RUST_CORE_PROTOCOL_VERSION,
  RUST_CORE_PROXY_PREFIXES,
  readRustCoreContract,
} from '@nioma/protocol'
import { ensureCoreBinary, rustWorkspaceDir } from './test-utils'

const contractPath = resolve(process.cwd(), 'packages/protocol/src/rust-core/contract.json')

describe('Rust Core 协议契约（TS ↔ contract.json ↔ Rust）', () => {
  it('TS 常量与共享 contract.json 一致', () => {
    const raw = JSON.parse(readFileSync(contractPath, 'utf8')) as {
      protocolVersion: string
      minClientVersion: string
      nativeMethods: string[]
      proxyPrefixes: string[]
      capabilities: string[]
      errorCodes: Record<string, string>
    }
    expect(RUST_CORE_PROTOCOL_VERSION).toBe(raw.protocolVersion)
    expect(RUST_CORE_NATIVE_METHODS).toEqual(raw.nativeMethods)
    expect(RUST_CORE_PROXY_PREFIXES).toEqual(raw.proxyPrefixes)
    expect(RUST_CORE_CAPABILITIES).toEqual(raw.capabilities)
    expect(RUST_CORE_ERROR_CODES).toEqual(raw.errorCodes)
    expect(readRustCoreContract()).toEqual(raw)
    // 原生方法清单包含所有强类型方法名
    for (const method of Object.values(RUST_CORE_METHODS)) {
      expect(raw.nativeMethods).toContain(method)
    }
  })

  it('错误码字典与 packages/protocol/src/errors.ts 逐项一致', () => {
    const errorCodes = ERROR_CODES as Record<string, string>
    for (const [code, description] of Object.entries(RUST_CORE_ERROR_CODES)) {
      expect(errorCodes[code], `errors.ts 缺少错误码 ${code}`).toBe(description)
    }
  })

  it('Rust 二进制 --print-contract 输出与 contract.json 完全一致', () => {
    const binary = ensureCoreBinary()
    const result = spawnSync(binary, ['--print-contract'], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    const rustContract = JSON.parse(result.stdout) as Record<string, unknown>
    const raw = JSON.parse(readFileSync(contractPath, 'utf8')) as Record<string, unknown>
    expect(rustContract).toEqual(raw)

    const version = spawnSync(binary, ['--version'], { encoding: 'utf8' })
    expect(version.status).toBe(0)
    expect(version.stdout).toContain(`protocol ${RUST_CORE_PROTOCOL_VERSION}`)
  })

  it('Rust 侧错误码常量与契约一致（真实进程 core.contract）', async () => {
    const binary = ensureCoreBinary()
    const child = spawnSync(
      binary,
      ['--stdio', '--config-dir', resolve(rustWorkspaceDir(), 'target', 'tmp', 'contract-probe')],
      {
        input: `${JSON.stringify({ id: 'c', method: 'core.contract' })}\n`,
        encoding: 'utf8',
        timeout: 10_000,
      },
    )
    expect(child.status, child.stderr).toBe(0)
    const responseLine = child.stdout.split('\n').find((line) => line.includes('"protocolVersion"'))
    expect(responseLine, child.stdout).toBeTruthy()
    const response = JSON.parse(responseLine!) as { ok: boolean; result: Record<string, unknown> }
    expect(response.ok).toBe(true)
    expect(response.result).toEqual(JSON.parse(readFileSync(contractPath, 'utf8')))
  })
})
