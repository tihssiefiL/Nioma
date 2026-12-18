import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PluginConfigInput, PluginManifest } from '@nioma/protocol'
import { MemorySecretStore } from '../../storage/secret-store'
import {
  computeMissingConfig,
  pluginConfigState,
  pluginSecretKey,
  updatePluginConfig,
  type PluginConfigContext,
} from './config'

let root: string | null = null

function setup(manifest: PluginManifest) {
  root = mkdtempSync(join(tmpdir(), 'nioma-plugin-config-'))
  const configPath = join(root, 'configs', 'com.example.demo.json')
  const secrets = new MemorySecretStore()
  const context: PluginConfigContext = { configPath, secrets }
  return { root, configPath, secrets, context, manifest, pluginId: manifest.id }
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
})

const demoManifest: PluginManifest = {
  schemaVersion: 1,
  id: 'com.example.demo',
  name: 'Demo',
  version: '1.0.0',
  description: 'Demo plugin',
  configuration: {
    properties: {
      greeting: { type: 'string', title: 'Greeting', default: 'hello' },
      count: { type: 'number', title: 'Count', default: 3 },
      strict: { type: 'boolean', title: 'Strict' },
      mode: { type: 'select', title: 'Mode', options: ['fast', 'slow'], default: 'fast' },
      notes: { type: 'textarea', title: 'Notes' },
      apiKey: { type: 'secret', title: 'API Key', required: true },
      token: { type: 'secret', title: 'Token' },
      requiredName: { type: 'string', title: 'Name', required: true },
    },
  },
}

describe('pluginConfigState', () => {
  it('returns defaults, no secrets and required missing fields', () => {
    const { manifest, pluginId, context } = setup(demoManifest)
    const state = pluginConfigState(manifest, pluginId, context)
    expect(state).toEqual({
      pluginId: 'com.example.demo',
      values: { greeting: 'hello', count: 3, mode: 'fast' },
      secretsSet: [],
      missing: ['apiKey', 'requiredName'],
    })
  })

  it('merges stored values over defaults and drops unknown / secret / mismatched stored keys', () => {
    const { manifest, pluginId, context, configPath } = setup(demoManifest)
    mkdirSync(dirname(configPath), { recursive: true })
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        values: {
          greeting: 'hi',
          count: 'not-a-number',
          mode: 'slow',
          notes: 'n',
          apiKey: 'should-not-be-read',
          unknown: 'x',
        },
      }),
    )
    const state = pluginConfigState(manifest, pluginId, context)
    expect(state.values).toEqual({ greeting: 'hi', count: 3, mode: 'slow', notes: 'n' })
    expect(state.secretsSet).toEqual([])
    expect(state.missing).toEqual(['apiKey', 'requiredName'])
  })

  it('tolerates malformed config files', () => {
    const { manifest, pluginId, context, configPath } = setup(demoManifest)
    mkdirSync(dirname(configPath), { recursive: true })
    writeFileSync(configPath, '{ nope')
    expect(pluginConfigState(manifest, pluginId, context).values).toEqual({
      greeting: 'hello',
      count: 3,
      mode: 'fast',
    })
  })

  it('lists only saved non-empty secrets and treats secret required fields accordingly', () => {
    const { manifest, pluginId, context, secrets } = setup(demoManifest)
    secrets.set(pluginSecretKey(pluginId, 'apiKey'), 'v')
    secrets.set(pluginSecretKey(pluginId, 'token'), '')
    const state = pluginConfigState(manifest, pluginId, context)
    expect(state.secretsSet).toEqual(['apiKey'])
    expect(state.missing).toEqual(['requiredName'])
  })

  it('treats required string fields with empty values or defaults as missing when blank', () => {
    const manifest: PluginManifest = {
      schemaVersion: 1,
      id: 'com.example.blank',
      name: 'Blank',
      version: '1.0.0',
      description: 'd',
      configuration: {
        properties: {
          emptyDefault: { type: 'string', title: 'Empty', required: true, default: '' },
          requiredNoDefault: { type: 'string', title: 'Req', required: true },
          optional: { type: 'number', title: 'Opt', required: true, default: 0 },
        },
      },
    }
    expect(
      computeMissingConfig(manifest, { emptyDefault: '', optional: 0 }, []),
    ).toEqual(['emptyDefault', 'requiredNoDefault'])
  })
})

