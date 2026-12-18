// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type {
  PluginConfigInput,
  PluginConfigState,
  PluginConfiguration,
} from '@nioma/protocol'
import { destroyNotifications } from '../../ui'
import { PluginConfigForm } from './PluginConfigForm'

const configuration: PluginConfiguration = {
  properties: {
    days: {
      type: 'number',
      title: '回溯天数',
      required: true,
      description: '包含今天在内的天数',
    },
    language: {
      type: 'select',
      title: '语言',
      options: ['中文', 'English'],
      default: '中文',
    },
    notify: { type: 'boolean', title: '完成后提醒', default: false },
    note: { type: 'string', title: '备注', placeholder: '可选备注' },
    template: { type: 'textarea', title: '附加说明' },
    token: { type: 'secret', title: 'API Token', required: true },
  },
}

const baseState: PluginConfigState = {
  pluginId: 'com.test.demo',
  values: { days: 7, language: '中文', notify: false },
  secretsSet: ['token'],
  missing: [],
}

function installBridge(updateConfig: (id: string, input: PluginConfigInput) => Promise<PluginConfigState>) {
  const mock = vi.fn(updateConfig)
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { plugins: { updateConfig: mock } },
  })
  return mock
}

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
  destroyNotifications()
})

describe('PluginConfigForm', () => {
  it('renders typed fields, never echoes secrets and submits values plus secrets', async () => {
    const updateConfig = installBridge(async (id) => ({
      pluginId: id,
      values: { days: 14, language: 'English', notify: true, note: 'hello' },
      secretsSet: ['token'],
      missing: [],
    }))
    const onSaved = vi.fn()
    render(
      <PluginConfigForm
        pluginId="com.test.demo"
        configuration={configuration}
        state={baseState}
        onSaved={onSaved}
      />,
    )

    expect(screen.getByText('已设置')).toBeTruthy()
    expect(screen.getByText('API Token')).toBeTruthy()
    expect((screen.getByLabelText('回溯天数') as HTMLInputElement).value).toBe('7')
    // 密码框永不回显已有值。
    expect((screen.getByLabelText('API Token') as HTMLInputElement).value).toBe('')

    fireEvent.change(screen.getByLabelText('回溯天数'), { target: { value: '14' } })
    fireEvent.click(screen.getByRole('combobox', { name: '语言' }))
    fireEvent.click(screen.getByRole('option', { name: 'English' }))
    fireEvent.click(screen.getByLabelText('完成后提醒'))
    fireEvent.change(screen.getByLabelText('备注'), { target: { value: 'hello' } })
    fireEvent.change(screen.getByLabelText('API Token'), { target: { value: 'sekret' } })
    expect(screen.getByText('保存后更新')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))
    await waitFor(() =>
      expect(updateConfig).toHaveBeenCalledWith('com.test.demo', {
        values: { days: 14, language: 'English', notify: true, note: 'hello' },
        secrets: { token: 'sekret' },
      }),
    )
    expect(onSaved).toHaveBeenCalled()
  })

  it('clears a saved secret through clearSecrets instead of sending a value', async () => {
    const updateConfig = installBridge(async (id) => ({
      pluginId: id,
      values: baseState.values,
      secretsSet: [],
      missing: ['token'],
    }))
    const onSaved = vi.fn()
    render(
      <PluginConfigForm
        pluginId="com.test.demo"
        configuration={configuration}
        state={baseState}
        onSaved={onSaved}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '清除' }))
    expect(screen.getByText('保存后清除')).toBeTruthy()
    expect(screen.getByPlaceholderText('保存后清除已保存的值')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))
    await waitFor(() =>
      expect(updateConfig).toHaveBeenCalledWith('com.test.demo', {
        values: { days: 7, language: '中文', notify: false },
        clearSecrets: ['token'],
      }),
    )
    expect(onSaved).toHaveBeenCalled()
  })

  it('shows missing required fields and blocks invalid numbers locally', async () => {
    const updateConfig = installBridge(async (id) => ({
      pluginId: id,
      values: baseState.values,
      secretsSet: ['token'],
      missing: [],
    }))
    render(
      <PluginConfigForm
        pluginId="com.test.demo"
        configuration={configuration}
        state={{ ...baseState, missing: ['token'] }}
      />,
    )

    expect(screen.getByText(/还有必填配置未填写：API Token/)).toBeTruthy()

    fireEvent.change(screen.getByLabelText('回溯天数'), { target: { value: 'abc' } })
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))
    expect((await screen.findByRole('alert')).textContent).toContain('「回溯天数」必须是数字')
    expect(updateConfig).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('回溯天数'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))
    expect(screen.getByRole('alert').textContent).toContain('请填写必填项：回溯天数')
    expect(updateConfig).not.toHaveBeenCalled()
  })
})
