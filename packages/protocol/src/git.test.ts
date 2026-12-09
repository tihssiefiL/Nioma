import { describe, expect, it } from 'vitest'
import {
  assertGitPreferences,
  DEFAULT_GIT_PREFERENCES,
  GIT_CUSTOM_INSTRUCTIONS_LIMIT,
  GIT_SUBJECT_LIMIT_MAX,
  GIT_SUBJECT_LIMIT_MIN,
  sanitizeGitPreferences,
} from './git'

describe('sanitizeGitPreferences', () => {
  it('falls back to defaults for missing or broken input', () => {
    expect(sanitizeGitPreferences(undefined)).toEqual(DEFAULT_GIT_PREFERENCES)
    expect(sanitizeGitPreferences('nope')).toEqual(DEFAULT_GIT_PREFERENCES)
    expect(sanitizeGitPreferences({ conventional: 'yes', language: 'fr' })).toEqual(
      DEFAULT_GIT_PREFERENCES,
    )
  })

  it('keeps valid fields and drops out-of-range ones', () => {
    const prefs = sanitizeGitPreferences({
      conventional: false,
      language: 'en',
      subjectLimit: 300,
      pullStrategy: 'rebase',
      customInstructions: 'x'.repeat(GIT_CUSTOM_INSTRUCTIONS_LIMIT + 50),
      messageChannelId: 'channel-1',
      messageModelId: 'model-1',
    })
    expect(prefs.conventional).toBe(false)
    expect(prefs.language).toBe('en')
    // 越界值回落默认，而不是把坏值带进提示词。
    expect(prefs.subjectLimit).toBe(DEFAULT_GIT_PREFERENCES.subjectLimit)
    expect(prefs.pullStrategy).toBe('rebase')
    expect(prefs.customInstructions).toHaveLength(GIT_CUSTOM_INSTRUCTIONS_LIMIT)
    expect(prefs.messageChannelId).toBe('channel-1')
    expect(prefs.messageModelId).toBe('model-1')
  })

  it('drops empty channel ids so they do not shadow the automatic pick', () => {
    const prefs = sanitizeGitPreferences({ messageChannelId: '', messageModelId: '' })
    expect(prefs.messageChannelId).toBeUndefined()
    expect(prefs.messageModelId).toBeUndefined()
  })
})

describe('assertGitPreferences', () => {
  it('accepts a complete default object', () => {
    expect(assertGitPreferences(DEFAULT_GIT_PREFERENCES)).toEqual(DEFAULT_GIT_PREFERENCES)
  })

  it('rejects malformed writes instead of silently defaulting', () => {
    expect(() => assertGitPreferences(null)).toThrow('无效的 Git 偏好')
    expect(() => assertGitPreferences({ language: 'fr' })).toThrow('无效的提交信息语言')
    expect(() => assertGitPreferences({ pullStrategy: 'squash' })).toThrow('无效的拉取策略')
    expect(() => assertGitPreferences({ subjectLimit: GIT_SUBJECT_LIMIT_MIN - 1 })).toThrow(
      `标题长度需要在 ${GIT_SUBJECT_LIMIT_MIN}–${GIT_SUBJECT_LIMIT_MAX} 之间`,
    )
    expect(() => assertGitPreferences({ subjectLimit: 42.5 })).toThrow('标题长度')
    expect(() =>
      assertGitPreferences({ customInstructions: 'x'.repeat(GIT_CUSTOM_INSTRUCTIONS_LIMIT + 1) }),
    ).toThrow('补充规范')
  })
})
