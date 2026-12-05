import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTwoFilesPatch, diffLines } from 'diff'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
import type { ChangedFile } from '@nioma/protocol'
import { assertWriteGrant, type WorkspaceGrant } from './workspace'

const DIFF_LIMIT = 256_000

interface ChangeEntry {
  before: string | null
  after: string
  isNew: boolean
  backupPath: string | null
}

export class ChangeCollector {
  private readonly entries = new Map<string, ChangeEntry>()
  private backupSeq = 0

  /**
   * @param backupDir When set, the original content of each touched file is
   *   persisted here on first write so the change can be reverted later.
   */
  constructor(private readonly backupDir: string | null = null) {}

  track(path: string, before: string | null, after: string): void {
    const existing = this.entries.get(path)
    if (existing) {
      this.entries.set(path, { ...existing, after })
      return
    }

    let backupPath: string | null = null
    if (before !== null && this.backupDir) {
      mkdirSync(this.backupDir, { recursive: true })
      backupPath = join(this.backupDir, `${this.backupSeq++}.bak`)
      writeFileSync(backupPath, before, 'utf8')
    }

    this.entries.set(path, { before, after, isNew: before === null, backupPath })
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
      const patch = createTwoFilesPatch(path, path, entry.before ?? '', entry.after, '', '', {
        context: 3,
      })
      const diffTruncated = patch.length > DIFF_LIMIT
      files.push({
        path,
        added,
        removed,
        diff: diffTruncated ? patch.slice(0, DIFF_LIMIT) : patch,
        ...(diffTruncated ? { diffTruncated: true } : {}),
        isNew: entry.isNew,
        backupPath: entry.backupPath,
      })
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