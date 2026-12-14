import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectProjectStack } from './project-stack'

let tempRoot: string | null = null

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
  tempRoot = null
})

function project(files: Record<string, string> = {}): string {
  tempRoot = mkdtempSync(join(tmpdir(), 'nioma-stack-'))
  for (const [name, content] of Object.entries(files)) {
    const path = join(tempRoot, name)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  return tempRoot
}

describe('detectProjectStack', () => {
  it('returns an empty profile for an unrecognisable directory instead of guessing', () => {
    const stack = detectProjectStack(project({ 'README.md': '# 随便一个目录' }))
    // 空画像让推荐退回「只看需求」；猜错栈会把不相关的专家顶到前面。
    expect(stack.languages).toEqual([])
    expect(stack.frameworks).toEqual([])
    expect(stack.tools).toEqual([])
    expect(stack.signals).toEqual([])
  })

  it('reads a bun workspace TypeScript project from root markers', () => {
    const stack = detectProjectStack(
      project({
        'package.json': JSON.stringify({
          workspaces: ['apps/*', 'packages/*'],
          packageManager: 'bun@1.2.0',
          scripts: { typecheck: 'tsc --noEmit', test: 'vitest run' },
          devDependencies: { vitest: '^3.0.0', electron: '^33.0.0' },
          dependencies: { react: '^19.0.0' },
        }),
        'tsconfig.json': '{}',
        'bun.lock': '',
      }),
    )
    expect(stack.languages).toContain('typescript')
    expect(stack.tools).toEqual(expect.arrayContaining(['bun', 'workspace', 'typescript']))
    expect(stack.frameworks).toEqual(expect.arrayContaining(['frontend', 'electron', 'testing']))
    expect(stack.signals).toEqual(expect.arrayContaining(['package.json', 'tsconfig.json', 'bun.lock']))
  })

  it('calls a package.json-only project JavaScript, not TypeScript', () => {
    const stack = detectProjectStack(project({ 'package.json': '{"dependencies":{"express":"^4"}}' }))
    expect(stack.languages).toContain('javascript')
    expect(stack.languages).not.toContain('typescript')
    expect(stack.frameworks).toContain('backend')
  })

  it('recognises a Spring Boot + MyBatis Maven project', () => {
    const stack = detectProjectStack(
      project({
        'pom.xml': '<project><artifactId>spring-boot-starter-web</artifactId><artifactId>mybatis-plus</artifactId></project>',
        Dockerfile: 'FROM eclipse-temurin:21',
      }),
    )
    expect(stack.languages).toContain('java')
    expect(stack.tools).toEqual(expect.arrayContaining(['maven', 'docker']))
    expect(stack.frameworks).toEqual(expect.arrayContaining(['backend', 'database', 'spring-boot']))
    // 需求里出现「页面」也不该把前端标签凭空加进 Java 项目。
    expect(stack.frameworks).not.toContain('frontend')
  })

  it('recognises Gradle and Python markers', () => {
    const gradle = detectProjectStack(project({ 'build.gradle.kts': 'implementation("io.grpc:grpc-netty")' }))
    expect(gradle.languages).toContain('java')
    expect(gradle.tools).toContain('gradle')
    expect(gradle.frameworks).toContain('api')

    const python = detectProjectStack(project({ 'requirements.txt': 'fastapi==0.110\npytest\nsqlalchemy\n' }))
    expect(python.languages).toContain('python')
    expect(python.frameworks).toEqual(expect.arrayContaining(['backend', 'testing', 'database']))
  })

  it('falls back to the standard Java source layout when no build file exists', () => {
    const root = project()
    mkdirSync(join(root, 'src/main/java'), { recursive: true })
    const stack = detectProjectStack(root)
    expect(stack.languages).toEqual(['java'])
    expect(stack.signals).toContain('src/main/java')
  })

  it('survives a broken or oversized package.json', () => {
    const broken = detectProjectStack(project({ 'package.json': '{ 坏掉了' }))
    expect(broken.frameworks).toEqual([])

    const huge = detectProjectStack(project({ 'package.json': `{"dependencies":{"${'x'.repeat(300 * 1024)}":"1"}}` }))
    // 超过读取上限就跳过这份文件，不能让一次推荐卡住或抛错。
    expect(huge.frameworks).toEqual([])
    expect(huge.languages).toContain('javascript')
  })

  it('does not throw for a root that does not exist', () => {
    const stack = detectProjectStack(join(tmpdir(), 'nioma-stack-definitely-missing'))
    expect(stack.languages).toEqual([])
  })
})