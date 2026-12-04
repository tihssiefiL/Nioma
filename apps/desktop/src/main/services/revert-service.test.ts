import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionLog } from './session-log'
import { RevertService } from './revert-service'
import type { WorkspaceGrant } from './workspace'

const temps: string[] = []

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function writeGrants(root: string): WorkspaceGrant[] {
  return [{ root, mode: 'write', source: 'project', grantedAt: Date.now() }]
}

afterEach(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
  temps.length = 0
})

describe('RevertService', () => {
  it('restores an existing file from its backup and marks it reverted', () => {
    const project = temp('nioma-rev-p-')
    const backups = temp('nioma-rev-b-')
    const sessions = temp('nioma-rev-s-')
    const filePath = join(project, 'a.txt')
    const backupPath = join(backups, '0.bak')
    writeFileSync(filePath, 'changed\n')
    writeFileSync(backupPath, 'original\n')

    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'do it')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: [{ path: filePath, added: 1, removed: 1, isNew: false, backupPath }],
    })

    const service = new RevertService(log)
    const result = service.revert('default', 't1', filePath, writeGrants(project))

    expect(readFileSync(filePath, 'utf8')).toBe('original\n')
    expect(result.changes[0]?.reverted).toBe(true)
    expect(log.getTurn('default', 't1')?.changes[0]?.reverted).toBe(true)
  })

  it('deletes a file that the agent newly created', () => {
    const project = temp('nioma-rev-p-')
    const sessions = temp('nioma-rev-s-')
    const filePath = join(project, 'new.txt')
    writeFileSync(filePath, 'fresh\n')

    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'create')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: [{ path: filePath, added: 1, removed: 0, isNew: true, backupPath: null }],
    })

    const service = new RevertService(log)
    service.revert('default', 't1', filePath, writeGrants(project))

    expect(existsSync(filePath)).toBe(false)
  })

  it('rejects a path outside the current write grants', () => {
    const project = temp('nioma-rev-p-')
    const sessions = temp('nioma-rev-s-')
    const filePath = join(project, 'a.txt')
    writeFileSync(filePath, 'changed\n')

    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'do it')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: [{ path: filePath, added: 1, removed: 0, isNew: false, backupPath: null }],
    })

    const service = new RevertService(log)
    const readOnly: WorkspaceGrant[] = [
      { root: project, mode: 'read', source: 'project', grantedAt: Date.now() },
    ]
    expect(() => service.revert('default', 't1', filePath, readOnly)).toThrow('GRANT_READ_ONLY')
    // File must remain untouched when authorization fails.
    expect(readFileSync(filePath, 'utf8')).toBe('changed\n')
  })

  it('rejects reverting the same change twice', () => {
    const project = temp('nioma-rev-p-')
    const backups = temp('nioma-rev-b-')
    const sessions = temp('nioma-rev-s-')
    const filePath = join(project, 'a.txt')
    const backupPath = join(backups, '0.bak')
    writeFileSync(filePath, 'changed\n')
    writeFileSync(backupPath, 'original\n')

    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'do it')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: [{ path: filePath, added: 1, removed: 1, isNew: false, backupPath }],
    })

    const service = new RevertService(log)
    service.revert('default', 't1', filePath, writeGrants(project))
    expect(() => service.revert('default', 't1', filePath, writeGrants(project))).toThrow(
      '该改动已撤销',
    )
  })

  it('fails when the backup is missing for an existing-file change', () => {
    const project = temp('nioma-rev-p-')
    const sessions = temp('nioma-rev-s-')
    const filePath = join(project, 'a.txt')
    writeFileSync(filePath, 'changed\n')

    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'do it')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: [
        { path: filePath, added: 1, removed: 1, isNew: false, backupPath: join(project, 'gone.bak') },
      ],
    })

    const service = new RevertService(log)
    expect(() => service.revert('default', 't1', filePath, writeGrants(project))).toThrow(
      '备份缺失',
    )
  })
})