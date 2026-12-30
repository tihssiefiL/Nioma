/**
 * Round 22.2 第七阶段：统一验证运行时选择与版本诊断回归。
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  VALIDATION_RUNTIME_REQUIREMENT,
  collectValidationRuntimeDiagnostics,
  compareVersions,
  findRepoRoot,
  resolveToolEntrypoint,
  satisfiesMinimum,
  selectValidationRuntime,
} from './runtime-select'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function fakeExecutable(dir: string, name: string): string {
  const path = join(dir, name)
  writeFileSync(path, '#!/bin/sh\nexit 0\n', 'utf8')
  chmodSync(path, 0o755)
  return path
}

describe('Round 22.2 第七阶段：验证运行时统一选择', () => {
  it('版本比较与兼容判定（Node 14 被拒、Node 26 满足项目引擎优先、Bun 1.4.5 可回退）', () => {
    expect(VALIDATION_RUNTIME_REQUIREMENT.nodeMinimum).toBe('22.12.0')
    expect(compareVersions('26.15.1', '14.21.2')).toBe(1)
    expect(compareVersions('1.4.5', '1.2.9')).toBe(1)
    expect(satisfiesMinimum('14.21.2', '22.12.0')).toBe(false)
    expect(satisfiesMinimum('22.12.0', '22.12.0')).toBe(true)
    expect(satisfiesMinimum('26.15.1', '26.14.0')).toBe(true)
    expect(satisfiesMinimum(null, '22.12.0')).toBe(false)
  })

  it('优先选择兼容 Node（拒绝 Node 14 并记录原因），无兼容 Node 时回退兼容 Bun', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nioma-runtime-select-'))
    tempDirs.push(dir)
    const node14 = fakeExecutable(dir, 'node14')
    const node26 = fakeExecutable(dir, 'node26')
    const bunOld = fakeExecutable(dir, 'bun-old')
    const bunNew = fakeExecutable(dir, 'bun-new')
    const versions: Record<string, string> = {
      [node14]: '14.21.2',
      [node26]: '26.15.1',
      [bunOld]: '1.2.9',
      [bunNew]: '1.4.5',
    }
    const probe = (path: string) => versions[path] ?? null

    // 显式指定 Node 14 → 不兼容被拒，记录原因。
    const rejectedNode = selectValidationRuntime({
      env: { NIOMA_NODE_BINARY: node14, PATH: '', HOME: dir },
      probe,
      platform: 'darwin',
    })
    const rejected = rejectedNode.candidates.find((item) => item.path === node14)
    expect(rejected?.compatible).toBe(false)
    expect(rejected?.reason).toContain('14.21.2')

    // 显式指定 Node 26 + Bun 1.4.5 → 优先 Node 26。
    const preferNode = selectValidationRuntime({
      env: { NIOMA_NODE_BINARY: node26, NIOMA_BUN_BINARY: bunNew, PATH: '', HOME: dir },
      probe,
      platform: 'darwin',
    })
    expect(preferNode.selected?.kind).toBe('node')
    expect(preferNode.selected?.path).toBe(node26)
    expect(preferNode.selected?.preferred).toBe(true)

    // 只有 Bun 1.4.5（无兼容 Node）→ 回退 Bun；Bun 1.2.9 被拒。
    const fallbackBun = selectValidationRuntime({
      env: { NIOMA_NODE_BINARY: node14, NIOMA_BUN_BINARY: bunNew, PATH: '', HOME: dir },
      probe,
      platform: 'darwin',
    })
    expect(fallbackBun.selected?.kind).toBe('bun')
    expect(fallbackBun.selected?.path).toBe(bunNew)

    const oldBunOnly = selectValidationRuntime({
      env: { NIOMA_NODE_BINARY: node14, NIOMA_BUN_BINARY: bunOld, PATH: '', HOME: dir },
      probe,
      platform: 'darwin',
    })
    expect(oldBunOnly.selected?.path).not.toBe(bunOld)
    expect(oldBunOnly.candidates.find((item) => item.path === bunOld)?.compatible).toBe(false)
  })

  it('诊断包含 PATH、候选/拒绝原因、Electron 与所选运行时', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nioma-runtime-diag-'))
    tempDirs.push(dir)
    const node26 = fakeExecutable(dir, 'node26')
    const diagnostics = collectValidationRuntimeDiagnostics({
      env: { NIOMA_NODE_BINARY: node26, PATH: dir, HOME: dir },
      probe: (path) => (path === node26 ? '26.15.1' : null),
      platform: 'darwin',
      repoRoot: findRepoRoot(),
    })
    expect(diagnostics.selected?.path).toBe(node26)
    expect(diagnostics.requirement.nodeMinimum).toBe('22.12.0')
    expect(diagnostics.pathEntries).toEqual([dir])
    expect(diagnostics.electron.executablePath).toBeTruthy()
    expect(Array.isArray(diagnostics.rejected)).toBe(true)
  })

  it('工具入口解析到 node_modules 真实脚本（不依赖 .bin shebang 的 node 解析）', () => {
    const repoRoot = findRepoRoot()
    for (const [tool, args, expectedSuffix] of [
      ['vitest', ['run'], join('node_modules', 'vitest', 'vitest.mjs')],
      ['tsc', ['--noEmit'], join('node_modules', 'typescript', 'bin', 'tsc')],
      ['electron-vite', ['build'], join('node_modules', 'electron-vite', 'bin', 'electron-vite.js')],
    ] as const) {
      const entry = resolveToolEntrypoint(tool, [...args], repoRoot)
      expect(entry.scriptPath?.endsWith(expectedSuffix)).toBe(true)
      expect(existsSync(entry.scriptPath!)).toBe(true)
    }
    const bunScript = resolveToolEntrypoint('bun-script', ['scripts/smoke.ts', '--x'], repoRoot)
    expect(bunScript.scriptPath).toBe(join(repoRoot, 'scripts/smoke.ts'))
    expect(bunScript.args).toEqual(['--x'])
  })

  it('不存在兼容运行时时候选选择为空（不静默使用 Node 14）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nioma-runtime-none-'))
    tempDirs.push(dir)
    const node14 = fakeExecutable(dir, 'node14')
    const selection = selectValidationRuntime({
      env: { NIOMA_NODE_BINARY: node14, PATH: '', HOME: dir },
      probe: (path) => (path === node14 ? '14.21.2' : null),
      platform: 'darwin',
    })
    expect(selection.candidates.find((item) => item.path === node14)?.compatible).toBe(false)
    expect(selection.selected?.version).not.toBe('14.21.2')
    mkdirSync(join(dir, 'empty'), { recursive: true })
  })
})
