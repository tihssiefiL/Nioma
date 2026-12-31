/**
 * 可移植测试子进程 harness（第二十八轮）。
 *
 * 背景：C13/C14/C31 等崩溃/故障注入测试需要「独立进程执行真实业务模块并强制退出」。
 * 之前直接 `spawnSync(process.execPath, [script.ts])` 只在 Bun 下可用：
 * Node / Electron 内置 Node 无法直接执行 TS 且无法解析工作区别名 `@nioma/protocol`。
 *
 * 本 harness 只用于测试（不进入生产运行路径）：
 * - Bun 运行时：直接由 Bun 执行临时 `.ts` runner（原生 TS + 别名解析）；
 * - Node / Electron 内置 Node：通过 `node:module` 的 resolve/load 钩子 +
 *   项目自带 `typescript` 转译执行（不修改 node_modules，不需要全局 tsx/ts-node）；
 * - 子进程必须先输出加载成功标记（`__R28_CHILD_LOADED__`）再执行场景；
 *   模块加载失败由 runner 捕获并以固定退出码 97 退出，绝不冒充故障注入崩溃；
 *   父进程可据此区分「真正的故障注入退出」与「模块加载失败」。
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const CHILD_LOADED_MARKER = '__R28_CHILD_LOADED__'
export const CHILD_LOAD_ERROR_EXIT = 97

export type ChildRuntimeKind = 'bun' | 'electron-node' | 'node'

export interface ChildRunResult {
  status: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  runtime: ChildRuntimeKind
  /** 子进程确实完成模块加载并进入场景。 */
  loaded: boolean
}

export interface ChildScriptOptions {
  /**
   * 场景源码（TypeScript）。必须导出 `export async function run()` 或
   * `export function run()`；runner 会在打印加载标记后执行它。
   * 允许在模块顶层 import 项目内真实模块（相对/绝对路径或 @nioma/protocol）。
   */
  source: string
  env?: Record<string, string>
  timeoutMs?: number
  /** 额外需要注入的临时文件：绝对/相对临时目录的路径 → 内容（便于拆多个模块）。 */
  extraFiles?: Record<string, string>
}

export function currentRuntimeKind(): ChildRuntimeKind {
  const versions = process.versions as Record<string, string | undefined>
  if (versions.bun) return 'bun'
  if (versions.electron) return 'electron-node'
  return 'node'
}

const STORAGE_DIR = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(STORAGE_DIR, '../../../../..')
const TS_LIB = join(PROJECT_ROOT, 'node_modules', 'typescript', 'lib', 'typescript.js')
const PROTOCOL_INDEX = join(PROJECT_ROOT, 'packages', 'protocol', 'src', 'index.ts')

const RUNNER_SOURCE = `import { pathToFileURL } from 'node:url'
const entry = process.env.R28_CHILD_ENTRY
if (!entry) {
  process.stderr.write('missing R28_CHILD_ENTRY\\n')
  process.exit(96)
}
let mod
try {
  mod = await import(pathToFileURL(entry).href)
} catch (error) {
  process.stderr.write(\`R28_CHILD_LOAD_FAILED: \${error instanceof Error ? error.stack ?? error.message : String(error)}\\n\`)
  process.exit(${CHILD_LOAD_ERROR_EXIT})
}
const run = mod.run ?? mod.default?.run ?? mod.default
if (typeof run !== 'function') {
  process.stderr.write('R28_CHILD_LOAD_FAILED: scenario does not export run()\\n')
  process.exit(${CHILD_LOAD_ERROR_EXIT})
}
process.stdout.write('${CHILD_LOADED_MARKER}\\n')
try {
  await run()
  process.stdout.write('__R28_CHILD_DONE__\\n')
} catch (error) {
  process.stderr.write(\`R28_CHILD_RUN_FAILED: \${error instanceof Error ? error.stack ?? error.message : String(error)}\\n\`)
  process.exit(98)
}
`

const BOOTSTRAP_SOURCE = `import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
register(new URL('./loader.mjs', import.meta.url), {
  data: {
    typescriptPath: ${JSON.stringify(TS_LIB)},
    protocolPath: ${JSON.stringify(PROTOCOL_INDEX)},
  },
})
const runner = process.env.R28_CHILD_RUNNER
await import(pathToFileURL(runner).href)
`

