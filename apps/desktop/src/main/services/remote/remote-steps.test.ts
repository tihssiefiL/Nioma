import { describe, expect, it } from 'vitest'
import type { ToolStep } from '@nioma/protocol'
import { remoteStepInputSummary, toRemoteConversationStep, toRemoteConversationSteps } from './remote-steps'

function step(overrides: Partial<ToolStep> = {}): ToolStep {
  return { id: 's1', name: 'bash', input: {}, status: 'ok', ...overrides }
}

describe('remote conversation steps', () => {
  it('keeps every step instead of truncating to the last 40', () => {
    const steps = Array.from({ length: 57 }, (_, index) =>
      step({ id: `s-${index}`, input: { command: `echo ${index}` }, output: `out-${index}` }),
    )
    const mapped = toRemoteConversationSteps(steps)
    expect(mapped).toHaveLength(57)
    expect(mapped[0]).toMatchObject({ inputSummary: 'echo 0', output: 'out-0' })
    expect(mapped[56]).toMatchObject({ inputSummary: 'echo 56', output: 'out-56' })
  })

  it('summarizes common inputs and exposes truncated output', () => {
    expect(remoteStepInputSummary(step({ name: 'read', input: { path: 'src/app.ts' } }))).toBe('src/app.ts')
    expect(
      remoteStepInputSummary(step({ name: 'edit', input: { path: 'src/app.ts', edits: 3 } })),
    ).toBe('src/app.ts · 3 处')
    expect(remoteStepInputSummary(step({ name: 'grep', input: { pattern: 'TODO' } }))).toBe('TODO')
    expect(remoteStepInputSummary(step({ name: 'web_fetch', input: { url: 'https://nioma.example' } }))).toBe(
      'https://nioma.example',
    )
    const mapped = toRemoteConversationStep(
      step({ name: 'bash', input: { command: 'bun test' }, output: 'x'.repeat(2500), durationMs: 12 }),
    )
    expect(mapped).toMatchObject({ name: 'bash', status: 'ok', inputSummary: 'bun test', durationMs: 12 })
    expect(mapped.output?.length).toBe(2001)
    expect(mapped.output?.endsWith('…')).toBe(true)
  })

  it('never forwards unknown or sensitive input fields', () => {
    const secrets = step({ name: 'bash', input: { secret: 'private', token: 'tok', password: 'pw' } })
    const mapped = toRemoteConversationStep(secrets)
    expect(mapped).toEqual({ name: 'bash', status: 'ok' })
    expect(JSON.stringify(mapped)).not.toContain('private')
    expect(JSON.stringify(mapped)).not.toContain('tok')
    expect(JSON.stringify(mapped)).not.toContain('pw')
  })

  it('redacts credentials in summaries and outputs', () => {
    const mapped = toRemoteConversationStep(
      step({
        name: 'bash',
        input: { command: 'curl -H "Authorization: Bearer secret-token-value" https://example.test' },
        output: 'Authorization: Bearer supersecret\nok',
      }),
    )
    expect(mapped.inputSummary).not.toContain('secret-token-value')
    expect(mapped.output).not.toContain('supersecret')
    expect(mapped.output).toContain('ok')
  })
})
