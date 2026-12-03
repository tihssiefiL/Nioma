import { describe, expect, it } from 'vitest'
import { IPC } from './channels'

describe('IPC channels', () => {
  it('keeps the ping channel stable', () => {
    expect(IPC.PING).toBe('app:ping')
  })
})
