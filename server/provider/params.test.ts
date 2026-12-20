import { describe, expect, it } from 'vitest'
import type { BuildBodyOptions } from './params'
import { buildImageEditBody, buildResponseBody } from './params'

type ModelForBuild = BuildBodyOptions['model']

function model(overrides: Partial<ModelForBuild> = {}): ModelForBuild {
  return {
    modelId: 'gpt-test',
    kind: 'responses',
    capabilities: {
      vision: false,
      file_input: false,
      web_search: true,
      x_search: false,
      code_execution: false,
      image_generation: false,
      reasoning: false,
      artifacts: false,
    },
    defaultParams: null,
    hardParams: null,
    allowedEfforts: null,
    defaultEffort: null,
    replayProviderContext: false,
    defaultWebSearch: true,
    defaultXSearch: false,
    defaultCodeExecution: false,
    ...overrides,
  }
}

describe('buildResponseBody', () => {
  it('uses the model default web search setting when no request override is provided', () => {
    const body = buildResponseBody({
      model: model({ defaultParams: {}, defaultWebSearch: true }),
      input: [],
      instructions: null,
      userParams: {},
      stream: true,
    })

    expect(body.tools).toEqual([{ type: 'web_search' }])
  })

  it('respects explicit web_search false over model defaults', () => {
    const body = buildResponseBody({
      model: model({ defaultParams: { web_search: true }, defaultWebSearch: true }),
      input: [],
      instructions: null,
      userParams: { web_search: false },
      stream: true,
    })

    expect(body.tools).toBeUndefined()
  })

  it('enables web search when the current request explicitly turns it on', () => {
    const body = buildResponseBody({
      model: model({ defaultParams: { web_search: false }, defaultWebSearch: false }),
      input: [],
      instructions: null,
      userParams: { web_search: true },
      stream: true,
    })

    expect(body.tools).toEqual([{ type: 'web_search' }])
  })

  it('adds the x_search tool only when the model declares the capability', () => {
    const withoutCapability = buildResponseBody({
      model: model({ defaultParams: {}, defaultWebSearch: false }),
      input: [],
      instructions: null,
      userParams: { x_search: true },
      stream: true,
    })
    expect(withoutCapability.tools).toBeUndefined()

    const enabled = buildResponseBody({
      model: model({
        capabilities: {
          vision: false,
          file_input: false,
          web_search: false,
          x_search: true,
          code_execution: false,
          image_generation: false,
          reasoning: false,
          artifacts: false,
        },
        defaultParams: {},
        defaultWebSearch: false,
      }),
      input: [],
      instructions: null,
      userParams: { x_search: true },
      stream: true,
    })
    expect(enabled.tools).toEqual([{ type: 'x_search' }])
  })

  it('sends web_search and x_search together when both are on', () => {
    const body = buildResponseBody({
      model: model({
        capabilities: {
          vision: false,
          file_input: false,
          web_search: true,
          x_search: true,
          code_execution: false,
          image_generation: false,
          reasoning: false,
          artifacts: false,
        },
        defaultParams: {},
        defaultWebSearch: true,
        defaultXSearch: true,
        defaultCodeExecution: false,
      }),
      input: [],
      instructions: null,
      userParams: {},
      stream: true,
    })

    expect(body.tools).toEqual([{ type: 'web_search' }, { type: 'x_search' }])
  })

  it('lets hardParams override the generated x_search tool config instead of duplicating it', () => {
    const body = buildResponseBody({
      model: model({
        capabilities: {
          vision: false,
          file_input: false,
          web_search: false,
          x_search: true,
          code_execution: false,
          image_generation: false,
          reasoning: false,
          artifacts: false,
        },
        defaultParams: {},
        defaultWebSearch: false,
        defaultXSearch: true,
        defaultCodeExecution: false,
        hardParams: { tools: [{ type: 'x_search', allowed_x_handles: ['xai'] }] },
      }),
      input: [],
      instructions: null,
      userParams: {},
      stream: true,
    })

    expect(body.tools).toEqual([{ type: 'x_search', allowed_x_handles: ['xai'] }])
  })

  it('does not inject a Responses image generation tool from the legacy capability flag', () => {
    const body = buildResponseBody({
      model: model({
        capabilities: {
          vision: true,
          file_input: false,
          web_search: true,
          x_search: false,
          code_execution: false,
          image_generation: true,
          reasoning: false,
          artifacts: false,
        },
        defaultParams: { image: { size: '1024x1024', quality: 'low' } },
        defaultWebSearch: true,
        defaultXSearch: false,
        defaultCodeExecution: false,
      }),
      input: [],
      instructions: null,
      userParams: {},
      stream: true,
    })

    expect(body.tools).toEqual([{ type: 'web_search' }])
  })

  it('merges advanced JSON tools with the generated web search tool', () => {
    const body = buildResponseBody({
      model: model({
        capabilities: {
          vision: false,
          file_input: false,
          web_search: true,
          x_search: false,
          code_execution: false,
          image_generation: false,
          reasoning: true,
          artifacts: false,
        },
        allowedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'low',
        hardParams: {
          reasoning: { summary: 'auto' },
          tools: [{ type: 'image_generation', partial_images: 3 }],
        },
      }),
      input: [],
      instructions: null,
      userParams: { web_search: true },
      stream: true,
    })

    expect(body.reasoning).toEqual({ effort: 'low', summary: 'auto' })
    expect(body.tools).toEqual([
      { type: 'web_search' },
      { type: 'image_generation', partial_images: 3 },
    ])
  })

  it('falls back to a supported model default when the requested reasoning effort is unsupported', () => {
    const body = buildResponseBody({
      model: model({
        capabilities: {
          vision: false,
          file_input: false,
          web_search: false,
          x_search: false,
          code_execution: false,
          image_generation: false,
          reasoning: true,
          artifacts: false,
        },
        allowedEfforts: ['low', 'medium'],
        defaultEffort: 'low',
      }),
      input: [],
      instructions: null,
      userParams: { reasoning_effort: 'xhigh' },
      stream: true,
    })

    expect(body.reasoning).toEqual({ effort: 'low' })
  })

  it('requests encrypted reasoning content only when replay is enabled with an active effort', () => {
    const reasoningModel = model({
      capabilities: {
        vision: false,
        file_input: false,
        web_search: false,
        x_search: false,
        code_execution: false,
        image_generation: false,
        reasoning: true,
        artifacts: false,
      },
      allowedEfforts: ['none', 'medium'],
      defaultEffort: 'medium',
      replayProviderContext: true,
    })

    const enabled = buildResponseBody({
      model: reasoningModel,
      input: [],
      instructions: null,
      stream: true,
    })
    const disabledForTurn = buildResponseBody({
      model: reasoningModel,
      input: [],
      instructions: null,
      userParams: { reasoning_effort: 'none' },
      stream: true,
    })

    expect(enabled.include).toEqual(['reasoning.encrypted_content'])
    expect(disabledForTurn.include).toBeUndefined()
  })

  it('unions generated and advanced include arrays without duplicates', () => {
    const body = buildResponseBody({
      model: model({
        capabilities: {
          vision: false,
          file_input: false,
          web_search: false,
          x_search: false,
          code_execution: false,
          image_generation: false,
          reasoning: true,
          artifacts: false,
        },
        allowedEfforts: ['medium'],
        defaultEffort: 'medium',
        replayProviderContext: true,
        hardParams: {
          include: ['reasoning.encrypted_content', 'web_search_call.action.sources'],
        },
      }),
      input: [],
      instructions: null,
      stream: true,
    })

    expect(body.include).toEqual(['reasoning.encrypted_content', 'web_search_call.action.sources'])
  })

  it('preserves an administrator include when replay storage is disabled', () => {
    const body = buildResponseBody({
      model: model({
        replayProviderContext: false,
        defaultWebSearch: false,
        hardParams: { include: ['reasoning.encrypted_content'] },
      }),
      input: [],
      instructions: null,
      stream: true,
    })

    expect(body.include).toEqual(['reasoning.encrypted_content'])
  })

  it('asks for every page web search read only while web search is on', () => {
    const withSearch = buildResponseBody({
      model: model({ hardParams: { include: ['reasoning.encrypted_content'] } }),
      input: [],
      instructions: null,
      stream: true,
    })
    const withoutSearch = buildResponseBody({
      model: model(),
      input: [],
      instructions: null,
      userParams: { web_search: false },
      stream: true,
    })

    expect(withSearch.include).toEqual([
      'web_search_call.action.sources',
      'reasoning.encrypted_content',
    ])
    expect(withoutSearch).not.toHaveProperty('include')
  })

  it.each(['max', 'vendor-ultra'])(
    'forwards the configured custom reasoning effort %s unchanged',
    (reasoningEffort) => {
      const body = buildResponseBody({
        model: model({
          capabilities: {
            vision: false,
            file_input: false,
            web_search: false,
            x_search: false,
            code_execution: false,
            image_generation: false,
            reasoning: true,
            artifacts: false,
          },
          allowedEfforts: [
            { value: 'medium', description: '中' },
            { value: reasoningEffort, description: '自定义' },
          ],
          defaultEffort: 'medium',
        }),
        input: [],
        instructions: null,
        userParams: { reasoning_effort: reasoningEffort },
        stream: true,
      })

      expect(body.reasoning).toEqual({ effort: reasoningEffort })
      expect(body).not.toHaveProperty('max_output_tokens')
    },
  )

  it.each([
    [undefined, 4096, null, 4096],
    [2048, 4096, null, 2048],
    [2048, 4096, { max_output_tokens: 1024 }, 1024],
  ])(
    'preserves explicit output limits while thinking is enabled',
    (requested, configured, hardParams, expected) => {
      const body = buildResponseBody({
        model: model({
          capabilities: { ...model().capabilities, reasoning: true },
          allowedEfforts: ['max'],
          defaultEffort: 'max',
          defaultParams: { max_output_tokens: configured },
          hardParams,
        }),
        input: [],
        instructions: null,
        userParams: { max_output_tokens: requested },
        stream: true,
      })
      expect(body.reasoning).toEqual({ effort: 'max' })
      expect(body.max_output_tokens).toBe(expected)
    },
  )

  it('lets advanced JSON replace the generated web search tool config', () => {
    const body = buildResponseBody({
      model: model({
        hardParams: {
          tools: [{ type: 'web_search', search_context_size: 'low' }],
        },
      }),
      input: [],
      instructions: null,
      userParams: { web_search: true },
      stream: true,
    })

    expect(body.tools).toEqual([{ type: 'web_search', search_context_size: 'low' }])
  })

  it('treats a toggle-managed tool in advanced JSON as a params template, not an injection', () => {
    const hardParams = {
      tools: [
        { type: 'web_search', enable_image_understanding: false, enable_image_search: false },
      ],
    }

    // 开关开：模板与生成的工具浅合并，自定义参数生效
    expect(
      buildResponseBody({
        model: model({ hardParams }),
        input: [],
        instructions: null,
        userParams: { web_search: true },
        stream: true,
      }).tools,
    ).toEqual([
      { type: 'web_search', enable_image_understanding: false, enable_image_search: false },
    ])

    // 开关关：模板整条丢弃，不能把工具塞回去，也不留下空 tools 字段
    const off = buildResponseBody({
      model: model({ hardParams }),
      input: [],
      instructions: null,
      userParams: { web_search: false },
      stream: true,
    })
    expect(off.tools).toBeUndefined()
    expect('tools' in off).toBe(false)
  })

  it('keeps non-toggle tools injectable from advanced JSON while dropping the disabled search template', () => {
    const body = buildResponseBody({
      model: model({
        hardParams: {
          tools: [
            { type: 'x_search', allowed_x_handles: ['xai'] },
            { type: 'code_interpreter', container: { type: 'auto' } },
            { type: 'file_search', vector_store_ids: ['vs_test'] },
          ],
        },
      }),
      input: [],
      instructions: null,
      userParams: { web_search: false, x_search: false },
      stream: true,
    })

    expect(body.tools).toEqual([{ type: 'file_search', vector_store_ids: ['vs_test'] }])
  })

  it('代码执行与搜索独立，开关开启时合并容器模板与所需的 include', () => {
    const sandbox = { type: 'code_interpreter', container: { type: 'auto', memory_limit: '4g' } }
    const options: BuildBodyOptions = {
      model: model({
        capabilities: { ...model().capabilities, code_execution: true, reasoning: true },
        allowedEfforts: ['medium'],
        defaultEffort: 'medium',
        replayProviderContext: true,
        hardParams: {
          tools: [sandbox],
          include: ['code_interpreter_call.outputs', 'message.output_text.logprobs'],
        },
      }),
      userParams: { code_execution: true },
      input: [],
      instructions: null,
      stream: true,
    }
    const body = buildResponseBody(options)
    expect(body.tools).toEqual([{ type: 'web_search' }, sandbox])
    expect(body.include).toEqual([
      'reasoning.encrypted_content',
      'web_search_call.action.sources',
      'code_interpreter_call.outputs',
      'message.output_text.logprobs',
    ])
    expect(body).not.toHaveProperty('code_execution')
  })

  it('关闭沙箱时高级模板不能重新注入工具，显式清空工具时也不请求执行结果', () => {
    const options: BuildBodyOptions = {
      model: model({
        capabilities: { ...model().capabilities, code_execution: true },
        defaultWebSearch: false,
        defaultCodeExecution: true,
        hardParams: { tools: [{ type: 'code_interpreter' }] },
      }),
      input: [],
      instructions: null,
      stream: true,
    }
    expect(buildResponseBody(options)).toMatchObject({
      tools: [{ type: 'code_interpreter', container: { type: 'auto' } }],
      include: ['code_interpreter_call.outputs'],
    })
    const off = buildResponseBody({ ...options, userParams: { code_execution: false } })
    expect(off).not.toHaveProperty('tools')
    expect(off).not.toHaveProperty('include')
    const cleared = buildResponseBody({
      ...options,
      model: { ...options.model, hardParams: { tools: [] } },
    })
    expect(cleared.tools).toEqual([])
    expect(cleared).not.toHaveProperty('include')
  })

  it('keeps an explicit empty advanced JSON tools array as an override', () => {
    const body = buildResponseBody({
      model: model({
        hardParams: { tools: [] },
      }),
      input: [],
      instructions: null,
      userParams: { web_search: true },
      stream: true,
    })

    expect(body.tools).toEqual([])
  })

  it('lets advanced hard params override the generated key and pass arbitrary upstream fields', () => {
    const body = buildResponseBody({
      model: model({
        hardParams: { prompt_cache_key: 'bad-key', prompt_cache_retention: 'in_memory' },
      }),
      input: [],
      instructions: null,
      stream: true,
      promptCacheKey: 'happychat:conversation:one',
    })

    expect(body).toMatchObject({
      prompt_cache_key: 'bad-key',
      prompt_cache_retention: 'in_memory',
    })
  })

  it('preserves prompt_cache_retention supplied through advanced hard params', () => {
    const body = buildResponseBody({
      model: model({ hardParams: { prompt_cache_retention: 'in_memory' } }),
      input: [],
      instructions: null,
      stream: true,
      promptCacheKey: 'happychat:conversation:one',
    })

    expect(body.prompt_cache_key).toBe('happychat:conversation:one')
    expect(body.prompt_cache_retention).toBe('in_memory')
  })

  it('does not generate prompt_cache_retention without an advanced hard param', () => {
    const body = buildResponseBody({
      model: model(),
      input: [],
      instructions: null,
      stream: true,
      promptCacheKey: 'happychat:conversation:one',
    })

    expect(body.prompt_cache_key).toBe('happychat:conversation:one')
    expect(body).not.toHaveProperty('prompt_cache_retention')
  })
})

