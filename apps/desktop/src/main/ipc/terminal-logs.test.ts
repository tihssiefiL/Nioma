import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DIAGNOSTICS_IPC } from '@nioma/protocol'
import { terminalIssue } from '../services/terminal-log'
import { createMemoryIpcRouter } from '../core/ipc-router'
import { registerDiagnosticsIpc } from './diagnostics'

const save = vi.fn()
const open = vi.fn(async () => '')

it('exports the filtered preview only, respects cancel and opens the fixed directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-export-'))
  vi.stubEnv('NIOMA_HOME', dir)
  try {
    const router = createMemoryIpcRouter()
    registerDiagnosticsIpc(vi.fn(), router, {
      version: '1.0.0',
      documentsDir: '.',
      dialogs: { showOpenDialog: vi.fn(), showSaveDialog: save },
      clipboard: { writeText: vi.fn(), readText: () => '' },
      opener: { openPath: open },
      cpuPercentForPid: () => null,
    })
    await router.invoke(DIAGNOSTICS_IPC.OPEN_LOGS, '/untrusted')
    expect(open).toHaveBeenCalledWith(join(dir, 'logs', 'terminal'))
    terminalIssue({ source: 'bash', sessionId: 'private-session', code: 'TIMEOUT' })
    terminalIssue({ source: 'bash', code: 'MAVEN_NOT_FOUND' })
    await router.invoke(DIAGNOSTICS_IPC.LOGS)
    terminalIssue({ source: 'shell_run', code: 'TIMEOUT' })
    const filePath = join(dir, 'report.json')
    save.mockResolvedValueOnce({ canceled: true, filePath }).mockResolvedValueOnce({ canceled: false, filePath })
    expect(await router.invoke(DIAGNOSTICS_IPC.EXPORT_LOGS, 'TIMEOUT')).toBe(false)
    expect(existsSync(filePath)).toBe(false)
    expect(await router.invoke(DIAGNOSTICS_IPC.EXPORT_LOGS, 'TIMEOUT')).toBe(true)
    const json = readFileSync(filePath, 'utf8')
    expect(json).not.toContain('private-session')
    expect(JSON.parse(json).entries).toEqual([expect.objectContaining({ source: 'bash', code: 'TIMEOUT' })])
  } finally {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
})
