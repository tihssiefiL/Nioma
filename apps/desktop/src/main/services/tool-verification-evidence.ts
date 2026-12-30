/**
 * Round 23.7：工具调用验证证据的结构化提取。
 *
 * 在命令摘要被截断、输出被截断与脱敏之前解析原始命令/输出，但只保存
 * 类别、结果与依据（不保存原始命令、完整脚本正文、输出正文或凭据）。
 *
 * 重点修复：
 * - Bash heredoc / 重定向写入文件也算文件写入证据；
 * - heredoc 之后的独立验证步骤不被截断丢失；
 * - 复合命令不能用整体退出码覆盖子命令结果（支持 `&&` 链、显式 `$?` 标记）；
 * - 先失败后成功的命令不会被后续成功覆盖；
 * - 禁止仅凭任意输出文本中的 pass / test:0 判定通过。
 */
import type {
  ToolExecutionFacts,
  ToolVerificationEvidence,
  VerificationSegmentEvidence,
} from '../../../../../packages/protocol/src/runtime'

type SegmentCategory = ToolVerificationEvidence['segments'][number]['category']

interface ParsedSegment {
  text: string
  separatorBefore: 'start' | ';' | '&&' | '||' | '|' | '\n'
  index: number
}

const SAFE_EXECUTABLE = /^[A-Za-z0-9._-]+$/
const SAFE_LABEL = /^[A-Za-z0-9._-]{1,24}$/

function splitShellCommand(command: string): ParsedSegment[] {
  const segments: ParsedSegment[] = []
  let current = ''
  let separatorBefore: ParsedSegment['separatorBefore'] = 'start'
  let pendingHeredocs: string[] = []
  let inSingle = false
  let inDouble = false
  let parenDepth = 0

  const pushCurrent = (nextSeparator: ParsedSegment['separatorBefore']): void => {
    const trimmed = current.trim()
    if (trimmed) {
      segments.push({ text: trimmed, separatorBefore, index: segments.length })
    }
    current = ''
    separatorBefore = nextSeparator
  }

  const consumeHeredocBodies = (startIndex: number): number => {
    let cursor = startIndex
    for (const delimiter of pendingHeredocs) {
      while (cursor <= command.length) {
        const newline = command.indexOf('\n', cursor)
        const lineEnd = newline < 0 ? command.length : newline
        const rawLine = command.slice(cursor, lineEnd).replace(/\r$/, '')
        if (rawLine.replace(/^\t+/, '') === delimiter) {
          cursor = newline < 0 ? command.length : newline + 1
          break
        }
        if (newline < 0) {
          cursor = command.length
          break
        }
        cursor = newline + 1
      }
    }
    pendingHeredocs = []
    return cursor
  }

  let i = 0
  while (i < command.length) {
    const ch = command[i]!
    const next = command[i + 1]

    if (inSingle) {
      current += ch
      if (ch === "'") inSingle = false
      i += 1
      continue
    }
    if (inDouble) {
      if (ch === '\\' && next) {
        current += ch + next
        i += 2
        continue
      }
      current += ch
      if (ch === '"') inDouble = false
      i += 1
      continue
    }

    if (ch === '\\' && next) {
      current += ch + next
      i += 2
      continue
    }
    if (ch === "'") {
      inSingle = true
      current += ch
      i += 1
      continue
    }
    if (ch === '"') {
      inDouble = true
      current += ch
      i += 1
      continue
    }
    if (ch === '`') {
      current += ch
      i += 1
      continue
    }
    if (ch === '$' && next === '(') {
      parenDepth += 1
      current += ch + next
      i += 2
      continue
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1
      current += ch
      i += 1
      continue
    }
    if (parenDepth > 0) {
      current += ch
      i += 1
      continue
    }

    // Heredoc 开始符 <<（排除 <<< here-string）
    if (ch === '<' && next === '<' && command[i + 2] !== '<') {
      let j = i + 2
      let stripTabs = false
      if (command[j] === '-') {
        stripTabs = true
        j += 1
      }
      while (command[j] === ' ' || command[j] === '\t') j += 1
      let delimiter = ''
      const quote = command[j] === "'" || command[j] === '"' ? command[j] : ''
      if (quote) {
        j += 1
        while (j < command.length && command[j] !== quote) {
          delimiter += command[j]
          j += 1
        }
        if (command[j] === quote) j += 1
      } else {
        while (j < command.length && !/[\s;&|<>()]/.test(command[j]!)) {
          delimiter += command[j]
          j += 1
        }
      }
      if (delimiter && !stripTabs) pendingHeredocs.push(delimiter)
      else if (delimiter) pendingHeredocs.push(delimiter)
      current += command.slice(i, j)
      i = j
      continue
    }

    if (ch === '#' && (current.length === 0 || /\s/.test(current[current.length - 1] ?? ''))) {
      const newline = command.indexOf('\n', i)
      if (newline < 0) break
      i = newline
      continue
    }

    if (ch === '\n') {
      pushCurrent('\n')
      i += 1
      if (pendingHeredocs.length > 0) {
        i = consumeHeredocBodies(i)
      }
      continue
    }
    if (ch === '&' && next === '&') {
      pushCurrent('&&')
      i += 2
      continue
    }
    if (ch === '|' && next === '|') {
      pushCurrent('||')
      i += 2
      continue
    }
    if (ch === ';') {
      pushCurrent(';')
      i += 1
      continue
    }
    if (ch === '|' && next !== '|') {
      pushCurrent('|')
      i += 1
      continue
    }
    current += ch
    i += 1
  }
  pushCurrent(';')
  return segments
}

