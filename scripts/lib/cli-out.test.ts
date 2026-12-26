import { describe, expect, it } from 'vitest'
import { resolve } from 'node:path'
import { parseOutDir } from './cli-out'

describe('parseOutDir', () => {
  it('未传参数时使用本轮默认目录', () => {
    const result = parseOutDir(['bun', 'script.ts'], '../Nioma-doc/research/agent-eval/round7')
    expect(result.explicit).toBe(false)
    expect(result.raw).toBeNull()
    expect(result.outDir).toBe(resolve('../Nioma-doc/research/agent-eval/round7'))
  })

  it('支持 --out=path', () => {
    const result = parseOutDir(['bun', 'script.ts', '--out=/tmp/out'], 'default')
    expect(result.explicit).toBe(true)
    expect(result.raw).toBe('/tmp/out')
    expect(result.outDir).toBe(resolve('/tmp/out'))
  })

  it('支持 --out path', () => {
    const result = parseOutDir(['bun', 'script.ts', '--out', '/tmp/out'], 'default')
    expect(result.explicit).toBe(true)
    expect(result.outDir).toBe(resolve('/tmp/out'))
  })

  it('路径包含空格与中文', () => {
    const target = '/tmp/上下文 基准/第七轮 结果'
    const eq = parseOutDir(['bun', 'script.ts', `--out=${target}`], 'default')
    const spaced = parseOutDir(['bun', 'script.ts', '--out', target], 'default')
    expect(eq.outDir).toBe(resolve(target))
    expect(spaced.outDir).toBe(resolve(target))
  })

  it('显式参数覆盖前面注入的默认参数，最后一次生效', () => {
    const result = parseOutDir(
      ['bun', 'script.ts', '--out=../Nioma-doc/research/agent-eval/round6', '--out=/tmp/round7-temp'],
      'default',
    )
    expect(result.outDir).toBe(resolve('/tmp/round7-temp'))
    const parsedForm = parseOutDir(
      ['bun', 'script.ts', '--out', 'default-injected', '--out', '/tmp/spaced dir'],
      'default',
    )
    expect(parsedForm.outDir).toBe(resolve('/tmp/spaced dir'))
  })

  it('缺少目录参数时报错而不是静默写默认目录', () => {
    expect(() => parseOutDir(['bun', 'script.ts', '--out'], 'default')).toThrow(/缺少目录参数/)
    expect(() => parseOutDir(['bun', 'script.ts', '--out='], 'default')).toThrow(/缺少目录参数/)
    expect(() => parseOutDir(['bun', 'script.ts', '--out', '--other'], 'default')).toThrow(/缺少目录参数/)
  })

  it('忽略无关参数', () => {
    const result = parseOutDir(['bun', 'script.ts', '--mode', 'offline', '--repeat', '2'], 'round7')
    expect(result.explicit).toBe(false)
    expect(result.outDir).toBe(resolve('round7'))
  })
})
