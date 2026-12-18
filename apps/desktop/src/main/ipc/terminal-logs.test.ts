import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DIAGNOSTICS_IPC } from '@nioma/protocol'
import { terminalIssue } from '../services/terminal-log'
import { registerDiagnosticsIpc } from './diagnostics'

const { handlers, save, open } = vi.hoisted(() => ({
  handlers: new Map<string, (event?: unknown, arg?: unknown) => Promise<unknown>>(),
  save: vi.fn(),
  open: vi.fn(async () => ''),
}))
vi.mock('electron', () => ({
  ipcMain: { handle: handlers.set.bind(handlers) },
  shell: { openPath: open },
  dialog: { showSaveDialog: save },
  app: { getPath: () => '.', getVersion: () => '1.0.0' },
}))

it('exports the filtered preview only, respects cancel and opens the fixed directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-export-'))
  vi.stubEnv('NIOMA_HOME', dir)
  try {
    registerDiagnosticsIpc(vi.fn())
    await handlers.get(DIAGNOSTICS_IPC.OPEN_LOGS)!(null, '/untrusted')
    expect(open).toHaveBeenCalledWith(join(dir, 'logs', 'terminal'))
    terminalIssue({ source: 'bash', sessionId: 'private-session', code: 'TIMEOUT' })
    terminalIssue({ source: 'bash', code: 'MAVEN_NOT_FOUND' })
    await handlers.get(DIAGNOSTICS_IPC.LOGS)!()
    terminalIssue({ source: 'shell_run', code: 'TIMEOUT' })
    const filePath = join(dir, 'report.json')
    const exportLogs = handlers.get(DIAGNOSTICS_IPC.EXPORT_LOGS)!
    save.mockResolvedValueOnce({ canceled: true, filePath }).mockResolvedValueOnce({ canceled: false, filePath })
    expect(await exportLogs(null, 'TIMEOUT')).toBe(false)
    expect(existsSync(filePath)).toBe(false)
    expect(await exportLogs(null, 'TIMEOUT')).toBe(true)
    const json = readFileSync(filePath, 'utf8')
    expect(json).not.toContain('private-session')
    expect(JSON.parse(json).entries).toEqual([expect.objectContaining({ source: 'bash', code: 'TIMEOUT' })])
  } finally {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
})
