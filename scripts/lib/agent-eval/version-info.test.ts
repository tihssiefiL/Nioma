import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  collectEvalVersionInfo,
  computeBuildDigest,
  computeEvalSourceDigest,
  EVAL_FRAMEWORK_VERSION,
  isEvalSourcePath,
  parseGitPorcelain,
  readGitSnapshot,
} from './version-info'

const dirs: string[] = []

function tempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-eval-version-'))
  dirs.push(dir)
  return dir
}

function writeFile(root: string, rel: string, content: string, mtime?: Date): void {
  const full = join(root, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content)
  if (mtime) utimesSync(full, mtime, mtime)
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('parseGitPorcelain / readGitSnapshot', () => {
  it('识别工作树修改、staged 与未跟踪的评测相关源码（忽略无关未跟踪与缓存）', () => {
    const porcelain = [
      ' M scripts/lib/agent-eval/metrics.ts',
      'M  apps/desktop/src/main/services/memory-host.ts',
      '?? scripts/lib/agent-eval/new-case.ts',
      '?? .vitest/json/output.json',
      '?? notes/secret-plan.md',
    ].join('\n')
    const parsed = parseGitPorcelain(porcelain)
    expect(parsed.dirty).toBe(true)
    expect(parsed.staged).toBe(true)
    expect(parsed.untrackedEvalSources).toEqual(['scripts/lib/agent-eval/new-case.ts'])
    expect(isEvalSourcePath('scripts/agent-eval.ts')).toBe(true)
    expect(isEvalSourcePath('.vitest/json/output.json')).toBe(false)
    expect(isEvalSourcePath('scripts/lib/agent-eval/metrics.test.ts')).toBe(true)
  })

  it('干净工作树与读取失败的回退', () => {
    expect(parseGitPorcelain('')).toEqual({ dirty: false, staged: false, untrackedEvalSources: [] })
    const clean = readGitSnapshot('/repo', (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--short') return 'abc1234\n'
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'main\n'
      return ''
    })
    expect(clean).toEqual({
      head: 'abc1234',
      branch: 'main',
      dirty: false,
      staged: false,
      untrackedEvalSources: [],
    })
    const broken = readGitSnapshot('/repo', () => {
      throw new Error('not a repo')
    })
    expect(broken.head).toBe('unknown')
    expect(broken.dirty).toBe(false)
  })
})

describe('computeEvalSourceDigest', () => {
  it('只摘要评测源码（排除测试文件与缓存），内容变化会改变摘要', () => {
    const repo = tempRepo()
    writeFile(repo, 'scripts/agent-eval.ts', 'export const cli = 1\n')
    writeFile(repo, 'scripts/lib/agent-eval/metrics.ts', 'export const metrics = 1\n')
    writeFile(repo, 'scripts/lib/agent-eval/metrics.test.ts', 'test only\n')
    writeFile(repo, '.vitest/json/output.json', '{"cache":true}\n')
    const first = computeEvalSourceDigest(repo)
    expect(first.fileCount).toBe(2)

    // 缓存 / 测试文件变化不影响摘要
    writeFile(repo, '.vitest/json/output.json', '{"cache":false}\n')
    writeFile(repo, 'scripts/lib/agent-eval/metrics.test.ts', 'changed test\n')
    expect(computeEvalSourceDigest(repo).digest).toBe(first.digest)

    writeFile(repo, 'scripts/lib/agent-eval/metrics.ts', 'export const metrics = 2\n')
    expect(computeEvalSourceDigest(repo).digest).not.toBe(first.digest)
  })
})

describe('computeBuildDigest', () => {
  const old = new Date('2026-01-01T00:00:00Z')
  const recent = new Date('2026-01-02T00:00:00Z')

  function seed(repo: string): void {
    writeFile(repo, 'apps/desktop/out/main/index.js', 'main', recent)
    writeFile(repo, 'apps/desktop/out/main/agent-runtime.js', 'runtime', recent)
    writeFile(repo, 'apps/desktop/out/preload/index.js', 'preload', recent)
    writeFile(repo, 'apps/desktop/out/renderer/index.html', '<html/>', recent)
    writeFile(repo, 'apps/desktop/src/main/index.ts', 'source', old)
    writeFile(repo, 'packages/protocol/src/host.ts', 'protocol', old)
  }

  it('产物齐全且比源码新 → fresh，摘要随产物变化', () => {
    const repo = tempRepo()
    seed(repo)
    const build = computeBuildDigest(repo)
    expect(build.present).toBe(true)
    expect(build.stale).toBe(false)
    expect(build.digest).toMatch(/^[0-9a-f]{64}$/)
    writeFile(repo, 'apps/desktop/out/main/index.js', 'main-v2', recent)
    expect(computeBuildDigest(repo).digest).not.toBe(build.digest)
  })

  it('源码比构建产物新 → stale 并说明原因', () => {
    const repo = tempRepo()
    seed(repo)
    writeFile(repo, 'apps/desktop/src/main/index.ts', 'source changed', new Date('2026-01-03T00:00:00Z'))
    const build = computeBuildDigest(repo)
    expect(build.present).toBe(true)
    expect(build.stale).toBe(true)
    expect(build.staleReasons.join('\n')).toContain('bun run build')
  })

  it('缺少关键产物 → present=false 且列出缺失路径', () => {
    const repo = tempRepo()
    seed(repo)
    rmSync(join(repo, 'apps/desktop/out/main/agent-runtime.js'))
    const build = computeBuildDigest(repo)
    expect(build.present).toBe(false)
    expect(build.stale).toBe(true)
    expect(build.staleReasons.join(' ')).toContain('apps/desktop/out/main/agent-runtime.js')
  })

  it('collectEvalVersionInfo 汇总版本、git、源码与构建摘要（不包含 diff 或源码内容）', () => {
    const repo = tempRepo()
    seed(repo)
    writeFile(repo, 'scripts/agent-eval.ts', 'export const cli = 1\n')
    const info = collectEvalVersionInfo({
      repoRoot: repo,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:10:00.000Z',
      caseVersions: { A1: '2', C1g: '1' },
      params: { suite: 'first-batch', repeat: 1 },
    })
    expect(info.frameworkVersion).toBe(EVAL_FRAMEWORK_VERSION)
    expect(info.caseVersions).toEqual({ A1: '2', C1g: '1' })
    expect(info.evalSourceDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(info.buildDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(info.buildFresh).toBe(true)
    expect(info.startedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(info.finishedAt).toBe('2026-01-01T00:10:00.000Z')
    expect(info.params.suite).toBe('first-batch')
    // 只保存摘要，不携带源码内容 / diff
    expect(JSON.stringify(info)).not.toContain('source changed')
  })
})
