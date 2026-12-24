import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DependencyPackageEvidence, DependencyScanRepo } from '@nioma/protocol'
import { scanRepository, writeDependencyReport, type DependencyScanDeps } from './dependency-scan'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function json(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'nioma-deps-'))
  roots.push(root)
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, ...rel.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return root
}

function scan(root: string, overrides: Partial<DependencyScanDeps> = {}): DependencyScanRepo {
  return scanRepository(root, {
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return null
      }
    },
    ...overrides,
  })
}

function pick(
  packages: DependencyPackageEvidence[],
  name: string,
  workspace?: string,
): DependencyPackageEvidence[] {
  return packages.filter((item) => item.name === name && item.workspace === workspace)
}

describe('scanRepository', () => {
  it('parses package.json and package-lock v3 with workspaces, transitive deps and multi-version', () => {
    const root = makeRepo({
      'package.json': json({
        name: 'acme-root',
        version: '1.0.0',
        workspaces: ['packages/*'],
        dependencies: { 'left-pad': '^1.3.0', shared: '^2.0.0' },
        devDependencies: { vitest: '^1.0.0' },
        optionalDependencies: { fsevents: '^2.0.0' },
        peerDependencies: { react: '>=18' },
      }),
      'packages/web/package.json': json({
        name: 'web',
        version: '0.1.0',
        dependencies: { shared: '^1.0.0', 'web-only': '1.0.0' },
      }),
      'package-lock.json': json({
        name: 'acme-root',
        version: '1.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': {
            name: 'acme-root',
            version: '1.0.0',
            workspaces: ['packages/*'],
            dependencies: { 'left-pad': '^1.3.0', shared: '^2.0.0' },
            devDependencies: { vitest: '^1.0.0' },
            optionalDependencies: { fsevents: '^2.0.0' },
            peerDependencies: { react: '>=18' },
          },
          'packages/web': {
            name: 'web',
            version: '0.1.0',
            dependencies: { shared: '^1.0.0', 'web-only': '1.0.0' },
          },
          'node_modules/left-pad': { version: '1.3.0', dependencies: { 'dep-a': '^1.0.0' } },
          'node_modules/dep-a': { version: '1.0.0', dependencies: { shared: '^1.0.0' } },
          'node_modules/shared': { version: '2.0.0' },
          'node_modules/vitest': {
            version: '1.0.0',
            dev: true,
            dependencies: { '@vitest/runner': '^1.0.0' },
          },
          'node_modules/@vitest/runner': {
            version: '1.0.0',
            dev: true,
            dependencies: { shared: '^1.0.0' },
          },
          'node_modules/fsevents': { version: '2.3.3', optional: true },
          'node_modules/react': { version: '18.2.0', peer: true },
          'packages/web/node_modules/shared': { version: '1.0.0' },
          'packages/web/node_modules/web-only': {
            version: '1.0.0',
            dependencies: { deep: '^1.0.0' },
          },
          'packages/web/node_modules/deep': { version: '1.0.0' },
        },
      }),
    })

    const repo = scan(root)
    expect(repo.root).toBe(root)
    expect(repo.status).toBe('ok')
    expect(repo.error).toBeUndefined()
    expect(repo.files).toEqual(['package.json', 'package-lock.json', 'packages/web/package.json'])
    expect(repo.workspaces).toEqual(['packages/web'])

    expect(pick(repo.packages, 'left-pad')).toEqual([
      {
        name: 'left-pad',
        version: '1.3.0',
        range: '^1.3.0',
        kind: 'prod',
        evidence: 'package-lock.json',
      },
    ])
    expect(pick(repo.packages, 'vitest')[0]).toMatchObject({
      version: '1.0.0',
      range: '^1.0.0',
      kind: 'dev',
      evidence: 'package-lock.json',
    })
    expect(pick(repo.packages, 'fsevents')[0]).toMatchObject({
      version: '2.3.3',
      range: '^2.0.0',
      kind: 'optional',
    })
    expect(pick(repo.packages, 'react')[0]).toMatchObject({
      version: '18.2.0',
      range: '>=18',
      kind: 'peer',
    })

    // 同名多版本：根 workspace 的 shared@2.0.0 与子包 packages/web 的 shared@1.0.0 都保留。
    const allShared = repo.packages.filter((item) => item.name === 'shared')
    expect(allShared).toHaveLength(2)
    expect(pick(repo.packages, 'shared', undefined)).toHaveLength(1)
    expect(pick(repo.packages, 'shared', undefined)[0]).toMatchObject({
      version: '2.0.0',
      range: '^2.0.0',
      kind: 'prod',
      evidence: 'package-lock.json',
    })
    expect(pick(repo.packages, 'shared', 'packages/web')).toEqual([
      {
        name: 'shared',
        version: '1.0.0',
        range: '^1.0.0',
        kind: 'prod',
        evidence: 'package-lock.json',
        workspace: 'packages/web',
      },
    ])
    expect(pick(repo.packages, 'web-only', 'packages/web')[0]).toMatchObject({
      version: '1.0.0',
      range: '1.0.0',
      kind: 'prod',
    })

    // 传递依赖与依赖链：去重后 shared 不再作为传递依赖重复出现。
    expect(pick(repo.packages, 'dep-a')).toEqual([
      {
        name: 'dep-a',
        version: '1.0.0',
        kind: 'transitive',
        chain: ['left-pad@1.3.0'],
        evidence: 'package-lock.json',
      },
    ])
    expect(pick(repo.packages, '@vitest/runner')[0]).toMatchObject({
      version: '1.0.0',
      kind: 'transitive',
      chain: ['vitest@1.0.0'],
    })
    expect(pick(repo.packages, 'deep', 'packages/web')).toEqual([
      {
        name: 'deep',
        version: '1.0.0',
        kind: 'transitive',
        chain: ['web-only@1.0.0'],
        evidence: 'package-lock.json',
        workspace: 'packages/web',
      },
    ])
    expect(repo.packages).toHaveLength(10)
  })

  it('resolves workspace links in package-lock v3', () => {
    const root = makeRepo({
      'package.json': json({
        name: 'link-app',
        workspaces: ['packages/*'],
        dependencies: { '@acme/lib': 'workspace:*' },
      }),
      'packages/lib/package.json': json({
        name: '@acme/lib',
        version: '0.5.0',
        dependencies: { 'lib-dep': '^1.2.0' },
      }),
      'package-lock.json': json({
        name: 'link-app',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': { name: 'link-app', workspaces: ['packages/*'], dependencies: { '@acme/lib': 'workspace:*' } },
          'packages/lib': {
            name: '@acme/lib',
            version: '0.5.0',
            dependencies: { 'lib-dep': '^1.2.0' },
          },
          'node_modules/@acme/lib': { resolved: 'packages/lib', link: true },
          'packages/lib/node_modules/lib-dep': { version: '1.2.0' },
        },
      }),
    })

    const repo = scan(root)
    expect(repo.status).toBe('ok')
    expect(pick(repo.packages, '@acme/lib')).toEqual([
      {
        name: '@acme/lib',
        version: '0.5.0',
        range: 'workspace:*',
        kind: 'prod',
        evidence: 'package-lock.json',
      },
    ])
    expect(pick(repo.packages, 'lib-dep')).toEqual([
      {
        name: 'lib-dep',
        version: '1.2.0',
        kind: 'transitive',
        chain: ['@acme/lib@0.5.0'],
        evidence: 'package-lock.json',
      },
    ])
  })

  it('parses package-lock v1 nested dependencies and requires', () => {
    const root = makeRepo({
      'package.json': json({
        name: 'v1-app',
        dependencies: { a: '^1.0.0', b: '^2.0.0' },
        devDependencies: { c: '^1.0.0' },
      }),
      'package-lock.json': json({
        name: 'v1-app',
        lockfileVersion: 1,
        dependencies: {
          a: {
            version: '1.0.0',
            requires: { b: '^1.0.0' },
            dependencies: {
              b: {
                version: '1.5.0',
                requires: { shared: '^1.0.0' },
                dependencies: {
                  shared: { version: '1.2.0' },
                },
              },
            },
          },
          b: { version: '2.0.0', requires: { shared: '^2.0.0' } },
          c: { version: '1.0.0' },
          shared: { version: '2.0.0' },
        },
      }),
    })

    const repo = scan(root)
    expect(repo.status).toBe('ok')
    expect(repo.files).toEqual(['package.json', 'package-lock.json'])
    expect(pick(repo.packages, 'a')[0]).toMatchObject({
      version: '1.0.0',
      range: '^1.0.0',
      kind: 'prod',
      evidence: 'package-lock.json',
    })
    expect(pick(repo.packages, 'c')[0]).toMatchObject({
      version: '1.0.0',
      kind: 'dev',
    })

    // 直接依赖 b@2.0.0 与嵌套的传递依赖 b@1.5.0 各自保留。
    const allB = repo.packages.filter((item) => item.name === 'b')
    expect(allB).toHaveLength(2)
    expect(allB.find((item) => item.version === '2.0.0')).toMatchObject({
      kind: 'prod',
      range: '^2.0.0',
    })
    expect(allB.find((item) => item.version === '2.0.0')?.chain).toBeUndefined()
    expect(allB.find((item) => item.version === '1.5.0')).toEqual({
      name: 'b',
      version: '1.5.0',
      kind: 'transitive',
      chain: ['a@1.0.0'],
      evidence: 'package-lock.json',
    })

    // 传递依赖里的多版本 shared：嵌套 1.2.0 与根级 2.0.0。
    const allShared = repo.packages.filter((item) => item.name === 'shared')
    expect(allShared).toHaveLength(2)
    expect(allShared.find((item) => item.version === '2.0.0')).toEqual({
      name: 'shared',
      version: '2.0.0',
      kind: 'transitive',
      chain: ['b@2.0.0'],
      evidence: 'package-lock.json',
    })
    expect(allShared.find((item) => item.version === '1.2.0')).toEqual({
      name: 'shared',
      version: '1.2.0',
      kind: 'transitive',
      chain: ['a@1.0.0', 'b@1.5.0'],
      evidence: 'package-lock.json',
    })
  })

  it('parses text bun.lock with trailing commas, workspaces and transitive deps', () => {
    const bunLock = `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "bun-app",
      "dependencies": {
        "alpha": "^1.0.0",
        "shared": "^2.0.0",
        "nested": "^2.0.0",
        "@acme/lib": "workspace:*",
      },
    },
    "apps/api": {
      "name": "@acme/api",
      "version": "0.2.0",
      "dependencies": {
        "api-lib": "^3.0.0",
      },
    },
    "extras/tool": {
      "name": "tool",
      "dependencies": {
        "tool-dep": "^1.0.0",
      },
    },
    "libs/lib": {
      "name": "@acme/lib",
      "version": "0.7.0",
    },
  },
  "packages": {
    "alpha": ["alpha@1.0.0", "", {
      "dependencies": {
        "nested": "^1.0.0",
        "shared": "^1.0.0",
      },
    }, "sha512-alpha"],
    "alpha/nested": ["nested@1.1.0", "", {
      "optionalDependencies": {
        "opt-child": "1.0.0",
      },
    }, "sha512-nested-1"],
    "alpha/nested/opt-child": ["opt-child@1.0.0", "", {}, "sha512-opt"],
    "alpha/shared": ["shared@1.0.0", "", {}, "sha512-shared-1"],
    "shared": ["shared@2.0.0", "", {}, "sha512-shared-2"],
    "nested": ["nested@2.0.0", "", {}, "sha512-nested-2"],
    "api-lib": ["api-lib@3.2.0", "", {
      "dependencies": {
        "leaf": "^1.0.0",
      },
    }, "sha512-api"],
    "leaf": ["leaf@1.0.0", "", {}, "sha512-leaf"],
    "tool-dep": ["tool-dep@1.4.0", "", {}, "sha512-tool",],
    "@acme/lib": ["@acme/lib@workspace:libs/lib",],
  },
}`
    const root = makeRepo({
      'package.json': json({
        name: 'bun-app',
        version: '1.0.0',
        packageManager: 'bun@1.4.5',
        workspaces: ['apps/*'],
        dependencies: {
          alpha: '^1.0.0',
          shared: '^2.0.0',
          nested: '^2.0.0',
          '@acme/lib': 'workspace:*',
        },
      }),
      'apps/api/package.json': json({
        name: '@acme/api',
        version: '0.2.0',
        dependencies: { 'api-lib': '^3.0.0' },
      }),
      'bun.lock': bunLock,
    })

    const repo = scan(root)
    expect(repo.status).toBe('ok')
    expect(repo.error).toBeUndefined()
    expect(repo.files).toEqual(['package.json', 'bun.lock', 'apps/api/package.json'])
    expect(repo.workspaces).toEqual(['apps/api', 'extras/tool', 'libs/lib'])

    expect(pick(repo.packages, 'alpha')[0]).toMatchObject({
      version: '1.0.0',
      range: '^1.0.0',
      kind: 'prod',
      evidence: 'bun.lock',
    })
    expect(pick(repo.packages, '@acme/lib')).toEqual([
      {
        name: '@acme/lib',
        version: '0.7.0',
        range: 'workspace:*',
        kind: 'prod',
        evidence: 'bun.lock',
      },
    ])
    expect(pick(repo.packages, 'api-lib', 'apps/api')).toEqual([
      {
        name: 'api-lib',
        version: '3.2.0',
        range: '^3.0.0',
        kind: 'prod',
        evidence: 'bun.lock',
        workspace: 'apps/api',
      },
    ])
    // 仅出现在 bun.lock workspaces 映射里的子包，其声明范围也要回填。
    expect(pick(repo.packages, 'tool-dep', 'extras/tool')).toEqual([
      {
        name: 'tool-dep',
        version: '1.4.0',
        range: '^1.0.0',
        kind: 'prod',
        evidence: 'bun.lock',
        workspace: 'extras/tool',
      },
    ])

    // 同名多版本：nested 2.0.0 直接依赖 + alpha 嵌套的 nested 1.1.0 传递依赖。
    const allNested = repo.packages.filter((item) => item.name === 'nested')
    expect(allNested).toHaveLength(2)
    expect(allNested.find((item) => item.version === '2.0.0')?.kind).toBe('prod')
    expect(allNested.find((item) => item.version === '1.1.0')).toEqual({
      name: 'nested',
      version: '1.1.0',
      kind: 'transitive',
      chain: ['alpha@1.0.0'],
      evidence: 'bun.lock',
    })

    // shared：根级 2.0.0 直接依赖 + alpha 嵌套的 1.0.0 传递依赖。
    const allShared = repo.packages.filter((item) => item.name === 'shared')
    expect(allShared).toHaveLength(2)
    expect(allShared.find((item) => item.version === '1.0.0')).toEqual({
      name: 'shared',
      version: '1.0.0',
      kind: 'transitive',
      chain: ['alpha@1.0.0'],
      evidence: 'bun.lock',
    })

    expect(pick(repo.packages, 'opt-child')).toEqual([
      {
        name: 'opt-child',
        version: '1.0.0',
        kind: 'transitive',
        chain: ['alpha@1.0.0', 'nested@1.1.0'],
        evidence: 'bun.lock',
      },
    ])
    expect(pick(repo.packages, 'leaf', 'apps/api')).toEqual([
      {
        name: 'leaf',
        version: '1.0.0',
        kind: 'transitive',
        chain: ['api-lib@3.2.0'],
        evidence: 'bun.lock',
        workspace: 'apps/api',
      },
    ])
    expect(repo.packages).toHaveLength(10)
  })

  it('reports missing lockfile while keeping declaration ranges', () => {
    const root = makeRepo({
      'package.json': json({
        name: 'no-lock',
        dependencies: { foo: '^1.0.0' },
        devDependencies: { bar: '~2.0.0' },
      }),
    })
    const repo = scan(root)
    expect(repo.status).toBe('missing-lockfile')
    expect(repo.error).toBeUndefined()
    expect(repo.files).toEqual(['package.json'])
    expect(repo.notes?.some((note) => note.includes('只有声明范围，无法确定实际版本'))).toBe(true)

    expect(pick(repo.packages, 'foo')).toEqual([
      {
        name: 'foo',
        range: '^1.0.0',
        kind: 'prod',
        evidence: 'package.json',
      },
    ])
    expect(pick(repo.packages, 'bar')[0]).toMatchObject({ range: '~2.0.0', kind: 'dev' })
    expect(repo.packages.every((item) => item.version === undefined)).toBe(true)
  })

  it('reports corrupt lockfiles with declaration fallback', () => {
    const npmRoot = makeRepo({
      'package.json': json({ name: 'bad-npm', dependencies: { foo: '^1.0.0' } }),
      'package-lock.json': '{ "lockfileVersion": 3, "packages": { ',
    })
    const npmRepo = scan(npmRoot)
    expect(npmRepo.status).toBe('failed')
    expect(npmRepo.error).toMatch(/^SCAN_REPO_UNREADABLE: /)
    expect(npmRepo.error).toContain('package-lock.json')
    expect(npmRepo.files).toEqual(['package.json'])
    expect(npmRepo.notes?.some((note) => note.includes('只有声明范围，无法确定实际版本'))).toBe(true)
    expect(pick(npmRepo.packages, 'foo')).toEqual([
      { name: 'foo', range: '^1.0.0', kind: 'prod', evidence: 'package.json' },
    ])

    const bunRoot = makeRepo({
      'package.json': json({ name: 'bad-bun', dependencies: { foo: '^1.0.0' } }),
      'bun.lock': '{ "lockfileVersion": 2, "packages": { ',
    })
    const bunRepo = scan(bunRoot)
    expect(bunRepo.status).toBe('failed')
    expect(bunRepo.error).toMatch(/^SCAN_REPO_UNREADABLE: /)
    expect(bunRepo.error).toContain('bun.lock')
    expect(pick(bunRepo.packages, 'foo')[0]).toMatchObject({
      range: '^1.0.0',
      evidence: 'package.json',
    })
    expect(pick(bunRepo.packages, 'foo')[0]?.version).toBeUndefined()

    const structureRoot = makeRepo({
      'package.json': json({ name: 'bad-structure', dependencies: { foo: '^1.0.0' } }),
      'bun.lock': json({ lockfileVersion: 2, packages: [] }),
    })
    const structureRepo = scan(structureRoot)
    expect(structureRepo.status).toBe('failed')
    expect(structureRepo.error).toContain('packages 字段格式无效')
  })

  it('marks unsupported lockfile formats while keeping declarations', () => {
    const yarnRoot = makeRepo({
      'package.json': json({ name: 'yarn-app', dependencies: { foo: '^1.0.0' } }),
      'yarn.lock': '# yarn lockfile v1\nfoo@^1.0.0:\n  version "1.0.0"\n',
    })
    const yarnRepo = scan(yarnRoot)
    expect(yarnRepo.status).toBe('unsupported')
    expect(yarnRepo.error).toMatch(/^SCAN_REPO_UNREADABLE: /)
    expect(yarnRepo.error).toContain('yarn.lock')
    expect(yarnRepo.files).toEqual(['package.json'])
    expect(yarnRepo.notes?.some((note) => note.includes('只有声明范围，无法确定实际版本'))).toBe(true)
    expect(pick(yarnRepo.packages, 'foo')).toEqual([
      { name: 'foo', range: '^1.0.0', kind: 'prod', evidence: 'package.json' },
    ])

    const futureRoot = makeRepo({
      'package.json': json({ name: 'future-app', dependencies: { foo: '^1.0.0' } }),
      'package-lock.json': json({ lockfileVersion: 99, packages: {} }),
    })
    const futureRepo = scan(futureRoot)
    expect(futureRepo.status).toBe('unsupported')
    expect(futureRepo.error).toContain('不支持的 lockfileVersion：99')
    expect(pick(futureRepo.packages, 'foo')[0]).toMatchObject({ range: '^1.0.0' })
    expect(pick(futureRepo.packages, 'foo')[0]?.version).toBeUndefined()
  })

  it('expands simple workspace globs and skips complex patterns with a note', () => {
    const root = makeRepo({
      'package.json': json({
        name: 'ws-app',
        workspaces: { packages: ['packages/*', 'apps/*', 'tools/**', './single/'] },
      }),
      'packages/a/package.json': json({ name: 'a', dependencies: { 'dep-a': '1.0.0' } }),
      'packages/b/package.json': json({ name: 'b', devDependencies: { 'dep-b': '^2.0.0' } }),
      'apps/web/package.json': json({ name: 'web', dependencies: { 'dep-web': '3.0.0' } }),
      'single/package.json': json({ name: 'single', dependencies: { 'dep-single': '4.0.0' } }),
      'tools/deep/package.json': json({ name: 'deep', dependencies: { 'dep-deep': '5.0.0' } }),
      'packages/nested/inner/package.json': json({
        name: 'inner',
        dependencies: { 'dep-inner': '6.0.0' },
      }),
    })

    const repo = scan(root)
    expect(repo.status).toBe('missing-lockfile')
    expect(repo.workspaces).toEqual(['apps/web', 'packages/a', 'packages/b', 'single'])
    expect(repo.files).toEqual([
      'package.json',
      'apps/web/package.json',
      'packages/a/package.json',
      'packages/b/package.json',
      'single/package.json',
    ])
    expect(repo.notes).toContain('跳过复杂工作区模式：tools/**')
    expect(pick(repo.packages, 'dep-a', 'packages/a')[0]).toMatchObject({
      range: '1.0.0',
      evidence: 'packages/a/package.json',
    })
    expect(pick(repo.packages, 'dep-b', 'packages/b')[0]).toMatchObject({
      range: '^2.0.0',
      kind: 'dev',
      evidence: 'packages/b/package.json',
    })
    expect(pick(repo.packages, 'dep-web', 'apps/web')[0]).toMatchObject({ range: '3.0.0' })
    expect(pick(repo.packages, 'dep-single', 'single')[0]).toMatchObject({ range: '4.0.0' })
    // 复杂模式与仅一层 * 的更深子目录都不会被扫描。
    expect(repo.packages.some((item) => item.name === 'dep-deep')).toBe(false)
    expect(repo.packages.some((item) => item.name === 'dep-inner')).toBe(false)
  })

  it('dedupes same name/version/workspace and caps transitive chains at 6 with cycle protection', () => {
    const root = makeRepo({
      'package.json': json({ name: 'cycle-root', dependencies: { a: '1.0.0', x: '1.0.0' } }),
      'package-lock.json': json({
        name: 'cycle-root',
        lockfileVersion: 3,
        packages: {
          '': { name: 'cycle-root', dependencies: { a: '1.0.0', x: '1.0.0' } },
          'node_modules/a': { version: '1.0.0', dependencies: { b: '1.0.0' } },
          'node_modules/x': { version: '1.0.0', dependencies: { b: '1.0.0' } },
          'node_modules/b': { version: '1.0.0', dependencies: { a: '1.0.0', c: '1.0.0' } },
          'node_modules/c': { version: '1.0.0', dependencies: { d: '1.0.0' } },
          'node_modules/d': { version: '1.0.0', dependencies: { e: '1.0.0' } },
          'node_modules/e': { version: '1.0.0', dependencies: { f: '1.0.0' } },
          'node_modules/f': { version: '1.0.0', dependencies: { g: '1.0.0' } },
          'node_modules/g': { version: '1.0.0', dependencies: { h: '1.0.0' } },
          'node_modules/h': { version: '1.0.0' },
        },
      }),
    })

    const repo = scan(root)
    expect(repo.status).toBe('ok')
    // a 与 x 都依赖 b@1.0.0：去重后 b 只保留一条（先遇到的链），环 a<-b 不重复展开。
    expect(pick(repo.packages, 'a')).toHaveLength(1)
    expect(pick(repo.packages, 'b')).toEqual([
      {
        name: 'b',
        version: '1.0.0',
        kind: 'transitive',
        chain: ['a@1.0.0'],
        evidence: 'package-lock.json',
      },
    ])
    expect(pick(repo.packages, 'c')[0]?.chain).toEqual(['a@1.0.0', 'b@1.0.0'])
    expect(pick(repo.packages, 'd')[0]?.chain).toEqual(['a@1.0.0', 'b@1.0.0', 'c@1.0.0'])
    expect(pick(repo.packages, 'e')[0]?.chain).toEqual(['a@1.0.0', 'b@1.0.0', 'c@1.0.0', 'd@1.0.0'])
    expect(pick(repo.packages, 'f')[0]?.chain).toEqual([
      'a@1.0.0',
      'b@1.0.0',
      'c@1.0.0',
      'd@1.0.0',
      'e@1.0.0',
    ])
    expect(pick(repo.packages, 'g')[0]?.chain).toEqual([
      'a@1.0.0',
      'b@1.0.0',
      'c@1.0.0',
      'd@1.0.0',
      'e@1.0.0',
      'f@1.0.0',
    ])
    expect(pick(repo.packages, 'g')[0]?.chain).toHaveLength(6)
    // 第 7 层 h 不再纳入，并给出截断说明。
    expect(pick(repo.packages, 'h')).toHaveLength(0)
    expect(repo.notes).toContain('依赖链超过 6 层，已截断后续传递依赖')
  })

  it('only reads manifests and lockfiles through the injected reader', () => {
    const root = makeRepo({
      'package.json': json({ name: 'boundary-app', workspaces: ['packages/*'] }),
      'packages/web/package.json': json({ name: 'web', version: '1.0.0' }),
      'package-lock.json': json({
        name: 'boundary-app',
        lockfileVersion: 3,
        packages: { '': { name: 'boundary-app' }, 'packages/web': { name: 'web', version: '1.0.0' } },
      }),
      'src/index.ts': 'export const secret = 1\n',
      'node_modules/hidden/package.json': json({ name: 'hidden', version: '9.9.9' }),
      '.env': 'SECRET=1\n',
    })
    const readPaths: string[] = []
    const repo = scan(root, {
      readFile: (path) => {
        readPaths.push(path)
        try {
          return readFileSync(path, 'utf8')
        } catch {
          return null
        }
      },
    })

    expect(repo.status).toBe('ok')
    expect(readPaths.length).toBeGreaterThanOrEqual(3)
    for (const path of readPaths) {
      const normalized = path.replace(/\\/g, '/')
      expect(
        normalized.endsWith('/package.json') ||
          normalized.endsWith('/package-lock.json') ||
          normalized.endsWith('/bun.lock'),
      ).toBe(true)
      expect(normalized).not.toContain('/src/')
      expect(normalized).not.toContain('/node_modules/')
    }
    expect(readPaths.some((path) => path.endsWith('.env'))).toBe(false)
  })

  it('reports unreadable directories, missing manifests and oversized files', () => {
    const emptyRoot = makeRepo({ 'README.md': 'not a package' })
    const missingManifest = scan(emptyRoot)
    expect(missingManifest.status).toBe('failed')
    expect(missingManifest.error).toContain('未找到 package.json')
    expect(missingManifest.packages).toEqual([])

    const missingDir = join(tmpdir(), `nioma-deps-missing-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    const unreadable = scan(missingDir)
    expect(unreadable.status).toBe('unreadable')
    expect(unreadable.error).toMatch(/^SCAN_REPO_UNREADABLE: /)
    expect(unreadable.packages).toEqual([])
    expect(unreadable.files).toEqual([])

    const blockedDir = scan(emptyRoot, { readDir: () => null })
    expect(blockedDir.status).toBe('unreadable')

    const pkgFixture = makeRepo({ 'package.json': json({ name: 'blocked' }) })
    const blockedFile = scan(pkgFixture, { readFile: () => null })
    expect(blockedFile.status).toBe('failed')
    expect(blockedFile.error).toContain('package.json 无法读取')

    const bigRoot = makeRepo({
      'package.json': json({
        name: 'big',
        dependencies: { foo: '1.0.0' },
        description: 'x'.repeat(200),
      }),
    })
    const bigRepo = scan(bigRoot, { maxFileBytes: 20 })
    expect(bigRepo.status).toBe('failed')
    expect(bigRepo.error).toContain('package.json 无法读取')
    expect(bigRepo.notes?.some((note) => note.includes('大小上限'))).toBe(true)
  })
})

describe('writeDependencyReport', () => {
  it('writes markdown into reports/ and validates filenames', () => {
    const root = mkdtempSync(join(tmpdir(), 'nioma-report-'))
    roots.push(root)

    const defaultReport = writeDependencyReport(root, '# 依赖排查报告\n')
    expect(defaultReport.relativePath).toBe('reports/dependency-report.md')
    expect(defaultReport.absolutePath).toBe(join(root, 'reports', 'dependency-report.md'))
    expect(readFileSync(defaultReport.absolutePath, 'utf8')).toBe('# 依赖排查报告\n')

    const nestedRoot = join(root, 'nested', 'workspace')
    const custom = writeDependencyReport(nestedRoot, '内容', 'cve-2026-01.md')
    expect(custom.relativePath).toBe('reports/cve-2026-01.md')
    expect(custom.absolutePath).toBe(join(nestedRoot, 'reports', 'cve-2026-01.md'))
    expect(readFileSync(custom.absolutePath, 'utf8')).toBe('内容')

    const invalidNames = [
      '',
      '.',
      '..',
      '../evil.md',
      'reports/x.md',
      'a\\b.md',
      'a..b.md',
      '报告.md',
      'a b.md',
    ]
    for (const name of invalidNames) {
      expect(() => writeDependencyReport(root, 'x', name)).toThrow(/SCAN_INVALID_INPUT/)
      expect(() => writeDependencyReport(root, 'x', name)).toThrow(/报告文件名不合法/)
    }
    expect(existsSync(join(root, 'evil.md'))).toBe(false)
    expect(() => writeDependencyReport('', 'x')).toThrow(/SCAN_INVALID_INPUT/)
  })
})