describe('buildImageEditBody', () => {
  it('builds an image edit request with shared image options', () => {
    const body = buildImageEditBody(
      model({
        modelId: 'gpt-image-2',
        kind: 'image',
        capabilities: {
          vision: true,
          file_input: false,
          web_search: false,
          x_search: false,
          code_execution: false,
          image_generation: true,
          reasoning: false,
          artifacts: false,
        },
      }),
      'Make the reference image red',
      ['data:image/png;base64,abc'],
      { image: { size: '1024x1024', quality: 'low' } },
    )

    expect(body).toEqual({
      model: 'gpt-image-2',
      prompt: 'Make the reference image red',
      n: 1,
      size: '1024x1024',
      quality: 'low',
      output_format: 'png',
      background: 'auto',
      moderation: 'low',
      stream: true,
      partial_images: 3,
      images: [{ image_url: 'data:image/png;base64,abc' }],
    })
  })

  it('lets hard params override the resolved image options', () => {
    const body = buildImageEditBody(
      model({
        modelId: 'gpt-image-2.6-flare',
        kind: 'image',
        defaultParams: { image: { moderation: 'auto', output_format: 'jpeg' } },
        hardParams: { partial_images: 1 },
      }),
      'Animate it',
      ['data:image/png;base64,abc'],
      { image: { output_compression: 80 } },
    )

    expect(body).toMatchObject({
      moderation: 'auto',
      output_format: 'jpeg',
      output_compression: 80,
      stream: true,
      partial_images: 1,
    })
  })
})
