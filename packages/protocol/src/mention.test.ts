import { describe, expect, it } from 'vitest'
import { GENERATED_MENTION_PREFIX, mentionToken, parseMention } from './mention'

describe('mention tokens', () => {
  it('keeps project paths bare so historical text still resolves', () => {
    expect(mentionToken('project', 'src/main.ts')).toBe('src/main.ts')
    expect(parseMention('src/main.ts')).toEqual({ source: 'project', path: 'src/main.ts' })
  })

  it('prefixes generated paths and strips the prefix on parse', () => {
    expect(mentionToken('generated', 'reports/out.md')).toBe('gen:reports/out.md')
    expect(parseMention('gen:reports/out.md')).toEqual({
      source: 'generated',
      path: 'reports/out.md',
    })
  })

  it('round-trips and keeps a bare prefix as an empty generated path', () => {
    expect(parseMention(mentionToken('generated', 'a/b.txt'))).toEqual({
      source: 'generated',
      path: 'a/b.txt',
    })
    expect(parseMention(GENERATED_MENTION_PREFIX)).toEqual({ source: 'generated', path: '' })
  })

  it('only treats the prefix at the start as a scope, case-sensitively', () => {
    expect(parseMention('src/gen:a.txt')).toEqual({ source: 'project', path: 'src/gen:a.txt' })
    expect(parseMention('GEN:a.txt')).toEqual({ source: 'project', path: 'GEN:a.txt' })
  })
})
