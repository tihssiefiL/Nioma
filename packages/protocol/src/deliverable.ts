/**
 * 交付物：模型显式声明「这次交付了什么」，与改动流（ChangedFile）互为对照。
 *
 * 改动流回答「动了哪些文件」，交付物回答「其中哪些是这次任务的成果」。两者必须
 * 分开：一次调试会改很多文件，但只有一部分算交付；反过来，声明的文件也可能根本
 * 没被改动（模型记错了，或工具失败了）。对账由宿主完成，不靠模型自我评价。
 *
 * 第二十三轮第三阶段：交付物区分来源——`model` 是模型通过 present 主动声明，
 * `host` 是宿主根据真实文件改动/工具成功证据确定性识别。预算耗尽或模型漏报时
 * 宿主识别仍能给出可核对的交付清单，但绝不伪造模型回答或测试通过证据。
 */

export type DeliverableSource = 'model' | 'host'

export interface TurnDeliverable {
  /** 文件路径：项目相对路径或绝对路径都接受，对账时统一规范化。 */
  path: string
  /** 一句话说明这个文件交付了什么。 */
  note: string
  /** 来源：模型主动声明或宿主确定性识别；旧记录缺省按模型声明解释。 */
  source?: DeliverableSource
}

/**
 * 对账结果：
 * - `matched` 声明了且确实改动；
 * - `declared-only` 声明了但这一轮没有改动记录（可能没改成，或路径写错）；
 * - `changed-only` 改了但没声明（调试副产物，或漏报）；
 * - `host-identified` 宿主根据真实改动/工具证据识别、模型未声明的交付物。
 *
 * 没有「验证状态」这一档：验证要么有工具结果，要么没有，不该用声明推断。
 */
export type DeliverableStatus = 'matched' | 'declared-only' | 'changed-only' | 'host-identified'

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
  /** 宿主确定性识别（模型未声明）的交付物数量。 */
  hostIdentified: number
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

export interface HostDeliverableChange {
  path: string
  added?: number
  removed?: number
  isNew?: boolean
}

export interface HostDeliverableOptions {
  /** 已被模型声明覆盖的路径：宿主只补充模型未覆盖的真实改动。 */
  excludePaths?: readonly string[]
  /** 真实验证命令结果；只有明确通过时才会写入说明，绝不推断未运行。 */
  verification?: 'passed' | 'failed' | 'not-run'
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/**
 * 由宿主根据真实文件改动生成确定性交付物清单（source='host'）。
 *
 * 只使用调用方传入的真实 ChangedFile / 工具改动证据，不读取模型自述、不猜测
 * 任务意图、不写测试结果。说明文字是固定模板，避免宿主“替模型编说明”。
 */
export function deriveHostDeliverables(
  changes: readonly HostDeliverableChange[] | undefined,
  options: HostDeliverableOptions = {},
): TurnDeliverable[] {
  const excluded = new Set(
    (options.excludePaths ?? []).map((path) => normalizeDeliverablePath(path)).filter(Boolean),
  )
  const seen = new Set<string>()
  const out: TurnDeliverable[] = []
  for (const change of changes ?? []) {
    const path = normalizeDeliverablePath(typeof change.path === 'string' ? change.path : '')
    if (!path || seen.has(path) || excluded.has(path)) continue
    seen.add(path)
    const added = nonNegativeInteger(change.added)
    const removed = nonNegativeInteger(change.removed)
    const kind = change.isNew ? '新增文件' : '修改文件'
    const detail = change.isNew ? `+${added} 行` : `+${added}/-${removed} 行`
    const verification = options.verification === 'passed' ? '；最近一次验证通过' : ''
    out.push({
      path,
      note: `${kind}（${detail}）${verification}`,
      source: 'host',
    })
    if (out.length >= MAX_DELIVERABLES) break
  }
  return out
}

/**
 * 把模型声明与宿主识别清单合并成一份可对账列表。
 *
 * 模型显式声明优先保留自己的说明；宿主只补充模型没有声明的真实改动。这样
 * 既不会覆盖模型的交付说明，也不会因为模型没调用 present 就丢掉真实交付记录。
 */
export function mergeDeliverables(
  declared: readonly TurnDeliverable[] | undefined,
  hostIdentified: readonly TurnDeliverable[] | undefined,
): TurnDeliverable[] {
  const out: TurnDeliverable[] = []
  const seen = new Set<string>()
  const add = (item: TurnDeliverable, source: DeliverableSource): void => {
    const path = normalizeDeliverablePath(typeof item.path === 'string' ? item.path : '')
    if (!path || seen.has(path) || out.length >= MAX_DELIVERABLES) return
    seen.add(path)
    out.push({
      path: item.path,
      note: typeof item.note === 'string' ? item.note : '',
      source: item.source ?? source,
    })
  }
  for (const item of declared ?? []) add(item, 'model')
  for (const item of hostIdentified ?? []) add(item, 'host')
  return out
}

/**
 * 把声明与改动做交叉核对。
 *
 * 纯函数：宿主用它做核对，界面用它渲染摘要，两边口径一致。模型声明与宿主识别
 * 分开统计：宿主清单不会掩盖模型漏报，但真实改动也不会因为没声明而丢失。
 */
export function checkDeliverables(
  deliverables: readonly TurnDeliverable[] | undefined,
  changes:
    | readonly { path: string; added: number; removed: number }[]
    | undefined,
): DeliverableReport {
  const declared = new Map<string, TurnDeliverable>()
  const host = new Map<string, TurnDeliverable>()
  for (const item of deliverables ?? []) {
    const path = typeof item?.path === 'string' ? item.path : ''
    const normalized = normalizeDeliverablePath(path)
    if (!normalized) continue
    if (item.source === 'host') {
      if (!host.has(normalized) && host.size >= MAX_DELIVERABLES) continue
      host.set(normalized, {
        path: normalized,
        note: typeof item.note === 'string' ? item.note : '',
        source: 'host',
      })
      continue
    }
    // 同一路径重复声明时保留最后一次的说明：与 `present` 工具的覆盖语义一致，
    // 模型修改措辞后重提，看到的应该是新说法。
    if (!declared.has(normalized) && declared.size >= MAX_DELIVERABLES) continue
    declared.set(normalized, {
      path: normalized,
      note: typeof item.note === 'string' ? item.note : '',
      source: 'model',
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

  let hostIdentified = 0
  for (const [path, item] of host) {
    const index = (changes ?? []).findIndex(
      (change, position) =>
        !matchedChanges.has(position) && samePath(path, normalizeDeliverablePath(change.path)),
    )
    let added: number | undefined
    let removed: number | undefined
    if (index >= 0) {
      matchedChanges.add(index)
      added = (changes ?? [])[index]?.added ?? 0
      removed = (changes ?? [])[index]?.removed ?? 0
    }
    hostIdentified += 1
    items.push({
      path,
      ...(item.note ? { note: item.note } : {}),
      status: 'host-identified',
      ...(added !== undefined ? { added } : {}),
      ...(removed !== undefined ? { removed } : {}),
    })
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

  return { items, matched, declaredOnly, changedOnly, hostIdentified }
}
