import { MAX_DRAFT_CHARS, type DraftFileRef, type SessionMode, type UiBootstrap } from '@nioma/protocol'

/**
 * 输入框草稿的分桶键：已存在的会话用自己的 id，还没成会话的输入按模式分桶。
 *
 * 和附件草稿共用同一套键，文本与它旁边的附件永远属于同一个对话；同一模式
 * 下切换会话也不再互相带走半句话，或带走一个只存在于别的项目里的 `@引用`。
 */
export function composerDraftKey(sessionId: string | null, mode: SessionMode): string {
  return sessionId ?? newDraftKey(mode)
}

/** 还没成会话的输入桶：Agent / Chat 各一个，和真实会话 id 不会撞。 */
export function newDraftKey(mode: SessionMode): string {
  return `new:${mode}`
}

/**
 * 首帧草稿：preload 在首次绘制前从主进程同步取到，这里只做一次浅拷贝，
 * 之后的写入都发生在渲染层自己的 atom 里。
 */
export function initialDrafts(bootstrap: UiBootstrap | undefined): Record<string, string> {
  return { ...(bootstrap?.composerDrafts ?? {}) }
}

/** 输入停顿多久之后才落盘：连续打字只会在停手后写一次。 */
export const DRAFT_FLUSH_DELAY_MS = 400

export interface DraftWriter {
  /** 记录一个桶的最新值（空文本表示删除），到点后写主进程。 */
  write(draftKey: string, text: string, files?: DraftFileRef[]): void
  /** 立刻写出所有待写项；切窗口/退出前调用。 */
  flush(): void
}

/**
 * 防抖写盘队列。
 *
 * 主进程每次写入是整个 ui.json 的原子替换，逐键一次 IPC 会让打字变成磁盘风暴；
 * 这里按桶合并最新值，停手 400ms 之后一次性写出。空文本照样发给主进程，
 * 由它删掉那个桶。
 */
export function createDraftWriter(
  save: (draftKey: string, text: string, files?: DraftFileRef[]) => void,
  delayMs: number = DRAFT_FLUSH_DELAY_MS,
): DraftWriter {
  const pending = new Map<string, { text: string; files?: DraftFileRef[] }>()
  let timer: ReturnType<typeof setTimeout> | null = null

  function flush(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (pending.size === 0) return
    for (const [key, draft] of pending) save(key, draft.text, draft.files)
    pending.clear()
  }

  function write(draftKey: string, text: string, files?: DraftFileRef[]): void {
    pending.set(draftKey, { text: text.slice(0, MAX_DRAFT_CHARS), files: files ?? pending.get(draftKey)?.files })
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(flush, delayMs)
  }

  return { write, flush }
}

let writer: DraftWriter | null = null

/** 主进程通道；在没有 preload 的环境（测试、浏览器预览）里是 null。 */
function mainProcessWriter(): DraftWriter | null {
  if (writer) return writer
  if (typeof window === 'undefined') return null
  const setDraft = window.nioma?.ui?.setDraft
  if (!setDraft) return null
  writer = createDraftWriter((key, text, files) => {
    // 写盘是尽力而为：失败只影响重启后能否恢复，不该打断输入。
    void setDraft(key, text, files).catch(() => {})
  })
  return writer
}

/** 把一个桶的新值排进写盘队列；空文本表示删除。 */
export function persistDraft(draftKey: string, text: string, files?: DraftFileRef[]): void {
  mainProcessWriter()?.write(draftKey, text, files)
}

/** 退出或切走之前把待写项刷出去。 */
export function flushDrafts(): void {
  mainProcessWriter()?.flush()
}
