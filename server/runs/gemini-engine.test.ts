import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ensureRunRoute, runOnSingleRoute } from '../testing/model-routes'
import { DEFAULT_RETRY_POLICY } from '@shared/schemas/retry'
import { buildGeminiInput } from '../provider/gemini'
import { buildGeminiContents } from '../provider/gemini-generate-content'

let temporaryDirectory: string
let dbClient: typeof import('../db/client')
let schema: typeof import('../db/schema')
let geminiEngine: typeof import('./gemini-engine')
let fixtureSequence = 0

beforeAll(async () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'happychat-gemini-engine-'))
  process.env.NODE_ENV = 'test'
  process.env.DATA_DIR = temporaryDirectory
  process.env.DATABASE_URL = join(temporaryDirectory, 'happychat-test.db')
  process.env.SESSION_SECRET = 'test-session-secret-gemini-engine'

  vi.resetModules()
  const migration = await import('../db/migrate')
  dbClient = await import('../db/client')
  schema = await import('../db/schema')
  geminiEngine = await import('./gemini-engine')
  migration.runMigrations()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

afterAll(() => {
  dbClient?.sqlite.close()
  if (temporaryDirectory) rmSync(temporaryDirectory, { recursive: true, force: true })
})

const image = {
  type: 'image',
  mime_type: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRRAAAAAASUVORK5CYII=',
}

function sseResponse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

/** 一个 step 的 start / delta / stop 三段事件。 */
function stepEvents(index: number, step: Record<string, unknown>, ...deltas: unknown[]) {
  return [
    { event_type: 'step.start', index, step },
    ...deltas.map((delta) => ({ event_type: 'step.delta', index, delta })),
    { event_type: 'step.stop', index },
  ]
}

function completed(status: string, extra: Record<string, unknown> = {}) {
  return {
    event_type: 'interaction.completed',
    interaction: {
      id: `int_${status}`,
      status,
      usage: {
        total_input_tokens: 10,
        total_output_tokens: 5,
        total_thought_tokens: 3,
        total_tokens: 18,
      },
      ...extra,
    },
  }
}

async function createFixture() {
  fixtureSequence += 1
  const [user] = await dbClient.db
    .insert(schema.users)
    .values({ username: `gemini-engine-user-${fixtureSequence}`, passwordHash: 'hash' })
    .returning()
  const [provider] = await dbClient.db
    .insert(schema.providers)
    .values({
      name: 'Gemini provider',
      baseUrl: 'https://example.test',
      apiKey: 'test-key',
      protocol: 'gemini',
    })
    .returning()
  if (!user || !provider) throw new Error('Failed to create provider fixtures')

  const [model] = await dbClient.db
    .insert(schema.models)
    .values({
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      kind: 'gemini',
      replayProviderContext: true,
      capabilities: {
        vision: true,
        file_input: true,
        web_search: true,
        x_search: false,
        code_execution: false,
        image_generation: false,
        reasoning: true,
        artifacts: false,
      },
      allowedEfforts: ['high'],
      defaultEffort: 'high',
    })
    .returning()
  if (!model) throw new Error('Failed to create model fixture')

  const [conversation] = await dbClient.db
    .insert(schema.conversations)
    .values({ userId: user.id, title: 'Existing title', modelId: model.id })
    .returning()
  if (!conversation) throw new Error('Failed to create conversation fixture')

  const [assistantMessage] = await dbClient.db
    .insert(schema.messages)
    .values({
      conversationId: conversation.id,
      role: 'assistant',
      status: 'streaming',
      modelId: model.id,
      content: [],
    })
    .returning()
  if (!assistantMessage) throw new Error('Failed to create assistant fixture')

  const [run] = await dbClient.db
    .insert(schema.runs)
    .values({
      conversationId: conversation.id,
      userId: user.id,
      assistantMessageId: assistantMessage.id,
      modelId: model.id,
      state: 'queued',
      requestParams: { reasoning_effort: 'high', web_search: true },
    })
    .returning()
  if (!run) throw new Error('Failed to create run fixture')

  return {
    run,
    assistantMessage,
    conversation,
    model,
    provider,
    body: {
      model: model.modelId,
      input: [{ type: 'user_input', content: [{ type: 'text', text: 'search' }] }],
      store: false,
      generation_config: { thinking_level: 'high', thinking_summaries: 'auto' },
      tools: [{ type: 'google_search' }, { type: 'url_context' }, { type: 'code_execution' }],
      stream: true,
    },
    abortController: new AbortController(),
  }
}

