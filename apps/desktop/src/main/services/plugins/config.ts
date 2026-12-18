/**
 * 插件配置：非敏感值写 `configs/<pluginId>.json`，敏感值只存 SecretStore
 * （key 形如 `plugin.<pluginId>.<propertyKey>`），永不落盘到配置模板文件。
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { describeError } from '@nioma/protocol'
import type {
  PluginConfigInput,
  PluginConfigProperty,
  PluginConfigState,
  PluginManifest,
} from '@nioma/protocol'
import type { SecretStore } from '../../storage/secret-store'
import { writeJsonFileAtomic } from '../../storage/safe-file'

export const PLUGIN_CONFIG_STRING_MAX = 4000

export interface PluginConfigContext {
  configPath: string
  secrets: SecretStore
}

type ConfigValue = string | number | boolean

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

/** SecretStore 键：`plugin.<pluginId>.<key>`。 */
export function pluginSecretKey(pluginId: string, key: string): string {
  return `plugin.${pluginId}.${key}`
}

function propertiesOf(manifest: PluginManifest): Record<string, PluginConfigProperty> {
  return manifest.configuration?.properties ?? {}
}

function invalid(detail: string): Error {
  return new Error(describeError('PLUGIN_CONFIG_INVALID', detail))
}

function isValidPropertyValue(prop: PluginConfigProperty, value: unknown): value is ConfigValue {
  switch (prop.type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'string':
    case 'textarea':
      return typeof value === 'string' && value.length <= PLUGIN_CONFIG_STRING_MAX
    case 'select':
      return typeof value === 'string' && (prop.options ?? []).includes(value)
    case 'secret':
    default:
      return false
  }
}

function describeValueError(prop: PluginConfigProperty, key: string, value: unknown): string {
  switch (prop.type) {
    case 'number':
      return `配置项 ${key} 必须是有限数字`
    case 'boolean':
      return `配置项 ${key} 必须是布尔值`
    case 'select':
      return `配置项 ${key} 必须是可选值之一（${(prop.options ?? []).join(' / ')}）`
    case 'string':
    case 'textarea':
      return typeof value === 'string'
        ? `配置项 ${key} 超过 ${PLUGIN_CONFIG_STRING_MAX} 字符`
        : `配置项 ${key} 必须是字符串`
    case 'secret':
    default:
      return `配置项 ${key} 不能通过 values 提交`
  }
}

function readStoredValues(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch {
    return {}
  }
  if (!isPlainObject(parsed)) return {}
  const values = parsed.values
  return isPlainObject(values) ? values : {}
}

/** 只保留模板里声明过、类型仍匹配的非敏感值（模板升级后可安全丢弃旧值）。 */
function sanitizeStoredValues(
  properties: Record<string, PluginConfigProperty>,
  raw: Record<string, unknown>,
): Record<string, ConfigValue> {
  const out: Record<string, ConfigValue> = {}
  for (const key of Object.keys(properties)) {
    const prop = properties[key]
    if (!prop || prop.type === 'secret') continue
    if (!hasOwn(raw, key)) continue
    const value = raw[key]
    if (isValidPropertyValue(prop, value)) out[key] = value
  }
  return out
}

/** 必填但未填写的字段（secret 必须有已保存值，default 不适用于 secret）。 */
export function computeMissingConfig(
  manifest: PluginManifest,
  values: Record<string, ConfigValue>,
  secretsSet: readonly string[],
): string[] {
  const properties = propertiesOf(manifest)
  const savedSecrets = new Set(secretsSet)
  const missing: string[] = []
  for (const key of Object.keys(properties)) {
    const prop = properties[key]
    if (!prop || prop.required !== true) continue
    if (prop.type === 'secret') {
      if (!savedSecrets.has(key)) missing.push(key)
      continue
    }
    const value = values[key]
    if (value === undefined) {
      missing.push(key)
      continue
    }
    if (typeof value === 'string' && value.trim() === '') {
      missing.push(key)
      continue
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      missing.push(key)
    }
  }
  return missing
}

function computeState(
  manifest: PluginManifest,
  pluginId: string,
  context: PluginConfigContext,
  stored: Record<string, ConfigValue>,
): PluginConfigState {
  const properties = propertiesOf(manifest)
  const values: Record<string, ConfigValue> = {}
  for (const key of Object.keys(properties)) {
    const prop = properties[key]
    if (!prop || prop.type === 'secret') continue
    if (hasOwn(stored, key)) {
      values[key] = stored[key] as ConfigValue
      continue
    }
    if (prop.default !== undefined) values[key] = prop.default
  }

  const secretsSet: string[] = []
  for (const key of Object.keys(properties)) {
    const prop = properties[key]
    if (!prop || prop.type !== 'secret') continue
    const secret = context.secrets.get(pluginSecretKey(pluginId, key))
    if (secret !== null && secret !== '') secretsSet.push(key)
  }

  return {
    pluginId,
    values,
    secretsSet,
    missing: computeMissingConfig(manifest, values, secretsSet),
  }
}

