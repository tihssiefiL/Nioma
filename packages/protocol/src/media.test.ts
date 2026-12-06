import { describe, expect, it } from 'vitest'
import {
  MEDIA_SCHEME,
  mediaKindFromMime,
  mediaKindFromPath,
  mediaUrlForAttachment,
  mediaUrlForGenerated,
  mediaUrlForProject,
  parseMediaUrl,
} from './media'

describe('mediaKindFromPath', () => {
  it('recognises common image, video and audio extensions', () => {
    expect(mediaKindFromPath('assets/logo.png')).toEqual({ kind: 'image', mimeType: 'image/png' })
    expect(mediaKindFromPath('clip.MP4')).toEqual({ kind: 'video', mimeType: 'video/mp4' })
    expect(mediaKindFromPath('voice.m4a')).toEqual({ kind: 'audio', mimeType: 'audio/mp4' })
    expect(mediaKindFromPath('icon.svg')).toEqual({ kind: 'image', mimeType: 'image/svg+xml' })
  })

  it('returns null for text, binary and extension-less names', () => {
    expect(mediaKindFromPath('src/app.ts')).toBeNull()
    expect(mediaKindFromPath('archive.zip')).toBeNull()
    expect(mediaKindFromPath('Makefile')).toBeNull()
    expect(mediaKindFromPath('.gitignore')).toBeNull()
  })
})

describe('mediaKindFromMime', () => {
  it('classifies by the mime family', () => {
    expect(mediaKindFromMime('IMAGE/PNG')).toEqual({ kind: 'image', mimeType: 'image/png' })
    expect(mediaKindFromMime('video/webm')).toEqual({ kind: 'video', mimeType: 'video/webm' })
    expect(mediaKindFromMime('audio/wav')).toEqual({ kind: 'audio', mimeType: 'audio/wav' })
  })

  it('rejects non-media mime types', () => {
    expect(mediaKindFromMime('text/plain')).toBeNull()
    expect(mediaKindFromMime('application/pdf')).toBeNull()
  })
})

describe('media urls', () => {
  it('round-trips a project file with spaces and unicode in the path', () => {
    const url = mediaUrlForProject('proj-1', 'assets/截图 01.png')
    expect(url.startsWith(`${MEDIA_SCHEME}://project/`)).toBe(true)
    const parsed = parseMediaUrl(url)
    expect(parsed).toEqual({ scope: 'project', segments: ['proj-1', 'assets', '截图 01.png'] })
  })

  it('round-trips generated files and attachments', () => {
    expect(parseMediaUrl(mediaUrlForGenerated('s1', 'out/clip.mp4'))).toEqual({
      scope: 'generated',
      segments: ['s1', 'out', 'clip.mp4'],
    })
    expect(parseMediaUrl(mediaUrlForAttachment('s1', 'a-1'))).toEqual({
      scope: 'attachment',
      segments: ['s1', 'a-1'],
    })
  })

  it('rejects foreign schemes, unknown scopes and missing segments', () => {
    expect(parseMediaUrl('https://example.com/a.png')).toBeNull()
    expect(parseMediaUrl(`${MEDIA_SCHEME}://elsewhere/a/b`)).toBeNull()
    expect(parseMediaUrl(`${MEDIA_SCHEME}://project/only-id`)).toBeNull()
    expect(parseMediaUrl(`${MEDIA_SCHEME}://attachment/s1/a1/extra`)).toBeNull()
    expect(parseMediaUrl('not a url')).toBeNull()
  })
})
