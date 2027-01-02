import { describe, expect, it } from 'vitest'
import { createImageOptimizer, type NativeImageLike } from './image-optimizer'

function fakeAdapter(size: { width: number; height: number }, outputs: { png?: Buffer; jpeg?: Buffer } = {}) {
  let resizedTo: { width: number; height: number } | null = null
  const makeImage = (w: number, h: number): NativeImageLike => ({
    isEmpty: () => false,
    getSize: () => ({ width: w, height: h }),
    resize: (opts) => {
      resizedTo = { width: opts.width, height: opts.height }
      return makeImage(opts.width, opts.height)
    },
    toPNG: () => outputs.png ?? Buffer.alloc(100, 1),
    toJPEG: () => outputs.jpeg ?? Buffer.alloc(100, 2),
  })
  return {
    adapter: { createFromBuffer: () => makeImage(size.width, size.height) },
    resized: () => resizedTo,
  }
}

describe('createImageOptimizer（O7 内联图片压缩）', () => {
  it('小图跳过；超大尺寸按长边等比缩放，PNG 保持 PNG', () => {
    const small = fakeAdapter({ width: 800, height: 600 })
    const optimizeSmall = createImageOptimizer(small.adapter)
    expect(optimizeSmall({ data: Buffer.alloc(1000, 1), mimeType: 'image/png' })).toBeNull()
    expect(small.resized()).toBeNull()

    const large = fakeAdapter({ width: 4000, height: 2000 }, { png: Buffer.alloc(500, 3) })
    const optimize = createImageOptimizer(large.adapter, { maxDimension: 2048 })
    const result = optimize({ data: Buffer.alloc(10_000, 1), mimeType: 'image/png' })
    expect(large.resized()).toEqual({ width: 2048, height: 1024 })
    expect(result?.mimeType).toBe('image/png')
    expect(result?.data.length).toBe(500)
  })

  it('JPEG/WebP 输出 JPEG；优化后更大或 GIF 返回 null 保留原图', () => {
    const jpeg = fakeAdapter({ width: 3000, height: 3000 }, { jpeg: Buffer.alloc(400, 4) })
    const optimize = createImageOptimizer(jpeg.adapter)
    const webp = optimize({ data: Buffer.alloc(5000, 1), mimeType: 'image/webp' })
    expect(webp).toMatchObject({ mimeType: 'image/jpeg' })
    expect(webp?.data.length).toBe(400)

    const bigger = fakeAdapter({ width: 3000, height: 3000 }, { jpeg: Buffer.alloc(9000, 4) })
    expect(createImageOptimizer(bigger.adapter)({ data: Buffer.alloc(5000, 1), mimeType: 'image/jpeg' })).toBeNull()

    const gif = fakeAdapter({ width: 3000, height: 3000 })
    expect(createImageOptimizer(gif.adapter)({ data: Buffer.alloc(5000, 1), mimeType: 'image/gif' })).toBeNull()

    const disabled = fakeAdapter({ width: 3000, height: 3000 })
    expect(
      createImageOptimizer(disabled.adapter, { disabled: true })({ data: Buffer.alloc(5000, 1), mimeType: 'image/png' }),
    ).toBeNull()
  })

  it('解码为空或抛错时返回 null', () => {
    const broken = {
      createFromBuffer: (): NativeImageLike => {
        throw new Error('decode failed')
      },
    }
    expect(createImageOptimizer(broken)({ data: Buffer.from('x'), mimeType: 'image/png' })).toBeNull()
    const empty = {
      createFromBuffer: (): NativeImageLike => ({
        isEmpty: () => true,
        getSize: () => ({ width: 0, height: 0 }),
        resize() { return this },
        toPNG: () => Buffer.alloc(0),
        toJPEG: () => Buffer.alloc(0),
      }),
    }
    expect(createImageOptimizer(empty)({ data: Buffer.from('x'), mimeType: 'image/png' })).toBeNull()
  })
})