const LOADER_SOURCE = `import { createRequire } from 'node:module'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

let ts = null
let protocolUrl = null

export function initialize(data) {
  if (data?.typescriptPath) {
    const require = createRequire(${JSON.stringify(join(PROJECT_ROOT, 'package.json'))})
    ts = require(data.typescriptPath)
  }
  if (data?.protocolPath) protocolUrl = pathToFileURL(data.protocolPath).href
}

function firstExistingFile(candidates) {
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    } catch {
      /* ignore */
    }
  }
  return null
}

export async function resolve(specifier, context, nextResolve) {
  if (protocolUrl && (specifier === '@nioma/protocol' || specifier.startsWith('@nioma/protocol/'))) {
    const sub = specifier.slice('@nioma/protocol'.length).replace(/^\\//, '')
    if (!sub) return { url: protocolUrl, shortCircuit: true }
    const subUrl = protocolUrl.replace(/\\/index\\.ts$/, '/' + sub)
    const candidate = firstExistingFile([subUrl, subUrl + '.ts', subUrl + '/index.ts'])
    if (candidate) return { url: pathToFileURL(candidate).href, shortCircuit: true }
  }
  const absoluteSpecifier = specifier.startsWith('/') || /^[A-Za-z]:[\\/]/.test(specifier)
  if ((specifier.startsWith('./') || specifier.startsWith('../') || absoluteSpecifier) && context.parentURL?.startsWith('file:')) {
    const parentPath = fileURLToPath(context.parentURL)
    const base = absoluteSpecifier ? resolvePath(specifier) : resolvePath(dirname(parentPath), specifier)
    const candidate = firstExistingFile([
      base,
      base + '.ts',
      base + '.tsx',
      base + '.js',
      base + '.mjs',
      resolvePath(base, 'index.ts'),
      resolvePath(base, 'index.js'),
    ])
    if (candidate) return { url: pathToFileURL(candidate).href, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}

export async function load(url, context, nextLoad) {
  if ((url.endsWith('.ts') || url.endsWith('.tsx')) && url.startsWith('file:')) {
    const file = fileURLToPath(url)
    const source = readFileSync(file, 'utf8')
    if (!ts) throw new Error('typescript 转译器不可用')
    const out = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
        jsx: ts.JsxEmit.ReactJSX,
      },
    })
    return { format: 'module', source: out.outputText, shortCircuit: true }
  }
  return nextLoad(url, context)
}
`

export function runChildScript(options: ChildScriptOptions): ChildRunResult {
  const runtime = currentRuntimeKind()
  const workDir = mkdtempSync(join(tmpdir(), 'nioma-r28-child-'))
  try {
    for (const [name, content] of Object.entries(options.extraFiles ?? {})) {
      const target = join(workDir, name)
      writeFileSync(target, content)
    }
    const entryPath = join(workDir, 'scenario.ts')
    const runnerPath = join(workDir, 'runner.ts')
    writeFileSync(entryPath, options.source)
    writeFileSync(runnerPath, RUNNER_SOURCE)

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(options.env ?? {}),
      R28_CHILD_ENTRY: entryPath,
    }
    // 宿主若是 Pi/Nioma 会话，避免子进程误连真实数据目录。
    delete (baseEnv as Record<string, string | undefined>).PI_CODING_AGENT_DIR

    let command: string
    let args: string[]
    let env: NodeJS.ProcessEnv = baseEnv
    if (runtime === 'bun') {
      command = process.execPath
      args = [runnerPath]
    } else {
      const loaderPath = join(workDir, 'loader.mjs')
      const bootstrapPath = join(workDir, 'bootstrap.mjs')
      writeFileSync(loaderPath, LOADER_SOURCE)
      writeFileSync(bootstrapPath, BOOTSTRAP_SOURCE)
      command = process.execPath
      args = [bootstrapPath]
      env = { ...baseEnv, R28_CHILD_RUNNER: runnerPath }
      if (runtime === 'electron-node') env.ELECTRON_RUN_AS_NODE = '1'
    }
    const result: SpawnSyncReturns<string> = spawnSync(command, args, {
      encoding: 'utf8',
      env,
      timeout: options.timeoutMs ?? 60_000,
    })
    const stdout = result.stdout ?? ''
    return {
      status: result.status,
      signal: result.signal ?? null,
      stdout,
      stderr: result.stderr ?? '',
      runtime,
      loaded: stdout.includes(CHILD_LOADED_MARKER),
    }
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

/** 读取源文件内容的小工具（便于测试内断言语义）。 */
export function readText(path: string): string {
  return readFileSync(path, 'utf8')
}
