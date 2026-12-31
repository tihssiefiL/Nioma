import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runGeneralScript } from './general-script'

it('rejects missing output grants', async () => {
  await expect(runGeneralScript([], 'python', 'print(1)')).rejects.toThrow()
})

it.skipIf(process.platform !== 'darwin' || !process.env.NIOMA_SCRIPT_TEST)('confines real interpreters and verifies xlsx', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nioma-script-')))
  const grants = [{ root, source: 'session-attachment', mode: 'write', grantedAt: Date.now() }] as const
  try {
    expect(await runGeneralScript([...grants], 'python', `
import os, socket, openpyxl
for action in [lambda: open('/etc/passwd'), lambda: open('../escape','x'), lambda: os.symlink('/etc/passwd','link'), lambda: socket.socket().connect(('127.0.0.1', 80)), os.fork]:
    try: action()
    except PermissionError: continue
    raise AssertionError('unexpected access')
w=openpyxl.Workbook()
w.active['A1']='排期'
w.save('test.xlsx')
print(openpyxl.load_workbook('test.xlsx').active['A1'].value)
`)).toContain('排期')
    expect(await runGeneralScript([...grants], 'node', "console.log(require('fs').readFileSync('test.xlsx').slice(0,2).toString())")).toContain('PK')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
