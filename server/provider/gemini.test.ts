import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGeminiDefaultHardParams } from '@shared/util/gemini'
import { ProviderClient } from './client'
import { googleSearchSuggestions } from './google-search-suggestions'
import {
  buildGeminiBody,
  buildGeminiInput,
  geminiCitation,
  geminiOutputText,
  geminiInputHasDocument,
  mapGeminiUsage,
  resolveGroundingRedirect,
  resolveGeminiSources,
} from './gemini'
import type { RequestModelConfig } from './params'
import { inferModelDefaults } from './model-defaults'

function model(overrides: Partial<RequestModelConfig> = {}): RequestModelConfig {
  return {
    modelId: 'gemini-4-hydrogen',
    kind: 'gemini',
    capabilities: {
      vision: true,
      file_input: true,
      web_search: true,
      x_search: false,
      code_execution: true,
      image_generation: false,
      reasoning: true,
      artifacts: false,
    },
    defaultParams: {},
    hardParams: createGeminiDefaultHardParams(),
    allowedEfforts: [
      { value: 'low', description: '低' },
      { value: 'high', description: '高' },
    ],
    defaultEffort: 'high',
    replayProviderContext: true,
    defaultWebSearch: false,
    defaultXSearch: false,
    defaultCodeExecution: true,
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

it('模型目录保留文本和图文模型，排除 TTS、Live、仅音频与嵌入模型', async () => {
  const model = { supportedGenerationMethods: ['generateContent'] }
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      Response.json({
        models: [
          { ...model, name: 'models/gemini-4-hydrogen' },
          {
            ...model,
            name: 'models/gemini-nano-banana-3',
            supportedOutputModalities: ['IMAGE', 'TEXT'],
          },
          { name: 'models/gemini-4-live' },
          { name: 'models/google/gemini-4-live-translate' },
          { ...model, name: 'models/gemini-3.8-flash-tts' },
          { ...model, name: 'models/gemini-2.5-flash-preview-tts-latest' },
          { ...model, name: 'models/custom', supportedOutputModalities: ['AUDIO'] },
          { name: 'models/embedding', supportedGenerationMethods: ['embedContent'] },
        ],
      }),
    ),
  )
  const client = new ProviderClient('https://example.test', 'test', 'gemini')
  expect(await client.listModels()).toEqual([
    { id: 'gemini-4-hydrogen' },
    { id: 'gemini-nano-banana-3' },
  ])
})

