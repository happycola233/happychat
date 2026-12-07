import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGeminiDefaultHardParams } from '@shared/util/gemini'
import {
  buildGeminiBody,
  buildGeminiInput,
  geminiCitation,
  geminiOutputText,
  geminiInputHasDocument,
  mapGeminiUsage,
  resolveGroundingRedirect,
} from './gemini'
import type { RequestModelConfig } from './params'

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

describe('buildGeminiBody', () => {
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
