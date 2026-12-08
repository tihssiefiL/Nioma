// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { Upload } from './Upload'

/**
 * Upload 的交互基线：点击/键盘触发系统文件选择、change 与 drop 走同一条
 * onFiles、重复选择同一文件仍回调（value 清空）、禁用态完全不可触发。
 * 组件不读文件内容，这里只验证 File 列表的传递。
 */

afterEach(cleanup)

function file(name = 'skill.md'): File {
  return new File(['# skill'], name, { type: 'text/markdown' })
}

function fileInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')
  if (!input) throw new Error('缺少隐藏的 file input')
  return input
}

describe('Upload 按钮模式', () => {
  it('渲染 kit 按钮与隐藏 input，accept / multiple / aria-label 透传', () => {
    const { container, getByRole } = render(
      <Upload accept=".md" multiple aria-label="导入技能" onFiles={() => undefined}>
        导入技能
      </Upload>,
    )
    const button = getByRole('button', { name: '导入技能' })
    expect(button.className).toContain('ui-button')
    expect(button.getAttribute('aria-label')).toBe('导入技能')
    const input = fileInput(container)
    expect(input.className).toBe('ui-upload-input')
    expect(input.accept).toBe('.md')
    expect(input.multiple).toBe(true)
    expect(input.tabIndex).toBe(-1)
  })

  it('点击按钮触发隐藏 input 的 click', () => {
    const { container, getByRole } = render(<Upload onFiles={() => undefined}>选择文件</Upload>)
    const click = vi.spyOn(fileInput(container), 'click')
    fireEvent.click(getByRole('button', { name: '选择文件' }))
    expect(click).toHaveBeenCalledTimes(1)
  })

  it('change 回调 File 列表，并清空 value 以便重复选择同一文件', () => {
    const onFiles = vi.fn()
    const { container } = render(<Upload onFiles={onFiles}>选择文件</Upload>)
    const input = fileInput(container)
    const same = file()

    fireEvent.change(input, { target: { files: [same] } })
    expect(onFiles).toHaveBeenCalledTimes(1)
    expect(onFiles).toHaveBeenLastCalledWith([same])
    // value 未清空时浏览器不会对同一文件再次派发 change。
    expect(input.value).toBe('')

    fireEvent.change(input, { target: { files: [same] } })
    expect(onFiles).toHaveBeenCalledTimes(2)
    expect(input.value).toBe('')
  })

  it('空文件列表不回调', () => {
    const onFiles = vi.fn()
    const { container } = render(<Upload onFiles={onFiles}>选择文件</Upload>)
    fireEvent.change(fileInput(container), { target: { files: [] } })
    expect(onFiles).not.toHaveBeenCalled()
  })

  it('disabled 时按钮不可触发，input 同步禁用', () => {
    const { container, getByRole } = render(
      <Upload disabled onFiles={() => undefined}>
        选择文件
      </Upload>,
    )
    const button = getByRole('button', { name: '选择文件' })
    expect((button as HTMLButtonElement).disabled).toBe(true)
    expect(fileInput(container).disabled).toBe(true)
    const click = vi.spyOn(fileInput(container), 'click')
    fireEvent.click(button)
    expect(click).not.toHaveBeenCalled()
  })
})

describe('Upload 落区模式', () => {
  it('渲染可聚焦落区，透传 aria-label 与 hint', () => {
    const { getByRole } = render(
      <Upload dropzone accept=".md" aria-label="导入技能文件" hint="支持 .md" onFiles={() => undefined}>
        拖入技能文件
      </Upload>,
    )
    const zone = getByRole('button', { name: '导入技能文件' })
    expect(zone.className).toContain('ui-upload-dropzone')
    expect(zone.tabIndex).toBe(0)
    expect(zone.textContent).toContain('拖入技能文件')
    expect(zone.textContent).toContain('支持 .md')
  })

  it('点击落区触发文件选择', () => {
    const { container, getByRole } = render(
      <Upload dropzone onFiles={() => undefined}>
        拖入文件
      </Upload>,
    )
    const click = vi.spyOn(fileInput(container), 'click')
    fireEvent.click(getByRole('button', { name: '拖入文件' }))
    expect(click).toHaveBeenCalledTimes(1)
  })

  it('Enter / Space 触发文件选择', () => {
    const { container, getByRole } = render(
      <Upload dropzone onFiles={() => undefined}>
        拖入文件
      </Upload>,
    )
    const zone = getByRole('button', { name: '拖入文件' })
    const click = vi.spyOn(fileInput(container), 'click')
    fireEvent.keyDown(zone, { key: 'Enter' })
    fireEvent.keyDown(zone, { key: ' ' })
    expect(click).toHaveBeenCalledTimes(2)
    // 其他按键不应触发。
    fireEvent.keyDown(zone, { key: 'a' })
    expect(click).toHaveBeenCalledTimes(2)
  })

  it('dragenter 加悬停态，dragleave 移除', () => {
    const { getByRole } = render(
      <Upload dropzone onFiles={() => undefined}>
        拖入文件
      </Upload>,
    )
    const zone = getByRole('button', { name: '拖入文件' })
    fireEvent.dragEnter(zone)
    expect(zone.className).toContain('is-dragover')
    fireEvent.dragLeave(zone)
    expect(zone.className).not.toContain('is-dragover')
  })

  it('drop 走同一条 onFiles，并复位悬停态', () => {
    const onFiles = vi.fn()
    const { getByRole } = render(
      <Upload dropzone onFiles={onFiles}>
        拖入文件
      </Upload>,
    )
    const zone = getByRole('button', { name: '拖入文件' })
    const dropped = file('dropped.md')
    fireEvent.dragEnter(zone)
    fireEvent.drop(zone, { dataTransfer: { files: [dropped] } })
    expect(onFiles).toHaveBeenCalledTimes(1)
    expect(onFiles).toHaveBeenLastCalledWith([dropped])
    expect(zone.className).not.toContain('is-dragover')
  })

  it('drop 空文件列表不回调', () => {
    const onFiles = vi.fn()
    const { getByRole } = render(
      <Upload dropzone onFiles={onFiles}>
        拖入文件
      </Upload>,
    )
    fireEvent.drop(getByRole('button', { name: '拖入文件' }), { dataTransfer: { files: [] } })
    expect(onFiles).not.toHaveBeenCalled()
  })

  it('disabled 落区不可聚焦、不可触发，drop 也不回调', () => {
    const onFiles = vi.fn()
    const { container, getByRole } = render(
      <Upload dropzone disabled onFiles={onFiles}>
        拖入文件
      </Upload>,
    )
    const zone = getByRole('button', { name: '拖入文件' })
    expect(zone.getAttribute('aria-disabled')).toBe('true')
    expect(zone.tabIndex).toBe(-1)
    expect(zone.className).toContain('is-disabled')
    const click = vi.spyOn(fileInput(container), 'click')
    fireEvent.click(zone)
    fireEvent.keyDown(zone, { key: 'Enter' })
    fireEvent.drop(zone, { dataTransfer: { files: [file()] } })
    expect(click).not.toHaveBeenCalled()
    expect(onFiles).not.toHaveBeenCalled()
    expect(zone.className).not.toContain('is-dragover')
  })
})