import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import { createGrantedBashTool, type BashApprovalInput, type BashGovernance } from './granted-bash'
import { ProcessRegistry } from './process-registry'
import type { AuditEntry } from './audit-log'
import type { ApprovalDecision } from '@nioma/protocol'
import type { WorkspaceGrant } from './workspace'

let projectDir: string | null = null
let configDir: string | null = null
let registry: ProcessRegistry | null = null

function grants(root: string): WorkspaceGrant[] {
  return [{ root, mode: 'write', source: 'project', grantedAt: Date.now() }]
}

function setup(decision: ApprovalDecision) {
  projectDir = mkdtempSync(join(tmpdir(), 'nioma-bash-gov-'))
  // Deliberately outside the workspace: registration runs in the outer
  // (unsandboxed) shell, so the ledger dir needs no sandbox write allowance.
  configDir = mkdtempSync(join(tmpdir(), 'nioma-bash-cfg-'))
  registry = new ProcessRegistry(join(configDir, 'processes', 'session.tsv'))

  const approvals: BashApprovalInput[] = []
  const audits: AuditEntry[] = []
  const governance: BashGovernance = {
    sessionId: 'session-gov',
    runId: 'run-gov',
    registry,
    audit: (entry) => audits.push(entry),
    approve: async (input) => {
      approvals.push(input)
      return { decision, source: 'user' }
    },
  }

  return {
    tool: createGrantedBashTool(grants(projectDir), pi, governance),
    approvals,
    audits,
    projectDir,
    registry,
  }
}

afterEach(() => {
  // Never leave a background process behind, even when an assertion fails.
  if (registry) {
    for (const pgid of registry.ownedPgids()) registry.killOwnedGroup(pgid, 'SIGKILL')
  }
  registry = null
  if (projectDir) rmSync(projectDir, { recursive: true, force: true })
  if (configDir) rmSync(configDir, { recursive: true, force: true })
  projectDir = null
  configDir = null
})

function run(tool: ReturnType<typeof createGrantedBashTool>, command: string) {
  return tool.execute('t1', { command }, undefined, undefined, undefined as never)
}

describe('bash governance', () => {
  it('blocks a user-denied command and keeps the files intact', async () => {
    const { tool, approvals, audits, projectDir } = setup('deny')
    mkdirSync(join(projectDir as string, 'victim'))
    writeFileSync(join(projectDir as string, 'victim', 'data.txt'), 'important')

    await expect(run(tool, 'rm -rf victim')).rejects.toThrow('USER_DENIED')

    expect(existsSync(join(projectDir as string, 'victim', 'data.txt'))).toBe(true)
    expect(approvals).toHaveLength(1)
    expect(approvals[0]?.preview.join('\n')).toContain('victim')
    expect(audits.at(-1)?.decision).toBe('denied-user')
    expect(audits.at(-1)?.ruleId).toBe('rm-recursive')
  })

  it('runs the command after a one-time approval', async () => {
    const { tool, audits, projectDir } = setup('once')
    mkdirSync(join(projectDir as string, 'victim'))

    await run(tool, 'rm -rf victim')

    expect(existsSync(join(projectDir as string, 'victim'))).toBe(false)
    expect(audits.at(-1)?.decision).toBe('approved-once')
  })

  it('refuses deny-listed commands without asking the user', async () => {
    const { tool, approvals, audits } = setup('once')

    await expect(run(tool, 'sudo ls')).rejects.toThrow('BLOCKED_COMMAND')
    expect(approvals).toHaveLength(0)
    expect(audits.at(-1)?.decision).toBe('denied-policy')
  })

  it('records every shell invocation in the process ledger', async () => {
    const { tool, registry, projectDir } = setup('once')

    await run(tool, 'echo hello-ledger')

    const raw = readFileSync((registry as ProcessRegistry).path, 'utf8')
    expect(raw).toContain('start\t')
    expect(raw).toContain(Buffer.from('echo hello-ledger', 'utf8').toString('base64'))
    // Quick commands leave no live group behind.
    expect(registry?.list()).toEqual([])
    void projectDir
  })

  it('keeps ownership of background processes after the shell exits', async () => {
    const { tool, registry } = setup('once')

    await run(tool, 'sleep 30 & echo started')

    const groups = (registry as ProcessRegistry).ownedPgids()
    expect(groups.length).toBeGreaterThan(0)
    expect(registry?.isOwnedPgid(groups[0] as number)).toBe(true)

    // Cleanup must only ever touch ledger groups.
    expect((registry as ProcessRegistry).killOwnedGroup(groups[0] as number, 'SIGKILL')).toBe(true)
    // SIGKILL is async: the group stays signalable until the kernel reaps it.
    const deadline = Date.now() + 3000
    while ((registry as ProcessRegistry).ownedPgids().length > 0 && Date.now() < deadline) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
    }
    expect((registry as ProcessRegistry).ownedPgids()).toEqual([])
  })

  it('does not ask for ordinary commands', async () => {
    const { tool, approvals, audits } = setup('deny')
    await run(tool, 'echo fine')
    expect(approvals).toHaveLength(0)
    expect(audits).toHaveLength(0)
  })
})