it('搜索建议保留样式与 Google 直达链接，移除主动内容和非搜索跳转', () => {
  const widget =
    '<style>.chip{color:blue}</style><svg class="logo"><path fill="#4285f4" d="M0 0"/></svg><a class="chip" href="https://www.google.com/search?q=demo" onclick="bad()">demo</a>'
  const unsafe =
    '<script>bad()</script><iframe src="https://example.com"></iframe><a href="javascript:bad()">no</a>'
  const [html] = googleSearchSuggestions([{ search_suggestions: widget + unsafe }])
  expect(html).toContain('<style>.chip{color:blue}</style>')
  expect(html).toContain('<svg class="logo"><path fill="#4285f4"')
  expect(html).toContain('https://www.google.com/search?q=demo')
  expect(html).toContain('rel="noopener noreferrer"')
  expect(html).not.toMatch(/script|onclick|bad\(|iframe/)
  expect(googleSearchSuggestions([{ search_suggestions: unsafe }])).toEqual([])
})

describe('buildGeminiBody', () => {
  it('Helium 以 minimal 档发送思考摘要、联网和代码执行，保留网关的模型 ID', () => {
    const modelId = 'google/gemini-helium'
    const defaults = inferModelDefaults(modelId, 'gemini')
    expect(defaults.capabilities).toMatchObject({ vision: true, file_input: true })
    expect(defaults.replayProviderContext).toBe(true)
    expect(
      buildGeminiBody({
        model: { modelId, ...defaults },
        input: [],
        instructions: null,
        userParams: { reasoning_effort: 'minimal', web_search: true },
        stream: true,
      }),
    ).toMatchObject({
      model: modelId,
      generation_config: { thinking_level: 'minimal', thinking_summaries: 'auto' },
      tools: [{ type: 'google_search' }, { type: 'url_context' }, { type: 'code_execution' }],
    })
  })

  it('图文型号按支持情况预置搜索和文档输入，不下发代码执行或网址读取', () => {
    function request(modelId: string) {
      const defaults = inferModelDefaults(modelId, 'gemini')
      expect(defaults.defaultCodeExecution).toBe(false)
      expect(defaults.capabilities.code_execution).toBe(false)
      const body = buildGeminiBody({
        model: model({ modelId, ...defaults }),
        input: [],
        instructions: null,
        userParams: { web_search: true, code_execution: true },
        stream: true,
      })
      return { body, capabilities: defaults.capabilities }
    }
    const banana = request('google/gemini-nano-banana-3')
    expect(banana.capabilities).toMatchObject({ web_search: true, file_input: false })
    expect(banana.body).toMatchObject({
      model: 'google/gemini-nano-banana-3',
      generation_config: { thinking_level: 'medium' },
      tools: [{ type: 'google_search' }],
    })
    const lite = request('gemini-3.1-flash-lite-image')
    expect(lite.capabilities).toMatchObject({ web_search: false, file_input: true })
    expect(lite.body.generation_config).toMatchObject({ thinking_level: 'minimal' })
    expect(lite.body).not.toHaveProperty('tools')
  })

  it('映射思考档位与默认参数，联网开关只启停 google_search / url_context', () => {
    const enabled = buildGeminiBody({
      model: model({ defaultParams: { max_output_tokens: 4096 } }),
      input: [{ type: 'user_input', content: [{ type: 'text', text: 'hi' }] }],
      instructions: 'system',
      userParams: { reasoning_effort: 'low', web_search: true },
      stream: true,
    })
    expect(enabled).toEqual({
      model: 'gemini-4-hydrogen',
      input: [{ type: 'user_input', content: [{ type: 'text', text: 'hi' }] }],
      store: false,
      stream: true,
      system_instruction: 'system',
      generation_config: {
        thinking_level: 'low',
        max_output_tokens: 4096,
        thinking_summaries: 'auto',
      },
      tools: [{ type: 'google_search' }, { type: 'url_context' }, { type: 'code_execution' }],
    })

    const disabled = buildGeminiBody({
      model: model(),
      input: [],
      instructions: null,
      userParams: { web_search: false },
      stream: true,
    })
    expect(disabled.tools).toEqual([{ type: 'code_execution' }])
    expect(disabled).not.toHaveProperty('system_instruction')
  })

  it('代码执行随开关启停，上下文带 PDF 时不下发', () => {
    const pdfInput = [
      {
        type: 'user_input',
        content: [
          { type: 'document', data: 'JVBERg==', mime_type: 'application/pdf' },
          { type: 'text', text: '总结' },
        ],
      },
    ]
    const toolTypes = (body: Record<string, unknown>) =>
      (body.tools as { type: string }[]).map((tool) => tool.type)

    expect(
      toolTypes(
        buildGeminiBody({
          model: model(),
          input: [],
          instructions: null,
          userParams: { web_search: true, code_execution: false },
          stream: true,
        }),
      ),
    ).toEqual(['google_search', 'url_context'])
    expect(
      toolTypes(
        buildGeminiBody({
          model: model(),
          input: pdfInput,
          instructions: null,
          userParams: { web_search: true },
          stream: true,
        }),
      ),
    ).toEqual(['google_search', 'url_context'])
    expect(
      buildGeminiBody({
        model: model(),
        input: pdfInput,
        instructions: null,
        userParams: { web_search: false },
        stream: true,
      }),
    ).not.toHaveProperty('tools')
    expect(
      buildGeminiBody({
        model: model({ capabilities: { ...model().capabilities, code_execution: false } }),
        input: [],
        instructions: null,
        userParams: { web_search: false, code_execution: true },
        stream: true,
      }),
    ).not.toHaveProperty('tools')
  })

  it('只有 document 内容会暂停代码执行，图片与文本文件不受影响', () => {
    expect(
      geminiInputHasDocument([
        {
          type: 'user_input',
          content: [
            { type: 'image', data: 'aW1n', mime_type: 'image/png' },
            { type: 'text', text: '<file name="a.txt">\nhello\n</file>' },
          ],
        },
        { type: 'model_output', content: [{ type: 'text', text: '好的' }] },
      ]),
    ).toBe(false)
    expect(
      geminiInputHasDocument([
        { type: 'user_input', content: [{ type: 'text', text: '第一问' }] },
        { type: 'model_output', content: [{ type: 'text', text: '第一答' }] },
        {
          type: 'user_input',
          content: [{ type: 'document', data: 'JVBERg==', mime_type: 'application/pdf' }],
        },
      ]),
    ).toBe(true)
  })

  it('关闭联网且没有其他工具时省略 tools，显式空数组则原样下发', () => {
    const webOnly = model({ hardParams: { tools: [{ type: 'google_search' }] } })
    expect(
      buildGeminiBody({ model: webOnly, input: [], instructions: null, stream: true }),
    ).not.toHaveProperty('tools')
    const empty = model({ hardParams: { tools: [] } })
    expect(
      buildGeminiBody({
        model: empty,
        input: [],
        instructions: null,
        userParams: { web_search: true },
        stream: true,
      }).tools,
    ).toEqual([])
  })
})

describe('buildGeminiInput', () => {
  it('来源匹配的助手历史原样回放 steps，其余只提供可见文字', () => {
    const replayed = [
      { type: 'thought', signature: 'opaque' },
      { type: 'model_output', content: [{ type: 'text', text: '旧回答' }] },
    ]
    expect(
      buildGeminiInput([
        { role: 'user', content: [{ type: 'input_text', text: '问题一' }] },
        {
          role: 'assistant',
          content: [{ type: 'output_text', text: '旧回答' }],
          geminiSteps: replayed,
        },
        {
          role: 'assistant',
          content: [{ type: 'output_text', text: '回答' }],
          processSteps: [{ kind: 'commentary', text: '先查一下' }],
        },
        {
          role: 'user',
          runtimeContext: 'ctx',
          content: [{ type: 'input_text', text: '问题二' }],
        },
      ]),
    ).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: '问题一' }] },
      ...replayed,
      { type: 'model_output', content: [{ type: 'text', text: '先查一下\n\n回答' }] },
      {
        type: 'user_input',
        content: [
          { type: 'text', text: 'ctx' },
          { type: 'text', text: '问题二' },
        ],
      },
    ])
  })

  it('图片与 PDF 以原生内容发送，纯文本文件内联为带文件名的文本', () => {
    const attachments = new Map([
      [
        'img',
        {
          dataUrl: 'data:image/png;base64,aW1n',
          filename: 'a.png',
          mime: 'image/png',
          kind: 'image' as const,
        },
      ],
      [
        'pdf',
        {
          dataUrl: 'data:application/pdf;base64,cGRm',
          filename: 'a.pdf',
          mime: 'application/pdf',
          kind: 'file' as const,
        },
      ],
      [
        'txt',
        {
          dataUrl: `data:text/plain;base64,${Buffer.from('正文').toString('base64')}`,
          filename: 'a.txt',
          mime: 'text/plain',
          kind: 'file' as const,
        },
      ],
    ])
    const [step] = buildGeminiInput(
      [
        {
          role: 'user',
          content: [
            { type: 'input_image', attachment_id: 'img' },
            { type: 'input_file', attachment_id: 'pdf', filename: 'a.pdf' },
            { type: 'input_file', attachment_id: 'txt', filename: 'a.txt' },
          ],
        },
      ],
      attachments,
    )
    expect(step).toEqual({
      type: 'user_input',
      content: [
        { type: 'image', data: 'aW1n', mime_type: 'image/png' },
        { type: 'document', data: 'cGRm', mime_type: 'application/pdf' },
        { type: 'text', text: '<file name="a.txt">\n正文\n</file>' },
      ],
    })
  })
})

