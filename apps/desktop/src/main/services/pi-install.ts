import { execFile } from 'node:child_process'
import { verify } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { sdkEntry, stable } from './pi-loader'

const registry = 'https://registry.npmjs.org'
const required = {
  'pi-coding-agent': ['createAgentSession', 'ModelRuntime', 'SettingsManager', 'DefaultResourceLoader',
    'createMcpExtension', 'createToolSearchExtension', 'estimateTokens', 'createReadTool', 'createEditTool',
    'createWriteTool', 'createBashTool', 'createGrepTool', 'createFindTool', 'defineTool', 'getShellConfig'],
  'pi-ai': ['createAssistantMessageEventStream'],
  'pi-agent-core': ['Agent'],
  'pi-mcp': ['McpClient', 'StdioTransport', 'StreamableHttpTransport'],
}
const names = Object.keys(required).map(name => '@earendil-works/' + name)

async function metadata(path: string) {
  const res = await fetch(registry + '/' + path, { redirect: 'error', signal: AbortSignal.timeout(20000) })
  if (!res.ok) throw Error('npm HTTP ' + res.status)
  return res.json()
}

export async function latestPi(): Promise<string> {
  const { version } = await metadata('@earendil-works%2fpi-coding-agent/latest')
  if (!stable(version)) throw Error('官方版本号无效')
  return version
}

function run(dir: string, args: string[]) {
  const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: '1', HOME: dir, USERPROFILE: dir }
  for (const key of ['SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'PATH']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return promisify(execFile)(process.execPath, args, {
    cwd: dir, env, timeout: args[0] === '--input-type=module' ? 15000 : 300000, windowsHide: true, maxBuffer: 1024 * 1024,
  })
}

export async function probePi(dir: string, version: string): Promise<void> {
  const entries = Object.entries(required).map(([name, keys]) => [sdkEntry(dir, name), keys])
  const code = `
    import { readFileSync } from 'node:fs'
    import { mkdtemp, rm } from 'node:fs/promises'
    import { tmpdir } from 'node:os'
    import { join } from 'node:path'
    for (const [url, keys] of ${JSON.stringify(entries)}) {
      const pkg = JSON.parse(readFileSync(new URL('../package.json', url)))
      if (pkg.version !== ${JSON.stringify(version)}) throw Error('Pi 版本不一致')
      const api = await import(url)
      for (const key of keys) if (typeof api[key] !== 'function') throw Error('Pi API 缺失 ' + key)
    }
    const pi = await import(${JSON.stringify(sdkEntry(dir, 'pi-coding-agent'))})
    const cwd = await mkdtemp(join(tmpdir(), 'nioma-pi-probe-'))
    try {
      process.env.PI_CODING_AGENT_DIR = cwd
      const settingsManager = pi.SettingsManager.inMemory()
      const resourceLoader = new pi.DefaultResourceLoader({
        cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true,
        noPromptTemplates: true, noThemes: true,
      })
      const modelRuntime = await pi.ModelRuntime.create({
        authPath: join(cwd, 'auth.json'), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
      })
      const { session } = await pi.createAgentSession({
        cwd, agentDir: cwd, modelRuntime, settingsManager, resourceLoader,
        sessionManager: pi.SessionManager.inMemory(cwd), tools: ['read'],
      })
      if (!session.getActiveToolNames().includes('read') || typeof session.compact !== 'function')
        throw Error('Pi 会话工具或压缩接口异常')
      session.dispose()
      await modelRuntime.dispose()
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  `
  await run(dir, ['--input-type=module', '--eval', code])
}

interface Key { keyid: string; key: string; expires: string | null }
interface Signature { keyid: string; sig: string }
interface Locked { resolved: string; integrity: string; version: string }

export async function installPi(root: string, version: string, cli: string): Promise<void> {
  if (!stable(version)) throw Error('版本号无效')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(join(root, '.install-'))
  try {
    const dependencies = Object.fromEntries(names.map(name => [name, version]))
    await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, dependencies }))
    const args = ['--ignore-scripts', '--no-update-notifier', '--no-audit', '--no-fund', '--no-bin-links', '--engine-strict',
      '--registry=' + registry, '--fetch-retries=1', '--cache=' + join(root, '.cache')]
    await run(dir, [cli, 'install', '--package-lock-only', ...args])
    const lock = JSON.parse(await readFile(join(dir, 'package-lock.json'), 'utf8'))
    const packages: Record<string, Locked> = lock.packages
    for (const [path, pkg] of Object.entries(packages)) {
      if (path && (!pkg.resolved?.startsWith(registry + '/') || !pkg.integrity?.startsWith('sha512-'))) {
        throw Error('依赖来源或完整性无效 ' + path)
      }
    }
    const { keys }: { keys: Key[] } = await metadata('-/npm/v1/keys')
    await Promise.all(names.map(async name => {
      const pkg = packages['node_modules/' + name]
      const { dist } = await metadata(name.replace('/', '%2f') + '/' + version)
      if (pkg?.version !== version || pkg.integrity !== dist.integrity ||
        !dist.signatures?.some((s: Signature) => {
          const key = keys.find(k => k.keyid === s.keyid && (!k.expires || Date.parse(k.expires) > Date.now()))
          return key && verify('sha256', Buffer.from(name + '@' + version + ':' + pkg.integrity),
            { key: Buffer.from(key.key, 'base64'), format: 'der', type: 'spki' }, Buffer.from(s.sig, 'base64'))
        })) throw Error('npm 签名验证失败 ' + name)
    }))
    await run(dir, [cli, 'ci', ...args])
    await probePi(dir, version)
    await rename(dir, join(root, version))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
