import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionLog } from './session-log'
import { RevertService } from './revert-service'
import { hashContent } from './granted-write-tools'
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
      changes: [
        {
          path: filePath,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath,
          afterHash: hashContent('changed\n'),
        },
      ],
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
      changes: [
        {
          path: filePath,
          added: 1,
          removed: 0,
          isNew: true,
          backupPath: null,
          afterHash: hashContent('fresh\n'),
        },
      ],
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
      changes: [
        {
          path: filePath,
          added: 1,
          removed: 0,
          isNew: false,
          backupPath: null,
          afterHash: hashContent('changed\n'),
        },
      ],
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
      changes: [
        {
          path: filePath,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath,
          afterHash: hashContent('changed\n'),
        },
      ],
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

describe('RevertService safety', () => {
  function setup() {
    const project = temp('nioma-rev-p-')
    const backups = temp('nioma-rev-b-')
    const sessions = temp('nioma-rev-s-')
    return { project, backups, sessions }
  }

  it('reports a conflict instead of overwriting later user edits', () => {
    const { project, backups, sessions } = setup()
    const filePath = join(project, 'a.txt')
    const backupPath = join(backups, '0.bak')
    const afterPath = join(backups, '0.after.bak')
    writeFileSync(backupPath, 'line1\nline2\n')
    writeFileSync(afterPath, 'line1\nline2-agent\n')
    writeFileSync(filePath, 'line1\nline2-agent\nline3-user\n')

    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'do it')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: [
        {
          path: filePath,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath,
          afterBackupPath: afterPath,
          afterHash: hashContent('line1\nline2-agent\n'),
        },
      ],
    })

    const service = new RevertService(log)
    const result = service.revert('default', 't1', filePath, writeGrants(project))
    expect(result.status).toBe('conflict')
    expect(result.conflict?.reason).toBe('modified')
    expect(result.conflict?.diff).toContain('-line3-user')
    expect(result.conflict?.canMerge).toBe(true)
    expect(readFileSync(filePath, 'utf8')).toBe('line1\nline2-agent\nline3-user\n')

    const merged = service.revert('default', 't1', filePath, writeGrants(project), {
      strategy: 'merge',
    })
    expect(merged.status).toBe('reverted')
    expect(readFileSync(filePath, 'utf8')).toBe('line1\nline2\nline3-user\n')
  })

  it('overwrites only when explicitly requested and keeps a snapshot', () => {
    const { project, backups, sessions } = setup()
    const filePath = join(project, 'a.txt')
    const backupPath = join(backups, '0.bak')
    writeFileSync(backupPath, 'original\n')
    writeFileSync(filePath, 'agent\nuser\n')

    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'do it')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: [
        {
          path: filePath,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath,
          afterHash: hashContent('agent\n'),
        },
      ],
    })

    const service = new RevertService(log)
    const result = service.revert('default', 't1', filePath, writeGrants(project), {
      strategy: 'overwrite',
    })
    expect(result.status).toBe('reverted')
    expect(readFileSync(filePath, 'utf8')).toBe('original\n')
    expect(result.snapshotPath && existsSync(result.snapshotPath)).toBe(true)
    expect(readFileSync(result.snapshotPath!, 'utf8')).toBe('agent\nuser\n')
  })

  it('requires confirmation for legacy records without hashes', () => {
    const { project, backups, sessions } = setup()
    const filePath = join(project, 'a.txt')
    const backupPath = join(backups, '0.bak')
    writeFileSync(backupPath, 'original\n')
    writeFileSync(filePath, 'agent\n')

    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'do it')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: [{ path: filePath, added: 1, removed: 1, isNew: false, backupPath }],
    })

    const service = new RevertService(log)
    const preview = service.preview('default', 't1', filePath, writeGrants(project))
    expect(preview.files[0]?.status).toBe('unverified')
    expect(readFileSync(filePath, 'utf8')).toBe('agent\n')
    expect(service.revert('default', 't1', filePath, writeGrants(project)).status).toBe('unverified')
  })

  it('reverts a whole turn atomically when any file conflicts', () => {
    const { project, backups, sessions } = setup()
    const a = join(project, 'a.txt')
    const b = join(project, 'b.txt')
    const backupA = join(backups, '0.bak')
    const backupB = join(backups, '1.bak')
    writeFileSync(backupA, 'a-original\n')
    writeFileSync(backupB, 'b-original\n')
    writeFileSync(a, 'a-agent\n')
    writeFileSync(b, 'b-agent\nuser-edit\n')

    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'do it')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: [
        {
          path: a,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath: backupA,
          afterHash: hashContent('a-agent\n'),
        },
        {
          path: b,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath: backupB,
          afterHash: hashContent('b-agent\n'),
        },
      ],
    })

    const service = new RevertService(log)
    const blocked = service.revertTurn('default', 't1', writeGrants(project))
    expect(blocked.status).toBe('conflict')
    // 预检失败时一个文件都不动。
    expect(readFileSync(a, 'utf8')).toBe('a-agent\n')
    expect(readFileSync(b, 'utf8')).toBe('b-agent\nuser-edit\n')

    const forced = service.revertTurn('default', 't1', writeGrants(project), {
      strategy: 'overwrite',
    })
    expect(forced.status).toBe('reverted')
    expect(readFileSync(a, 'utf8')).toBe('a-original\n')
    expect(readFileSync(b, 'utf8')).toBe('b-original\n')
  })
})


