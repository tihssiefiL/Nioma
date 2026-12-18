import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getConfigDir } from '../config-paths'
import {
  MAX_PROJECT_NAME_LENGTH,
  createProjectFolder,
  defaultProjectsRoot,
  resolveBlankProjectTarget,
  resolvePickedProjectRoot,
  validateProjectName,
} from './project-creation'

let tempDir: string | null = null

function createParent(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-project-creation-'))
  return tempDir
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('validateProjectName', () => {
  it('trims surrounding spaces and keeps the rest verbatim', () => {
    expect(validateProjectName('  nioma-demo  ')).toBe('nioma-demo')
    expect(validateProjectName('实验 分支')).toBe('实验 分支')
  })

  it('rejects empty, over-long and path-like names', () => {
    expect(() => validateProjectName('   ')).toThrow('请输入项目名称')
    expect(() => validateProjectName(undefined)).toThrow('请输入项目名称')
    expect(() => validateProjectName('a'.repeat(MAX_PROJECT_NAME_LENGTH + 1))).toThrow(
      `不能超过 ${MAX_PROJECT_NAME_LENGTH} 个字符`,
    )
    expect(() => validateProjectName('a/b')).toThrow('不能包含')
    expect(() => validateProjectName('a\\b')).toThrow('不能包含')
    expect(() => validateProjectName('a:b')).toThrow('不能包含')
    expect(() => validateProjectName('a*b')).toThrow('不能包含')
    expect(() => validateProjectName('a\u0000b')).toThrow('不能包含')
    expect(() => validateProjectName('..')).toThrow('不能是 . 或 ..')
  })

  it('rejects names Windows would silently rewrite or reserve', () => {
    // `C:\work\demo.` 会被系统存成 `demo`：显示名与磁盘名不一致必须提前拦住。
    // （结尾空格已在 trim 时去掉，不需要另外报错。）
    expect(() => validateProjectName('demo.')).toThrow('不能以句点或空格结尾')
    expect(validateProjectName('demo ')).toBe('demo')
    expect(() => validateProjectName('con')).toThrow('Windows 保留名称')
    expect(() => validateProjectName('COM3')).toThrow('Windows 保留名称')
  })
})

describe('createProjectFolder', () => {
  it('creates a folder under the chosen parent and returns its root', () => {
    const parent = createParent()

    const created = createProjectFolder(parent, ' nioma-demo ')

    expect(created.name).toBe('nioma-demo')
    expect(created.root).toBe(join(parent, 'nioma-demo'))
    expect(existsSync(created.root)).toBe(true)
  })

  it('refuses to reuse an existing folder name', () => {
    const parent = createParent()
    mkdirSync(join(parent, 'demo'))

    expect(() => createProjectFolder(parent, 'demo')).toThrow('已存在')
  })

  it('refuses a parent that no longer exists', () => {
    const parent = createParent()
    rmSync(parent, { recursive: true, force: true })

    expect(() => createProjectFolder(parent, 'demo')).toThrow('选择的位置不存在')
  })

  it('creates the default parent on demand instead of failing', () => {
    // 默认位置是应用自己的目录：首次创建时 `projects` 还不存在，应当按需建出来。
    const parent = join(createParent(), 'projects')

    const created = createProjectFolder(parent, 'demo', { createParent: true })

    expect(created.root).toBe(join(parent, 'demo'))
    expect(existsSync(created.root)).toBe(true)
  })

  it('points the default projects root inside the config directory', () => {
    // 开发态与正式安装各有一份配置目录，默认位置跟着它走。
    const root = defaultProjectsRoot()
    expect(root.endsWith('projects')).toBe(true)
    expect(root).toContain(getConfigDir())
  })

  it('never creates the filesystem root itself as a project folder', () => {
    // 名称校验在先：这类输入连目录都不会尝试创建。
    expect(() => createProjectFolder(parse(tmpdir()).root, '..')).toThrow()
  })
})

describe('resolvePickedProjectRoot', () => {
  it('uses the picked folder itself as the project root', () => {
    const picked = createParent()

    expect(resolvePickedProjectRoot(picked)).toBe(picked)
  })

  it('does not create a nested same-name folder inside the pick', () => {
    const parent = createParent()
    const picked = join(parent, 'nioma-demo')
    mkdirSync(picked)

    expect(resolvePickedProjectRoot(picked)).toBe(picked)
    expect(existsSync(join(picked, 'nioma-demo'))).toBe(false)
    expect(readdirSync(picked)).toEqual([])
  })

  it('fails when the picked folder disappeared before creation', () => {
    const picked = createParent()
    rmSync(picked, { recursive: true, force: true })

    expect(() => resolvePickedProjectRoot(picked)).toThrow('选择的位置不存在')
  })

  it('rejects a file and the filesystem root', () => {
    const parent = createParent()
    const file = join(parent, 'file.txt')
    writeFileSync(file, 'x')

    expect(() => resolvePickedProjectRoot(file)).toThrow('选择的位置不存在')
    expect(() => resolvePickedProjectRoot(parse(parent).root)).toThrow('盘符根或文件系统根')
  })
})

describe('resolveBlankProjectTarget', () => {
  it('takes the picked folder as root and keeps the name as display name only', () => {
    const picked = createParent()

    const target = resolveBlankProjectTarget(' nioma-demo ', picked)

    expect(target).toEqual({ name: 'nioma-demo', root: picked })
    // 不会再在所选文件夹里再套一层同名文件夹。
    expect(readdirSync(picked)).toEqual([])
  })

  it('creates a same-name folder under the default root without a location', () => {
    const home = createParent()
    const previous = process.env.NIOMA_HOME
    process.env.NIOMA_HOME = home
    try {
      const target = resolveBlankProjectTarget(' nioma-demo ')

      expect(target).toEqual({ name: 'nioma-demo', root: join(defaultProjectsRoot(), 'nioma-demo') })
      expect(existsSync(target.root)).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.NIOMA_HOME
      else process.env.NIOMA_HOME = previous
    }
  })
})
