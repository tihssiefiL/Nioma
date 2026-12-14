import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectStack } from '@nioma/protocol'

/**
 * 项目技术栈画像：只读项目根的标志文件，不做递归扫描。
 *
 * 为什么需要它：推荐阵容只看需求文本会误判——Java 项目的需求里出现「页面」
 * 就把前端专家排到第一，而项目里根本没有前端代码。画像是第二路信号，与需求
 * 命中一起决定推荐顺序。
 *
 * 为什么只看根目录：一次推荐要在用户打字时立刻算出来，递归扫 node_modules 或
 * 整棵源码树既慢又会把结论建立在无关文件上。根目录的 pom.xml / package.json
 * 已经足够说明「这是什么项目」；判不出来时如实给空画像，而不是猜。
 */

/** 单个标志文件的读取上限：再大的 package.json 也不该让推荐卡住。 */
const MAX_MARKER_BYTES = 256 * 1024

/** 语言/运行时标志文件。 */
const LANGUAGE_MARKERS: Array<{ file: string; language: string }> = [
  { file: 'package.json', language: 'typescript' },
  { file: 'tsconfig.json', language: 'typescript' },
  { file: 'pom.xml', language: 'java' },
  { file: 'build.gradle', language: 'java' },
  { file: 'build.gradle.kts', language: 'java' },
  { file: 'settings.gradle', language: 'java' },
  { file: 'requirements.txt', language: 'python' },
  { file: 'pyproject.toml', language: 'python' },
  { file: 'setup.py', language: 'python' },
  { file: 'go.mod', language: 'go' },
  { file: 'Cargo.toml', language: 'rust' },
  { file: 'composer.json', language: 'php' },
  { file: 'Gemfile', language: 'ruby' },
  { file: 'CMakeLists.txt', language: 'cpp' },
]

/** 构建/包管理/部署工具标志文件。 */
const TOOL_MARKERS: Array<{ file: string; tool: string }> = [
  { file: 'pom.xml', tool: 'maven' },
  { file: 'build.gradle', tool: 'gradle' },
  { file: 'build.gradle.kts', tool: 'gradle' },
  { file: 'bun.lockb', tool: 'bun' },
  { file: 'bun.lock', tool: 'bun' },
  { file: 'pnpm-lock.yaml', tool: 'pnpm' },
  { file: 'yarn.lock', tool: 'yarn' },
  { file: 'package-lock.json', tool: 'npm' },
  { file: 'Dockerfile', tool: 'docker' },
  { file: 'docker-compose.yml', tool: 'docker-compose' },
  { file: 'docker-compose.yaml', tool: 'docker-compose' },
  { file: 'compose.yaml', tool: 'docker-compose' },
  { file: 'Makefile', tool: 'make' },
  { file: 'go.mod', tool: 'go-modules' },
  { file: 'Cargo.toml', tool: 'cargo' },
]

/**
 * 依赖名 → 能力标签。
 *
 * 与 `expert-match` 的 TOPIC_RULES 用同一套标签词表：画像给出的标签要能直接
 * 与专家 capabilities 比对，两边各造一套词就等于没接上。
 */
const DEPENDENCY_TAGS: Array<{ match: string; tag: string }> = [
  { match: 'react', tag: 'frontend' },
  { match: 'vue', tag: 'frontend' },
  { match: '@angular/', tag: 'frontend' },
  { match: 'svelte', tag: 'frontend' },
  { match: 'electron', tag: 'electron' },
  { match: 'next', tag: 'frontend' },
  { match: 'nuxt', tag: 'frontend' },
  { match: 'tailwind', tag: 'ui' },
  { match: 'element-plus', tag: 'ui' },
  { match: 'antd', tag: 'ui' },
  { match: 'express', tag: 'backend' },
  { match: '@nestjs/', tag: 'backend' },
  { match: 'koa', tag: 'backend' },
  { match: 'fastify', tag: 'backend' },
  { match: 'spring-boot', tag: 'backend' },
  { match: 'spring-cloud', tag: 'backend' },
  { match: 'mybatis', tag: 'database' },
  { match: 'hibernate', tag: 'database' },
  { match: 'prisma', tag: 'database' },
  { match: 'typeorm', tag: 'database' },
  { match: 'sequelize', tag: 'database' },
  { match: 'mongoose', tag: 'database' },
  { match: 'mysql', tag: 'database' },
  { match: 'postgres', tag: 'database' },
  { match: 'redis', tag: 'middleware' },
  { match: 'kafka', tag: 'middleware' },
  { match: 'rabbitmq', tag: 'middleware' },
  { match: 'elasticsearch', tag: 'middleware' },
  { match: 'milvus', tag: 'middleware' },
  { match: 'vitest', tag: 'testing' },
  { match: 'jest', tag: 'testing' },
  { match: 'junit', tag: 'testing' },
  { match: 'pytest', tag: 'testing' },
  { match: 'playwright', tag: 'testing' },
  { match: 'grpc', tag: 'api' },
  { match: 'protobuf', tag: 'api' },
  { match: 'swagger', tag: 'api' },
]

