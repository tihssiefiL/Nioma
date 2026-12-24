import { describe, expect, it } from 'vitest'
import { probeEnvironment, type EnvProbeRunner } from './env-query'

describe('环境查询探针（只读、固定项）', () => {
  it('返回系统元数据与找到的版本，不执行任意命令', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const run: EnvProbeRunner = async (file, args) => {
      calls.push({ file, args })
      return { stdout: `${file.includes('node') ? 'v24.0.0' : 'git version 2.40.0'}\n`, stderr: '' }
    }
    const items = await probeEnvironment({
      platform: 'darwin',
      exists: (path) => path === '/opt/homebrew/bin/node' || path === '/usr/bin/git',
      run,
    })

    const os = items.find((item) => item.id === 'os')
    expect(os?.status).toBe('found')
    const arch = items.find((item) => item.id === 'arch')
    expect(arch?.status).toBe('found')

    const node = items.find((item) => item.id === 'node')
    expect(node?.status).toBe('found')
    expect(node?.path).toBe('/opt/homebrew/bin/node')
    expect(node?.version).toContain('v24.0.0')

    const git = items.find((item) => item.id === 'git')
    expect(git?.status).toBe('found')
    expect(git?.version).toContain('git version')

    // 只按固定参数探测固定位置；python / java / homebrew 不存在 → not_found
    expect(items.find((item) => item.id === 'python')?.status).toBe('not_found')
    expect(items.find((item) => item.id === 'java')?.status).toBe('not_found')
    expect(items.find((item) => item.id === 'homebrew')?.status).toBe('not_found')
    expect(calls.every((call) => call.args.length === 1)).toBe(true)
  })

  it('探测超时如实返回 timeout，不假装未安装', async () => {
    const run: EnvProbeRunner = async () => {
      throw Object.assign(new Error('timeout'), { timedOut: true })
    }
    const items = await probeEnvironment({
      platform: 'darwin',
      exists: (path) => path === '/usr/bin/git',
      run,
    })
    const git = items.find((item) => item.id === 'git')
    expect(git?.status).toBe('timeout')
    expect(git?.note).toContain('超时')
  })

  it('探测执行失败标 error 并保留原因', async () => {
    const run: EnvProbeRunner = async () => {
      throw new Error('spawn EACCES')
    }
    const items = await probeEnvironment({
      platform: 'linux',
      exists: (path) => path === '/usr/bin/python3',
      run,
    })
    const python = items.find((item) => item.id === 'python')
    expect(python?.status).toBe('error')
    expect(python?.note).toContain('spawn EACCES')
  })

  it('Windows 上固定探测项明确标不可用', async () => {
    const items = await probeEnvironment({ platform: 'win32', exists: () => true, run: async () => ({ stdout: '', stderr: '' }) })
    const node = items.find((item) => item.id === 'node')
    expect(node?.status).toBe('error')
    expect(node?.note).toContain('暂不支持')
    // 系统元数据项仍可用
    expect(items.find((item) => item.id === 'os')?.status).toBe('found')
  })

  it('未找到时说明范围，不声称列出了所有安装', async () => {
    const items = await probeEnvironment({
      platform: 'darwin',
      exists: () => false,
      run: async () => ({ stdout: '', stderr: '' }),
    })
    const homebrew = items.find((item) => item.id === 'homebrew')
    expect(homebrew?.status).toBe('not_found')
    expect(homebrew?.note).toContain('不代表系统里没有安装')
  })
})