describe('updatePluginConfig', () => {
  it('merges non-secret values per key and only writes declared values to configs file', () => {
    const { manifest, pluginId, context, configPath, secrets } = setup(demoManifest)
    const first = updatePluginConfig(
      manifest,
      pluginId,
      {
        values: {
          greeting: 'yo',
          count: 7,
          strict: true,
          mode: 'slow',
          notes: 'note',
          requiredName: 'ok',
        },
        secrets: { apiKey: 'sk-super-secret' },
      },
      context,
    )
    expect(first.values).toEqual({
      greeting: 'yo',
      count: 7,
      strict: true,
      mode: 'slow',
      notes: 'note',
      requiredName: 'ok',
    })
    expect(first.secretsSet).toEqual(['apiKey'])
    expect(first.missing).toEqual([])
    expect(secrets.get('plugin.com.example.demo.apiKey')).toBe('sk-super-secret')

    const raw = readFileSync(configPath, 'utf8')
    expect(raw).not.toContain('sk-super-secret')
    expect(raw).not.toContain('apiKey')
    expect(JSON.parse(raw)).toEqual({
      version: 1,
      values: {
        greeting: 'yo',
        count: 7,
        strict: true,
        mode: 'slow',
        notes: 'note',
        requiredName: 'ok',
      },
    })

    const second = updatePluginConfig(manifest, pluginId, { values: { count: 9 } }, context)
    expect(second.values).toMatchObject({ greeting: 'yo', count: 9, requiredName: 'ok' })
    expect(second.secretsSet).toEqual(['apiKey'])
  })

  it('rejects unknown keys, secret keys in values and wrong types', () => {
    const { manifest, pluginId, context, configPath, secrets } = setup(demoManifest)
    const bad: Array<Record<string, unknown>> = [
      { nope: 'x' },
      { apiKey: 'sk-x' },
      { count: 'abc' },
      { count: Number.NaN },
      { count: Number.POSITIVE_INFINITY },
      { strict: 'yes' },
      { mode: 'medium' },
      { greeting: 42 },
      { notes: 'x'.repeat(4001) },
      { ['__proto__']: 'x' },
    ]
    for (const values of bad) {
      expect(() =>
        updatePluginConfig(
          manifest,
          pluginId,
          { values } as unknown as PluginConfigInput,
          context,
        ),
      ).toThrow(/PLUGIN_CONFIG_INVALID/)
    }
    expect(existsSync(configPath)).toBe(false)
    expect(secrets.get(pluginSecretKey(pluginId, 'apiKey'))).toBeNull()

    expect(() =>
      updatePluginConfig(manifest, pluginId, 'nope' as unknown as PluginConfigInput, context),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)
    expect(() =>
      updatePluginConfig(
        manifest,
        pluginId,
        { values: { greeting: 'x' }, secrets: 'x' } as unknown as PluginConfigInput,
        context,
      ),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)
  })

  it('stores secrets only in SecretStore; empty string clears; clearSecrets removes', () => {
    const { manifest, pluginId, context, configPath, secrets } = setup(demoManifest)
    updatePluginConfig(
      manifest,
      pluginId,
      { values: { requiredName: 'n' }, secrets: { apiKey: 'first', token: 'tok' } },
      context,
    )
    expect(secrets.get(pluginSecretKey(pluginId, 'apiKey'))).toBe('first')

    // 覆盖
    const overwritten = updatePluginConfig(
      manifest,
      pluginId,
      { secrets: { apiKey: 'second' } },
      context,
    )
    expect(secrets.get(pluginSecretKey(pluginId, 'apiKey'))).toBe('second')
    expect(overwritten.secretsSet).toEqual(['apiKey', 'token'])

    // 空串等同清除
    const cleared = updatePluginConfig(
      manifest,
      pluginId,
      { secrets: { apiKey: '' } },
      context,
    )
    expect(secrets.get(pluginSecretKey(pluginId, 'apiKey'))).toBeNull()
    expect(cleared.secretsSet).toEqual(['token'])
    expect(cleared.missing).toEqual(['apiKey'])

    // clearSecrets 显式清除；同次提交的 secrets 优先于 clearSecrets
    const explicit = updatePluginConfig(
      manifest,
      pluginId,
      { clearSecrets: ['token', 'apiKey'], secrets: { apiKey: 'fresh' } },
      context,
    )
    expect(secrets.get(pluginSecretKey(pluginId, 'token'))).toBeNull()
    expect(secrets.get(pluginSecretKey(pluginId, 'apiKey'))).toBe('fresh')
    expect(explicit.secretsSet).toEqual(['apiKey'])

    expect(readFileSync(configPath, 'utf8')).not.toContain('fresh')
    expect(readFileSync(configPath, 'utf8')).not.toContain('tok')
  })

  it('rejects invalid secrets / clearSecrets inputs', () => {
    const { manifest, pluginId, context, secrets } = setup(demoManifest)
    expect(() =>
      updatePluginConfig(
        manifest,
        pluginId,
        { secrets: { nope: 'x' } } as unknown as PluginConfigInput,
        context,
      ),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)
    expect(() =>
      updatePluginConfig(
        manifest,
        pluginId,
        { secrets: { greeting: 'x' } } as unknown as PluginConfigInput,
        context,
      ),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)
    expect(() =>
      updatePluginConfig(
        manifest,
        pluginId,
        { secrets: { apiKey: 123 } } as unknown as PluginConfigInput,
        context,
      ),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)
    expect(() =>
      updatePluginConfig(
        manifest,
        pluginId,
        { secrets: { apiKey: 'x'.repeat(4001) } },
        context,
      ),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)
    expect(() =>
      updatePluginConfig(
        manifest,
        pluginId,
        { clearSecrets: ['nope'] } as unknown as PluginConfigInput,
        context,
      ),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)
    expect(() =>
      updatePluginConfig(
        manifest,
        pluginId,
        { clearSecrets: ['greeting'] } as unknown as PluginConfigInput,
        context,
      ),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)
    expect(() =>
      updatePluginConfig(
        manifest,
        pluginId,
        { clearSecrets: 'apiKey' } as unknown as PluginConfigInput,
        context,
      ),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)
    expect(secrets.get(pluginSecretKey(pluginId, 'apiKey'))).toBeNull()
  })

  it('does not write a configs file for secret-only plugins', () => {
    const manifest: PluginManifest = {
      schemaVersion: 1,
      id: 'com.example.secret',
      name: 'Secret Only',
      version: '1.0.0',
      description: 'd',
      configuration: {
        properties: {
          apiKey: { type: 'secret', title: 'Key', required: true },
        },
      },
    }
    const { pluginId, context, configPath, secrets } = setup(manifest)
    const state = updatePluginConfig(manifest, pluginId, { secrets: { apiKey: 'v' } }, context)
    expect(state.missing).toEqual([])
    expect(state.secretsSet).toEqual(['apiKey'])
    expect(existsSync(configPath)).toBe(false)
    expect(secrets.get('plugin.com.example.secret.apiKey')).toBe('v')
  })

  it('handles plugins without a configuration template', () => {
    const manifest: PluginManifest = {
      schemaVersion: 1,
      id: 'com.example.plain',
      name: 'Plain',
      version: '1.0.0',
      description: 'd',
    }
    const { pluginId, context } = setup(manifest)
    expect(pluginConfigState(manifest, pluginId, context)).toEqual({
      pluginId: 'com.example.plain',
      values: {},
      secretsSet: [],
      missing: [],
    })
    expect(updatePluginConfig(manifest, pluginId, {}, context)).toEqual({
      pluginId: 'com.example.plain',
      values: {},
      secretsSet: [],
      missing: [],
    })
    expect(() =>
      updatePluginConfig(manifest, pluginId, { values: { x: 'y' } }, context),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)
    expect(() =>
      updatePluginConfig(manifest, pluginId, { secrets: { x: 'y' } }, context),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)
  })
})