describe('RevertService hidden branches', () => {
  it('can still revert a change from a turn rewound off the current branch', () => {
    const project = temp('nioma-rev-p-')
    const backups = temp('nioma-rev-b-')
    const sessions = temp('nioma-rev-s-')
    const filePath = join(project, 'a.txt')
    const backupPath = join(backups, '0.bak')
    writeFileSync(backupPath, 'original\n')
    writeFileSync(filePath, 'changed\n')

    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'do it')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: [
        {
          path: filePath,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath,
          afterHash: hashContent('changed\n'),
        },
      ],
    })
    log.appendBranch('default', null, 't1')

    expect(log.getTurn('default', 't1')).toBeUndefined()
    expect(log.getTurnIncludingHidden('default', 't1')?.changes).toHaveLength(1)

    const service = new RevertService(log)
    const result = service.revert('default', 't1', filePath, writeGrants(project))
    expect(result.status).toBe('reverted')
    expect(readFileSync(filePath, 'utf8')).toBe('original\n')
    expect(log.getTurnIncludingHidden('default', 't1')?.changes[0]?.reverted).toBe(true)
  })
})

describe('RevertService workspace checkpoints', () => {
  it('restores a checkpoint by reverting that turn and later turns in reverse order', () => {
    const project = temp('nioma-rev-p-')
    const backups = temp('nioma-rev-b-')
    const sessions = temp('nioma-rev-s-')
    const filePath = join(project, 'a.txt')
    const backup1 = join(backups, '1.bak')
    const backup2 = join(backups, '2.bak')
    writeFileSync(backup1, 'v0\n')
    writeFileSync(backup2, 'v1\n')
    writeFileSync(filePath, 'v2\n')

    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'round 1')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: [
        {
          path: filePath,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath: backup1,
          afterHash: hashContent('v1\n'),
        },
      ],
    })
    log.appendTurnStart('default', 't2', 'round 2')
    log.appendTurnEnd('default', {
      id: 't2',
      text: 'done',
      status: 'done',
      changes: [
        {
          path: filePath,
          added: 1,
          removed: 1,
          isNew: false,
          backupPath: backup2,
          afterHash: hashContent('v2\n'),
        },
      ],
    })

    const service = new RevertService(log)
    const toSecond = service.restoreCheckpoint('default', 't2', writeGrants(project))
    expect(toSecond.status).toBe('restored')
    expect(toSecond.restoredTurnIds).toEqual(['t2'])
    expect(readFileSync(filePath, 'utf8')).toBe('v1\n')

    const toFirst = service.restoreCheckpoint('default', 't1', writeGrants(project))
    expect(toFirst.status).toBe('restored')
    expect(readFileSync(filePath, 'utf8')).toBe('v0\n')

    // 全部改动已还原后再次恢复是 nothing，不重复写盘。
    const again = service.restoreCheckpoint('default', 't1', writeGrants(project))
    expect(again.status).toBe('nothing')
  })

  it('does not touch any file when a checkpoint conflicts with later user edits', () => {
    const project = temp('nioma-rev-p-')
    const backups = temp('nioma-rev-b-')
    const sessions = temp('nioma-rev-s-')
    const a = join(project, 'a.txt')
    const b = join(project, 'b.txt')
    const backupA = join(backups, 'a.bak')
    const backupB = join(backups, 'b.bak')
    const afterB = join(backups, 'b.after.bak')
    writeFileSync(backupA, 'a0\n')
    writeFileSync(backupB, 'b0\n')
    writeFileSync(afterB, 'b1\n')
    writeFileSync(a, 'a1\n')
    writeFileSync(b, 'b1\nuser\n')

    const log = new SessionLog(sessions)
    log.appendTurnStart('default', 't1', 'round 1')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'done',
      status: 'done',
      changes: [
        { path: a, added: 1, removed: 1, isNew: false, backupPath: backupA, afterHash: hashContent('a1\n') },
        { path: b, added: 1, removed: 1, isNew: false, backupPath: backupB, afterBackupPath: afterB, afterHash: hashContent('b1\n') },
      ],
    })

    const service = new RevertService(log)
    const blocked = service.restoreCheckpoint('default', 't1', writeGrants(project))
    expect(blocked.status).toBe('conflict')
    expect(blocked.files).toHaveLength(1)
    expect(blocked.files[0]?.path).toBe(b)
    // 预检失败时一个文件都不动。
    expect(readFileSync(a, 'utf8')).toBe('a1\n')
    expect(readFileSync(b, 'utf8')).toBe('b1\nuser\n')

    const forced = service.restoreCheckpoint('default', 't1', writeGrants(project), {
      strategy: 'merge',
    })
    expect(forced.status).toBe('restored')
    expect(readFileSync(a, 'utf8')).toBe('a0\n')
    expect(readFileSync(b, 'utf8')).toBe('b0\nuser\n')
  })
})
