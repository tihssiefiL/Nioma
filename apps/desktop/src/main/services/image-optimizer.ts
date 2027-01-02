/**
 * 附件图片发送前的内联优化（O7）。
 *
 * 只缩减「内联进模型上下文」的 base64 体积：长边超过 maxDimension 的静态图
 * 等比缩小，PNG 保持 PNG（保留透明），其余转为 JPEG；GIF 跳过以保留动画；
 * 优化后反而更大或解码失败时返回 null，由调用方使用原图。
 * 通过适配器注入 nativeImage（主进程 Electron），便于单测不依赖 Electron。
 */
export interface NativeImageLike {
  isEmpty(): boolean
  getSize(): { width: number; height: number }
  resize(options: { width: number; height: number; quality?: 'good' | 'better' | 'best' }): NativeImageLike
  toPNG(): Buffer
  toJPEG(quality: number): Buffer
}

export interface NativeImageAdapter {
  createFromBuffer(buffer: Buffer): NativeImageLike
}

export interface ImageOptimizeInput {
  data: Buffer
  mimeType: string
}

export interface OptimizedImage {
  data: Buffer
  mimeType: string
}

export interface ImageOptimizerOptions {
  maxDimension?: number
  /** 小于等于该字节数的图片且尺寸未超限时跳过重编码。 */
  maxInlineBytes?: number
  jpegQuality?: number
  disabled?: boolean
}

export function createImageOptimizer(
  adapter: NativeImageAdapter,
  options: ImageOptimizerOptions = {},
): (input: ImageOptimizeInput) => OptimizedImage | null {
  const maxDimension = options.maxDimension ?? 2048
  const maxInlineBytes = options.maxInlineBytes ?? 1_500_000
  const jpegQuality = options.jpegQuality ?? 82
  const disabled = options.disabled ?? false
  return (input) => {
    if (disabled || input.data.length === 0) return null
    const mime = input.mimeType.toLowerCase()
    // GIF 动画缩放后会丢帧/丢动画，保持原图。
    if (mime === 'image/gif') return null
    let image: NativeImageLike
    try {
      image = adapter.createFromBuffer(input.data)
      if (image.isEmpty()) return null
    } catch {
      return null
    }
    const size = image.getSize()
    if (size.width <= 0 || size.height <= 0) return null
    const maxSide = Math.max(size.width, size.height)
    if (maxSide <= maxDimension && input.data.length <= maxInlineBytes) return null
    const scale = maxSide > maxDimension ? maxDimension / maxSide : 1
    const targetWidth = Math.max(1, Math.round(size.width * scale))
    const targetHeight = Math.max(1, Math.round(size.height * scale))
    try {
      const resized = scale < 1
        ? image.resize({ width: targetWidth, height: targetHeight, quality: 'good' })
        : image
      const keepPng = mime === 'image/png'
      const output = keepPng ? resized.toPNG() : resized.toJPEG(jpegQuality)
      if (!output || output.length === 0 || output.length >= input.data.length) return null
      return { data: output, mimeType: keepPng ? 'image/png' : 'image/jpeg' }
    } catch {
      return null
    }
  }
}