/** 读一个标志文件；不存在、过大或读不动都返回 undefined，不抛错。 */
function readMarker(root: string, file: string): string | undefined {
  const path = join(root, file)
  try {
    if (!existsSync(path)) return undefined
    const stat = statSync(path)
    if (!stat.isFile() || stat.size > MAX_MARKER_BYTES) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function has(root: string, file: string): boolean {
  try {
    return existsSync(join(root, file))
  } catch {
    return false
  }
}

/** 从 package.json 的依赖名里取框架标签。 */
function packageTags(text: string): { frameworks: string[]; tools: string[] } {
  const frameworks = new Set<string>()
  const tools = new Set<string>()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { frameworks: [], tools: [] }
  }
  if (!parsed || typeof parsed !== 'object') return { frameworks: [], tools: [] }
  const record = parsed as Record<string, unknown>
  const names: string[] = []
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const block = record[key]
    if (block && typeof block === 'object') names.push(...Object.keys(block as Record<string, unknown>))
  }
  const lowered = names.map((name) => name.toLowerCase())
  for (const item of DEPENDENCY_TAGS) {
    if (lowered.some((name) => name.includes(item.match))) frameworks.add(item.tag)
  }
  // 工作区/脚本里的构建工具也算事实：monorepo 的根 package.json 常常只有工具。
  if (record.workspaces) tools.add('workspace')
  const scripts = record.scripts
  if (scripts && typeof scripts === 'object') {
    const text = JSON.stringify(scripts).toLowerCase()
    if (text.includes('vitest')) frameworks.add('testing')
    if (text.includes('tsc')) tools.add('typescript')
    if (text.includes('vite')) tools.add('vite')
  }
  if (record.packageManager && typeof record.packageManager === 'string') {
    const manager = record.packageManager.split('@')[0]?.trim()
    if (manager) tools.add(manager)
  }
  return { frameworks: [...frameworks], tools: [...tools] }
}

/** 从 pom.xml / build.gradle 的文本里取框架标签（只做包含判断，不解析 XML）。 */
function jvmTags(text: string): string[] {
  const lowered = text.toLowerCase()
  const tags = new Set<string>(['backend'])
  for (const item of DEPENDENCY_TAGS) {
    if (lowered.includes(item.match)) tags.add(item.tag)
  }
  if (lowered.includes('spring')) tags.add('spring-boot')
  if (lowered.includes('grpc')) tags.add('api')
  return [...tags]
}

/** 从 pyproject.toml / requirements.txt 里取标签。 */
function pythonTags(text: string): string[] {
  const lowered = text.toLowerCase()
  const tags = new Set<string>()
  for (const [needle, tag] of [
    ['django', 'backend'],
    ['flask', 'backend'],
    ['fastapi', 'backend'],
    ['sqlalchemy', 'database'],
    ['pytest', 'testing'],
    ['celery', 'middleware'],
  ] as const) {
    if (lowered.includes(needle)) tags.add(tag)
  }
  return [...tags]
}

/**
 * 读出项目画像。
 *
 * 判不出来时给空数组而不是兜底猜一个栈：空画像会让推荐退回「只看需求」，
 * 与改造前行为一致；猜错栈则会把不相关的专家顶到前面，比没有画像更糟。
 */
export function detectProjectStack(root: string): ProjectStack {
  const languages = new Set<string>()
  const frameworks = new Set<string>()
  const tools = new Set<string>()
  const signals: string[] = []

  for (const marker of LANGUAGE_MARKERS) {
    if (!has(root, marker.file)) continue
    languages.add(marker.language)
    if (!signals.includes(marker.file)) signals.push(marker.file)
  }
  for (const marker of TOOL_MARKERS) {
    if (!has(root, marker.file)) continue
    tools.add(marker.tool)
    if (!signals.includes(marker.file)) signals.push(marker.file)
  }

  const pkg = readMarker(root, 'package.json')
  if (pkg) {
    const tags = packageTags(pkg)
    for (const tag of tags.frameworks) frameworks.add(tag)
    for (const tag of tags.tools) tools.add(tag)
  }
  // 语言降级与依赖解析分开：package.json 过大或损坏时读不出依赖，但「有
  // package.json、没有 tsconfig」这个事实仍然成立，不该因此把它猜成 TypeScript。
  if (has(root, 'package.json') && !has(root, 'tsconfig.json')) {
    languages.delete('typescript')
    languages.add('javascript')
  }

  for (const file of ['pom.xml', 'build.gradle', 'build.gradle.kts']) {
    const text = readMarker(root, file)
    if (!text) continue
    for (const tag of jvmTags(text)) frameworks.add(tag)
  }

  for (const file of ['pyproject.toml', 'requirements.txt']) {
    const text = readMarker(root, file)
    if (!text) continue
    for (const tag of pythonTags(text)) frameworks.add(tag)
  }

  // Java 的标准目录布局本身就是证据：没有 pom.xml 的裸源码目录也能认出来。
  if (languages.size === 0 && has(root, 'src/main/java')) {
    languages.add('java')
    signals.push('src/main/java')
  }

  return {
    root,
    languages: [...languages],
    frameworks: [...frameworks],
    tools: [...tools],
    signals,
  }
}