/** 读取插件配置状态：非敏感值（无值回退 default）+ 已保存的 secret key。 */
export function pluginConfigState(
  manifest: PluginManifest,
  pluginId: string,
  context: PluginConfigContext,
): PluginConfigState {
  const properties = propertiesOf(manifest)
  const stored = sanitizeStoredValues(properties, readStoredValues(context.configPath))
  return computeState(manifest, pluginId, context, stored)
}

/**
 * 更新插件配置：values 只接受模板声明的非敏感字段并做类型校验；secrets
 * 写入 SecretStore（空串等同清除）；clearSecrets 显式清除。返回新的状态。
 */
export function updatePluginConfig(
  manifest: PluginManifest,
  pluginId: string,
  input: PluginConfigInput,
  context: PluginConfigContext,
): PluginConfigState {
  const rawInput: unknown = input
  if (!isPlainObject(rawInput)) throw invalid('配置输入必须是对象')
  const properties = propertiesOf(manifest)

  const nextStored = sanitizeStoredValues(properties, readStoredValues(context.configPath))

  // 非敏感值：逐 key 覆盖（只覆盖这次给出的 key）。
  const valuesInput = rawInput.values
  if (valuesInput !== undefined) {
    if (!isPlainObject(valuesInput)) throw invalid('values 必须是对象')
    for (const key of Object.keys(valuesInput)) {
      const rawValue = valuesInput[key]
      const prop = hasOwn(properties, key) ? properties[key] : undefined
      if (!prop) throw invalid(`未知配置项：${key}`)
      if (prop.type === 'secret') throw invalid(`配置项 ${key} 是敏感字段，请通过 secrets 提交`)
      if (!isValidPropertyValue(prop, rawValue)) {
        throw invalid(describeValueError(prop, key, rawValue))
      }
      nextStored[key] = rawValue
    }
  }

  // 敏感值：先校验全部输入，再落 SecretStore。
  const secretSets: Array<{ key: string; value: string }> = []
  const secretsInput = rawInput.secrets
  if (secretsInput !== undefined) {
    if (!isPlainObject(secretsInput)) throw invalid('secrets 必须是对象')
    for (const key of Object.keys(secretsInput)) {
      const prop = hasOwn(properties, key) ? properties[key] : undefined
      if (!prop || prop.type !== 'secret') throw invalid(`未知敏感配置项：${key}`)
      const rawValue = secretsInput[key]
      if (typeof rawValue !== 'string') throw invalid(`敏感配置项 ${key} 必须是字符串`)
      if (rawValue.length > PLUGIN_CONFIG_STRING_MAX) {
        throw invalid(`敏感配置项 ${key} 超过 ${PLUGIN_CONFIG_STRING_MAX} 字符`)
      }
      secretSets.push({ key, value: rawValue })
    }
  }

  const clearKeys: string[] = []
  const clearInput = rawInput.clearSecrets
  if (clearInput !== undefined) {
    if (!Array.isArray(clearInput)) throw invalid('clearSecrets 必须是数组')
    for (const key of clearInput) {
      if (typeof key !== 'string') throw invalid('clearSecrets 只能包含字段名')
      const prop = hasOwn(properties, key) ? properties[key] : undefined
      if (!prop || prop.type !== 'secret') throw invalid(`未知敏感配置项：${key}`)
      clearKeys.push(key)
    }
  }

  for (const key of clearKeys) context.secrets.delete(pluginSecretKey(pluginId, key))
  for (const entry of secretSets) {
    const storeKey = pluginSecretKey(pluginId, entry.key)
    if (entry.value === '') context.secrets.delete(storeKey)
    else context.secrets.set(storeKey, entry.value)
  }

  // 配置文件只存非敏感值；没有任何值时不保留空文件。
  if (Object.keys(nextStored).length > 0) {
    writeJsonFileAtomic(context.configPath, { version: 1, values: nextStored })
  } else if (existsSync(context.configPath)) {
    rmSync(context.configPath, { force: true })
  }

  return computeState(manifest, pluginId, context, nextStored)
}
