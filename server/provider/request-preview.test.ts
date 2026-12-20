import { describe, expect, it, vi } from 'vitest'
import { requestPreviewSchema } from '@shared/schemas/request-preview'
import { createAnthropicDefaultHardParams } from '@shared/util/anthropic'
import { openAITextModelDefaults } from '@shared/util/openai'
import { buildRequestPreview } from './request-preview'

const provider = {
  baseUrl: 'https://gateway.example.com/v1',
  protocol: 'openai' as const,
  apiKey: 'private-secret',
  extraHeaders: { 'X-Gateway-Token': 'gateway-secret', 'OpenAI-Project': 'project-demo' },
}
const baseModel = { modelId: 'gpt-test', displayName: 'GPT Test' }
/** 预览默认走演示供应商的线路；个别用例再覆盖 route。 */
const parsePreview = (input: Record<string, unknown>) =>
  requestPreviewSchema.parse({ route: { providerId: 'provider-demo' }, ...input })

describe('upstream request preview', () => {
  it('Responses 预览按会话开关显示 Python 沙箱，携带 PDF 时仍可使用', () => {
    const modelId = 'gpt-6-luna'
    const model = { ...baseModel, modelId, ...openAITextModelDefaults(modelId, 'responses') }
    const preview = buildRequestPreview(provider, parsePreview({ model, includeFile: true }))
    expect(preview.body.tools).toEqual([{ type: 'code_interpreter', container: { type: 'auto' } }])
    expect(preview.body.include).toEqual(['code_interpreter_call.outputs'])
    const disabled = buildRequestPreview(
      provider,
      parsePreview({ model, userParams: { code_execution: false } }),
    )
    expect(disabled.body).not.toHaveProperty('tools')
    expect(disabled.body).not.toHaveProperty('include')
    expect(openAITextModelDefaults(modelId, 'chat').capabilities.code_execution).toBe(false)
  })

  it('shows the final merged parameters, fixed streaming and runtime instructions without accessing upstream', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const input = parsePreview({
      model: {
        ...baseModel,
        defaultSystemPrompt: 'You are {{model_name}}, speaking to {{current_user}}.',
        defaultParams: { temperature: 0.5 },
        hardParams: { temperature: 0.3, stream: false },
      },
      userParams: { temperature: 0.8 },
    })
    const preview = buildRequestPreview(provider, input)
    expect(preview.url).toBe('https://gateway.example.com/v1/responses')
    expect(preview.body).toMatchObject({
      temperature: 0.3,
      stream: true,
      store: false,
      prompt_cache_key: 'happychat:conversation:⟪会话 ID⟫',
    })
    expect(preview.body.instructions).toContain('You are GPT Test')
    expect(preview.body.instructions).toContain('<runtime_context_protocol>')
    expect((preview.body.input as unknown[]).slice(-2)).toEqual([
      {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: expect.stringContaining('<runtime_context>') }],
      },
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '⟪本次用户消息⟫' }],
      },
    ])
    expect(preview.parameters.find((p) => p.name === 'temperature')?.source).toBe('高级 JSON')
    expect(preview.parameters.find((p) => p.name === 'stream')?.source).toBe('传输设置')
    expect(preview.headers.authorization).toBe(`Bearer ${provider.apiKey}`)
    expect(preview.headers['x-gateway-token']).toBe('gateway-secret')
    expect(preview.headers['openai-project']).toBe('project-demo')
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })
  it('shows the Artifacts protocol only when the draft enables the site capability', () => {
    const preview = (artifacts: boolean) =>
      buildRequestPreview(
        provider,
        parsePreview({
          model: {
            ...baseModel,
            capabilities: {
              vision: false,
              file_input: false,
              web_search: false,
              image_generation: false,
              reasoning: false,
              artifacts,
            },
          },
        }),
      ).body.instructions
    expect(preview(true)).toContain('<artifact_protocol>')
    expect(preview(false)).not.toContain('<artifact_protocol>')
  })
  it('applies the actual web search gating instead of blindly showing a hard-parameter template', () => {
    const model = {
      ...baseModel,
      capabilities: {
        vision: false,
        file_input: false,
        web_search: true,
        x_search: false,
        code_execution: false,
        image_generation: false,
        reasoning: false,
      },
      defaultWebSearch: true,
      hardParams: { tools: [{ type: 'web_search', search_context_size: 'high' }] },
    }
    expect(buildRequestPreview(provider, parsePreview({ model })).body.tools).toEqual([
      { type: 'web_search', search_context_size: 'high' },
    ])
    expect(
      buildRequestPreview(provider, parsePreview({ model, userParams: { web_search: false } }))
        .body,
    ).not.toHaveProperty('tools')
  })
  it('uses Chat Completions message structure and preserves max_tokens', () => {
    const result = buildRequestPreview(
      provider,
      parsePreview({
        model: { ...baseModel, kind: 'chat', hardParams: { max_tokens: 1234 } },
        includeHistory: false,
        includeImage: true,
        includeFile: true,
      }),
    )
    expect(result.url).toMatch(/\/chat\/completions$/)
    expect(result.body).toMatchObject({
      max_tokens: 1234,
      stream_options: { include_usage: true },
    })
    expect(result.body).not.toHaveProperty('max_completion_tokens')
    expect(JSON.stringify(result.body.messages)).toContain('data:image/png;base64,⟪图片内容⟫')
    expect(JSON.stringify(result.body.messages)).toContain('document.pdf')
  })
  it('does not reinterpret a limit by model name and shows its actual source', () => {
    const result = buildRequestPreview(
      provider,
      parsePreview({
        model: {
          ...baseModel,
          modelId: 'deepseek-flash',
          kind: 'chat',
          hardParams: { max_completion_tokens: 64 },
        },
      }),
    )
    expect(result.body.max_completion_tokens).toBe(64)
    expect(result.body).not.toHaveProperty('max_tokens')
    expect(result.parameters).toContainEqual(
      expect.objectContaining({ name: 'max_completion_tokens', source: '高级 JSON' }),
    )
  })

  it.each(['max_completion_tokens', 'max_tokens'] as const)(
    'tracks the native %s source through user overrides',
    (field) => {
      const result = buildRequestPreview(
        provider,
        parsePreview({
          model: {
            ...baseModel,
            kind: 'chat',
            modelId: 'arbitrary-alias',
            defaultParams: { [field]: 256 },
          },
          userParams: { [field]: 128 },
        }),
      )
      expect(result.body[field]).toBe(128)
      expect(result.parameters).toContainEqual(
        expect.objectContaining({ name: field, source: '用户参数' }),
      )
    },
  )

  it('Gemini 预览识别 generation_config 中的采样参数和独立的代码执行开关', () => {
    const result = buildRequestPreview(
      { ...provider, protocol: 'gemini' },
      parsePreview({
        model: {
          ...baseModel,
          kind: 'gemini',
          modelId: 'gemini-2.5-flash',
          defaultParams: { temperature: 0.3, top_p: 0.9 },
          hardParams: { tools: [{ type: 'code_execution' }] },
        },
        userParams: { code_execution: false },
      }),
    )
    expect(result.body.generation_config).toMatchObject({ temperature: 0.3, top_p: 0.9 })
    expect(result.parameters.filter((p) => p.source === '本次不发送')).toEqual([])
    expect(result.body.tools).toBeUndefined()
  })

  it('uses Anthropic system, messages and thinking rules', () => {
    const input = parsePreview({
      model: {
        ...baseModel,
        kind: 'anthropic',
        modelId: 'claude-sonnet-5',
        defaultParams: { max_output_tokens: 16000 },
        hardParams: createAnthropicDefaultHardParams(),
        capabilities: {
          vision: true,
          file_input: true,
          web_search: true,
          x_search: false,
          code_execution: false,
          image_generation: false,
          reasoning: true,
        },
        allowedEfforts: [{ value: 'high', description: '高' }],
        defaultEffort: 'high',
      },
      includeImage: true,
      includeFile: true,
    })
    const result = buildRequestPreview({ ...provider, protocol: 'anthropic' }, input)
    expect(result.url).toBe('https://gateway.example.com/v1/messages')
    expect(result.headers['x-api-key']).toBe(provider.apiKey)
    expect(result.headers).not.toHaveProperty('authorization')
    expect(result.body).toMatchObject({ max_tokens: 16000, output_config: { effort: 'high' } })
    expect(result.body.system).toContain('runtime_context_protocol')
    expect(JSON.stringify(result.body.messages)).toContain('"media_type":"application/pdf"')
  })
  it('switches Images endpoints for reference images and keeps image overrides', () => {
    const input = parsePreview({
      model: {
        ...baseModel,
        kind: 'image',
        defaultParams: { image: { size: '1024x1024', background: 'transparent' } },
      },
      includeImage: true,
      userParams: { image: { quality: 'high' } },
    })
    const result = buildRequestPreview(provider, input)
    expect(result.url).toMatch(/\/images\/edits$/)
    expect(result.body).toMatchObject({
      n: 1,
      size: '1024x1024',
      quality: 'high',
      images: [{ image_url: 'data:image/png;base64,⟪参考图内容⟫' }],
    })
    // 默认 3 张过程预览，因此以流式接收；来源说明指向过程预览而非文本传输设置。
    expect(result.body).toMatchObject({ stream: true, partial_images: 3, moderation: 'low' })
    expect(result.parameters.find((parameter) => parameter.name === 'stream')?.source).toBe(
      '过程预览',
    )
    expect(result.parameters.find((parameter) => parameter.name === 'moderation')?.source).toBe(
      '应用默认',
    )
    expect(result.body.prompt).toBe('⟪本次用户消息中的图片描述⟫')
    expect(result.parameters.find((parameter) => parameter.name === 'size')?.source).toBe(
      '模型默认 · 协议规则',
    )
    expect(result.parameters.find((parameter) => parameter.name === 'background')?.source).toBe(
      '模型默认 · 协议规则',
    )
    expect(result.parameters.find((parameter) => parameter.name === 'quality')?.source).toBe(
      '用户参数',
    )
    expect(result.notes.some((note) => note.includes('不携带历史对话文字'))).toBe(true)
    expect(buildRequestPreview(provider, { ...input, includeImage: false }).url).toMatch(
      /\/images\/generations$/,
    )
  })
  it('explains configured fields that the selected protocol omits', () => {
    const input = parsePreview({
      model: {
        ...baseModel,
        kind: 'anthropic',
        modelId: 'claude-sonnet-5',
        defaultParams: { max_output_tokens: 16000, temperature: 0.7, verbosity: 'high' },
      },
    })
    const result = buildRequestPreview({ ...provider, protocol: 'anthropic' }, input)
    expect(result.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'temperature', source: '本次不发送' }),
        expect.objectContaining({ name: 'verbosity', source: '本次不发送' }),
      ]),
    )
    expect(result.body).not.toHaveProperty('temperature')
  })
  it('preserves the actual configured URL, headers and nested body in the administrator preview', () => {
    const secretProvider = {
      ...provider,
      baseUrl: 'https://admin:password-value@gateway.example.com/v1?api_key=query-secret',
      extraHeaders: {
        'X-Auth': 'opaque-auth-value',
        'Ocp-Apim-Subscription-Key': 'subscription-value',
      },
    }
    const input = parsePreview({
      model: {
        ...baseModel,
        hardParams: {
          tools: [
            {
              type: 'mcp',
              server_label: 'demo',
              authorization: 'Bearer mcp-secret',
              server_url: 'https://user:tool-password@tool.example.com/mcp?token=tool-secret',
              headers: { 'X-Opaque': 'tool-header-secret' },
            },
          ],
          metadata: { echo: `prefix ${provider.apiKey} suffix`, arbitrary: 'opaque-auth-value' },
          max_output_tokens: 2000,
        },
      },
    })
    const result = buildRequestPreview(secretProvider, input)
    const serialized = JSON.stringify(result)
    for (const secret of [
      'password-value',
      'query-secret',
      'opaque-auth-value',
      'subscription-value',
      'mcp-secret',
      'tool-password',
      'tool-secret',
      'tool-header-secret',
      provider.apiKey,
    ])
      expect(serialized).toContain(secret)
    expect(result.url).toBe(`${secretProvider.baseUrl}/responses`)
    expect(result.headers['x-auth']).toBe('opaque-auth-value')
    expect(result.headers['ocp-apim-subscription-key']).toBe('subscription-value')
    expect(result.body.max_output_tokens).toBe(2000)
    expect(result.headers['content-type']).toBe('application/json')
    expect(result.body.tools).toEqual([
      {
        type: 'mcp',
        server_label: 'demo',
        authorization: 'Bearer mcp-secret',
        server_url: 'https://user:tool-password@tool.example.com/mcp?token=tool-secret',
        headers: { 'X-Opaque': 'tool-header-secret' },
      },
    ])
    expect(input.model.hardParams?.metadata).toEqual({
      echo: `prefix ${provider.apiKey} suffix`,
      arbitrary: 'opaque-auth-value',
    })
  })
  it('sends the route upstream model ID even when advanced JSON sets model', () => {
    const model = { ...baseModel, hardParams: { model: 'json-model' } }
    expect(buildRequestPreview(provider, parsePreview({ model })).body.model).toBe('json-model')
    const routed = parsePreview({
      model,
      route: { providerId: 'provider-demo', upstreamModelId: 'vendor/gpt-test' },
    })
    expect(buildRequestPreview(provider, routed).body.model).toBe('vendor/gpt-test')
  })
})
