// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { AdminModelDTO, ProviderDTO } from '@shared/types/api'
import { ModelEditor } from './ModelEditor'
import { ModelPricingEditor } from './ModelPricingEditor'
import ModelsPage from './ModelsPage'

vi.mock('../../components/ui/Modal', () => ({
  Modal: ({
    title,
    children,
    footer,
  }: {
    title: ReactNode
    children: ReactNode
    footer?: ReactNode
  }) => (
    <section aria-label={typeof title === 'string' ? title : '模型弹窗'}>
      {children}
      {footer}
    </section>
  ),
}))

vi.mock('../../components/IconPicker', () => ({
  IconPicker: () => <div data-testid="icon-picker" />,
}))

function modelFixture(overrides: Partial<AdminModelDTO> = {}): AdminModelDTO {
  return {
    id: 'model-1',
    routes: [
      {
        id: 'route-1',
        providerId: 'provider-1',
        providerName: '供应商一',
        providerProtocol: 'openai',
        providerEnabled: true,
        upstreamModelId: null,
        priority: 0,
        weight: 1,
        enabled: true,
        costPricing: null,
      },
    ],
    modelId: 'gpt-test',
    displayName: 'GPT Test',
    description: null,
    tags: [],
    icon: null,
    groupId: null,
    kind: 'responses',
    enabled: true,
    accessMode: 'all',
    allowedUserCount: 0,
    capabilities: {
      vision: false,
      file_input: false,
      web_search: false,
      x_search: false,
      code_execution: false,
      image_generation: false,
      reasoning: false,
      artifacts: false,
    },
    allowedEfforts: [],
    defaultEffort: null,
    replayProviderContext: false,
    defaultWebSearch: false,
    defaultXSearch: false,
    defaultCodeExecution: false,
    defaultSystemPrompt: null,
    defaultParams: null,
    hardParams: null,
    pricing: null,
    sort: 100,
    ...overrides,
  }
}

function providerFixture(overrides: Partial<ProviderDTO> = {}): ProviderDTO {
  return {
    id: 'provider-1',
    name: '供应商一',
    baseUrl: 'https://example.test/v1',
    protocol: 'openai',
    enabled: true,
    hasApiKey: true,
    apiKeyMask: '********',
    exclusiveModelCount: 0,
    modelCount: 1,
    createdAt: 1,
    ...overrides,
  }
}

function queryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

function newModelEditor(protocol: ProviderDTO['protocol']) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const client = queryClient()
  client.setDefaultOptions({ queries: { staleTime: Infinity } })
  client.setQueryData(['admin', 'providers'], [providerFixture({ protocol })])
  client.setQueryData(['admin', 'model-groups'], [])
  const container = document.createElement('div')
  const root = createRoot(container)
  onTestFinished(() => {
    act(() => root.unmount())
    client.clear()
    vi.unstubAllGlobals()
  })
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <ModelEditor model={null} onClose={() => undefined} />
      </QueryClientProvider>,
    ),
  )
  const modelId = container.querySelector<HTMLInputElement>('input[placeholder="gpt-6.3-astra"]')!
  const json = container.querySelector<HTMLTextAreaElement>('textarea[placeholder*="summary"]')!
  const efforts = () =>
    Array.from(
      container.querySelectorAll<HTMLInputElement>('input[aria-label="上游值"]'),
      (input) => input.value,
    )
  const fill = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(
        input,
        value,
      )
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const selectProvider = () => {
    const picker = container.querySelector<HTMLButtonElement>('button[id$="-provider"]')!
    act(() => picker.click())
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent?.includes('供应商一'),
    )
    act(() => option!.click())
  }
  return { container, modelId, json, efforts, fill, selectProvider }
}

