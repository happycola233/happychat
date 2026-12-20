import { describe, expect, it } from 'vitest'
import { inferModelDefaults } from './model-defaults'
import { buildResponseBody } from './params'

describe('inferModelDefaults', () => {
  it('enables image input for GPT Image models', () => {
    const defaults = inferModelDefaults('gpt-image-2')

    expect(defaults.kind).toBe('image')
    expect(defaults.capabilities).toMatchObject({
      vision: true,
      image_generation: true,
      file_input: false,
    })
  })

  it.each(['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini'])(
    'treats %s as a multimodal Responses chat model without the legacy image generation flag',
    (modelId) => {
      const defaults = inferModelDefaults(modelId)

      expect(defaults.kind).toBe('responses')
      expect(defaults.capabilities.image_generation).toBe(false)
      expect(defaults.capabilities.vision).toBe(true)
      expect(defaults.capabilities.reasoning).toBe(true)
    },
  )

  it.each([
    'gpt-6.3-astra',
    'gpt-6.2-astra',
    'gpt-6.2-sol',
    'gpt-6.1-sol',
    'gpt-6-astra',
    'openai/GPT-6.3-Astra',
  ])('为 %s 预置始终开启的五档思考与 Responses 能力', (modelId) => {
    const defaults = inferModelDefaults(modelId)
    expect(defaults).toMatchObject({
      kind: 'responses',
      capabilities: {
        vision: true,
        file_input: true,
        web_search: true,
        x_search: false,
        code_execution: true,
        image_generation: false,
        reasoning: true,
        artifacts: true,
      },
      defaultEffort: 'medium',
      defaultWebSearch: false,
      defaultCodeExecution: true,
      replayProviderContext: false,
      hardParams: { reasoning: { summary: 'auto' } },
    })
    expect(defaults.defaultParams).toEqual({})
    expect(defaults.allowedEfforts.map(({ value }) => value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
  })

  it.each([
    'gpt-6.1-terra',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-5.6',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
  ])('为 %s 预置从关闭到 max 的六档思考', (modelId) => {
    const defaults = inferModelDefaults(modelId)

    expect(defaults.allowedEfforts.map((option) => option.value)).toEqual([
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(defaults.allowedEfforts.find((option) => option.value === 'xhigh')?.description).toBe(
      '超高',
    )
    expect(defaults.defaultEffort).toBe('medium')
  })

  it.each([
    ['gpt-5.5', 'medium', ['none', 'low', 'medium', 'high', 'xhigh']],
    ['gpt-5.5-pro-2026-04-23', 'high', ['medium', 'high', 'xhigh']],
    ['gpt-5.4-pro', 'medium', ['medium', 'high', 'xhigh']],
    ['openai/gpt-5.4-mini-2026-03-17', 'none', ['none', 'low', 'medium', 'high', 'xhigh']],
    ['gpt-5.3-codex', 'medium', ['low', 'medium', 'high', 'xhigh']],
    ['gpt-5.2-pro', 'medium', ['medium', 'high', 'xhigh']],
    ['gpt-5.1', 'none', ['none', 'low', 'medium', 'high']],
  ] as const)('%s 使用各自的默认档位与可选范围', (modelId, defaultEffort, efforts) => {
    const defaults = inferModelDefaults(modelId)
    expect(defaults.defaultEffort).toBe(defaultEffort)
    expect(defaults.allowedEfforts.map(({ value }) => value)).toEqual(efforts)
  })

  it.each(['gpt-5.6-preview', 'gpt-5.6-unknown', 'gpt-6.3-astra-preview', 'gpt-6.9-sol'])(
    'does not assume undocumented model %s supports max',
    (modelId) => {
      expect(
        inferModelDefaults(modelId).allowedEfforts.map((option) => option.value),
      ).not.toContain('max')
    },
  )

  it('不把 openai 前缀当作 o 系列，兼容上游仍按各自的协议推断', () => {
    expect(inferModelDefaults('openai/gpt-4o').capabilities.reasoning).toBe(false)
    expect(inferModelDefaults('openai/o3').capabilities.reasoning).toBe(true)
    expect(inferModelDefaults('xai/grok-4').capabilities.x_search).toBe(true)
    expect(inferModelDefaults('openai/gpt-image-2.6-flare').kind).toBe('image')
  })

  it.each([
    ['openai/gpt-6.3-astra', 'none', 'medium'],
    ['gpt-6.2-sol', 'max', 'max'],
    ['gpt-6.1-terra', 'none', 'none'],
  ])('%s 的请求只使用预设允许的档位，保留原始上游 ID', (modelId, requested, effort) => {
    const body = buildResponseBody({
      model: { modelId, ...inferModelDefaults(modelId) },
      userParams: { reasoning_effort: requested },
      input: [],
      instructions: null,
      stream: true,
    })
    expect(body.model).toBe(modelId)
    expect(body.reasoning).toEqual({ effort, summary: 'auto' })
    expect(body).not.toHaveProperty('max_output_tokens')
    expect(body.tools).toEqual([{ type: 'code_interpreter', container: { type: 'auto' } }])
    expect(body.include).toEqual(['code_interpreter_call.outputs'])
  })

  it.each(['gpt-5.4-pro', 'gpt-5.3-codex', 'gpt-6.2-sol-preview', 'xai/grok-4', 'other'])(
    '不给 %s 自动开启 OpenAI 代码解释器',
    (modelId) => {
      expect(inferModelDefaults(modelId)).toMatchObject({
        capabilities: { code_execution: false },
        defaultCodeExecution: false,
      })
    },
  )

  it('为 Anthropic 目录模型生成原生 Messages 配置和可见高级 JSON', () => {
    const defaults = inferModelDefaults('claude-sonnet-5', 'anthropic')

    expect(defaults.kind).toBe('anthropic')
    expect(defaults.capabilities).toMatchObject({
      vision: true,
      file_input: true,
      web_search: true,
      code_execution: true,
      reasoning: true,
    })
    expect(defaults.defaultCodeExecution).toBe(true)
    expect(defaults.defaultEffort).toBe('high')
    expect(defaults.replayProviderContext).toBe(true)
    expect(defaults.defaultParams).toEqual({ max_output_tokens: 128000 })
    expect(defaults.hardParams).toEqual({
      cache_control: { type: 'ephemeral' },
      thinking: { type: 'adaptive', display: 'summarized' },
      tools: [
        {
          type: 'web_search_20260318',
          name: 'web_search',
          allowed_callers: ['code_execution_20260521'],
        },
        {
          type: 'web_fetch_20260318',
          name: 'web_fetch',
          allowed_callers: ['code_execution_20260521'],
          citations: { enabled: true },
        },
        { type: 'code_execution_20260521', name: 'code_execution' },
      ],
    })
    expect(defaults.hardParams).not.toHaveProperty('max_tokens')
    expect(defaults.hardParams).not.toHaveProperty('tools.0.max_uses')
  })

  it('目录区分运行代码和在代码内调用工具，Haiku 4.5 可以独立运行代码', () => {
    const defaults = inferModelDefaults('anthropic/claude-haiku-4-5', 'anthropic', {
      server_tools: { supported: true, code_execution: { supported: true } },
      code_execution: { supported: false },
    })
    expect(defaults.capabilities.code_execution).toBe(true)
    expect(defaults.defaultCodeExecution).toBe(true)
    expect(defaults.hardParams.tools).toMatchObject([
      { name: 'web_search', allowed_callers: ['direct'] },
      { name: 'web_fetch', allowed_callers: ['direct'] },
      { name: 'code_execution' },
    ])
  })

  it('server_tools 逐项控制搜索和沙箱，缺少子字段时沿用预设', () => {
    const search = inferModelDefaults('claude-opus-5-5', 'anthropic', {
      server_tools: { code_execution: { supported: false } },
    })
    expect(search.capabilities).toMatchObject({ web_search: true, code_execution: false })
    expect(search.defaultCodeExecution).toBe(false)
    expect(search.hardParams.tools).toEqual([
      expect.objectContaining({ name: 'web_search', allowed_callers: ['direct'] }),
      expect.objectContaining({ name: 'web_fetch', allowed_callers: ['direct'] }),
    ])
    const sandbox = inferModelDefaults('claude-opus-5-5', 'anthropic', {
      server_tools: { web_search: { supported: false } },
    })
    expect(sandbox.capabilities).toMatchObject({ web_search: false, code_execution: true })
    expect(sandbox.hardParams.tools).toMatchObject([{ name: 'code_execution' }])
    const neither = inferModelDefaults('claude-opus-5-5', 'anthropic', {
      server_tools: { supported: false, code_execution: { supported: true } },
    })
    expect(neither.capabilities).toMatchObject({ web_search: false, code_execution: false })
    expect(neither.hardParams).not.toHaveProperty('tools')
  })

  it.each([
    ['claude-fable-5-2', 'high', null],
    ['global.anthropic.claude-fable-5-2', 'high', null],
    ['claude-mythos-5-2', 'high', null],
    ['anthropic/claude-opus-5.5', 'medium', null],
    ['anthropic.claude-opus-5-5', 'medium', null],
    ['us.anthropic.claude-sonnet-5-5', 'high', 'between_tools'],
    ['anthropic/claude-haiku-5-5', 'medium', 'none'],
  ] as const)('按 %s 的自适应思考规格选择默认值与关闭档', (modelId, defaultEffort, off) => {
    const defaults = inferModelDefaults(modelId, 'anthropic')
    expect(defaults.defaultEffort).toBe(defaultEffort)
    expect(defaults.defaultParams.max_output_tokens).toBe(128_000)
    expect(defaults.hardParams.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(defaults.allowedEfforts.map((option) => option.value)).toEqual([
      ...(off ? [off] : []),
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
  })

  it('目录的 disabled 和 between_tools 各自生效，只显示一个关闭档', () => {
    const options = (disabled: boolean, betweenTools: boolean) =>
      inferModelDefaults('claude-sonnet-5-5', 'anthropic', {
        thinking: {
          types: {
            disabled: { supported: disabled },
            between_tools: { supported: betweenTools },
          },
        },
      }).allowedEfforts.map((option) => option.value)
    expect(options(false, false)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(options(false, true)[0]).toBe('between_tools')
    expect(options(true, true)).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('按 Claude 代际生成可用的 thinking 模式和 effort 档位', () => {
    const sonnet46 = inferModelDefaults('claude-sonnet-4-6', 'anthropic')
    expect(sonnet46.hardParams.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
    })
    expect(sonnet46.allowedEfforts.map((option) => option.value)).toEqual([
      'none',
      'low',
      'medium',
      'high',
      'max',
    ])

    const haiku45 = inferModelDefaults('claude-haiku-4-5-20251001', 'anthropic')
    expect(haiku45.hardParams.thinking).toEqual({
      type: 'enabled',
      budget_tokens: 8192,
      display: 'summarized',
    })
    expect(haiku45.allowedEfforts).toEqual([
      { value: 'none', description: '关闭' },
      { value: 'enabled', description: '开启' },
    ])
    expect(haiku45.defaultEffort).toBe('enabled')

    const unknown = inferModelDefaults('claude-compatible-unknown', 'anthropic')
    expect(unknown.capabilities.reasoning).toBe(false)
    expect(unknown.allowedEfforts).toEqual([])
    expect(unknown.defaultEffort).toBeNull()
    expect(unknown.hardParams).not.toHaveProperty('thinking')
  })

  it.each([
    ['claude-fable-5', 'adaptive'],
    ['claude-mythos-5', 'adaptive'],
    ['claude-mythos-preview', 'adaptive'],
    ['claude-opus-5', 'adaptive'],
    ['claude-opus-4-8', 'adaptive'],
    ['claude-opus-4-7', 'adaptive'],
    ['claude-sonnet-5', 'adaptive'],
    ['claude-opus-4-6', 'adaptive'],
    ['claude-sonnet-4-6', 'adaptive'],
    ['claude-opus-4-5', 'enabled'],
    ['claude-haiku-4-5', 'enabled'],
    ['claude-sonnet-4-5', 'enabled'],
    ['claude-opus-4-1', 'enabled'],
  ])('按官方支持矩阵为 %s 自动选择 thinking.type=%s', (modelId, type) => {
    const defaults = inferModelDefaults(modelId, 'anthropic')
    expect(defaults.hardParams.thinking).toMatchObject({ type })
    expect(
      defaults.defaultEffort === null ||
        defaults.allowedEfforts.some((option) => option.value === defaults.defaultEffort),
    ).toBe(true)
  })

  it.each(['claude-opus-4-0', 'claude-sonnet-4-0', 'claude-opus-4-20250514'])(
    '为旧版别名 %s 使用 manual thinking，而不是误发 adaptive',
    (modelId) => {
      expect(inferModelDefaults(modelId, 'anthropic').hardParams.thinking).toMatchObject({
        type: 'enabled',
        budget_tokens: 8192,
      })
    },
  )

  it('优先使用 Models API capabilities，并钳制可见输出上限默认值', () => {
    const defaults = inferModelDefaults(
      'gateway-model-without-known-id',
      'anthropic',
      {
        image_input: { supported: false },
        pdf_input: { supported: true },
        thinking: {
          supported: true,
          types: {
            adaptive: { supported: true },
            enabled: { supported: false },
          },
        },
        effort: {
          supported: true,
          low: { supported: true },
          medium: { supported: false },
          high: { supported: true },
          xhigh: { supported: false },
          max: { supported: false },
        },
      },
      4096,
    )

    expect(defaults.capabilities).toMatchObject({
      vision: false,
      file_input: true,
      reasoning: true,
    })
    expect(defaults.allowedEfforts.map((option) => option.value)).toEqual(['none', 'low', 'high'])
    expect(defaults.defaultParams.max_output_tokens).toBe(4096)
    expect(defaults.hardParams).not.toHaveProperty('max_tokens')
    expect(defaults.hardParams.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
    })
  })

  it('Models API capabilities 缺少叶字段时继承已知模型 profile', () => {
    const thinkingOnly = inferModelDefaults(
      'claude-sonnet-5',
      'anthropic',
      { thinking: { supported: true } },
      8192,
    )
    expect(thinkingOnly.capabilities.reasoning).toBe(true)
    expect(thinkingOnly.hardParams.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
    })
    expect(thinkingOnly.allowedEfforts.map((option) => option.value)).toEqual([
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])

    const effortOnly = inferModelDefaults(
      'claude-sonnet-5',
      'anthropic',
      { effort: { supported: true, xhigh: { supported: false } } },
      8192,
    )
    expect(effortOnly.capabilities.reasoning).toBe(true)
    expect(effortOnly.allowedEfforts.map((option) => option.value)).toEqual([
      'none',
      'low',
      'medium',
      'high',
      'max',
    ])
  })

  it('Models API 只报告非 high effort 时仍选择有效默认等级', () => {
    const defaults = inferModelDefaults(
      'gateway-adaptive-model',
      'anthropic',
      {
        thinking: { supported: true, types: { adaptive: { supported: true } } },
        effort: {
          supported: true,
          low: { supported: true },
          medium: { supported: false },
          high: { supported: false },
          xhigh: { supported: false },
          max: { supported: false },
        },
      },
      8192,
    )

    expect(defaults.allowedEfforts.map((option) => option.value)).toEqual(['none', 'low'])
    expect(defaults.defaultEffort).toBe('low')
  })

  it('Models API capabilities 的父级 supported=false 会明确关闭对应能力', () => {
    const thinkingDisabled = inferModelDefaults(
      'claude-sonnet-5',
      'anthropic',
      { thinking: { supported: false } },
      8192,
    )
    expect(thinkingDisabled.capabilities.reasoning).toBe(false)
    expect(thinkingDisabled.allowedEfforts).toEqual([])
    expect(thinkingDisabled.hardParams).not.toHaveProperty('thinking')

    const effortDisabled = inferModelDefaults(
      'claude-sonnet-5',
      'anthropic',
      { effort: { supported: false } },
      8192,
    )
    expect(effortDisabled.capabilities.reasoning).toBe(true)
    expect(effortDisabled.allowedEfforts.map((option) => option.value)).toEqual(['none', 'enabled'])
    expect(effortDisabled.hardParams.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
    })
  })

  it.each([
    ['gemini-helium', 'high', 'minimal low medium high xhigh'],
    ['models/gemini-4-helium', 'high', 'minimal low medium high xhigh'],
    ['google/gemini-4-hydrogen', 'high', 'low medium high xhigh'],
    ['models/gemini-4-neon', 'high', 'low medium high xhigh'],
    ['publishers/google/models/gemini-4-carbon', 'medium', 'low medium high'],
    ['gemini-4-argon', 'medium', 'low medium high'],
    ['gemini-3.8-flash', 'medium', 'low medium high'],
    ['gemini-3.6-flash', 'medium', 'minimal low medium high'],
    ['gemini-3.5-flash-lite', 'minimal', 'minimal low medium high'],
    ['gemini-3.1-flash-lite', 'minimal', 'minimal low medium high'],
    ['gemini-3.1-pro-preview', 'high', 'low medium high'],
    ['gemini-3-flash-preview', 'high', 'minimal low medium high'],
    ['gemini-3-pro-preview', 'high', 'low high'],
    ['gemini-2.5-pro', 'medium', 'low medium high'],
    ['google/gemini-2.5-flash', 'minimal', 'minimal low medium high'],
    ['gemini-2.5-flash-lite', 'none', 'none low medium high'],
    ['gemini-robotics-er-2-preview', 'high', 'minimal low medium high'],
    ['gemini-nano-banana-3', 'medium', 'minimal medium high'],
    ['gemini-3.1-flash-lite-image', 'minimal', 'minimal high'],
  ])('为 %s 选择可用的 thinking_level 和默认值', (modelId, defaultEffort, levels) => {
    const defaults = inferModelDefaults(modelId, 'gemini')
    expect(defaults.allowedEfforts.map((option) => option.value)).toEqual(levels.split(' '))
    expect(defaults.defaultEffort).toBe(defaultEffort)
  })

  it('为 Gemini 4 Hydrogen 开启思考摘要、私有上下文回传并预置三种工具', () => {
    const hydrogen = inferModelDefaults('gemini-4-hydrogen', 'gemini')
    expect(hydrogen).toMatchObject({
      kind: 'gemini',
      capabilities: {
        web_search: true,
        x_search: false,
        code_execution: true,
        reasoning: true,
        vision: true,
      },
      defaultEffort: 'high',
      defaultCodeExecution: true,
      defaultParams: {},
      replayProviderContext: true,
      hardParams: {
        generation_config: { thinking_summaries: 'auto' },
        tools: [{ type: 'google_search' }, { type: 'url_context' }, { type: 'code_execution' }],
      },
    })
  })
})