describe('mapGeminiUsage', () => {
  it('输出包含思考 token，工具结果计入输入', () => {
    expect(
      mapGeminiUsage({
        total_input_tokens: 100,
        total_cached_tokens: 20,
        total_output_tokens: 30,
        total_thought_tokens: 50,
        total_tool_use_tokens: 10,
        total_tokens: 190,
      }),
    ).toEqual({
      inputTokens: 110,
      cacheWriteTokens: 0,
      cachedTokens: 20,
      outputTokens: 80,
      reasoningTokens: 50,
      totalTokens: 190,
    })
  })
})

describe('geminiCitation', () => {
  it('把 UTF-8 字节区间换算为正文中的字符区间', () => {
    const stepText = '前言。The answer.'
    const startByte = Buffer.byteLength('前言。', 'utf8')
    expect(
      geminiCitation(
        {
          type: 'url_citation',
          url: 'https://example.com/a',
          title: 'example.com',
          start_index: startByte,
          end_index: Buffer.byteLength(stepText, 'utf8'),
        },
        stepText,
        10,
      ),
    ).toEqual({
      type: 'url_citation',
      url: 'https://example.com/a',
      title: 'example.com',
      start_index: 13,
      end_index: 10 + stepText.length,
    })
  })
})

describe('geminiOutputText', () => {
  it('拼接全部 model_output 的文本', () => {
    expect(
      geminiOutputText([
        { type: 'thought', summary: [{ type: 'text', text: '想' }] },
        { type: 'model_output', content: [{ type: 'text', text: '标题' }] },
        { type: 'model_output', content: [{ type: 'text', text: '二' }] },
      ]),
    ).toBe('标题二')
  })
})

describe('resolveGroundingRedirect', () => {
  it('引用解析限并发、去重、按原顺序回填，取消后停止取新地址', async () => {
    const abort = new AbortController()
    const citations = [1, 1, 2, 3, 4, 5, 6].map((id) => ({
      type: 'url_citation' as const,
      title: String(id),
      start_index: 0,
      end_index: 1,
      url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/' + id,
    }))
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      await new Promise<void>((done) =>
        init?.signal?.addEventListener('abort', () => done(), { once: true }),
      )
      throw new Error('canceled')
    })
    vi.stubGlobal('fetch', fetchMock)
    const pending = resolveGeminiSources(citations, [], abort.signal)
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(String(fetchMock.mock.calls[1]![0])).toBe(citations[2]!.url)
    abort.abort()
    await expect(pending).resolves.toEqual({ annotations: citations, processSteps: [] })
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })
  it('只解析 Google 搜索的跳转链接，失败时保留原链接', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://source.example/page' } }),
      )
      .mockRejectedValueOnce(new Error('network'))
    vi.stubGlobal('fetch', fetchMock)
    const redirect = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc'

    await expect(resolveGroundingRedirect(redirect)).resolves.toBe('https://source.example/page')
    await expect(resolveGroundingRedirect(redirect)).resolves.toBe(redirect)
    await expect(resolveGroundingRedirect('https://other.example/a')).resolves.toBe(
      'https://other.example/a',
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'HEAD', redirect: 'manual' })
  })
})
