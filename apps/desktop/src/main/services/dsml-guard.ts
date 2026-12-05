/**
 * Hard boundary against DeepSeek's native tool-call markup (DSML) leaking
 * into ordinary chat text.
 *
 * Why this exists: the model was trained to emit `<|DSML|calls>...` on
 * action-shaped prompts. Even with a pure-chat system prompt and an empty
 * tools list, the markup still escapes probabilistically — prompt
 * engineering only manages the tendency. This module is the enforced side:
 * the runtime strips the markup on the wire, so the UI, the session log and
 * the persisted history only ever see clean text.
 *
 * Markup shape (as observed leaking):
 *   <|DSML|calls>
 *   <|DSML|invoke name="bash">
 *   <|DSML|parameter name="command" string="true">ls ...</|DSML|parameter>
 *   </|DSML|invoke>
 *   </|DSML|calls>
 */

const OPEN_TAG = '<|DSML|'
const CLOSE_TAG = '</|DSML|'

interface TagHit {
  at: number
  isClose: boolean
  /** Index just past the closing `>` of the tag; -1 while still streaming in. */
  end: number
  /** Tag name between the marker and `>` (e.g. calls / invoke / parameter). */
  name: string
}

/** Longest suffix of `subject` that is a proper prefix of `pattern` (may be ''). */
function suffixPrefixLength(subject: string, pattern: string): number {
  const max = Math.min(subject.length, pattern.length - 1)
  for (let k = max; k > 0; k -= 1) {
    if (subject.slice(-k) === pattern.slice(0, k)) return k
  }
  return 0
}

/**
 * Find the first well-formed DSML tag in `s` at/after `from`. Tags carry
 * optional attributes (`<|DSML|invoke name="bash">`); candidates whose body
 * crosses a newline or contains a second `<` are prose look-alikes.
 */
function firstTag(s: string, from = 0): TagHit | null {
  let cursor = from
  for (;;) {
    const iOpen = s.indexOf(OPEN_TAG, cursor)
    const iClose = s.indexOf(CLOSE_TAG, cursor)
    // '</|DSML|' and '<|DSML|' differ at index 1, so the two searches never
    // overlap; whichever hits first wins.
    if (iOpen === -1 && iClose === -1) return null
    const openFirst = iClose === -1 || (iOpen !== -1 && iOpen < iClose)
    const at = openFirst ? iOpen : iClose
    const marker = openFirst ? OPEN_TAG : CLOSE_TAG
    const bodyStart = at + marker.length
    const gt = s.indexOf('>', bodyStart)
    if (gt === -1) return { at, isClose: !openFirst, end: -1, name: '' }

    const body = s.slice(bodyStart, gt)
    const name = body.split(/\s/, 1)[0] ?? ''
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) || /[\n<]/.test(body)) {
      // E.g. `<|DSML| 玩笑` or `<|DSML|a<b>` — prose that happens to resemble
      // markup; keep scanning from the next character.
      cursor = at + 1
      continue
    }
    return { at, isClose: !openFirst, end: gt + 1, name }
  }
}

/**
 * Streaming-safe DSML scrubber. Feed it every text delta with `push` (the
 * return value is the safe-to-render text for this batch — possibly ''), and
 * call `flush` when the turn ends. Tag boundaries that straddle two deltas
 * are held back until they can be classified.
 */
export class DsmlStreamFilter {
  private buffer = ''
  private suppressing = false
  private suppressName = ''

  push(delta: string): string {
    this.buffer += delta
    return this.drain()
  }

  /** End of turn: release any pending prose; drop an unterminated block. */
  flush(): string {
    if (this.suppressing) {
      // Model emitted an open tag without its matching close (truncated
      // turn): the whole remainder stays swallowed.
      this.buffer = ''
      return ''
    }
    const out = this.buffer
    this.buffer = ''
    return out
  }

  private drain(): string {
    let out = ''

    for (;;) {
      if (!this.suppressing) {
        const hit = firstTag(this.buffer)
        if (!hit) {
          // No markup: release everything except a tail that could still
          // grow into an open/close marker.
          const hold = Math.max(
            suffixPrefixLength(this.buffer, OPEN_TAG),
            suffixPrefixLength(this.buffer, CLOSE_TAG),
          )
          const cut = this.buffer.length - hold
          if (cut > 0) {
            out += this.buffer.slice(0, cut)
            this.buffer = this.buffer.slice(cut)
          }
          return out
        }

        out += this.buffer.slice(0, hit.at)
        if (hit.end === -1) {
          // Tag body still arriving: hold just the tag; the prose before it
          // was already released, so trim the buffer to the tag start —
          // otherwise the next delta re-releases that same prose.
          this.buffer = this.buffer.slice(hit.at)
          return out
        }
        this.buffer = this.buffer.slice(hit.end)

        if (hit.isClose) {
          // Stray close tag outside any block: swallow just the tag.
          continue
        }

        this.suppressing = true
        this.suppressName = hit.name
        continue
      }

      // Suppressing: swallow everything up to the matching close tag.
      const close = `${CLOSE_TAG}${this.suppressName}>`
      const idx = this.buffer.indexOf(close)
      if (idx >= 0) {
        this.buffer = this.buffer.slice(idx + close.length)
        this.suppressing = false
        this.suppressName = ''
        continue
      }
      // Close tag not (yet) present: keep only a tail that may be its
      // prefix; everything before it is absorbed block content.
      const hold = suffixPrefixLength(this.buffer, close)
      this.buffer = hold > 0 ? this.buffer.slice(-hold) : ''
      return out
    }
  }
}

/** Strip complete and unterminated DSML blocks from a finished text. */
export function stripDsmlBlocks(text: string): string {
  const filter = new DsmlStreamFilter()
  return filter.push(text) + filter.flush()
}

/** Tidy the seams a removed block leaves behind (blank-line runs, padding). */
export function tidyStrippedText(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+\n/g, '\n').trimEnd()
}
