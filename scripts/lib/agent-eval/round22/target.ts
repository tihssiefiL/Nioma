/**
 * 第二十二轮统一渠道与模型解析。
 *
 * 预检、预算、录制代理、隔离 home 配置、实际执行与最终报告必须使用同一个
 * `EvalTarget`（channelId + provider + modelId）。这里的规则是唯一的：
 *
 * 1. `--channel-id <id>`：精确匹配渠道 ID；不存在时拒绝执行，绝不回退到其他渠道；
 * 2. 未指定 `--channel-id`：取源 home `channels.json` 中的第一个渠道（与应用里
 *    未绑定会话时的默认渠道一致）；
 * 3. `--model <modelId>`：必须存在于目标渠道的 models 列表；不存在时拒绝执行，
 *    绝不静默回退到首个模型；未指定时取该渠道的第一个模型。
 *
 * 真实运行前，隔离 home 只保留这个目标渠道，且 models 只保留目标模型。
 */
import { OPENCODE_GO_MODELS } from '@earendil-works/pi-ai/providers/opencode-go.models'

export interface Round22ChannelSummary {
  id: string
  label: string
  provider: string
  baseUrl: string
  models: string[]
  isDeepSeek: boolean
}

export interface EvalTarget {
  channelId: string
  channelLabel: string
  provider: string
  modelId: string
  /** 渠道在源 home 中保存的全部模型（元数据，不含凭据）。 */
  availableModels: string[]
  /** 渠道在源 home 中配置的 baseUrl（元数据）。 */
  channelBaseUrl: string
  sourceHome: string | null
  selectionReason: 'explicit-channel' | 'default-first-channel'
  explicitModel: boolean
}

export interface EvalTargetResolution {
  ok: boolean
  target: EvalTarget | null
  errors: string[]
}

/** 网关厂商（按模型路由到各自端点）的标识；目前只有 OpenCode Go。 */
export const GATEWAY_PROVIDERS = new Set(['opencode-go'])

export function resolveEvalTarget(
  channels: readonly Round22ChannelSummary[],
  selection: { channelId?: string; model?: string },
  meta: { sourceHome: string | null },
): EvalTargetResolution {
  const errors: string[] = []
  if (channels.length === 0) {
    return { ok: false, target: null, errors: ['未找到可用渠道配置（channels.json 缺失或为空）'] }
  }
  const explicitChannelId = selection.channelId?.trim()
  let channel: Round22ChannelSummary | undefined
  let selectionReason: EvalTarget['selectionReason'] = 'default-first-channel'
  if (explicitChannelId) {
    channel = channels.find((item) => item.id === explicitChannelId)
    if (!channel) {
      errors.push(
        `指定渠道不存在：${explicitChannelId}（可用渠道 ID：${channels.map((item) => item.id).join('、')}；禁止回退到其他渠道）`,
      )
      return { ok: false, target: null, errors }
    }
    selectionReason = 'explicit-channel'
  } else {
    channel = channels[0]
  }
  if (!channel) {
    return { ok: false, target: null, errors: ['未找到可用渠道配置（channels.json 为空）'] }
  }
  const explicitModel = selection.model?.trim()
  let modelId: string
  if (explicitModel) {
    if (!channel.models.includes(explicitModel)) {
      errors.push(
        `指定模型不存在于渠道「${channel.label}」（${channel.provider}）：${explicitModel}（可用模型：${channel.models.join('、')}；禁止静默回退到其他模型）`,
      )
      return { ok: false, target: null, errors }
    }
    modelId = explicitModel
  } else {
    modelId = channel.models[0] ?? ''
    if (!modelId) {
      errors.push(`渠道「${channel.label}」（${channel.provider}）未配置任何模型`)
      return { ok: false, target: null, errors }
    }
  }
  return {
    ok: true,
    errors: [],
    target: {
      channelId: channel.id,
      channelLabel: channel.label,
      provider: channel.provider,
      modelId,
      availableModels: [...channel.models],
      channelBaseUrl: channel.baseUrl,
      sourceHome: meta.sourceHome,
      selectionReason,
      explicitModel: Boolean(explicitModel),
    },
  }
}

export interface EvalEndpointResolution {
  /** 上游端点 baseUrl（代理转发的目标）。 */
  endpointBaseUrl: string | null
  source: 'gateway-catalog' | 'channel-base-url' | 'unresolved'
  issue?: string
}

/**
 * 解析目标模型实际发请求的端点 baseUrl。
 *
 * - 网关厂商（OpenCode Go）：运行时按 Pi 内置目录的 per-model 端点发请求
 *   （例如 deepseek-v4.1-flash → https://opencode.ai/inference/go/openai/v1）；
 *   目录里找不到该模型时运行时回退到渠道 baseUrl，这里保持一致；
 * - 非网关厂商：直接使用渠道 baseUrl。
 *
 * 端点解析结果用于构造录制代理的上游；无法确定时真实执行必须拒绝。
 */
export function resolveEvalEndpointBaseUrl(target: EvalTarget): EvalEndpointResolution {
  const channelBase = normalizeBaseUrl(target.channelBaseUrl)
  if (GATEWAY_PROVIDERS.has(target.provider)) {
    const catalog = gatewayCatalogEntry(target.provider, target.modelId)
    if (catalog?.baseUrl) {
      return { endpointBaseUrl: normalizeBaseUrl(catalog.baseUrl), source: 'gateway-catalog' }
    }
    if (channelBase) return { endpointBaseUrl: channelBase, source: 'channel-base-url' }
    return {
      endpointBaseUrl: null,
      source: 'unresolved',
      issue: `网关模型 ${target.provider}/${target.modelId} 未在 Pi 目录中找到端点，且渠道 baseUrl 为空`,
    }
  }
  if (channelBase) return { endpointBaseUrl: channelBase, source: 'channel-base-url' }
  return {
    endpointBaseUrl: null,
    source: 'unresolved',
    issue: `渠道 ${target.provider} 未配置 baseUrl`,
  }
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

function gatewayCatalogEntry(provider: string, modelId: string): { baseUrl?: string; api?: string } | null {
  if (provider !== 'opencode-go') return null
  const models = OPENCODE_GO_MODELS as Record<string, { baseUrl?: string; api?: string } | undefined>
  return models[modelId] ?? null
}
