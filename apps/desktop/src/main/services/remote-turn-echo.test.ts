import { describe, expect, it } from 'vitest'
import type { AttachmentInfo, RuntimeEvent } from '@nioma/protocol'
import { buildRunSnapshot, RunSnapshotStore } from './run-snapshot'
import { applyEvent, createSessionChat, markLoaded } from '../../renderer/src/lib/chat-reducer'

const image: AttachmentInfo = {
  id: 'img', name: 'photo.png', mimeType: 'image/png', size: 512,
  kind: 'image', source: 'upload', createdAt: 10,
}
const turn = { id: 'r', input: '请看这张图片', attachments: [image], modelId: 'model' }
const base = { kind: 'event', sessionId: 's', runId: turn.id } as const
const started: RuntimeEvent = { ...base, type: 'run.started', startedAt: 100 }
const delta: RuntimeEvent = { ...base, type: 'run.delta', seq: 0, delta: { type: 'text', text: '收到' } }

describe('mobile message echo in an already loaded desktop conversation', () => {
  it('keeps the image and text when startRun resolves before run.started', () => {
    const snapshots = new RunSnapshotStore()
    const echo = buildRunSnapshot('s', turn, snapshots.forSession('s'))
    const events: RuntimeEvent[] = [echo, started, delta, { ...base, type: 'run.finished', status: 'done', text: '收到' }]
    const state = events.reduce(applyEvent, markLoaded(createSessionChat()))
    expect(state.messages).toMatchObject([
      { role: 'user', text: turn.input, attachments: [image] },
      { role: 'assistant', text: '收到', status: 'done' },
    ])
  })

  it('preserves early deltas and does not duplicate messages on recovery', () => {
    const snapshots = new RunSnapshotStore()
    snapshots.observe(started)
    snapshots.observe(delta)
    const echo = buildRunSnapshot('s', turn, snapshots.forSession('s'))
    const state = [started, delta, echo, echo].reduce(applyEvent, markLoaded(createSessionChat()))
    expect(state.messages).toMatchObject([
      { role: 'user', text: turn.input, attachments: [image] },
      { role: 'assistant', text: '收到', startedAt: 100 },
    ])
  })
})
