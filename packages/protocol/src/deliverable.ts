/**
 * 交付物：模型显式声明「这次交付了什么」，与改动流（ChangedFile）互为对照。
 *
 * 改动流回答「动了哪些文件」，交付物回答「其中哪些是这次任务的成果」。两者必须
 * 分开：一次调试会改很多文件，但只有一部分算交付；反过来，声明的文件也可能根本
 * 没被改动（模型记错了，或工具失败了）。对账由宿主完成，不靠模型自我评价。
 */

export interface TurnDeliverable {
  /** 文件路径：项目相对路径或绝对路径都接受，对账时统一规范化。 */
  path: string
  /** 一句话说明这个文件交付了什么。 */
  note: string
}

/**
 * 对账结果：
 * - `matched` 声明了且确实改动；
 * - `declared-only` 声明了但这一轮没有改动记录（可能没改成，或路径写错）；
 * - `changed-only` 改了但没声明（调试副产物，或漏报）。
 *
 * 没有「验证状态」这一档：验证要么有工具结果，要么没有，不该用声明推断。
 */
export type DeliverableStatus = 'matched' | 'declared-only' | 'changed-only'

export interface DeliverableCheck {
  path: string
  note?: string
  status: DeliverableStatus
  added?: number
  removed?: number
}

export interface DeliverableReport {
  items: DeliverableCheck[]
  matched: number
  declaredOnly: number
  changedOnly: number
}

/** 声明项上限，防止一次任务塞进无界文本（与工具侧的限制一致）。 */
export const MAX_DELIVERABLES = 30

/** 路径规范化：统一分隔符、去掉 `./` 前缀与重复斜杠、去掉尾斜杠。 */
export function normalizeDeliverablePath(path: string): string {
  const unified = path.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  const withoutDot = unified.replace(/^\.\//, '')
  const trimmed = withoutDot.length > 1 ? withoutDot.replace(/\/+$/, '') : withoutDot
  return trimmed
}

/**
 * 声明路径与实际改动路径是否指同一个文件。
 *
 * 模型通常写项目相对路径（`src/a.ts`），改动流记的是绝对路径，所以除了完全
 * 相等，还要接受「实际路径以声明路径结尾」——按路径段边界比较，避免 `a.ts`
 * 命中 `data.ts`。反过来的情况（声明绝对、改动相对）同样成立。
 */
function samePath(declared: string, actual: string): boolean {
  if (declared === actual) return true
  const shorter = declared.length <= actual.length ? declared : actual
  const longer = declared.length <= actual.length ? actual : declared
  return longer.endsWith(`/${shorter}`)
}

/**
 * 把声明与改动做交叉核对。
 *
 * 纯函数：宿主用它做核对，界面用它渲染摘要，两边口径一致。
 */
export function checkDeliverables(
  deliverables: readonly TurnDeliverable[] | undefined,
  changes:
    | readonly { path: string; added: number; removed: number }[]
    | undefined,
): DeliverableReport {
  const declared = new Map<string, TurnDeliverable>()
  for (const item of deliverables ?? []) {
    const path = typeof item?.path === 'string' ? item.path : ''
    const normalized = normalizeDeliverablePath(path)
    if (!normalized) continue
    // 同一路径重复声明时保留最后一次的说明：与 `present` 工具的覆盖语义一致，
    // 模型修改措辞后重提，看到的应该是新说法。
    if (!declared.has(normalized) && declared.size >= MAX_DELIVERABLES) continue
    declared.set(normalized, {
      path: normalized,
      note: typeof item.note === 'string' ? item.note : '',
    })
  }

  const items: DeliverableCheck[] = []
  const matchedChanges = new Set<number>()
  let matched = 0
  let declaredOnly = 0

  for (const [path, item] of declared) {
    const index = (changes ?? []).findIndex(
      (change, position) =>
        !matchedChanges.has(position) && samePath(path, normalizeDeliverablePath(change.path)),
    )
    if (index >= 0) {
      matchedChanges.add(index)
      const change = (changes ?? [])[index]
      matched += 1
      items.push({
        path,
        ...(item.note ? { note: item.note } : {}),
        status: 'matched',
        added: change?.added ?? 0,
        removed: change?.removed ?? 0,
      })
      continue
    }
    declaredOnly += 1
    items.push({ path, ...(item.note ? { note: item.note } : {}), status: 'declared-only' })
  }

  let changedOnly = 0
  for (const [position, change] of (changes ?? []).entries()) {
    if (matchedChanges.has(position)) continue
    changedOnly += 1
    items.push({
      path: normalizeDeliverablePath(change.path),
      status: 'changed-only',
      added: change.added,
      removed: change.removed,
    })
  }

  return { items, matched, declaredOnly, changedOnly }
}
