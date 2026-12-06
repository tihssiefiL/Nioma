import { readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Keeps new UI on the shared kit. Native controls ship with OS/browser styling
 * and a second theme, which is exactly what the kit exists to avoid.
 *
 * `ui/` is exempt because it implements the primitives. A single line can opt
 * out with a `ui-native-allowed: <reason>` comment when a native element is
 * genuinely the right tool (for example a hidden file input).
 */
const SOURCE_ROOT = fileURLToPath(new URL('.', import.meta.url))
const SKIP_DIRECTORIES = new Set(['ui', 'node_modules'])
const SKIP_FILE = /\.(test|spec)\.(ts|tsx)$|\.d\.ts$/
const OPT_OUT = /ui-native-allowed:/

interface Rule {
  id: string
  pattern: RegExp
  hint: string
}

const RULES: Rule[] = [
  { id: 'native-select', pattern: /<select[\s>]/, hint: '改用 ui 的 Select / Cascader / TreeSelect' },
  {
    id: 'native-dialog',
    pattern: /window\.(?:confirm|alert|prompt)\s*\(/,
    hint: '改用 ui 的 confirm() / alert()',
  },
  { id: 'native-checkbox', pattern: /type\s*=\s*["']checkbox["']/, hint: '改用 ui 的 Checkbox' },
  { id: 'native-radio', pattern: /type\s*=\s*["']radio["']/, hint: '改用 ui 的 Radio' },
]

function walk(directory: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue
      files.push(...walk(join(directory, entry.name)))
      continue
    }
    if (!entry.isFile()) continue
    if (SKIP_FILE.test(entry.name)) continue
    if (!['.ts', '.tsx'].includes(extname(entry.name))) continue
    files.push(join(directory, entry.name))
  }
  return files
}

describe('renderer UI controls', () => {
  it('uses the shared kit instead of native controls and blocking dialogs', () => {
    const violations: string[] = []

    for (const file of walk(SOURCE_ROOT)) {
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, index) => {
        if (OPT_OUT.test(line)) return
        for (const rule of RULES) {
          if (rule.pattern.test(line)) {
            violations.push(`${relative(SOURCE_ROOT, file)}:${index + 1} [${rule.id}] ${rule.hint}`)
          }
        }
      })
    }

    expect(violations).toEqual([])
  })
})
