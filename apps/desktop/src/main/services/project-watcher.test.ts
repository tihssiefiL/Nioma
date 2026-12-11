import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { parse, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileChangeNotice } from '@nioma/protocol'
import { ProjectWatcher } from './project-watcher'
import { isFilesystemRoot } from './workspace'

let projectRoot: string | null = null
const watchers: ProjectWatcher[] = []

function createProject(): string {
  projectRoot = mkdtempSync(join(tmpdir(), 'nioma-watch-'))
  mkdirSync(join(projectRoot, 'src'))
  mkdirSync(join(projectRoot, 'node_modules'))
  return projectRoot
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 等到收集目录变更通知，或超时还给 undefined。 */
async function waitForNotice(
  notices: FileChangeNotice[],
  predicate: (notice: FileChangeNotice) => boolean = () => true,
  timeoutMs = 4000,
): Promise<FileChangeNotice | undefined> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const hit = notices.find(predicate)
    if (hit) return hit
    await wait(25)
  }
  return undefined
}

const DEBOUNCE_MS = 20
const ARMING_MS = 150

function startWatcher(root: string): { watcher: ProjectWatcher; notices: FileChangeNotice[] } {
  const notices: FileChangeNotice[] = []
  const watcher = new ProjectWatcher((notice) => notices.push(notice), DEBOUNCE_MS, ARMING_MS)
  watchers.push(watcher)
  watcher.sync([{ id: 'p1', root }])
  return { watcher, notices }
}

afterEach(() => {
  while (watchers.length > 0) watchers.pop()?.dispose()
  if (projectRoot) rmSync(projectRoot, { recursive: true, force: true })
  projectRoot = null
})

describe('ProjectWatcher', () => {
  it('does not mount a recursive watch on a filesystem root', () => {
    // 盘符根（C:\）或文件系统根递归监听一整个卷：事件量与刷新代价不可控，直接跳过。
    // 这里只验证判定函数；跳过监听那一段是它唯一的调用点。
    expect(isFilesystemRoot(parse(tmpdir()).root)).toBe(true)
    expect(isFilesystemRoot(tmpdir())).toBe(false)

    if (process.platform === 'win32') {
      expect(isFilesystemRoot('C:\\')).toBe(true)
      expect(isFilesystemRoot('C:\\Users')).toBe(false)
    }
  })

  it('ignores the replay of past events when the watcher mounts', async () => {
    const root = createProject()
    const { notices } = startWatcher(root)
    await wait(ARMING_MS + 150)

    // macOS FSEvents 在 watch 启动瞬间会重放历史事件；静默窗口必须吞掉它们。
    expect(notices).toHaveLength(0)
  })

  it('notifies when a file is created from outside the app', async () => {
    const root = createProject()
    const { notices } = startWatcher(root)
    await wait(ARMING_MS + 50)

    writeFileSync(join(root, 'src', 'notes.md'), '# hi\n')

    const notice = await waitForNotice(notices)
    expect(notice?.projectId).toBe('p1')
    expect(notice?.paths.some((path) => path.endsWith('notes.md'))).toBe(true)
  })

  it('notifies when a file is deleted from outside the app', async () => {
    const root = createProject()
    writeFileSync(join(root, 'src', 'gone.ts'), 'export const gone = 1\n')
    const { notices } = startWatcher(root)
    await wait(ARMING_MS + 50)

    unlinkSync(join(root, 'src', 'gone.ts'))

    const notice = await waitForNotice(notices)
    expect(notice?.paths.some((path) => path.endsWith('gone.ts'))).toBe(true)
  })

  it('stays quiet for changes inside node_modules', async () => {
    const root = createProject()
    const { notices } = startWatcher(root)
    await wait(ARMING_MS + 50)

    writeFileSync(join(root, 'node_modules', 'churn.js'), 'module.exports = 1\n')
    await wait(400)

    expect(notices).toHaveLength(0)
  })

  it('stops watching a project once it leaves the list', async () => {
    const root = createProject()
    const { watcher, notices } = startWatcher(root)
    await wait(ARMING_MS + 50)

    watcher.sync([]) // 项目被移除
    writeFileSync(join(root, 'after-remove.md'), '# bye\n')
    await wait(400)

    expect(notices).toHaveLength(0)
  })

  it('coalesces a burst of changes into few notices', async () => {
    const root = createProject()
    const { notices } = startWatcher(root)
    await wait(ARMING_MS + 50)

    for (let index = 0; index < 10; index += 1) {
      writeFileSync(join(root, 'src', `burst-${index}.ts`), 'export {}\n')
    }
    await waitForNotice(notices)
    await wait(200)

    // 去抖窗口 20ms：10 次写入不该产生 10 次刷新。
    expect(notices.length).toBeLessThanOrEqual(3)
  })
})
