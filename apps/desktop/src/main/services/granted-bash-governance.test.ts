import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import { createHostRequest, type ApprovalAnswer, type ApprovalDecision } from '@nioma/protocol'
import { createGrantedBashTool, type BashApprovalInput, type BashGovernance } from './granted-bash'
import { ProcessRegistry } from './process-registry'
import { InteractionBroker } from './interaction-broker'
import type { AuditEntry } from './audit-log'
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

/**
 * README 已声明当前仅支持 macOS：这些用例要求真实 bash 跑完命令并回报
 * POSIX 进程组，Windows 上跳过而不是伪装通过。
 */
const itPosix = it.skipIf(process.platform === 'win32')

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

  itPosix('runs the command after a one-time approval', async () => {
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

  itPosix('records every shell invocation in the process ledger', async () => {
    const { tool, registry, projectDir } = setup('once')

    await run(tool, 'echo hello-ledger')

    const raw = readFileSync((registry as ProcessRegistry).path, 'utf8')
    expect(raw).toContain('start\t')
    expect(raw).toContain(Buffer.from('echo hello-ledger', 'utf8').toString('base64'))
    // Quick commands leave no live group behind.
    expect(registry?.list()).toEqual([])
    void projectDir
  })

  itPosix('keeps ownership of background processes after the shell exits', async () => {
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
/**
 * 「本会话」授权的生命周期，走真实链路：bash 工具 → broker → 允许列表。
 *
 * 这里钉住两条相反方向的行为：
 *   - 授权还在时，相同命令不再打扰用户；
 *   - 授权被撤回后，相同命令**重新弹窗**，而不是把“撤回”当成一次拒绝缓存起来。
 */
describe('session grant lifecycle', () => {
  interface Harness {
    tool: ReturnType<typeof createGrantedBashTool>
    broker: InteractionBroker
    /** 每次真正弹给用户的审批数量（自动放行不算）。 */
    prompts: BashApprovalInput[]
    projectDir: string
  }

  /**
   * 用 broker 充当宿主：审批请求进 broker，用户的决定按队列逐个给出。
   * 决定耗尽后一律拒绝，避免测试卡在等待中。
   */
  function harness(decisions: ApprovalDecision[]): Harness {
    const broker = new InteractionBroker({ emit: () => undefined })
    const prompts: BashApprovalInput[] = []
    const root = projectDir as string

    const governance: BashGovernance = {
      sessionId: 'session-gov',
      runId: 'run-gov',
      registry: registry as ProcessRegistry,
      approve: async (input) => {
        prompts.push(input)
        const interactionId = `i${prompts.length}`
        const assessment = input.assessment
        const rule = assessment?.primary?.rule
        const pending = broker.handleHostRequest(
          createHostRequest(interactionId, 'approval', {
            sessionId: 'session-gov',
            runId: 'run-gov',
            toolName: 'bash',
            command: input.command,
            cwd: input.cwd,
            signature: assessment?.signature ?? `write-scope:${input.writeScope?.root ?? ''}`,
            rule: rule ?? { id: 'sandbox-write-scope', title: '写入授权', reason: '该路径不在授权范围内。' },
            preview: input.preview,
            timeoutMs: 5_000,
          }),
        )
        const decision = decisions.shift() ?? 'deny'
        expect(broker.respond(interactionId, { decision })).toBe(true)
        return (await pending) as ApprovalAnswer
      },
    }

    return {
      tool: createGrantedBashTool(grants(root), pi, governance),
      broker,
      prompts,
      projectDir: root,
    }
  }

  function prepareProject(): string {
    projectDir = mkdtempSync(join(tmpdir(), 'nioma-bash-gov-'))
    configDir = mkdtempSync(join(tmpdir(), 'nioma-bash-cfg-'))
    registry = new ProcessRegistry(join(configDir, 'processes', 'session.tsv'))
    return projectDir
  }

  it('stops asking for the same command while the session grant is alive', async () => {
    const root = prepareProject()
    const { tool, prompts, broker } = harness(['session'])
    mkdirSync(join(root, 'victim'))

    await run(tool, 'rm -rf victim')

    expect(prompts).toHaveLength(1)
    expect(broker.listGrants('session-gov')).toHaveLength(1)
  })

  itPosix('asks again after the grant is revoked instead of denying from memory', async () => {
    const root = prepareProject()
    const { tool, prompts, broker } = harness(['session', 'deny'])

    mkdirSync(join(root, 'victim'))
    await run(tool, 'rm -rf victim')
    expect(prompts).toHaveLength(1)

    const grant = broker.listGrants('session-gov')[0]
    expect(grant).toBeDefined()
    expect(broker.revokeGrant('session-gov', grant!.signature)).toBe(true)
    expect(broker.listGrants('session-gov')).toEqual([])

    // 同一条命令再来一次：必须重新弹窗，而不是凭“撤回”直接拒绝。
    mkdirSync(join(root, 'victim'))
    await expect(run(tool, 'rm -rf victim')).rejects.toThrow('USER_DENIED')

    expect(prompts).toHaveLength(2)
    // 第二次确实被拒绝：撤回没有变成静默放行。
    expect(existsSync(join(root, 'victim'))).toBe(true)
  })

  it('re-asks for the plan after the plan bypass is revoked', async () => {
    const root = prepareProject()
    const { broker } = harness([])

    const pending = broker.handleHostRequest(
      createHostRequest('p1', 'planApproval', {
        sessionId: 'session-gov',
        runId: 'run-gov',
        goal: '删掉临时目录',
        steps: ['删除 victim'],
        scope: [root],
        verification: ['目录不存在'],
        timeoutMs: 5_000,
      }),
    )
    expect(broker.respond('p1', { decision: 'skip-session' })).toBe(true)
    await pending
    expect(broker.isPlanBypassed('session-gov')).toBe(true)

    const revoke = broker.listGrants('session-gov').find((item) => item.kind === 'plan-bypass')
    expect(revoke).toBeDefined()
    expect(broker.revokeGrant('session-gov', revoke!.signature)).toBe(true)

    // 门禁重新要求方案：宿主据此决定下一次是否还要 planApproval。
    expect(broker.isPlanBypassed('session-gov')).toBe(false)
  })
})