function savedMessage(id: string) {
  return dbClient.db.select().from(schema.messages).where(eq(schema.messages.id, id)).get()!
}

describe('runGeminiEngine', () => {
  it('generateContent 按调用展示搜索和网页读取，逆序返回与末帧汇总不重复建行，原始工具记录只在同源回放', async () => {
    const fixture = await createFixture()
    fixture.model.kind = 'gemini_generate_content'
    const toolType = 'GOOGLE_SEARCH_WEB'
    const urls = ['https://example.test/one', 'https://example.test/two']
    const widget = '<a href="https://www.google.com/search?q=demo">查看</a><script>bad()</script>'
    const parts = [
      { text: '先查两处来源。' },
      {
        toolCall: { id: 'private-a', toolType, args: { queries: ['查询甲'] } },
        thoughtSignature: 'private-sig-a',
      },
      {
        toolCall: { id: 'private-b', toolType, args: { queries: ['查询乙'] } },
        thoughtSignature: 'private-sig-b',
      },
      {
        toolResponse: {
          id: 'private-b',
          toolType,
          response: { search_suggestions: widget, opaque: 'private-value' },
        },
        thoughtSignature: 'private-result-b',
      },
      {
        toolResponse: { id: 'private-a', toolType, response: {} },
        thoughtSignature: 'private-result-a',
      },
      { text: '接着打开原文。' },
      {
        toolCall: { id: 'private-url', toolType: 'URL_CONTEXT', args: { urls } },
        thoughtSignature: 'private-url-call',
      },
      {
        toolResponse: {
          id: 'private-url',
          toolType: 'URL_CONTEXT',
          response: {
            url_metadata: [
              { retrieved_url: urls[0], url_retrieval_status: 'URL_RETRIEVAL_STATUS_SUCCESS' },
              { retrieved_url: urls[1], url_retrieval_status: 'URL_RETRIEVAL_STATUS_PAYWALL' },
            ],
          },
        },
        thoughtSignature: 'private-url-result',
      },
      { text: '回答' },
      { text: '', thoughtSignature: 'private-end' },
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          ...parts.map((part) => ({ candidates: [{ content: { role: 'model', parts: [part] } }] })),
          {
            candidates: [
              {
                finishReason: 'STOP',
                groundingMetadata: {
                  webSearchQueries: ['查询甲', '查询乙'],
                  searchEntryPoint: { renderedContent: widget },
                  groundingChunks: [{ web: { uri: 'https://source.test/ref' } }],
                  groundingSupports: [
                    {
                      segment: { partIndex: 8, startIndex: 0, endIndex: 6 },
                      groundingChunkIndices: [0],
                    },
                  ],
                },
                urlContextMetadata: { urlMetadata: urls.map((retrievedUrl) => ({ retrievedUrl })) },
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
          },
        ]),
      ),
    )
    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, {
      ...fixture,
      body: { contents: [] },
    })
    const saved = savedMessage(fixture.assistantMessage.id)
    expect(saved.content).toEqual([{ type: 'output_text', text: '回答' }])
    expect(saved.processSteps).toEqual([
      { kind: 'commentary', text: '先查两处来源。' },
      { kind: 'search', action: { type: 'search', queries: ['查询甲'] } },
      {
        kind: 'search',
        action: {
          type: 'search',
          queries: ['查询乙'],
          googleSearchSuggestions: [expect.stringContaining('google.com/search')],
          sources: [{ url: 'https://source.test/ref' }],
        },
      },
      { kind: 'commentary', text: '接着打开原文。' },
      { kind: 'search', action: { type: 'open_page', url: urls[0], sources: [{ url: urls[0] }] } },
      { kind: 'search', action: { type: 'open_page', url: urls[1], error: 'paywall' } },
    ])
    expect(saved.annotations).toMatchObject([
      { url: 'https://source.test/ref', start_index: 0, end_index: 2 },
    ])
    const events = dbClient.db
      .select()
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))
      .orderBy(schema.runEvents.sequenceNumber)
      .all()
    expect(JSON.stringify(events)).not.toMatch(/private-|thoughtSignature|<script>|toolResponse/)
    const started = events.filter((e) => e.type === 'response.web_search_call.searching')
    const done = events.filter((e) => e.type === 'response.web_search_call.completed')
    expect(started).toHaveLength(4)
    expect(done.map((e) => e.data.item_id)).toEqual([
      started[1]!.data.item_id,
      started[0]!.data.item_id,
      started[2]!.data.item_id,
      started[3]!.data.item_id,
    ])
    expect(done[1]!.sequenceNumber).toBeLessThan(
      events.find((e) => e.data.delta === '接着打开原文。')!.sequenceNumber,
    )
    expect(done[3]!.sequenceNumber).toBeLessThan(
      events.find((e) => e.data.delta === '回答')!.sequenceNumber,
    )
    const { selectGeminiReplayParts } = await import('./prepare')
    const source = {
      enabled: true,
      context: saved.providerReplayContext,
      providerId: fixture.provider.id,
      providerBaseUrl: fixture.provider.baseUrl,
      upstreamModelId: fixture.model.modelId,
    }
    expect(
      buildGeminiContents([
        { role: 'assistant', content: saved.content, geminiParts: selectGeminiReplayParts(source) },
      ]),
    ).toEqual([{ role: 'model', parts }])
    expect(selectGeminiReplayParts({ ...source, enabled: false })).toBeUndefined()
    expect(selectGeminiReplayParts({ ...source, upstreamModelId: 'another' })).toBeUndefined()
  })

  it('generateContent 截断时相同数量但不同 id 的调用与结果不进入私有历史', async () => {
    const fixture = await createFixture()
    fixture.model.kind = 'gemini_generate_content'
    const toolType = 'GOOGLE_SEARCH_WEB'
    const parts = [
      { toolCall: { id: 'a', toolType, args: { queries: ['查询'] } } },
      { toolResponse: { id: 'b', toolType, response: {} } },
      { text: '部分回答' },
    ]
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          sseResponse([{ candidates: [{ content: { parts }, finishReason: 'MAX_TOKENS' }] }]),
        ),
    )
    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, {
      ...fixture,
      body: { contents: [] },
    })
    expect(savedMessage(fixture.assistantMessage.id)).toMatchObject({
      content: [{ type: 'output_text', text: '部分回答' }],
      providerReplayContext: null,
    })
  })

  it('generateContent 逐帧展示摘要、代码、图片与正文，跨帧搜索引用按 UTF-8 定位，空签名块只私有回放', async () => {
    const fixture = await createFixture()
    fixture.model.kind = 'gemini_generate_content'
    const body = { contents: [{ role: 'user', parts: [{ text: '测试' }] }] }
    const parts = [
      { thought: true, text: '第一' },
      { thought: true, text: '步' },
      { text: '我来算一下。' },
      {
        executableCode: { language: 'PYTHON', code: 'print(2)' },
        thoughtSignature: 'private-code',
      },
      { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '2\n' } },
      { inlineData: { mimeType: 'image/png', data: image.data } },
      { text: '结果' },
      { text: '😀二' },
      { text: '', thoughtSignature: 'private-end' },
    ]
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sseResponse([
          ...parts.map((part, index) => ({
            candidates: [
              {
                content: { role: 'model', parts: [part] },
                ...(index === 6
                  ? {
                      groundingMetadata: {
                        groundingChunks: [
                          {
                            web: {
                              uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/example',
                              title: '来源',
                            },
                          },
                        ],
                        webSearchQueries: ['查询'],
                      },
                    }
                  : {}),
              },
            ],
            usageMetadata: { promptTokenCount: 12 },
          })),
          {
            responseId: 'response-1',
            candidates: [
              {
                finishReason: 'STOP',
                groundingMetadata: {
                  groundingChunks: [{ web: { uri: 'javascript:bad()' } }],
                  groundingSupports: [
                    { segment: { startIndex: 6, endIndex: 13 }, groundingChunkIndices: [0, 1] },
                  ],
                  searchEntryPoint: {
                    renderedContent:
                      '<a href="https://www.google.com/search?q=demo">查看</a><script>bad()</script>',
                  },
                },
                urlContextMetadata: {
                  urlMetadata: [
                    {
                      retrievedUrl: 'https://example.com/path',
                      urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_PAYWALL',
                    },
                  ],
                },
              },
            ],
            usageMetadata: {
              cachedContentTokenCount: 3,
              toolUsePromptTokenCount: 4,
              candidatesTokenCount: 5,
              thoughtsTokenCount: 7,
            },
          },
        ]),
      )
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://source.example/a' } }),
      )
    vi.stubGlobal('fetch', fetchMock)
    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, { ...fixture, body })
    // 同一网址同时出现在正文引用和检索记录中，只解析一次。
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]![1]?.method).toBe('HEAD')
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(
      'https://example.test/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse',
    )
    expect(JSON.parse(String(init?.body))).toEqual(body)
    const saved = savedMessage(fixture.assistantMessage.id)
    expect(saved).toMatchObject({
      status: 'complete',
      inputTokens: 16,
      cachedTokens: 3,
      outputTokens: 12,
      reasoningTokens: 7,
      content: [
        { type: 'output_text', text: '结果😀二' },
        { type: 'image_result', placement: { kind: 'code', codeIndex: 0 } },
      ],
      processSteps: [
        { kind: 'reasoning', text: '第一步' },
        { kind: 'commentary', text: '我来算一下。' },
        { kind: 'code', execution: { language: 'python', code: 'print(2)', output: '2' } },
        {
          kind: 'search',
          action: {
            queries: ['查询'],
            sources: [{ url: 'https://source.example/a' }],
            googleSearchSuggestions: [expect.stringContaining('google.com/search')],
          },
        },
        { kind: 'search', action: { type: 'open_page', error: 'paywall' } },
      ],
      annotations: [{ url: 'https://source.example/a', start_index: 2, end_index: 5 }],
      providerReplayContext: { protocol: 'gemini_generate_content', parts },
    })
    const events = dbClient.db
      .select()
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))
      .all()
    expect(JSON.stringify(events)).not.toMatch(/private-|thoughtSignature|javascript:|<script>/)
    expect(
      events
        .filter((e) => e.type === 'response.reasoning_summary_text.delta')
        .map((e) => e.data.delta),
    ).toEqual(['第一', '步'])
    expect(
      events.filter((e) => e.type === 'response.output_text.delta').map((e) => e.data.delta),
    ).toEqual(['我来算一下。', '结果', '😀二'])
    const { selectGeminiReplayParts, selectGeminiReplaySteps } = await import('./prepare')
    const source = {
      enabled: true,
      context: saved.providerReplayContext,
      providerId: fixture.provider.id,
      providerBaseUrl: fixture.provider.baseUrl,
      upstreamModelId: fixture.model.modelId,
    }
    expect(selectGeminiReplayParts(source)).toEqual(parts)
    expect(selectGeminiReplayParts({ ...source, providerId: 'different' })).toBeUndefined()
    expect(selectGeminiReplaySteps(source)).toBeUndefined()
  })

  it('generateContent 只在 CONTINUATION 时携带令牌续跑，MAX_TOKENS 保留已生成内容和分段用量', async () => {
    const fixture = await createFixture()
    fixture.model.kind = 'gemini_generate_content'
    const body = { contents: [] }
    const hop = (text: string, finishReason: string) =>
      sseResponse([
        {
          candidates: [
            { content: { parts: [{ text }] }, finishReason, continuationToken: 'private-hop' },
          ],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
        },
      ])
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(hop('前', 'CONTINUATION'))
      .mockResolvedValueOnce(hop('后', 'MAX_TOKENS'))
    vi.stubGlobal('fetch', fetchMock)
    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, { ...fixture, body })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({
      ...body,
      continuationToken: 'private-hop',
    })
    expect(
      dbClient.db.select().from(schema.runs).where(eq(schema.runs.id, fixture.run.id)).get(),
    ).toMatchObject({
      state: 'incomplete',
      incompleteReason: 'max_output_tokens',
    })
    expect(savedMessage(fixture.assistantMessage.id)).toMatchObject({
      inputTokens: 4,
      outputTokens: 2,
      content: [{ type: 'output_text', text: '前后' }],
      providerReplayContext: { parts: [{ text: '前' }, { text: '后' }] },
    })
  })

  it('generateContent 截断时读取末尾单独上报的用量，不回放尚未完成的代码调用', async () => {
    const fixture = await createFixture()
    fixture.model.kind = 'gemini_generate_content'
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          {
            candidates: [{ content: { parts: [{ thought: true, text: '计算中' }] } }],
            usageMetadata: { promptTokenCount: 5 },
          },
          {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      executableCode: { language: 'PYTHON', code: 'print(' },
                      thoughtSignature: 'private-code',
                    },
                  ],
                },
                finishReason: 'MAX_TOKENS',
              },
            ],
          },
          { usageMetadata: { candidatesTokenCount: 3, thoughtsTokenCount: 4 } },
        ]),
      ),
    )
    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, {
      ...fixture,
      body: { contents: [] },
    })
    expect(savedMessage(fixture.assistantMessage.id)).toMatchObject({
      inputTokens: 5,
      outputTokens: 7,
      reasoningTokens: 4,
      providerReplayContext: null,
    })
  })

  it('工具调用前的正文改归进展说明，工具步骤入过程轨，引用跳转链接还原为来源网址', async () => {
    const fixture = await createFixture()
    const redirect = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc'
    const steps = [
      ...stepEvents(
        0,
        { type: 'thought' },
        { type: 'thought_summary', content: { text: '思考摘要' } },
        { type: 'thought_signature', signature: 'opaque-thought-signature' },
      ),
      ...stepEvents(1, { type: 'model_output' }, { type: 'text', text: '我先查一下。' }),
      ...stepEvents(
        2,
        { type: 'google_search_call', id: 'call_search' },
        { type: 'google_search_call', arguments: { queries: ['nobel 2024'] } },
      ),
      ...stepEvents(
        3,
        { type: 'code_execution_call', id: 'call_code' },
        { type: 'code_execution_call', arguments: { language: 'python', code: 'print(2)' } },
      ),
      ...stepEvents(
        4,
        { type: 'google_search_result', call_id: 'call_search' },
        { type: 'google_search_result', result: [{ search_suggestions: '<div/>' }] },
      ),
      ...stepEvents(
        5,
        { type: 'code_execution_result', call_id: 'call_code' },
        { type: 'code_execution_result', result: '2\n', is_error: false },
      ),
      ...stepEvents(
        6,
        { type: 'model_output' },
        { type: 'text', text: '答案是二。' },
        {
          type: 'text_annotation_delta',
          annotations: [
            {
              type: 'url_citation',
              url: redirect,
              title: 'source.example',
              start_index: 0,
              end_index: Buffer.byteLength('答案是二。', 'utf8'),
            },
          ],
        },
      ),
    ]
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_input, init) =>
      init?.method === 'HEAD'
        ? new Response(null, {
            status: 302,
            headers: { location: 'https://source.example/page' },
          })
        : sseResponse([
            { event_type: 'interaction.created', interaction: { id: 'int_1' } },
            ...steps,
            completed('completed'),
          ]),
    )
    vi.stubGlobal('fetch', fetchMock)

    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, fixture)

    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://example.test/v1beta/interactions')
    const saved = savedMessage(fixture.assistantMessage.id)
    expect(saved.status).toBe('complete')
    expect(saved.content).toEqual([{ type: 'output_text', text: '答案是二。' }])
    expect(saved.processSteps).toEqual([
      { kind: 'reasoning', text: '思考摘要' },
      { kind: 'commentary', text: '我先查一下。' },
      { kind: 'search', action: { type: 'search', queries: ['nobel 2024'] } },
      { kind: 'code', execution: { language: 'python', code: 'print(2)', output: '2' } },
    ])
    expect(saved.annotations).toEqual([
      {
        type: 'url_citation',
        url: 'https://source.example/page',
        title: 'source.example',
        start_index: 0,
        end_index: '答案是二。'.length,
      },
    ])
    expect(saved.outputTokens).toBe(8)
    expect(saved.providerReplayContext).toMatchObject({
      protocol: 'gemini_interactions',
      source: { upstreamModelId: 'gemini-4-hydrogen' },
    })
    expect(
      (saved.providerReplayContext as { steps: unknown[] }).steps.map(
        (step) => (step as { type: string }).type,
      ),
    ).toEqual([
      'thought',
      'model_output',
      'google_search_call',
      'code_execution_call',
      'google_search_result',
      'code_execution_result',
      'model_output',
    ])

    const events = dbClient.db
      .select()
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))
      .all()
    expect(JSON.stringify(events)).not.toContain('opaque-thought-signature')
    expect(events.map((event) => event.type)).toContain('response.output_item.reclassified')
  })

  it('requires_continuation 带着续跑令牌重发原始请求，并合并各段输出', async () => {
    const fixture = await createFixture()
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sseResponse([
          { event_type: 'interaction.created', interaction: { id: 'int_hop1' } },
          ...stepEvents(0, { type: 'model_output' }, { type: 'text', text: '前半' }),
          completed('requires_continuation', { continuation_token: 'opaque-token' }),
        ]),
      )
      .mockResolvedValueOnce(
        sseResponse([
          { event_type: 'interaction.created', interaction: { id: 'int_hop2' } },
          ...stepEvents(0, { type: 'model_output' }, { type: 'text', text: '后半' }),
          completed('completed'),
        ]),
      )
    vi.stubGlobal('fetch', fetchMock)

    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, fixture)

    const continuation = JSON.parse(String(fetchMock.mock.calls[1]![1]!.body))
    expect(continuation).toMatchObject({
      input: fixture.body.input,
      continuation_token: 'opaque-token',
      stream: true,
    })
    const saved = savedMessage(fixture.assistantMessage.id)
    expect(saved.status).toBe('complete')
    expect(saved.content).toEqual([{ type: 'output_text', text: '前半后半' }])
    expect(saved.inputTokens).toBe(20)
  })

  it.each(['failed', 'error', 'open'])(
    '策略拦截保留部分输出和真实错误码，归入内容过滤（%s）',
    async (mode) => {
      const fixture = await createFixture()
      const partial = stepEvents(
        1,
        { type: 'model_output' },
        { type: 'text', text: '部分' },
        {
          type: 'text_annotation_delta',
          annotations: [{ type: 'url_citation', url: 'https://source.example/page' }],
        },
        image,
      )
      if (mode === 'open') partial.pop()
      const error = { code: 'safety', message: 'blocked' }
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          sseResponse([
            { event_type: 'interaction.created', interaction: { id: 'int_blocked' } },
            ...stepEvents(
              0,
              { type: 'thought' },
              { type: 'thought_summary', content: { text: '思考摘要' } },
            ),
            ...partial,
            mode === 'error'
              ? { event_type: 'error', error }
              : completed('failed', { errors: [{ code: 'api_error' }, error] }),
          ]),
        )
      vi.stubGlobal('fetch', fetchMock)

      await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, fixture)

      expect(fetchMock).toHaveBeenCalledTimes(1)
      const saved = savedMessage(fixture.assistantMessage.id)
      expect(saved.status).toBe('error')
      expect(saved.content).toMatchObject([
        { type: 'output_text', text: '部分' },
        { type: 'image_result', placement: { kind: 'inline', textOffset: 2 } },
      ])
      expect(saved.annotations).toMatchObject([
        { url: 'https://source.example/page', end_index: 2 },
      ])
      expect(saved.errorDetail).toMatchObject({ errorType: 'content_filter', errorCode: 'safety' })
      const audit = dbClient.db
        .select()
        .from(schema.usageLogs)
        .where(eq(schema.usageLogs.runId, fixture.run.id))
        .get()
      expect(audit?.terminalReason).toBe('content_filter')
      expect(saved.processSteps).toEqual([{ kind: 'reasoning', text: '思考摘要' }])
      expect(saved.providerReplayContext).toBeNull()
    },
  )

  it('收到完整终态后立即释放流，不再读取尾部的异常数据', async () => {
    const fixture = await createFixture()
    const cancel = vi.fn()
    const bytes = await sseResponse([
      ...stepEvents(0, { type: 'model_output' }, { type: 'text', text: '完成' }),
      completed('completed'),
    ]).arrayBuffer()
    const stream = new ReadableStream(
      {
        start(controller) {
          controller.enqueue(new Uint8Array(bytes))
        },
        pull(controller) {
          controller.error(new Error('late disconnect'))
        },
        cancel,
      },
      { highWaterMark: 0 },
    )
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream)))
    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, fixture)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(savedMessage(fixture.assistantMessage.id)).toMatchObject({
      status: 'complete',
      totalTokens: 18,
    })
  })

  it('Google 搜索建议可随终态与历史展示，排除在公开快照和导出之外', async () => {
    const fixture = await createFixture()
    const widget = '<a href="https://www.google.com/search?q=demo">sample-query</a>'
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          sseResponse([
            ...stepEvents(
              0,
              { type: 'google_search_call', id: 'a' },
              { type: 'google_search_call', arguments: { queries: ['demo'] } },
            ),
            ...stepEvents(
              1,
              { type: 'google_search_result', call_id: 'a' },
              { type: 'google_search_result', result: [{ search_suggestions: widget }] },
            ),
            ...stepEvents(2, { type: 'model_output' }, { type: 'text', text: '结果' }),
            completed('completed'),
          ]),
        ),
    )
    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, fixture)
    const { getConversationMessageDTOs } = await import('../services/conversations')
    const snapshot = (external: boolean) =>
      getConversationMessageDTOs(fixture.conversation.id, { external })
    expect(JSON.stringify(await snapshot(false))).toContain('sample-query')
    expect(JSON.stringify(await snapshot(true))).not.toContain('sample-query')
    const events = dbClient.db
      .select()
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))
      .all()
    expect(JSON.stringify(events.find((e) => e.type === 'run.done')?.data)).toContain(
      'sample-query',
    )
  })

  it('只有图片的回答也有正文起点和可见附件', async () => {
    const fixture = await createFixture()
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          sseResponse([...stepEvents(0, { type: 'model_output' }, image), completed('completed')]),
        ),
    )
    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, fixture)
    const saved = savedMessage(fixture.assistantMessage.id)
    expect(saved.content).toMatchObject([
      { type: 'image_result', placement: { kind: 'inline', textOffset: 0 } },
    ])
    expect(saved.status).toBe('complete')
    const events = dbClient.db
      .select()
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))
      .all()
    expect(events.map((event) => event.type)).toContain('answer.started')
  })

  it('数字错误码正常结算，不留下卡在 streaming 的消息', async () => {
    const fixture = await createFixture()
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ error: { code: 400, message: 'invalid' } }, { status: 400 }),
        ),
    )
    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, fixture)
    expect(savedMessage(fixture.assistantMessage.id)).toMatchObject({
      status: 'error',
      errorDetail: { errorCode: '400' },
    })
    expect(
      dbClient.db.select().from(schema.runs).where(eq(schema.runs.id, fixture.run.id)).get()?.state,
    ).toBe('failed')
  })

  it.each([
    ['print(3)', 1],
    ['', 2],
  ] as const)('换线尊重已展示的代码，空占位仍可换线（%s）', async (code, attempts) => {
    const fixture = await createFixture()
    const { updateAppConfig } = await import('../services/appConfig')
    const { db } = dbClient
    const backup = db
      .insert(schema.providers)
      .values({ name: '备用', baseUrl: 'https://backup.test', apiKey: 'test', protocol: 'gemini' })
      .returning()
      .get()
    const candidates = [fixture.provider, backup].map((provider) =>
      ensureRunRoute(db, schema, fixture.model, provider),
    )
    await updateAppConfig({ upstreamRetry: { ...DEFAULT_RETRY_POLICY, retryAfterOutput: false } })
    const mock = vi
      .fn()
      .mockResolvedValueOnce(
        sseResponse([
          ...stepEvents(
            0,
            { type: 'code_execution_call', id: 'code' },
            { type: 'code_execution_call', arguments: { code } },
          ),
          { event_type: 'error', error: { code: 'service_unavailable' } },
        ]),
      )
      .mockResolvedValueOnce(sseResponse([completed('completed')]))
    vi.stubGlobal('fetch', mock)
    try {
      await geminiEngine.runGeminiEngine({
        ...fixture,
        routing: { candidates, bodyFor: () => fixture.body },
      })
      expect(mock).toHaveBeenCalledTimes(attempts)
      expect(savedMessage(fixture.assistantMessage.id).status).toBe(
        attempts === 1 ? 'error' : 'complete',
      )
    } finally {
      await updateAppConfig({ upstreamRetry: DEFAULT_RETRY_POLICY })
    }
  })

  it('中间图与正文图都存为附件，回放不重复发送，排除图片后私有步骤也不再带图', async () => {
    const fixture = await createFixture()
    const before = { type: 'text', text: '图前' }
    const after = { type: 'text', text: '图后' }
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          sseResponse([
            ...stepEvents(
              0,
              { type: 'code_execution_call', id: 'a' },
              { type: 'code_execution_call', arguments: { code: 'plot()' } },
            ),
            ...stepEvents(
              1,
              { type: 'code_execution_result', call_id: 'a' },
              { type: 'code_execution_result', result: [image] },
            ),
            ...stepEvents(2, { type: 'model_output' }, before, image, after, image),
            completed('completed'),
          ]),
        ),
    )
    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, fixture)
    const saved = savedMessage(fixture.assistantMessage.id)
    expect(saved.content).toMatchObject([
      { type: 'output_text', text: '图前图后' },
      { type: 'image_result', placement: { kind: 'code', codeIndex: 0 } },
      { type: 'image_result', placement: { kind: 'inline', textOffset: 2 } },
      { type: 'image_result', placement: { kind: 'inline', textOffset: 4 } },
    ])
    const { db } = dbClient
    const files = db
      .select()
      .from(schema.attachments)
      .where(eq(schema.attachments.messageId, saved.id))
      .all()
    expect(files).toHaveLength(3)
    const events = db
      .select()
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))
      .all()
    expect(JSON.stringify(events)).not.toContain(image.data)
    expect(events.filter((event) => event.type === 'image.generation.completed')).toHaveLength(3)
    expect(
      db.select().from(schema.usageLogs).where(eq(schema.usageLogs.runId, fixture.run.id)).get()
        ?.generatedImageCount,
    ).toBe(0)
    const steps = (saved.providerReplayContext as { steps: Record<string, unknown>[] }).steps
    expect(steps.at(-1)).toEqual({ type: 'model_output', content: [before, image, after, image] })
    const message = { role: 'assistant' as const, content: saved.content, geminiSteps: steps }
    const attachments = new Map(
      files.map((file) => [
        file.id,
        {
          kind: 'image' as const,
          mime: file.mime,
          filename: file.filename,
          dataUrl: 'data:image/png;base64,' + image.data,
        },
      ]),
    )
    expect(buildGeminiInput([message], attachments)).toEqual(steps)
    expect(
      JSON.stringify(
        buildGeminiInput([{ ...message, content: saved.content.slice(0, 1) }], attachments),
      ),
    ).not.toContain(image.data)
  })
})
