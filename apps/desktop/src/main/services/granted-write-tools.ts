import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { constants, existsSync, readFileSync } from 'node:fs'
import { diffLines } from 'diff'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
import type { ChangedFile } from '@nioma/protocol'
import { assertWriteGrant, type WorkspaceGrant } from './workspace'

interface ChangeEntry {
  before: string | null
  after: string
}

export class ChangeCollector {
  private readonly entries = new Map<string, ChangeEntry>()

  track(path: string, before: string | null, after: string): void {
    const existing = this.entries.get(path)
    if (existing) {
      this.entries.set(path, { before: existing.before, after })
    } else {
      this.entries.set(path, { before, after })
    }
  }

  finalize(): ChangedFile[] {
    const files: ChangedFile[] = []

    for (const [path, entry] of this.entries) {
      const parts = diffLines(entry.before ?? '', entry.after)
      let added = 0
      let removed = 0

      for (const part of parts) {
        const count = part.count ?? 0
        if (part.added) added += count
        if (part.removed) removed += count
      }

      if (added === 0 && removed === 0) continue
      files.push({ path, added, removed })
    }

    return files
  }
}

export function createGrantedWriteTool(
  grants: WorkspaceGrant[],
  collector: ChangeCollector,
  pi: PiModule,
): ToolDefinition {
  return pi.createWriteTool('.', {
    operations: {
      writeFile: async (path, content) => {
        assertWriteGrant(path, grants)
        const before = existsSync(path) ? readFileSync(path, 'utf8') : null
        await writeFile(path, content, 'utf8')
        collector.track(path, before, content)
      },
      mkdir: async (dir) => {
        assertWriteGrant(dir, grants)
        await mkdir(dir, { recursive: true })
      },
    },
  })
}

export function createGrantedEditTool(
  grants: WorkspaceGrant[],
  collector: ChangeCollector,
  pi: PiModule,
): ToolDefinition {
  return pi.createEditTool('.', {
    operations: {
      readFile: async (path) => {
        assertWriteGrant(path, grants)
        return readFile(path)
      },
      writeFile: async (path, content) => {
        assertWriteGrant(path, grants)
        const before = existsSync(path) ? readFileSync(path, 'utf8') : null
        await writeFile(path, content, 'utf8')
        collector.track(path, before, content)
      },
      access: async (path) => {
        assertWriteGrant(path, grants)
        await access(path, constants.R_OK | constants.W_OK)
      },
    },
  })
}