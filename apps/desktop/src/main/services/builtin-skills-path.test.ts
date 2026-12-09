import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveBuiltinSkillsDir } from './builtin-skills-path'

let tempDir: string | null = null

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

function tempRoot(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-builtin-path-'))
  return tempDir
}

describe('resolveBuiltinSkillsDir', () => {
  it('uses process resources when packaged', () => {
    expect(resolveBuiltinSkillsDir('/app.asar/app', true, '/Applications/Nioma.app/Contents/Resources')).toBe(
      '/Applications/Nioma.app/Contents/Resources/skills',
    )
  })

  it('prefers appPath/resources/skills when it exists', () => {
    const root = tempRoot()
    mkdirSync(join(root, 'resources', 'skills'), { recursive: true })
    expect(resolveBuiltinSkillsDir(root, false, '/ignored')).toBe(join(root, 'resources', 'skills'))
  })

  it('walks up from out/main to the app root (the e2e case)', () => {
    const root = tempRoot()
    mkdirSync(join(root, 'resources', 'skills'), { recursive: true })
    const entryDir = join(root, 'out', 'main')
    mkdirSync(entryDir, { recursive: true })

    // app.getAppPath() 在「以主文件启动」时返回 out/main，而不是应用根。
    expect(resolveBuiltinSkillsDir(entryDir, false)).toBe(join(root, 'resources', 'skills'))
  })

  it('falls back to the naive path when nothing is found', () => {
    const root = tempRoot()
    const entryDir = join(root, 'out', 'main')
    mkdirSync(entryDir, { recursive: true })
    expect(resolveBuiltinSkillsDir(entryDir, false)).toBe(join(entryDir, 'resources', 'skills'))
  })
})
