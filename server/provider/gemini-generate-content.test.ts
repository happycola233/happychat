import { describe, expect, it } from 'vitest'
import { requestPreviewSchema } from '@shared/schemas/request-preview'
import { isSupportedFileInputMime } from '@shared/util/fileTypes'
import { providerProtocolSupportsModelKind } from '@shared/util/providerProtocol'
import { geminiGenerateContentPath } from '@shared/util/url'
import { inferModelDefaults } from './model-defaults'
import { buildGeminiContents, buildGenerateContentBody } from './gemini-generate-content'
import { GenerateContentStreamAccumulator } from './gemini-generate-stream'
import { buildRequestPreview } from './request-preview'
import { collectProviderOpaqueStrings, redactProviderOpaqueContent } from './opaque-content'

function model(modelId = 'gemini-4-hydrogen') {
  return { modelId, ...inferModelDefaults(modelId, 'gemini_generate_content') }
}

describe('Gemini generateContent 请求', () => {
  it('同一供应商可以选择两种接口，传统协议预置可见工具和摘要，不暗设输出上限', () => {
    const m = model()
    expect(providerProtocolSupportsModelKind('gemini', m.kind)).toBe(true)
    expect(providerProtocolSupportsModelKind('gemini', 'gemini')).toBe(true)
    expect(providerProtocolSupportsModelKind('openai', m.kind)).toBe(false)
    expect(providerProtocolSupportsModelKind('anthropic', m.kind)).toBe(false)
    expect(m.hardParams).toEqual({
      generationConfig: { thinkingConfig: { includeThoughts: true } },
      tools: [{ googleSearch: {} }, { urlContext: {} }, { codeExecution: {} }],
      toolConfig: { includeServerSideToolInvocations: true },
    })
    expect(m.allowedEfforts.map((e) => e.value)).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(buildGenerateContentBody({ model: m, contents: [], instructions: null })).toEqual({
      contents: [],
      generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true } },
      tools: [{ codeExecution: {} }],
    })
    expect(model('gemini-nano-banana-3').hardParams).toMatchObject({
      tools: [{ googleSearch: {} }],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
    })
    expect(isSupportedFileInputMime('application/rtf', m.kind)).toBe(false)
    expect(geminiGenerateContentPath('models/gemini-4-hydrogen', false)).toBe(
      '/models/gemini-4-hydrogen:generateContent',
    )
  })

  it('Helium 支持五档思考并在联网时请求工具调用记录', () => {
    const m = model('models/gemini-helium')
    const args = { model: m, contents: [], instructions: null }
    expect(m.allowedEfforts.map((e) => e.value)).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
    ])
    expect(buildGenerateContentBody(args)).toEqual({
      contents: [],
      generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true } },
      tools: [{ codeExecution: {} }],
    })
    expect(
      buildGenerateContentBody({
        ...args,
        userParams: { reasoning_effort: 'xhigh', web_search: true },
      }),
    ).toEqual({
      contents: [],
      generationConfig: { thinkingConfig: { thinkingLevel: 'XHIGH', includeThoughts: true } },
      tools: [{ googleSearch: {} }, { urlContext: {} }, { codeExecution: {} }],
      toolConfig: { includeServerSideToolInvocations: true },
    })
  })

  it('预览与线路一致，ID 和流式选项在 URL，PDF 只暂停代码执行', () => {
    const result = buildRequestPreview(
      {
        baseUrl: 'https://example.test/gemini/v1beta/',
        apiKey: 'demo',
        protocol: 'gemini',
        extraHeaders: { 'X-Project': 'project' },
      },
      requestPreviewSchema.parse({
        route: { providerId: 'p', upstreamModelId: 'models/gemini-4-neon' },
        model: {
          ...model(),
          displayName: '测试',
          defaultParams: { temperature: 0.8, top_p: 0.9 },
          defaultSystemPrompt: '系统提示',
        },
        userParams: {
          reasoning_effort: 'xhigh',
          max_output_tokens: 1234,
          temperature: 0.2,
          web_search: true,
        },
        includeFile: true,
        includeImage: true,
      }),
    )
    expect(result.url).toBe(
      'https://example.test/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
    )
    expect(result.headers).toMatchObject({ 'x-goog-api-key': 'demo', 'x-project': 'project' })
    expect(result.body).toEqual({
      systemInstruction: { parts: [{ text: expect.stringContaining('系统提示') }] },
      contents: [
        { role: 'user', parts: expect.any(Array) },
        { role: 'model', parts: [{ text: '⟪历史助手回复⟫' }] },
        {
          role: 'user',
          parts: [
            { text: expect.stringContaining('runtime_context') },
            { text: '⟪本次用户消息⟫' },
            { inlineData: { mimeType: 'image/png', data: '⟪图片内容⟫' } },
            { inlineData: { mimeType: 'application/pdf', data: '⟪文件内容⟫' } },
          ],
        },
      ],
      generationConfig: {
        thinkingConfig: { thinkingLevel: 'XHIGH', includeThoughts: true },
        maxOutputTokens: 1234,
        temperature: 0.2,
        topP: 0.9,
      },
      tools: [{ googleSearch: {} }, { urlContext: {} }],
      toolConfig: { includeServerSideToolInvocations: true },
    })
    expect(result.parameters.some((p) => p.source === '本次不发送')).toBe(false)
  })

  it('高级 JSON 优先，预算和档位互斥，同一工具对象按键启停，不恢复删除的模板', () => {
    const request = (hardParams: Record<string, unknown>, web_search = false) =>
      buildGenerateContentBody({
        model: { ...model(), hardParams },
        contents: [],
        instructions: null,
        userParams: { web_search, reasoning_effort: 'low', temperature: 0.5 },
      })
    const hard = {
      stream: false,
      model: 'ignored',
      generationConfig: {
        thinkingConfig: { thinkingBudget: 4096, includeThoughts: false },
        temperature: 0.3,
      },
      tools: [
        { googleSearch: {}, url_context: {}, codeExecution: {} },
        { functionDeclarations: [] },
      ],
    }
    expect(request(hard)).toEqual({
      contents: [],
      generationConfig: hard.generationConfig,
      tools: [{ codeExecution: {} }, { functionDeclarations: [] }],
    })
    expect(request(hard, true).tools).toEqual(hard.tools)
    expect(request({}, true)).toEqual({
      contents: [],
      generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' }, temperature: 0.5 },
    })
    expect(request({ tools: [] }, true).tools).toEqual([])
    expect(request({ tools: [{ urlContext: {} }] })).not.toHaveProperty('tools')
  })

  it('只为支持的文本型号预设调用记录，按实际启用的工具筛选，保留手工配置', () => {
    const enabled = { includeServerSideToolInvocations: true }
    expect(model('google/gemini-3.8-flash').hardParams.toolConfig).toEqual(enabled)
    for (const id of [
      'gemini-2.0-flash',
      'gemini-2.5-flash-lite',
      'gemini-3.1-flash-lite-image',
      'gemini-nano-banana-3',
      'custom',
    ]) {
      expect(model(id).hardParams).not.toHaveProperty('toolConfig')
    }
    const request = (hardParams: Record<string, unknown>, web_search = true) =>
      buildGenerateContentBody({
        model: { ...model(), hardParams },
        contents: [],
        instructions: null,
        userParams: { web_search },
      })
    const preset = model().hardParams
    expect(request(preset, false)).not.toHaveProperty('toolConfig')
    expect(request(preset).toolConfig).toEqual(enabled)
    expect(request({ ...preset, tools: [{ codeExecution: {} }] })).not.toHaveProperty('toolConfig')
    expect(request({ tools: preset.tools })).not.toHaveProperty('toolConfig')
    const disabled = { includeServerSideToolInvocations: false }
    expect(request({ ...preset, toolConfig: disabled }).toolConfig).toEqual(disabled)
    const custom = {
      tools: [{ url_context: {} }],
      tool_config: {
        include_server_side_tool_invocations: true,
        function_calling_config: { mode: 'VALIDATED' },
      },
    }
    expect(request(custom).tool_config).toEqual(custom.tool_config)
    expect(request(custom, false).tool_config).toEqual({
      function_calling_config: { mode: 'VALIDATED' },
    })
  })

  it('预算型号关闭时发 0，老非思考模型不发 thinkingConfig，别名按实际上游型号映射', () => {
    const m = model('gemini-2.5-flash-lite')
    const args = { contents: [], instructions: null, model: m }
    expect(buildGenerateContentBody(args).generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingBudget: 0 },
    })
    expect(
      buildGenerateContentBody({ ...args, model: model(), upstreamModelId: m.modelId })
        .generationConfig,
    ).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingBudget: 24576 },
    })
    expect(
      buildGenerateContentBody({ ...args, model: model('gemini-2.0-flash') }),
    ).not.toHaveProperty('generationConfig')
  })

  it('私有 parts 保持顺序。移除图片后只回放可见回答，纯文本附件内联', () => {
    const geminiParts = [
      { text: '', thoughtSignature: 'opaque' },
      { inlineData: { mimeType: 'image/png', data: 'abcd' } },
    ]
    const text = { type: 'output_text' as const, text: '回复' }
    const picture = {
      type: 'image_result' as const,
      attachment_id: 'i',
      mime: 'image/png',
      placement: { kind: 'inline' as const, textOffset: 2 },
    }
    const contents = buildGeminiContents(
      [
        { role: 'assistant', content: [text, picture], geminiParts },
        { role: 'assistant', content: [text], geminiParts },
        { role: 'user', content: [{ type: 'input_file', attachment_id: 'f', filename: 'a.txt' }] },
      ],
      new Map([
        [
          'f',
          {
            kind: 'file',
            mime: 'text/plain',
            filename: 'a.txt',
            dataUrl: 'data:text/plain;base64,YWJj',
          },
        ],
      ]),
    )
    expect(contents).toEqual([
      { role: 'model', parts: geminiParts },
      { role: 'model', parts: [{ text: '回复' }] },
      { role: 'user', parts: [{ text: '<file name="a.txt">\nabc\n</file>' }] },
    ])
  })
})

describe('generateContent 终态与隐私', () => {
  it.each([
    [{ promptFeedback: { blockReason: 'SAFETY' } }, 'content_filter', 400],
    [{ candidates: [{ finishReason: 'RECITATION' }] }, 'content_filter', 400],
    [{ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }, undefined, 429],
    [{ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }] }, 'invalid_response', 200],
    [{ candidates: [] }, 'incomplete_stream', 200],
  ] as const)('正确识别 %j', (data, type, status) => {
    const acc = new GenerateContentStreamAccumulator()
    expect(() => {
      acc.accept({ type: 'unknown', data })
      acc.finish()
    }).toThrow(expect.objectContaining({ type, status }))
  })

  it('不把签名、续跑令牌带进错误摘要', () => {
    const data = {
      parts: [{ text: '', thoughtSignature: 'private-signature' }],
      continuationToken: 'private-token',
    }
    expect(collectProviderOpaqueStrings(data)).toEqual(['private-signature', 'private-token'])
    expect(redactProviderOpaqueContent(JSON.stringify(data))).not.toContain('private-')
  })
})
