import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertGeneralSessionId,
  ensureGeneralWorkspace,
  generalWorkspacePath,
  generalWorkspaceRoot,
} from './general-workspace'

const previousHome = process.env.NIOMA_HOME
let tempHome: string | null = null

function setupHome(): string {
  tempHome = mkdtempSync(join(tmpdir(), 'nioma-general-home-'))
  process.env.NIOMA_HOME = tempHome
  return tempHome
}

afterEach(() => {
  if (tempHome) rmSync(tempHome, { recursive: true, force: true })
  tempHome = null
  if (previousHome === undefined) delete process.env.NIOMA_HOME
  else process.env.NIOMA_HOME = previousHome
})

describe('通用会话工作目录', () => {
  it('拒绝会越界的会话 ID', () => {
    expect(() => assertGeneralSessionId('..')).toThrow('GENERAL_WORKSPACE_FAILED')
    expect(() => assertGeneralSessionId('../escape')).toThrow('GENERAL_WORKSPACE_FAILED')
    expect(() => assertGeneralSessionId('a/b')).toThrow('GENERAL_WORKSPACE_FAILED')
    expect(() => assertGeneralSessionId('')).toThrow('GENERAL_WORKSPACE_FAILED')
    expect(() => assertGeneralSessionId('.hidden')).toThrow('GENERAL_WORKSPACE_FAILED')
    expect(assertGeneralSessionId('sess-1_a')).toBe('sess-1_a')
  })

  it('按需创建在 workspaces/general/<sessionId> 下，同一会话复用、不同会话隔离', () => {
    const home = setupHome()
    const realHome = realpathSync.native(home)
    const a = ensureGeneralWorkspace('sess-a')
    const aAgain = ensureGeneralWorkspace('sess-a')
    const b = ensureGeneralWorkspace('sess-b')

    expect(a).toBe(aAgain)
    expect(a).not.toBe(b)
    expect(existsSync(a)).toBe(true)
    expect(existsSync(b)).toBe(true)
    expect(a.startsWith(join(realHome, 'workspaces', 'general'))).toBe(true)
    expect(b.startsWith(join(realHome, 'workspaces', 'general'))).toBe(true)
  })

  it('符号链接越界被拒绝，不回退到其它目录', () => {
    const home = setupHome()
    const root = generalWorkspaceRoot()
    mkdirSync(root, { recursive: true })
    const outside = mkdtempSync(join(tmpdir(), 'nioma-outside-'))
    symlinkSync(outside, join(root, 'sess-escape'))

    expect(() => generalWorkspacePath('sess-escape')).toThrow('GENERAL_WORKSPACE_FAILED')
    expect(() => ensureGeneralWorkspace('sess-escape')).toThrow('GENERAL_WORKSPACE_FAILED')
    rmSync(outside, { recursive: true, force: true })
    expect(home).toBeTruthy()
  })
})
