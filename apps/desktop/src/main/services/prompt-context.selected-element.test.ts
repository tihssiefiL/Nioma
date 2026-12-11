import { describe, expect, it } from 'vitest'
import type { AgentContext, PickedElement } from '@nioma/protocol'
import { buildTurnContext } from './prompt-context'

const picked: PickedElement = {
  selector: '#root > main > div.card > span.price',
  tag: 'span',
  id: null,
  classes: ['price'],
  role: null,
  ariaLabel: null,
  text: '¥NaN',
  box: { x: 320, y: 180, width: 240, height: 24 },
  componentChain: ['OrderCard', 'App'],
  source: { path: '/src/components/OrderCard.tsx', line: 7, column: 11 },
  styleSource: { path: '/src/components/card.css', line: 7 },
  pageUrl: 'http://localhost:5199/',
  pageTitle: '订单确认',
}

function context(selectedElements?: Array<{ element: PickedElement; note: string }>): AgentContext {
  return selectedElements ? { selectedElements } : {}
}

describe('buildTurnContext · selected elements', () => {
  it('states a single picked element as established fact', () => {
    const text = buildTurnContext(context([{ element: picked, note: '字号改成 14px' }]))
    expect(text).toContain('<selected-elements>')
    expect(text).toContain('用户要求：字号改成 14px')
    // 选择器是「同名元素很多」时唯一的身份依据，必须原样出现。
    expect(text).toContain('#root > main > div.card > span.price')
    expect(text).toContain('/src/components/OrderCard.tsx:7')
    expect(text).toContain('OrderCard › App')
    expect(text).toContain('card.css:7')
  })

  it('pairs each requirement with its own element in a batch', () => {
    // 批量点选的核心：需求必须跟元素配对，不能让模型自己猜对应关系。
    const second = { ...picked, selector: '#root > main > button.submit', text: '提交' }
    const text = buildTurnContext(
      context([
        { element: picked, note: '字号改成 14px' },
        { element: second, note: '按钮改成主色' },
      ]),
    )
    expect(text).toContain('2 处元素')
    expect(text).toContain('第 1 处：#root > main > div.card > span.price')
    expect(text).toContain('用户要求：字号改成 14px')
    expect(text).toContain('第 2 处：#root > main > button.submit')
    expect(text).toContain('用户要求：按钮改成主色')
  })

  it('says honestly when the page has no source location', () => {
    const text = buildTurnContext(
      context([{ element: { ...picked, source: null, styleSource: null, componentChain: [] }, note: '' }]),
    )
    expect(text).toContain('拿不到源码位置')
    // 不能因为拿不到就编一个位置出来。
    expect(text).not.toContain('OrderCard.tsx')
  })

  it('stays out of chat mode, which has no tools at all', () => {
    const text = buildTurnContext(context([{ element: picked, note: '' }]), 'chat')
    expect(text).not.toContain('<selected-elements>')
  })

  it('adds nothing when the user did not pick an element', () => {
    expect(buildTurnContext(context())).not.toContain('<selected-elements>')
  })
})
