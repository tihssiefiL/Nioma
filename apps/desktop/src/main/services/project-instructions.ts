import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Project instructions, concatenated across the bound project roots.
 *
 * One function instead of two call sites: a delegated child session must see
 * exactly the same `NIOMA.md` framing as its parent, otherwise the same repo
 * would behave differently depending on who is doing the work.
 */
export function readProjectInstructions(roots: string[]): string {
  const blocks: string[] = []
  for (const root of roots) {
    const path = join(root, 'NIOMA.md')
    if (!existsSync(path)) continue
    try {
      const text = readFileSync(path, 'utf8').trim()
      if (text) blocks.push(text)
    } catch {
      // Skip unreadable instruction files.
    }
  }
  return blocks.join('\n\n')
}
