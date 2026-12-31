/**
 * Round 24.3.1.1：受限解释器（OS 级进程隔离不可用时的安全行为验证方案）。
 *
 * 为什么需要它：当宿主禁止嵌套 sandbox-exec（`sandbox_apply: Operation not
 * permitted` / exit 71）或平台没有可用 OS 沙箱时，绝对不允许回退到宿主机
 * 裸跑 bun。受限解释器提供另一条**可验证的业务规则行为测试**路径：
 *
 * 1. 源码审查：TypeScript 转 CJS 后，剥掉字符串/注释再扫描危险标识符
 *    （process / Bun / globalThis / eval / Function / prototype / fetch /
 *    require / 动态 import 等）；`require` 只允许字符串字面量，且模块解析
 *    仅限 'bun:test' 与当前工作区内的相对模块；
 * 2. 无宿主能力执行：在 Node/Bun 的 `node:vm` 上下文中执行，上下文以
 *    `Object.create(null)` 创建且 `codeGeneration: { strings: false, wasm: false }`，
 *    不注入任何宿主函数/对象（无 process / require / fs / fetch / 定时器）；
 * 3. 结果管线自持：bootstrap 在闭包里捕获 JSON/Object 内建与结果对象，
 *    模型代码无法借原型污染伪造通过计数；
 * 4. 真实行为验证：内置 `bun:test` 兼容垫片（describe/it/expect 含 toBe /
 *    toEqual / toThrow(RangeError) 等），在隔离上下文中真实执行可信测试集与
 *    模型源码，产出真实 passed/failed 计数（不是字符串匹配）；
 * 5. 资源限制：整体超时（vm timeout）与输出上限（日志截断 + 输出截断）。
 *
 * 安全边界声明：node:vm **不能**作为执行不可信代码的可靠安全边界，本模块也
 * **不是**真实评测的安全隔离层。它仅用于 OS 沙箱不可用时的离线/受限环境确定性
 * 行为验证（可信测试常量 + 静态审查 + 无宿主能力上下文），且真实模型评测必须
 * 显式要求 OS 沙箱（requireOsSandbox），不可用时 fail-closed 拒绝执行，不得自动
 * 退回本模块。
 */
import vm from 'node:vm'
import { createRequire } from 'node:module'
import {
  SANDBOX_LIMITS,
  clampTimeout,
  discoverTestFiles,
  isSandboxTestFile,
  truncateOutput,
  validateSandboxFileSet,
} from './sandbox-policy'

export interface RestrictedRunResult {
  exitCode: number
  stdout: string
  stderr: string
  passed: number
  failed: number
  timedOut: boolean
  durationMs: number
  outputTruncated: boolean
}

interface TypeScriptModule {
  transpileModule: (
    source: string,
    options: { compilerOptions: Record<string, unknown>; fileName?: string; reportDiagnostics?: boolean },
  ) => { outputText: string; diagnostics?: Array<{ messageText: unknown; category?: number }> }
  ModuleKind: { CommonJS: number }
  ScriptTarget: { ES2022: number }
  DiagnosticCategory?: { Error?: number }
}

let tsCache: TypeScriptModule | null | undefined

function loadTypeScript(): TypeScriptModule | null {
  if (tsCache !== undefined) return tsCache
  try {
    const requireFromHere = createRequire(import.meta.url)
    const raw = requireFromHere('typescript') as unknown
    const candidate = raw as {
      transpileModule?: unknown
      default?: { transpileModule?: unknown }
    }
    const ts = (typeof candidate.transpileModule === 'function' ? raw : candidate.default) as
      | TypeScriptModule
      | undefined
    tsCache = ts && typeof ts.transpileModule === 'function' ? ts : null
  } catch {
    tsCache = null
  }
  return tsCache
}

let availabilityOverride: boolean | null = null

/** 测试注入：覆盖受限解释器可用性（`null` 恢复真实探测）。 */
export function setRestrictedInterpreterForTests(available: boolean | null): void {
  availabilityOverride = available
}

