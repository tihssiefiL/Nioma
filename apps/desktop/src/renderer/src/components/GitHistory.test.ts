import { describe, expect, it } from 'vitest'
import type { GitLogEntry } from '@nioma/protocol'
import { historyRows } from './GitHistory'

function commit(hash: string, ...parents: string[]): GitLogEntry {
  return { hash, parents, short: hash, refs: [], author: '', email: '', at: 0, subject: hash }
}

describe('historyRows', () => {
  it('keeps both sides of a merge connected to their common parent', () => {
    const rows = historyRows([commit('m', 'a', 'b'), commit('a', 'base'), commit('b', 'base'), commit('base')])
    expect(rows[0]?.parents).toEqual([0, 1])
    expect(rows[1]?.through).toEqual([1])
    expect(rows[2]).toMatchObject({ lane: 1, parents: [0], through: [0] })
    expect(rows[3]).toMatchObject({ lane: 0, parents: [], incoming: true, through: [] })
  })
  it('does not draw a connection above an independent branch tip', () => {
    const rows = historyRows([commit('a', 'base'), commit('b', 'base'), commit('base')])
    expect(rows[1]).toMatchObject({ incoming: false, lane: 1, parents: [0] })
  })
})
