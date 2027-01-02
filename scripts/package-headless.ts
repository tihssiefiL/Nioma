/**
 * H2：把构建后的 Node Headless Core 打包为独立目录（不依赖 Electron / 仓库 node_modules）。
 * 输出目录默认 release/headless，包含：
 *   headless.js / agent-runtime.js / chunks/ / package.json / README.md
 */
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

function option(name: string): string | undefined {
  const arg = process.argv.find((item) => item.startsWith(`${name}=`))
  return arg ? arg.slice(name.length + 1) : undefined
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function main(): Promise<void> {
  const sourceDir = resolve('apps/desktop/out/main')
  const outDir = resolve(option('--out') ?? 'release/headless')
  const desktopPkg = JSON.parse(readFileSync(resolve('apps/desktop/package.json'), 'utf8')) as { version?: string }
  const version = desktopPkg.version ?? '0.0.0'
  for (const required of ['headless.js', 'agent-runtime.js', 'chunks']) {
    assert(existsSync(join(sourceDir, required)), `缺少构建产物：${join(sourceDir, required)}（先执行 bun run build）`)
  }
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  cpSync(join(sourceDir, 'headless.js'), join(outDir, 'headless.js'))
  cpSync(join(sourceDir, 'chunks'), join(outDir, 'chunks'), { recursive: true })
  // agent-runtime 仍会动态加载 pi/typebox/linkedom 等依赖；用 Bun 打包成单文件，
  // 这样独立发行目录不依赖仓库 node_modules（保留 node 内置模块外部化）。
  const bun = process.env.NIOMA_BUN_BINARY || process.execPath
  const bundle = spawnSync(
    bun,
    ['build', join(sourceDir, 'agent-runtime.js'), '--target=node', `--outfile=${join(outDir, 'agent-runtime.js')}`, '--external', 'electron'],
    { stdio: 'inherit' },
  )
  assert(bundle.status === 0, `agent-runtime 打包失败（status=${String(bundle.status)}）`)
  assert(existsSync(join(outDir, 'agent-runtime.js')), '缺少打包后的 agent-runtime.js')
  writeFileSync(
    join(outDir, 'package.json'),
    `${JSON.stringify({
      name: 'nioma-headless',
      version,
      private: true,
      type: 'commonjs',
      engines: { node: '>=20' },
      scripts: { start: 'node headless.js' },
    }, null, 2)}\n`,
  )
  writeFileSync(
    join(outDir, 'README.md'),
    `# Nioma Headless (${version})

独立 Node Core（不依赖 Electron / 仓库 node_modules）。

## 运行

\`\`\`bash
NIOMA_HOME=~/.nioma-headless node headless.js
\`\`\`

- HTTP JSON-RPC：默认监听 127.0.0.1 随机端口，启动后 stdout 输出一行 JSON（url/port）。
  - \`GET /\` 最小 Web 控制台
  - \`GET /health\`、\`POST /rpc\`、\`GET /events\`（SSE）
- Unix domain socket：\`node headless.js --socket=/path/to/socket\`（0600）
- stdio：\`node headless.js --stdio\`（逐行 JSON-RPC）
- 鉴权：\`NIOMA_HEADLESS_TOKEN=...\`（Bearer / SSE ?token=）
- Agent 运行时入口：\`NIOMA_AGENT_RUNTIME_ENTRY=/path/to/agent-runtime.js\`（缺省同目录 agent-runtime.js）
- 工具/审批：\`agent.send\` 默认无工具 Chat；传 \`tools:'auto'\` 启用项目工作区工具（受 grants 与 planApproval 审批约束）。

## 说明
- 该目录是纯 JS + Node 内置模块，无需安装依赖；原生能力（如搜索索引 SQLite）不在本最小 Headless 包内。
- 数据目录与桌面隔离时请显式设置独立 NIOMA_HOME。
`,
  )

  // 冒烟：用当前 Node（或 NIOMA_HEADLESS_NODE）启动打包目录并校验 /health。
  const node = process.env.NIOMA_HEADLESS_NODE || process.execPath
  const home = mkdtempSync(join(tmpdir(), 'nioma-headless-package-home-'))
  const child = spawn(node, [join(outDir, 'headless.js')], {
    env: { ...process.env, NIOMA_HOME: home, NIOMA_HEADLESS_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    const line = await new Promise<string>((resolveLine, reject) => {
      let buffer = ''
      const timer = setTimeout(() => reject(new Error(`打包产物启动超时：${stderr}`)), 10_000)
      child.stdout.on('data', (chunk) => {
        buffer += String(chunk)
        const newline = buffer.indexOf('\n')
        if (newline >= 0) {
          clearTimeout(timer)
          resolveLine(buffer.slice(0, newline))
        }
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`打包产物提前退出 code=${code} ${stderr}`))
      })
    })
    const started = JSON.parse(line) as { url?: string; headless?: boolean }
    assert(started.headless === true && started.url, '打包产物启动输出无效')
    const health = await fetch(`${started.url}/health`)
    assert(health.status === 200, `打包产物 health 状态异常：${health.status}`)
    const body = (await health.json()) as { ok?: boolean; mode?: string }
    assert(body.ok === true && body.mode === 'headless', '打包产物 health 内容异常')
    console.log(`headless package: ok -> ${outDir}`)
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await new Promise<void>((resolveExit) => {
        child.once('exit', () => resolveExit())
        setTimeout(resolveExit, 1500)
      })
    }
    rmSync(home, { recursive: true, force: true })
  }
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