describe('ModelsPage model actions', () => {
  it.each([
    ['openai', 'gpt-6.2-sol', false],
    ['anthropic', 'claude-sonnet-5', true],
    ['gemini', 'gemini-helium', true],
  ] as const)('新建 %s 模型时按协议设置代码执行默认值，允许手动切换', (protocol, id, enabled) => {
    const { container, modelId, fill, selectProvider } = newModelEditor(protocol)
    fill(modelId, id)
    selectProvider()
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="默认开启代码执行"]')!
    expect(toggle.getAttribute('aria-checked')).toBe(String(enabled))
    act(() => toggle.click())
    expect(toggle.getAttribute('aria-checked')).toBe(String(!enabled))
  })

  it('选好 Anthropic 线路后立即按型号更新强度、输出预算和工具，保留自定义参数', () => {
    const { container, modelId, json, efforts, fill, selectProvider } = newModelEditor('anthropic')
    selectProvider()
    expect(modelId.placeholder).toBe('claude-sonnet-5-5')
    expect(efforts()[0]).toBe('between_tools')
    fill(modelId, 'anthropic/claude-opus-5-5')
    expect(efforts()).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(JSON.parse(json.value).thinking.type).toBe('adaptive')
    fill(modelId, 'claude-haiku-4-5')
    expect(efforts()).toEqual(['none', 'enabled'])
    const limit = container.querySelector<HTMLInputElement>('input[placeholder="64000"]')!
    expect(limit.value).toBe('64000')
    expect(JSON.parse(json.value).tools[0].allowed_callers).toEqual(['direct'])
    fill(limit, '16384')
    fill(json, '{"custom":true}')
    fill(modelId, 'claude-haiku-5-5')
    expect(efforts()).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
    expect(limit.value).toBe('16384')
    expect(json.value).toBe('{"custom":true}')
  })

  it('先填 Gemini 型号再选线路时，档位和工具随型号切换且保留主动清空的模板', () => {
    const { container, modelId, json, efforts, fill, selectProvider } = newModelEditor('gemini')
    fill(modelId, 'google/gemini-3.1-flash-lite-image')
    selectProvider()
    expect(efforts()).toEqual(['minimal', 'high'])
    expect(JSON.parse(json.value)).not.toHaveProperty('tools')
    expect(container.textContent).not.toContain('默认开启代码执行')
    fill(modelId, 'gemini-nano-banana-3')
    expect(efforts()).toEqual(['minimal', 'medium', 'high'])
    expect(JSON.parse(json.value).tools).toEqual([{ type: 'google_search' }])
    fill(modelId, 'google/gemini-4-neon')
    expect(efforts()).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(container.textContent).toContain('默认开启代码执行')
    expect(JSON.parse(json.value).tools).toHaveLength(3)
    fill(json, '')
    fill(modelId, 'gemini-4-carbon')
    expect(efforts()).toEqual(['low', 'medium', 'high'])
    expect(json.value).toBe('')
  })

  it('Gemini 两种接口分别保留高级 JSON 草稿，切换型号只更新未编辑的模板', () => {
    const { container, modelId, json, fill, selectProvider, efforts } = newModelEditor('gemini')
    fill(modelId, 'gemini-4-hydrogen')
    selectProvider()
    const choose = (name: string) =>
      act(() =>
        Array.from(container.querySelectorAll('button'))
          .find((b) => b.textContent === name)!
          .click(),
      )
    const custom = {
      generation_config: { thinking_summaries: 'none' },
      tools: [{ type: 'function', name: 'demo' }],
      store: false,
    }
    fill(json, JSON.stringify(custom))
    choose('generateContent')
    expect(JSON.parse(json.value)).toEqual({
      generationConfig: { thinkingConfig: { includeThoughts: true } },
      tools: [{ googleSearch: {} }, { urlContext: {} }, { codeExecution: {} }],
      toolConfig: { includeServerSideToolInvocations: true },
    })
    expect(efforts()).toEqual(['low', 'medium', 'high', 'xhigh'])
    fill(modelId, 'gemini-helium')
    expect(efforts()).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh'])
    expect(JSON.parse(json.value).toolConfig).toEqual({ includeServerSideToolInvocations: true })
    fill(modelId, 'gemini-nano-banana-3')
    expect(JSON.parse(json.value).tools).toEqual([{ googleSearch: {} }])
    expect(JSON.parse(json.value)).not.toHaveProperty('toolConfig')
    fill(json, '')
    choose('Interactions')
    expect(JSON.parse(json.value)).toEqual(custom)
    choose('generateContent')
    expect(json.value).toBe('')
  })

  it('手动新建时跟随 GPT 型号切换档位，保留编辑过的高级 JSON', () => {
    const { modelId, json, efforts, fill } = newModelEditor('openai')

    fill(modelId, 'gpt-6.3-astra')
    expect(efforts()).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(JSON.parse(json.value)).toEqual({ reasoning: { summary: 'auto' } })
    fill(modelId, 'gpt-6.3-astra-unknown')
    expect(efforts()).toEqual([])
    expect(json.value).toBe('')
    fill(json, '{"custom":true}')
    fill(modelId, 'gpt-6.1-terra')
    expect(efforts()).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
    expect(json.value).toBe('{"custom":true}')
  })

  it.each(['responses', 'image'] as const)('模型列表正确展示 %s 的每次生图价格', (kind) => {
    const client = queryClient()
    client.setQueryData(
      ['admin', 'models'],
      [
        modelFixture({
          kind,
          pricing: { currency: 'CNY', imageGeneration: { mode: 'per_request', price: 0.5 } },
        }),
      ],
    )
    client.setQueryData(['admin', 'model-groups'], [])
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ModelsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(html).toContain('¥0.5 / 次')
    if (kind === 'image') expect(html).toContain('按次计价')
    expect(html).not.toContain('按张计价')
  })

  it('引用生图模型时展示按次计价', () => {
    const source = modelFixture({
      kind: 'image',
      pricing: { imageGeneration: { mode: 'per_request', price: 0.1 } },
    })
    const html = renderToStaticMarkup(
      <ModelPricingEditor
        kind="responses"
        pricing={{ imagePricingModelId: source.id }}
        onChange={() => {}}
        imageSources={[source]}
      />,
    )
    expect(html).toContain('按次计价')
    expect(html).not.toContain('按 Token 计价')
  })

  it('为每个模型提供创建副本的操作', () => {
    const client = queryClient()
    client.setQueryData(['admin', 'models'], [modelFixture()])
    client.setQueryData(['admin', 'model-groups'], [])

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ModelsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    )

    expect(html).toContain('aria-label="复制模型 GPT Test"')
  })

  it('线路分区列出全部供应商，并展示调度顺序', () => {
    const client = queryClient()
    client.setQueryData(
      ['admin', 'providers'],
      [
        providerFixture(),
        providerFixture({
          id: 'provider-2',
          name: '供应商二',
          baseUrl: 'https://another.example.test',
          protocol: 'anthropic',
          modelCount: 0,
        }),
      ],
    )
    client.setQueryData(['admin', 'model-groups'], [])

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ModelEditor model={modelFixture()} onClose={() => undefined} initialSection="routes" />
      </QueryClientProvider>,
    )

    expect(html).toContain('线路 1')
    expect(html).toContain('调度顺序')
    expect(html).toContain('供应商一')
    expect(html).toContain('供应商二')
    expect(html).toContain('与用户计价相同')
  })
})