/** 受限解释器是否可用（需要 node:vm 与 TypeScript 转译器）。 */
export function isRestrictedInterpreterAvailable(): boolean {
  if (availabilityOverride !== null) return availabilityOverride
  return loadTypeScript() !== null && typeof vm.createContext === 'function'
}

// ---------------------------------------------------------------------------
// 源码审查
// ---------------------------------------------------------------------------

const CODE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']

export function isSandboxCodeFile(path: string): boolean {
  const lower = path.toLowerCase()
  return CODE_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

const FORBIDDEN_IDENTIFIERS = [
  'process',
  'Bun',
  'Deno',
  'globalThis',
  'global',
  'window',
  'self',
  'eval',
  'Function',
  'Proxy',
  'Reflect',
  'Atomics',
  'SharedArrayBuffer',
  'WebAssembly',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'Worker',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'clearTimeout',
  'clearInterval',
  'queueMicrotask',
  'require',
  'import',
  'constructor',
  'prototype',
  '__proto__',
  '__defineGetter__',
  '__defineSetter__',
  '__nioma_boot',
]

const FORBIDDEN_PATTERN = new RegExp(`\\b(?:${FORBIDDEN_IDENTIFIERS.join('|')})\\b`)

const REQUIRE_CALL_PATTERN = /\brequire\(\s*(['"])([^'"]+)\1\s*\)/g

function findMatchingBrace(code: string, openIndex: number): number {
  let depth = 0
  let index = openIndex
  const length = code.length
  while (index < length) {
    const ch = code[index]!
    const next = code[index + 1]
    if (ch === "'" || ch === '"') {
      const quote = ch
      index += 1
      while (index < length && code[index] !== quote) {
        if (code[index] === '\\') index += 1
        index += 1
      }
      index += 1
      continue
    }
    if (ch === '/' && next === '/') {
      while (index < length && code[index] !== '\n') index += 1
      continue
    }
    if (ch === '/' && next === '*') {
      index += 2
      while (index < length && !(code[index] === '*' && code[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return index
    }
    index += 1
  }
  return length
}

/**
 * 把字符串字面量与注释替换为空占位，保留模板字面量 `${...}` 内表达式，
 * 供后续危险标识符扫描使用（避免通过字符串/注释隐藏调用，也不把字符串里的
 * 普通单词误判为代码）。
 */
export function stripLiteralsAndComments(code: string): string {
  let out = ''
  let index = 0
  const length = code.length
  while (index < length) {
    const ch = code[index]!
    const next = code[index + 1]
    if (ch === '/' && next === '/') {
      while (index < length && code[index] !== '\n') index += 1
      out += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      index += 2
      while (index < length && !(code[index] === '*' && code[index + 1] === '/')) index += 1
      index += 2
      out += ' '
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      index += 1
      while (index < length && code[index] !== quote) {
        if (code[index] === '\\') index += 1
        index += 1
      }
      index += 1
      out += '""'
      continue
    }
    if (ch === '`') {
      index += 1
      out += '"" '
      while (index < length) {
        const cur = code[index]!
        if (cur === '\\') {
          index += 2
          continue
        }
        if (cur === '`') {
          index += 1
          break
        }
        if (cur === '$' && code[index + 1] === '{') {
          const close = findMatchingBrace(code, index + 1)
          const inner = code.slice(index + 2, close)
          out += `(${stripLiteralsAndComments(inner)})`
          index = close + 1
          continue
        }
        index += 1
      }
      continue
    }
    out += ch
    index += 1
  }
  return out
}

export type SourceVetResult = { ok: true } | { ok: false; reason: string }

/** 审查一段（已转 CJS 的）模型源码，拒绝任何宿主能力入口。 */
export function vetUntrustedModuleSource(code: string): SourceVetResult {
  const comparisons: string[] = []
  const withoutImports = code.replace(REQUIRE_CALL_PATTERN, (match, _quote: string, specifier: string) => {
    comparisons.push(specifier)
    return ' __REQ__ '
  })
  for (const specifier of comparisons) {
    if (specifier === 'bun:test') continue
    if (!/^\.{1,2}\/[A-Za-z0-9_./-]+$/.test(specifier)) {
      return { ok: false, reason: `module_import_not_allowed:${specifier}` }
    }
    if (specifier.includes('..') && specifier.split('/').filter((part) => part === '..').length > 4) {
      return { ok: false, reason: `module_import_not_allowed:${specifier}` }
    }
  }
  const sanitized = stripLiteralsAndComments(withoutImports)
  const match = FORBIDDEN_PATTERN.exec(sanitized)
  if (match) return { ok: false, reason: `forbidden_identifier:${match[1] ?? match[0]}` }
  if (/\bimport\s*\(/.test(sanitized)) return { ok: false, reason: 'dynamic_import_not_allowed' }
  return { ok: true }
}

export type UntrustedSourcePrepareResult =
  | { ok: true; code: string }
  | { ok: false; kind: 'transpile' | 'vet'; reason: string }

/**
 * 统一的不受信源码预处理：TypeScript 转 CJS 后做静态审查。
 * 受限解释器与 OS 沙箱（纵深防御）共用同一套审查标准，避免两条路径
 * 的安全要求出现漂移。
 */
export function prepareUntrustedModuleSource(
  path: string,
  source: string,
): UntrustedSourcePrepareResult {
  const ts = loadTypeScript()
  if (!ts) return { ok: false, kind: 'transpile', reason: 'transpiler_unavailable' }
  let transpiled: string
  try {
    const output = ts.transpileModule(source, {
      fileName: path,
      reportDiagnostics: true,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        removeComments: true,
        esModuleInterop: true,
      },
    })
    const errors = (output.diagnostics ?? []).filter(
      (diagnostic) =>
        diagnostic.category !== undefined &&
        ts.DiagnosticCategory?.Error !== undefined &&
        diagnostic.category === ts.DiagnosticCategory.Error,
    )
    if (errors.length > 0) {
      return { ok: false, kind: 'transpile', reason: `transpile_failed:${path}` }
    }
    transpiled = output.outputText
  } catch (error) {
    return {
      ok: false,
      kind: 'transpile',
      reason: `transpile_failed:${path}:${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const vet = vetUntrustedModuleSource(transpiled)
  if (!vet.ok) return { ok: false, kind: 'vet', reason: vet.reason }
  return { ok: true, code: transpiled }
}

// ---------------------------------------------------------------------------
// 隔离上下文 bootstrap（受信任的固定脚本，模型代码无法改写结果管线）
// ---------------------------------------------------------------------------

const BOOTSTRAP_SOURCE = `(function () {
  'use strict'
  var parse = JSON.parse
  var stringify = JSON.stringify
  var ObjectIs = Object.is
  var ErrorCtor = Error
  var TypeErrorCtor = TypeError
  var hasOwn = function (obj, key) { return Object.prototype.hasOwnProperty.call(obj, key) }
  var LOG_LIMIT = 8192
  var state = { passed: 0, failed: 0, tests: [], errors: [], logs: [], logBytes: 0, logTruncated: false }

  function safeStr(value) {
    try {
      if (typeof value === 'string') return value
      if (value === null) return 'null'
      if (value === undefined) return 'undefined'
      if (typeof value === 'number' || typeof value === 'boolean') return String(value)
      if (typeof value === 'function') return '[function]'
      return String(value)
    } catch (e) { return '[unprintable]' }
  }
  function pushLog(text) {
    if (state.logBytes >= LOG_LIMIT) {
      state.logTruncated = true
      return
    }
    var chunk = String(text)
    if (chunk.length > LOG_LIMIT - state.logBytes) {
      chunk = chunk.slice(0, LOG_LIMIT - state.logBytes)
      state.logTruncated = true
    }
    state.logs.push(chunk)
    state.logBytes += chunk.length
  }
  var consoleObj = {
    log: function () {
      var parts = []
      for (var i = 0; i < arguments.length; i++) parts.push(safeStr(arguments[i]))
      pushLog(parts.join(' ') + '\\n')
    },
    info: function () { consoleObj.log.apply(consoleObj, arguments) },
    warn: function () { consoleObj.log.apply(consoleObj, arguments) },
    error: function () { consoleObj.log.apply(consoleObj, arguments) },
    debug: function () {}
  }
  Object.defineProperty(globalThis, 'console', { value: consoleObj, writable: false, enumerable: false, configurable: false })

  function deepEqual(a, b) {
    if (ObjectIs(a, b)) return true
    if (typeof a !== typeof b) return false
    if (a === null || b === null) return false
    if (typeof a !== 'object') return false
    var aIsArray = Array.isArray(a)
    if (aIsArray !== Array.isArray(b)) return false
    var ka = Object.keys(a)
    var kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    for (var i = 0; i < ka.length; i++) {
      var k = ka[i]
      if (!hasOwn(b, k)) return false
      if (!deepEqual(a[k], b[k])) return false
    }
    return true
  }

  function makeMatchers(actual, negated) {
    function assert(condition, message) {
      if (negated ? condition : !condition) {
        throw new ErrorCtor((negated ? '[not] ' : '') + message)
      }
    }
    return {
      toBe: function (expected) {
        assert(ObjectIs(actual, expected), 'expect.toBe 失败：期望 ' + safeStr(expected) + ' 实际 ' + safeStr(actual))
      },
      toEqual: function (expected) {
        assert(deepEqual(actual, expected), 'expect.toEqual 失败：期望 ' + safeStr(expected) + ' 实际 ' + safeStr(actual))
      },
      toBeCloseTo: function (expected, digits) {
        var precision = Math.pow(10, digits === undefined ? 2 : Number(digits))
        assert(Math.round(Math.abs(Number(actual) - Number(expected)) * precision) === 0, 'expect.toBeCloseTo 失败')
      },
      toBeTruthy: function () { assert(Boolean(actual), 'expect.toBeTruthy 失败') },
      toBeFalsy: function () { assert(!actual, 'expect.toBeFalsy 失败') },
      toContain: function (item) {
        var ok = false
        if (typeof actual === 'string') ok = actual.indexOf(String(item)) >= 0
        else if (Array.isArray(actual)) ok = actual.indexOf(item) >= 0
        assert(ok, 'expect.toContain 失败')
      },
      toHaveLength: function (n) { assert(actual != null && actual.length === n, 'expect.toHaveLength 失败') },
      toThrow: function (expected) {
        if (typeof actual !== 'function') throw new TypeErrorCtor('toThrow 需要函数')
        var threw = false
        var err
        try { actual() } catch (e) { threw = true; err = e }
        if (!threw) { assert(false, 'expect.toThrow 失败：函数没有抛出异常'); return }
        if (expected === undefined) { assert(true, 'expect.toThrow'); return }
        if (typeof expected === 'function') {
          assert(err instanceof expected, 'expect.toThrow 失败：异常类型不匹配（实际 ' + safeStr(err && err.name) + '）')
          return
        }
        if (expected instanceof RegExp) {
          assert(expected.test(safeStr(err && err.message)), 'expect.toThrow 失败：异常消息不匹配')
          return
        }
        assert(safeStr(err && err.message).indexOf(String(expected)) >= 0, 'expect.toThrow 失败：异常消息不匹配')
      }
    }
  }

  function expect(actual) {
    var matchers = makeMatchers(actual, false)
    var negatedMatchers = makeMatchers(actual, true)
    var api = {}
    for (var k in matchers) api[k] = matchers[k]
    api.not = {}
    for (var j in negatedMatchers) api.not[j] = negatedMatchers[j]
    return api
  }

  var describeStack = []
  function runTest(name, fn) {
    try {
      var ret = fn()
      if (ret && typeof ret.then === 'function') {
        state.failed += 1
        state.tests.push({ name: name, ok: false, error: 'async_test_not_supported' })
        state.errors.push(name + ': async_test_not_supported')
        return
      }
      state.passed += 1
      state.tests.push({ name: name, ok: true })
    } catch (e) {
      state.failed += 1
      var message = safeStr(e && e.message !== undefined ? e.message : e)
      state.tests.push({ name: name, ok: false, error: message })
      state.errors.push(name + ': ' + message)
    }
  }
  function describe(name, fn) {
    describeStack.push(String(name))
    try { fn() } finally { describeStack.pop() }
  }
  function it(name, fn) {
    var full = describeStack.length > 0 ? describeStack.join(' > ') + ' > ' + String(name) : String(name)
    runTest(full, fn)
  }
  var bunTest = { describe: describe, it: it, test: it, expect: expect }

  var defs = Object.create(null)
  var cache = Object.create(null)
  defs['bun:test'] = { builtin: bunTest }

  function define(id, depsJson, factory) {
    var deps = parse(depsJson)
    defs[id] = { factory: factory, deps: deps }
  }

  function resolve(id) {
    if (hasOwn(cache, id)) return cache[id]
    if (!hasOwn(defs, id)) throw new ErrorCtor('MODULE_NOT_ALLOWED: ' + id)
    var def = defs[id]
    if (hasOwn(def, 'builtin')) {
      cache[id] = def.builtin
      return def.builtin
    }
    var module = { exports: {} }
    cache[id] = module.exports
    var localRequire = function (spec) {
      if (!hasOwn(def.deps, spec)) throw new ErrorCtor('MODULE_NOT_ALLOWED: ' + safeStr(spec) + ' from ' + id)
      return resolve(def.deps[spec])
    }
    def.factory.call(undefined, module, module.exports, localRequire)
    cache[id] = module.exports
    return module.exports
  }

  function runEntry(id) {
    try {
      resolve(id)
    } catch (e) {
      state.failed += 1
      var message = safeStr(e && e.message !== undefined ? e.message : e)
      state.tests.push({ name: id, ok: false, error: message })
      state.errors.push('entry ' + id + ': ' + message)
    }
  }

  function snapshot() {
    return stringify({
      passed: state.passed,
      failed: state.failed,
      tests: state.tests,
      errors: state.errors,
      logs: state.logs.join(''),
      logsTruncated: state.logTruncated,
    })
  }

  var boot = { define: define, run: runEntry, snapshot: snapshot }
  Object.defineProperty(globalThis, '__nioma_boot', {
    value: boot,
    writable: false,
    enumerable: false,
    configurable: true,
  })
})()`

// ---------------------------------------------------------------------------
// 模块解析
// ---------------------------------------------------------------------------

function dirnamePosix(path: string): string {
  const index = path.lastIndexOf('/')
  return index <= 0 ? '' : path.slice(0, index)
}

function normalizePosix(path: string): string | null {
  const parts: string[] = []
  for (const segment of path.split('/')) {
    if (segment.length === 0 || segment === '.') continue
    if (segment === '..') {
      if (parts.length === 0) return null
      parts.pop()
      continue
    }
    parts.push(segment)
  }
  return parts.join('/')
}

function resolveSpecifier(
  importerPath: string,
  specifier: string,
  files: Record<string, string>,
): string | null {
  if (specifier === 'bun:test') return 'bun:test'
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null
  const baseDir = dirnamePosix(importerPath)
  const joined = baseDir.length > 0 ? `${baseDir}/${specifier}` : specifier
  const normalized = normalizePosix(joined)
  if (normalized === null || normalized.length === 0) return null
  const candidates = [
    normalized,
    `${normalized}.ts`,
    `${normalized}.tsx`,
    `${normalized}.js`,
    `${normalized}.jsx`,
    `${normalized}.mjs`,
    `${normalized}.cjs`,
    `${normalized}/index.ts`,
    `${normalized}/index.js`,
  ]
  for (const candidate of candidates) {
    if (Object.prototype.hasOwnProperty.call(files, candidate)) return candidate
  }
  return null
}

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

function isVmTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { code?: unknown; message?: unknown }
  if (record.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return true
  return typeof record.message === 'string' && /timed out|Script execution timed out/i.test(record.message)
}

interface PreparedModule {
  id: string
  code: string
  deps: Record<string, string>
}

interface SnapshotShape {
  passed: number
  failed: number
  tests: Array<{ name: string; ok: boolean; error?: string }>
  errors: string[]
  logs: string
  logsTruncated: boolean
}

function failureResult(
  started: number,
  reason: string,
  maxOutputBytes: number,
): RestrictedRunResult {
  const stderr = truncateOutput(reason, maxOutputBytes)
  return {
    exitCode: 1,
    stdout: '',
    stderr: stderr.text,
    passed: 0,
    failed: 1,
    timedOut: false,
    durationMs: Date.now() - started,
    outputTruncated: stderr.truncated,
  }
}

/**
 * 在受限解释器中运行工作区测试文件（真实行为断言）。
 * 返回 `null` 表示受限解释器不可用（调用方必须 fail-closed 拒绝执行）。
 */
export function runRestrictedTestSuite(
  files: Record<string, string>,
  testFiles: string[],
  options: { timeoutMs?: number; maxOutputBytes?: number } = {},
): RestrictedRunResult | null {
  const ts = loadTypeScript()
  if (!ts || typeof vm.createContext !== 'function') return null
  const timeoutMs = clampTimeout(options.timeoutMs)
  const maxOutputBytes = options.maxOutputBytes ?? SANDBOX_LIMITS.maxOutputBytes
  const started = Date.now()

  const fileCheck = validateSandboxFileSet(files)
  if (!fileCheck.ok) return failureResult(started, `unsafe_workspace_files:${fileCheck.reason}`, maxOutputBytes)
  const validatedFiles = Object.fromEntries(fileCheck.set.files) as Record<string, string>

  const entries = testFiles.length > 0 ? [...testFiles] : discoverTestFiles(Object.keys(validatedFiles))
  for (const entry of entries) {
    if (!Object.prototype.hasOwnProperty.call(validatedFiles, entry) || !isSandboxTestFile(entry)) {
      return failureResult(started, `unsafe_test_entry:${entry}`, maxOutputBytes)
    }
  }

  // 1) 转译 + 审查所有代码文件
  const prepared: PreparedModule[] = []
  for (const [path, source] of Object.entries(validatedFiles)) {
    if (!isSandboxCodeFile(path)) continue
    const preparedSource = prepareUntrustedModuleSource(path, source)
    if (!preparedSource.ok) {
      const reason =
        preparedSource.kind === 'vet'
          ? `source_rejected:${path}:${preparedSource.reason}`
          : preparedSource.reason
      return failureResult(started, reason, maxOutputBytes)
    }
    const transpiled = preparedSource.code
    const deps: Record<string, string> = {}
    for (const match of transpiled.matchAll(REQUIRE_CALL_PATTERN)) {
      const specifier = match[2]!
      const resolved = resolveSpecifier(path, specifier, validatedFiles)
      if (resolved === null) {
        return failureResult(started, `module_not_found:${specifier}:${path}`, maxOutputBytes)
      }
      deps[specifier] = resolved
    }
    prepared.push({ id: path, code: transpiled, deps })
  }

  // 2) 建立无宿主能力的隔离上下文
  const context = vm.createContext(Object.create(null) as object, {
    codeGeneration: { strings: false, wasm: false },
  })
  let timedOut = false
  let snapshot: SnapshotShape = { passed: 0, failed: 0, tests: [], errors: [], logs: '', logsTruncated: false }
  try {
    vm.runInContext(BOOTSTRAP_SOURCE, context, { timeout: 2000 })
    for (const module of prepared) {
      const script = `__nioma_boot.define(${JSON.stringify(module.id)}, ${JSON.stringify(
        JSON.stringify(module.deps),
      )}, function (module, exports, require) {\n${module.code}\n})`
      vm.runInContext(script, context, { timeout: 2000 })
    }
    const deadline = started + timeoutMs
    for (const entry of entries) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        timedOut = true
        break
      }
      try {
        vm.runInContext(`__nioma_boot.run(${JSON.stringify(entry)})`, context, { timeout: remaining })
      } catch (error) {
        if (isVmTimeoutError(error)) {
          timedOut = true
          break
        }
        throw error
      }
    }
    try {
      const raw = vm.runInContext('__nioma_boot.snapshot()', context, { timeout: 1000 })
      if (typeof raw === 'string') {
        const parsed = JSON.parse(raw) as Partial<SnapshotShape>
        snapshot = {
          passed: typeof parsed.passed === 'number' ? parsed.passed : 0,
          failed: typeof parsed.failed === 'number' ? parsed.failed : 0,
          tests: Array.isArray(parsed.tests) ? parsed.tests : [],
          errors: Array.isArray(parsed.errors) ? parsed.errors.map((item) => String(item)) : [],
          logs: typeof parsed.logs === 'string' ? parsed.logs : '',
          logsTruncated: parsed.logsTruncated === true,
        }
      }
    } catch {
      // 快照失败按超时处理，保持保守失败
      timedOut = true
    }
    try {
      vm.runInContext('delete globalThis.__nioma_boot', context, { timeout: 500 })
    } catch {
      // 清理失败不影响结果判定（上下文随后被丢弃）
    }
  } catch (error) {
    return failureResult(
      started,
      `restricted_runtime_error:${error instanceof Error ? error.message : String(error)}`,
      maxOutputBytes,
    )
  }

  let failed = snapshot.failed
  let exitCode = failed > 0 ? 1 : 0
  if (timedOut) {
    failed = Math.max(failed, 1)
    exitCode = 1
  }
  const lines: string[] = []
  for (const item of snapshot.tests) {
    lines.push(`${item.ok ? '(pass)' : '(fail)'} ${item.name}${item.ok ? '' : `: ${item.error ?? ''}`}`)
  }
  const rawStdout = `${snapshot.logs}${lines.join('\n')}${lines.length > 0 ? '\n' : ''}${snapshot.passed} pass\n${failed} fail\n`
  const stdout = truncateOutput(rawStdout, maxOutputBytes)
  const stderrText = timedOut
    ? `restricted_runtime_timed_out_after_${timeoutMs}ms${snapshot.errors.length > 0 ? `\n${snapshot.errors.join('\n')}` : ''}`
    : snapshot.errors.join('\n')
  const stderr = truncateOutput(stderrText, maxOutputBytes)
  return {
    exitCode,
    stdout: stdout.text,
    stderr: stderr.text,
    passed: snapshot.passed,
    failed,
    timedOut,
    durationMs: Date.now() - started,
    outputTruncated: stdout.truncated || stderr.truncated || snapshot.logsTruncated,
  }
}

export interface RestrictedRuntimeInspection {
  available: boolean
  globals: Record<string, string>
  escapeBlocked: boolean
  notes: string[]
}

/**
 * 自检：在全新隔离上下文里确认无宿主全局、且字符串代码生成（经典逃逸路径）被拒绝。
 * 仅执行本模块内置的可信探针脚本，不执行任何模型代码。
 */
export function inspectRestrictedRuntime(): RestrictedRuntimeInspection {
  const notes: string[] = []
  if (!isRestrictedInterpreterAvailable()) {
    return { available: false, globals: {}, escapeBlocked: false, notes: ['restricted_interpreter_unavailable'] }
  }
  const context = vm.createContext(Object.create(null) as object, {
    codeGeneration: { strings: false, wasm: false },
  })
  const globals: Record<string, string> = {}
  for (const name of ['process', 'require', 'module', 'exports', 'fetch', 'Bun', 'Deno', 'XMLHttpRequest', 'WebSocket', 'setTimeout', 'setInterval']) {
    const value = vm.runInContext(`typeof ${name}`, context, { timeout: 1000 })
    globals[name] = typeof value === 'string' ? value : 'unknown'
    if (globals[name] !== 'undefined') notes.push(`global_exposed:${name}`)
  }
  let escapeBlocked = false
  try {
    vm.runInContext("this.constructor.constructor('return process')()", context, { timeout: 1000 })
  } catch (error) {
    escapeBlocked = isVmTimeoutError(error) || /code generation|disallowed/i.test(String(error))
    if (!escapeBlocked) notes.push(`escape_error:${error instanceof Error ? error.message : String(error)}`)
  }
  if (!escapeBlocked) notes.push('constructor_escape_not_blocked')
  return { available: true, globals, escapeBlocked, notes }
}