function stripQuotes(value: string): string {
  return value.replace(/^['"]|['"]$/g, '')
}

function splitWords(text: string): string[] {
  const words: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  const push = (): void => {
    if (current) {
      words.push(current)
      current = ''
    }
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (inSingle) {
      current += ch
      if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '\\' && text[i + 1]) {
        current += text[++i]
        continue
      }
      current += ch
      if (ch === '"') inDouble = false
      continue
    }
    if (ch === '\\' && text[i + 1]) {
      current += text[++i]
      continue
    }
    if (ch === "'") {
      inSingle = true
      current += ch
      continue
    }
    if (ch === '"') {
      inDouble = true
      current += ch
      continue
    }
    if (/\s/.test(ch)) {
      push()
      continue
    }
    current += ch
  }
  push()
  return words.map((word) => stripQuotes(word))
}

function commandWords(text: string): string[] {
  const words = splitWords(text).filter((word) => word.length > 0)
  const out: string[] = []
  for (const word of words) {
    if (/^\d*(?:>>?|<<?|>&|<&)$/.test(word)) continue
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue
    if (['sudo', 'env', 'command', 'time'].includes(word) && out.length === 0) continue
    out.push(word)
  }
  // 过滤被拆成 `2>` + path 之类的重定向碎片。
  return out.filter((word) => !/^\d*(?:>>?|<<?|>&|<&)$/.test(word))
}

function safePath(raw: string): string | undefined {
  let value = stripQuotes(raw).trim()
  if (!value) return undefined
  if (value === '/dev/null' || value === '/dev/stdout' || value === '/dev/stderr') return undefined
  if (value.startsWith('&') || value === '-' || value.startsWith('-')) return undefined
  if (/[$`]/.test(value)) return undefined
  value = value.replace(/\\/g, '/').replace(/^\.\//, '')
  if (value.length > 120) return undefined
  if (value.startsWith('/')) {
    const parts = value.split('/').filter(Boolean)
    return parts.length > 0 ? parts.slice(-2).join('/') : undefined
  }
  if (value.includes('..')) return undefined
  if (!/^[A-Za-z0-9_.\-/]+$/.test(value)) return undefined
  return value
}

function extractWriteTargetsFromRedirection(text: string): string[] {
  const targets: string[] = []
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') inDouble = false
      continue
    }
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === '<' && text[i + 1] === '<') {
      // heredoc header：跳过 `<<-EOF` 片段
      i += 1
      if (text[i + 1] === '-') i += 1
      continue
    }
    if (ch !== '>') continue
    if (text[i + 1] === '&') continue
    let j = i + 1
    if (text[j] === '>') j += 1
    while (text[j] === ' ' || text[j] === '\t') j += 1
    let target = ''
    const quote = text[j] === "'" || text[j] === '"' ? text[j] : ''
    if (quote) {
      j += 1
      while (j < text.length && text[j] !== quote) target += text[j++]
      if (text[j] === quote) j += 1
    } else {
      while (j < text.length && !/[\s;&|<>()]/.test(text[j]!)) target += text[j++]
    }
    const safe = safePath(target)
    if (safe) targets.push(safe)
    i = Math.max(i, j - 1)
  }
  return targets
}

function extractTeeTargets(words: readonly string[]): string[] {
  if (words.length === 0) return []
  const exe = words[0]!.split('/').pop() ?? ''
  if (exe !== 'tee') return []
  const targets: string[] = []
  for (const word of words.slice(1)) {
    if (word.startsWith('-')) continue
    const safe = safePath(word)
    if (safe) targets.push(safe)
  }
  return targets
}

function extractSedWriteTargets(words: readonly string[]): string[] {
  if (words.length === 0) return []
  const exe = words[0]!.split('/').pop() ?? ''
  if (exe !== 'sed') return []
  if (!words.slice(1).some((word) => word === '-i' || word.startsWith('-i'))) return []
  const targets: string[] = []
  for (const word of words.slice(1)) {
    if (word.startsWith('-')) continue
    if (word.includes('/')) {
      const safe = safePath(word)
      if (safe) targets.push(safe)
    }
  }
  return targets
}

const PACKAGE_MANAGERS = new Set(['bun', 'npm', 'pnpm', 'yarn', 'deno'])
const TEST_RUNNERS = new Set(['vitest', 'jest', 'pytest', 'mocha'])

function classifySegment(text: string): {
  category: SegmentCategory
  writeTargets: string[]
  executable: string
  isMarker: boolean
  markerLabel?: string
} {
  const words = commandWords(text)
  const executableRaw = words[0] ?? ''
  const executable = executableRaw.split('/').pop() ?? ''
  const lowerWords = words.map((word) => word.toLowerCase())
  const writeTargets = [
    ...extractWriteTargetsFromRedirection(text),
    ...extractTeeTargets(words),
    ...extractSedWriteTargets(words),
  ]

  const isEcho = executable === 'echo' || executable === 'printf'
  if (isEcho && /(^|[^\\])\$\?/.test(text)) {
    const argsText = text.replace(/^\s*(?:echo|printf)\b/i, '')
    const beforeQuestion = argsText.slice(0, argsText.indexOf('$?'))
    const labelMatch =
      /([A-Za-z0-9_.-]{1,24})\s*[:=]/.exec(beforeQuestion) ??
      /([A-Za-z0-9_.-]{1,24})\s+["']?\s*$/.exec(beforeQuestion)
    const label = labelMatch?.[1]
    if (label && SAFE_LABEL.test(label)) {
      return {
        category: 'other',
        writeTargets,
        executable,
        isMarker: true,
        markerLabel: label,
      }
    }
  }

  let category: SegmentCategory = 'other'
  const hasToken = (token: string): boolean => lowerWords.includes(token)
  const subcommand = lowerWords[1]
  const runScript = subcommand === 'run' ? (lowerWords[2] ?? '') : ''
  const isScriptRunner =
    executable === 'bun' || executable === 'node' || executable === 'tsx' || executable === 'ts-node' || executable === 'deno'
  const evalMode =
    (executable === 'bun' && (hasToken('-e') || hasToken('--eval'))) ||
    ((executable === 'node' || executable === 'deno') && (hasToken('-e') || hasToken('--eval') || hasToken('-p')))
  const scriptArg = words.slice(1).find((word) => !word.startsWith('-')) ?? ''
  const looksLikeVerifyScript =
    Boolean(scriptArg) &&
    /\.(?:[cm]?[jt]sx?)$/i.test(scriptArg) &&
    /(?:^|[\\/._-])(?:test|tests|spec|check|checks|verify|verif|assert|validation|validate)(?:[._-]|$)/i.test(scriptArg)
  const runScriptLooksLikeVerification = /^(?:test|tests|check|checks|verify|verif|typecheck|lint|build)(?:[:._-]|$)/.test(runScript)
  if (
    executable === 'tsc' ||
    (PACKAGE_MANAGERS.has(executable) &&
      (hasToken('tsc') ||
        hasToken('typecheck') ||
        (subcommand === 'run' && /[:_-]?typecheck/.test(runScript)) ||
        (subcommand === 'run' && (hasToken('--noemit') || words.includes('--noEmit')))))
  ) {
    category = 'typecheck'
  } else if (
    TEST_RUNNERS.has(executable) ||
    (executable === 'bun' && subcommand === 'test') ||
    (PACKAGE_MANAGERS.has(executable) &&
      (subcommand === 'test' ||
        (subcommand === 'run' && (/^test/.test(runScript) || /(?:^|[:._-])(?:test|verify|check)(?:[:._-]|$)/.test(runScript)))))
  ) {
    category = 'test'
  } else if (evalMode || (isScriptRunner && looksLikeVerifyScript)) {
    // Round 23.9：`bun -e` / `node -e` 与项目临时/自定义验证脚本（如 .tmpverify/check.ts）属于验证执行；
    // 仅按命令/输出证据判断结果，不把任意执行脚本都当成测试通过。
    category = 'test'
  } else if (
    PACKAGE_MANAGERS.has(executable) &&
    (hasToken('build') ||
      hasToken('lint') ||
      (subcommand === 'run' && (/^build/.test(runScript) || /^lint/.test(runScript))))
  ) {
    category = lowerWords.includes('lint') || /^lint/.test(runScript) ? 'lint' : 'build'
  } else if (hasToken('run') && PACKAGE_MANAGERS.has(executable) && runScriptLooksLikeVerification) {
    category = /typecheck/.test(runScript) ? 'typecheck' : /build/.test(runScript) ? 'build' : /lint/.test(runScript) ? 'lint' : 'test'
  } else if (writeTargets.length > 0) {
    category = 'file-write'
  } else if (executable === 'tsc' || (hasToken('tsc') && PACKAGE_MANAGERS.has(executable))) {
    category = 'typecheck'
  }

  return {
    category,
    writeTargets,
    executable: SAFE_EXECUTABLE.test(executable) ? executable : 'unknown',
    isMarker: false,
  }
}

function parseTestRunnerSummary(output: string | undefined): 'passed' | 'failed' | 'unknown' {
  if (!output) return 'unknown'
  const lines = output.split(/\r?\n/)
  const hasRunnerHeader = lines.some(
    (line) =>
      /^(?:bun test v|vitest(?:\s|$)|jest(?:\s|$)|pytest(?:\s|$))/i.test(line.trim()) ||
      /\bRan \d+ tests? across\b/i.test(line),
  )
  if (!hasRunnerHeader) return 'unknown'
  let passed = 0
  let failed = 0
  let found = false
  for (const line of lines) {
    const passMatch = /^\s*(\d+)\s+pass\s*$/.exec(line)
    if (passMatch) {
      passed += Number(passMatch[1])
      found = true
      continue
    }
    const failMatch = /^\s*(\d+)\s+fail\s*$/.exec(line)
    if (failMatch) {
      failed += Number(failMatch[1])
      found = true
    }
  }
  if (!found) return 'unknown'
  if (failed > 0) return 'failed'
  return passed > 0 ? 'passed' : 'unknown'
}

function parseMarkerOutputs(output: string | undefined, labels: readonly string[]): Map<string, number[]> {
  const values = new Map<string, number[]>()
  if (!output) return values
  const lines = output.split(/\r?\n/).map((line) => line.trim())
  for (const label of labels) {
    if (values.has(label)) continue
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp(`^${escaped}\\s*[:=]\\s*(-?\\d+)$`)
    const found: number[] = []
    for (const line of lines) {
      const match = pattern.exec(line)
      if (match) found.push(Number(match[1]))
    }
    values.set(label, found)
  }
  return values
}

export interface ToolVerificationInput {
  toolName: string
  args: unknown
  result?: unknown
  execution?: ToolExecutionFacts
  /** 工具是否按成功返回（工具整体状态）；复合命令仍需子命令证据。 */
  succeeded?: boolean
}

function extractOutputText(result: unknown): string | undefined {
  if (typeof result === 'string') return result
  if (!result || typeof result !== 'object') return undefined
  const record = result as { content?: unknown; output?: unknown; text?: unknown }
  if (typeof record.text === 'string') return record.text
  if (typeof record.output === 'string') return record.output
  if (typeof record.content === 'string') return record.content
  if (Array.isArray(record.content)) {
    const parts = record.content
      .map((item) => {
        if (typeof item === 'string') return item
        if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
          return (item as { text: string }).text
        }
        return ''
      })
      .filter(Boolean)
    return parts.join('\n')
  }
  return undefined
}

export function deriveToolVerificationEvidence(
  input: ToolVerificationInput,
): ToolVerificationEvidence | undefined {
  const toolName = input.toolName
  const args = (input.args && typeof input.args === 'object' ? input.args : {}) as Record<string, unknown>
  if (toolName === 'write' || toolName === 'edit') {
    const target = typeof args.path === 'string' ? safePath(args.path) : undefined
    const targets = target ? [target] : []
    return {
      source: toolName,
      hasFileWrite: true,
      fileWriteTargets: targets,
      hasTestExecution: false,
      hasTypecheck: false,
      testOutcome: 'not-run',
      typecheckOutcome: 'not-run',
      overallOutcome: 'unknown',
      verificationAfterLastWrite: false,
      segments: [{ category: 'file-write', outcome: 'unknown', basis: 'unknown' }],
    }
  }
  if (toolName !== 'bash' && toolName !== 'shell_run') return undefined
  const command =
    typeof args.command === 'string'
      ? args.command
      : typeof args.cmd === 'string'
        ? args.cmd
        : ''
  if (!command.trim()) return undefined

  const truncatedSummary = /…\s*$/.test(command) && command.length >= 299
  const output = extractOutputText(input.result)
  const exitCode =
    input.execution && typeof input.execution.exitCode === 'number'
      ? input.execution.exitCode
      : input.execution === undefined
        ? undefined
        : null
  const toolSucceeded =
    input.execution?.timedOut === true || input.execution?.cancelled === true
      ? false
      : exitCode !== undefined && exitCode !== null
        ? exitCode === 0
        : input.succeeded
  const overallExitCode =
    exitCode !== undefined && exitCode !== null
      ? exitCode
      : toolSucceeded === true
        ? 0
        : toolSucceeded === false
          ? 1
          : undefined

  const rawSegments = splitShellCommand(command)
  const parsed = rawSegments.map((segment) => ({
    ...segment,
    ...classifySegment(segment.text),
  }))
  const nonMarker = parsed.filter((segment) => !segment.isMarker)
  const markerSegments = parsed.filter((segment) => segment.isMarker)

  const isVerificationCategory = (category: SegmentCategory): boolean =>
    ['test', 'typecheck', 'build', 'lint'].includes(category)
  const writeEvidenceFor = (segment: (typeof parsed)[number]): string[] =>
    isVerificationCategory(segment.category) ? [] : segment.writeTargets
  const writeTargets = [
    ...new Set(parsed.flatMap((segment) => writeEvidenceFor(segment)).filter((target) => target.length > 0)),
  ].slice(0, 8)
  const lastWriteIndex = parsed.reduce(
    (last, segment, index) => (writeEvidenceFor(segment).length > 0 ? index : last),
    -1,
  )

  const labels = markerSegments
    .map((segment) => segment.markerLabel)
    .filter((label): label is string => Boolean(label))
  const markerValues = parseMarkerOutputs(output, labels)
  const markerConsumed = new Map<string, number>()
  const markerOutcomeBySegment = new Map<number, { outcome: 'passed' | 'failed'; basis: 'shell-status-marker' }>()
  for (const marker of markerSegments) {
    if (!marker.markerLabel) continue
    const markerIndex = parsed.findIndex((item) => item.index === marker.index)
    let previousVerificationIndex = -1
    for (let i = markerIndex - 1; i >= 0; i -= 1) {
      const candidate = parsed[i]!
      if (candidate.isMarker) continue
      if (['test', 'typecheck', 'build', 'lint'].includes(candidate.category)) {
        previousVerificationIndex = i
      }
      break
    }
    if (previousVerificationIndex < 0) continue
    const values = markerValues.get(marker.markerLabel) ?? []
    const used = markerConsumed.get(marker.markerLabel) ?? 0
    if (used >= values.length) continue
    markerConsumed.set(marker.markerLabel, used + 1)
    const code = values[used]!
    markerOutcomeBySegment.set(previousVerificationIndex, {
      outcome: code === 0 ? 'passed' : 'failed',
      basis: 'shell-status-marker',
    })
  }

  const testRunnerSummary = parseTestRunnerSummary(output)
  const testSegmentCount = parsed.filter((segment) => segment.category === 'test').length
  const outputLines = (output ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  // Round 23.9：`tsc --noEmit && echo TSC_OK` 这类输出标记，只在紧跟验证子命令且输出确实出现标记时，
  // 作为前一条 && 链验证的通过证据（basis=shell-status-marker），不靠整体退出码猜测。
  const implicitMarkerOutcomes = new Map<number, { outcome: 'passed'; basis: 'shell-status-marker' }>()
  for (let i = 1; i < parsed.length; i += 1) {
    const candidate = parsed[i]!
    if (candidate.isMarker || candidate.separatorBefore !== '&&') continue
    if (candidate.executable !== 'echo' && candidate.executable !== 'printf') continue
    const wordMatch = /^(?:echo|printf)\s+["']?([A-Za-z][A-Za-z0-9_.:-]{2,40})["']?\s*$/.exec(candidate.text)
    if (!wordMatch) continue
    const label = wordMatch[1]!
    if (!outputLines.includes(label)) continue
    let previousVerification = -1
    for (let j = i - 1; j >= 0; j -= 1) {
      const prior = parsed[j]!
      if (prior.isMarker) continue
      if (['test', 'typecheck', 'build', 'lint'].includes(prior.category)) previousVerification = j
      break
    }
    if (previousVerification >= 0) {
      implicitMarkerOutcomes.set(previousVerification, { outcome: 'passed', basis: 'shell-status-marker' })
    }
  }
  const outputIndicatesTestFailure =
    /(?:^|\n)\s*[1-9]\d*\s+fail\b/i.test(output ?? '') ||
    /\(fail\)/i.test(output ?? '') ||
    /\b[1-9]\d*\s+tests?\s+failed\b/i.test(output ?? '') ||
    /AssertionError|expect\(.+?\)\.(?:toBe|toEqual|toContain|toThrow)/i.test(output ?? '')
  const segments: VerificationSegmentEvidence[] = []
  let lastWriteCursor = -1
  const verificationIndexes: number[] = []
  for (let i = 0; i < parsed.length; i += 1) {
    const segment = parsed[i]!
    if (segment.isMarker) continue
    if (writeEvidenceFor(segment).length > 0) lastWriteCursor = i
    if (!['test', 'typecheck', 'build', 'lint'].includes(segment.category)) continue
    verificationIndexes.push(i)
    const marker = markerOutcomeBySegment.get(i)
    let outcome: VerificationSegmentEvidence['outcome'] = 'unknown'
    let basis: VerificationSegmentEvidence['basis'] = 'unknown'
    const implicit = implicitMarkerOutcomes.get(i)
    if (marker) {
      outcome = marker.outcome
      basis = marker.basis
    } else if (implicit) {
      outcome = implicit.outcome
      basis = implicit.basis
    } else if (segment.category === 'test' && testSegmentCount === 1 && testRunnerSummary !== 'unknown') {
      outcome = testRunnerSummary
      basis = 'test-runner-summary'
    } else {
      // 判断是否构成从该子命令开始到结尾的 && 链；或该子命令是唯一/最后一个步骤。
      const laterNonMarker = nonMarker.slice(nonMarker.indexOf(segment) + 1)
      const andChainToEnd =
        laterNonMarker.length === 0 ||
        laterNonMarker.every((next) => next.separatorBefore === '&&')
      if (nonMarker.length === 1) {
        if (overallExitCode !== undefined) {
          outcome = overallExitCode === 0 ? 'passed' : 'failed'
          basis = 'tool-exit-code'
        }
      } else if (andChainToEnd && overallExitCode === 0) {
        outcome = 'passed'
        basis = 'and-chain'
      } else if (
        nonMarker[nonMarker.length - 1] === segment &&
        overallExitCode !== undefined &&
        segment.separatorBefore !== '&&'
      ) {
        outcome = overallExitCode === 0 ? 'passed' : 'failed'
        basis = 'tool-exit-code'
      }
    }
    if (input.execution?.timedOut === true || input.execution?.cancelled === true) {
      if (outcome === 'unknown') {
        outcome = 'failed'
        basis = 'tool-exit-code'
      }
    }
    // 不能仅凭最终退出码 0 认定验证通过：输出中存在明确语法/运行时/断言错误时判失败。
    if (
      outcome === 'passed' &&
      /^(?:\s*error:|[\s\S]*\nerror:)|\b(?:SyntaxError|TypeError|ReferenceError|AssertionError)\b|Expected .* but found|Module not found|Error: Expected|Command exited with code [1-9]/m.test(
        output ?? '',
      )
    ) {
      outcome = 'failed'
      basis = 'tool-exit-code'
    }
    segments.push({
      category: segment.category as SegmentCategory,
      outcome,
      basis,
    })
  }

  // 复合命令里测试失败后又有其他成功命令时，失败不能被后续成功或最后退出码掩盖。
  if (outputIndicatesTestFailure && !segments.some((item) => item.category === 'test' && item.outcome === 'failed')) {
    const candidate =
      segments.find((item) => item.category === 'test' && item.outcome === 'unknown') ??
      segments.find((item) => item.category === 'test')
    if (candidate) {
      candidate.outcome = 'failed'
      candidate.basis = 'test-runner-summary'
    } else if (testSegmentCount > 0) {
      segments.push({ category: 'test', outcome: 'failed', basis: 'test-runner-summary' })
    }
  }
  const outcomeOf = (
    category: 'test' | 'typecheck',
  ): 'passed' | 'failed' | 'unknown' | 'not-run' => {
    const items = segments.filter((segment) => segment.category === category)
    if (items.length === 0) return 'not-run'
    if (items.some((item) => item.outcome === 'failed')) return 'failed'
    if (items.every((item) => item.outcome === 'passed')) return 'passed'
    return 'unknown'
  }
  const testOutcome = outcomeOf('test')
  const typecheckOutcome = outcomeOf('typecheck')
  const allVerification = segments.filter((segment) =>
    ['test', 'typecheck', 'build', 'lint'].includes(segment.category),
  )
  let overallOutcome: ToolVerificationEvidence['overallOutcome'] = 'unknown'
  if (allVerification.some((segment) => segment.outcome === 'failed')) overallOutcome = 'failed'
  else if (allVerification.length > 0 && allVerification.every((segment) => segment.outcome === 'passed')) {
    overallOutcome = 'passed'
  } else if (allVerification.some((segment) => segment.outcome === 'unknown')) {
    overallOutcome = 'unknown'
  }

  const firstVerificationAfterWrite =
    lastWriteIndex < 0
      ? verificationIndexes.length > 0
      : verificationIndexes.some((index) => index > lastWriteIndex)

  return {
    source: toolName,
    hasFileWrite: writeTargets.length > 0 || lastWriteIndex >= 0,
    fileWriteTargets: writeTargets,
    hasTestExecution: testOutcome !== 'not-run',
    hasTypecheck: typecheckOutcome !== 'not-run',
    testOutcome,
    typecheckOutcome,
    overallOutcome,
    verificationAfterLastWrite: firstVerificationAfterWrite,
    segments: segments.slice(0, 24),
    ...(truncatedSummary ? { truncatedSummary: true } : {}),
  }
}
