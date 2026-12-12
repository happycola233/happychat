import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { runOnSingleRoute } from '../testing/model-routes'

let temporaryDirectory: string
let dbClient: typeof import('../db/client')
let schema: typeof import('../db/schema')
let anthropicEngine: typeof import('./anthropic-engine')
let fixtureSequence = 0

beforeAll(async () => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'happychat-anthropic-engine-'))
  process.env.NODE_ENV = 'test'
  process.env.DATA_DIR = temporaryDirectory
  process.env.DATABASE_URL = join(temporaryDirectory, 'happychat-test.db')
  process.env.SESSION_SECRET = 'test-session-secret-anthropic-engine'

  vi.resetModules()
  const migration = await import('../db/migrate')
  dbClient = await import('../db/client')
  schema = await import('../db/schema')
  anthropicEngine = await import('./anthropic-engine')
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

function sseResponse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

async function createFixture() {
  fixtureSequence += 1
  const [user] = await dbClient.db
    .insert(schema.users)
    .values({ username: `anthropic-engine-user-${fixtureSequence}`, passwordHash: 'hash' })
    .returning()
  const [provider] = await dbClient.db
    .insert(schema.providers)
    .values({
      name: 'Anthropic provider',
      baseUrl: 'https://example.test',
      apiKey: 'test-key',
      protocol: 'anthropic',
    })
    .returning()
  if (!user || !provider) throw new Error('Failed to create provider fixtures')

  const [model] = await dbClient.db
    .insert(schema.models)
    .values({
      modelId: 'claude-sonnet-5',
      displayName: 'Claude Sonnet 5',
      kind: 'anthropic',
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
      messages: [{ role: 'user', content: [{ type: 'text', text: 'search' }] }],
      max_tokens: 1024,
      thinking: { type: 'adaptive', display: 'summarized' },
      tools: [{ type: 'web_search_20260318', name: 'web_search' }],
      stream: true,
    },
    abortController: new AbortController(),
  }
}

describe('runAnthropicEngine', () => {
  it('代码执行的业务错误记在代码步骤上，不误记为搜索失败', async () => {
    const fixture = await createFixture()
    fixture.body.tools = [
      { type: 'web_search_20260318', name: 'web_search' },
      { type: 'code_execution_20260521', name: 'code_execution' },
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        sseResponse([
          { type: 'message_start', message: { id: 'msg_execution_error' } },
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'server_tool_use',
              id: 'srv_execution',
              name: 'code_execution',
              input: { code: 'filter-code' },
            },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'content_block_start',
            index: 1,
            content_block: {
              type: 'code_execution_tool_result',
              tool_use_id: 'srv_execution',
              content: {
                type: 'code_execution_tool_result_error',
                error_code: 'too_many_requests',
              },
            },
          },
          { type: 'content_block_stop', index: 1 },
          { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
          {
            type: 'content_block_delta',
            index: 2,
            delta: { type: 'text_delta', text: '工具暂时不可用' },
          },
          { type: 'content_block_stop', index: 2 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 10 },
          },
          { type: 'message_stop' },
        ]),
      ),
    )
    await runOnSingleRoute(dbClient.db, schema, anthropicEngine.runAnthropicEngine, fixture)
    const saved = dbClient.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, fixture.assistantMessage.id))
      .get()!
    expect(saved.status).toBe('complete')
    const execution = {
      language: 'python',
      code: 'filter-code',
      failed: true,
      error: 'too_many_requests',
    }
    expect(saved.processSteps).toEqual([{ kind: 'code', execution }])
    const events = dbClient.db
      .select()
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))
      .all()
    const doneEvents = events.filter((event) => event.type === 'response.output_item.done')
    expect(doneEvents.map((event) => event.data)).toEqual([
      {
        output_index: 0,
        item: { type: 'code_execution_call', id: 'srv_execution', status: 'completed', execution },
      },
    ])
  })

  it('动态搜索保留 caller/代码执行块，pause_turn 复用容器，浏览器收到代码、搜索与正文但不含密文', async () => {
    const fixture = await createFixture()
    const caller = { type: 'code_execution_20260120', tool_id: 'srv_code' }
    const initialBlocks = [
      {
        type: 'server_tool_use',
        id: 'srv_code',
        name: 'code_execution',
        input: { code: 'filter-code' },
      },
      {
        type: 'server_tool_use',
        id: 'srv_search',
        name: 'web_search',
        input: { query: 'synthetic query' },
        caller,
      },
      {
        type: 'web_search_tool_result',
        tool_use_id: 'srv_search',
        caller,
        content: [
          {
            type: 'web_search_result',
            url: 'https://example.com',
            title: 'Example',
            encrypted_content: 'opaque-dynamic-search',
          },
        ],
      },
    ]
    const resultBlock = {
      type: 'code_execution_tool_result',
      tool_use_id: 'srv_code',
      content: {
        type: 'code_execution_result',
        stdout: 'filter-output',
        stderr: '',
        return_code: 0,
        content: [],
      },
    }
    const blockEvents = (blocks: Record<string, unknown>[]) =>
      blocks.flatMap((block, index) => [
        { type: 'content_block_start', index, content_block: block },
        { type: 'content_block_stop', index },
      ])
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sseResponse([
          {
            type: 'message_start',
            message: { id: 'msg_dynamic_pause', usage: { input_tokens: 10 } },
          },
          ...blockEvents(initialBlocks),
          {
            type: 'message_delta',
            delta: { stop_reason: 'pause_turn', container: { id: 'container_dynamic' } },
            usage: { output_tokens: 20 },
          },
          { type: 'message_stop' },
        ]),
      )
      .mockResolvedValueOnce(
        sseResponse([
          {
            type: 'message_start',
            message: {
              id: 'msg_dynamic_final',
              container: { id: 'container_dynamic' },
              usage: { input_tokens: 30 },
            },
          },
          ...blockEvents([resultBlock]),
          { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
          {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'text_delta', text: '搜索完成' },
          },
          {
            type: 'content_block_delta',
            index: 1,
            delta: {
              type: 'citations_delta',
              citation: {
                type: 'web_search_result_location',
                url: 'https://example.com',
                title: 'Example',
                encrypted_index: 'opaque-dynamic-citation',
              },
            },
          },
          { type: 'content_block_stop', index: 1 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 4 },
          },
          { type: 'message_stop' },
        ]),
      )
    vi.stubGlobal('fetch', fetchMock)
    await runOnSingleRoute(dbClient.db, schema, anthropicEngine.runAnthropicEngine, fixture)
    const continuation = JSON.parse(String(fetchMock.mock.calls[1]![1]!.body))
    expect(continuation).toMatchObject({
      container: 'container_dynamic',
      tools: fixture.body.tools,
    })
    expect(continuation.messages.at(-1).content).toEqual(initialBlocks)
    const saved = dbClient.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, fixture.assistantMessage.id))
      .get()!
    expect(saved.status).toBe('complete')
    expect(saved.content).toEqual([{ type: 'output_text', text: '搜索完成' }])
    expect(saved.annotations).toHaveLength(1)
    expect(saved.providerReplayContext).toMatchObject({
      content: [...initialBlocks, resultBlock, expect.objectContaining({ type: 'text' })],
    })
    const events = dbClient.db
      .select()
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))
      .all()
    expect(
      events.filter((event) => event.type === 'response.web_search_call.completed'),
    ).toHaveLength(1)
    expect(saved.processSteps).toEqual([
      {
        kind: 'code',
        execution: { language: 'python', code: 'filter-code', output: 'filter-output' },
      },
      {
        kind: 'search',
        action: {
          type: 'search',
          queries: ['synthetic query'],
          sources: [{ url: 'https://example.com/', title: 'Example' }],
        },
      },
    ])
    const publicData = JSON.stringify(events)
    for (const privateValue of [
      'opaque-dynamic-search',
      'opaque-dynamic-citation',
      'container_dynamic',
    ]) {
      expect(publicData).not.toContain(privateValue)
    }
  })

  it('pause_turn 续跑跳过空文本，累计 usage，并在私有信封保留原始 blocks', async () => {
    const fixture = await createFixture()
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sseResponse([
          {
            type: 'message_start',
            message: {
              id: 'msg_pause',
              usage: { input_tokens: 10, cache_creation_input_tokens: 2, output_tokens: 1 },
            },
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'server_tool_use',
              id: 'srv_search',
              name: 'web_search',
              input: {},
            },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"query":"Claude 5"}' },
          },
          { type: 'content_block_stop', index: 0 },
          { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
          { type: 'content_block_stop', index: 1 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'pause_turn' },
            usage: { output_tokens: 5 },
          },
          { type: 'message_stop' },
        ]),
      )
      .mockResolvedValueOnce(
        sseResponse([
          {
            type: 'message_start',
            message: {
              id: 'msg_final',
              usage: { input_tokens: 12, cache_read_input_tokens: 3, output_tokens: 1 },
            },
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'web_search_tool_result',
              tool_use_id: 'srv_search',
              content: [
                {
                  type: 'web_search_result',
                  url: 'https://example.com/source',
                  title: 'Source',
                  encrypted_content: 'opaque-search-result',
                },
              ],
            },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'thinking', thinking: '', signature: '' },
          },
          {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'thinking_delta', thinking: '推理摘要' },
          },
          {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'signature_delta', signature: 'opaque-thinking-signature' },
          },
          { type: 'content_block_stop', index: 1 },
          {
            type: 'content_block_start',
            index: 2,
            content_block: { type: 'text', text: '' },
          },
          {
            type: 'content_block_delta',
            index: 2,
            delta: { type: 'text_delta', text: '答案' },
          },
          {
            type: 'content_block_delta',
            index: 2,
            delta: {
              type: 'citations_delta',
              citation: {
                type: 'web_search_result_location',
                url: 'https://example.com/source',
                title: 'Source',
                encrypted_index: 'opaque-citation-index',
              },
            },
          },
          { type: 'content_block_stop', index: 2 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 20, output_tokens_details: { thinking_tokens: 8 } },
          },
          { type: 'message_stop' },
        ]),
      )
    vi.stubGlobal('fetch', fetchMock)

    await runOnSingleRoute(dbClient.db, schema, anthropicEngine.runAnthropicEngine, fixture)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const secondRequest = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as {
      messages: unknown[]
    }
    expect(secondRequest.messages.at(-1)).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'server_tool_use',
          id: 'srv_search',
          name: 'web_search',
          input: { query: 'Claude 5' },
        },
      ],
    })

    const storedMessage = await dbClient.db.query.messages.findFirst({
      where: eq(schema.messages.id, fixture.assistantMessage.id),
    })
    expect(storedMessage).toMatchObject({
      status: 'complete',
      processSteps: [
        { kind: 'search', action: { type: 'search', queries: ['Claude 5'] } },
        { kind: 'reasoning', text: '推理摘要' },
      ],
      annotations: [
        {
          type: 'url_citation',
          url: 'https://example.com/source',
          title: 'Source',
          start_index: 0,
          end_index: 2,
        },
      ],
      inputTokens: 27,
      cacheWriteTokens: 2,
      cachedTokens: 3,
      outputTokens: 25,
      reasoningTokens: 8,
      totalTokens: 52,
    })
    expect(storedMessage?.content).toEqual([{ type: 'output_text', text: '答案' }])
    expect(storedMessage?.providerReplayContext).toMatchObject({
      protocol: 'anthropic_messages',
      content: [
        { type: 'server_tool_use', input: { query: 'Claude 5' } },
        { type: 'text', text: '' },
        {
          type: 'web_search_tool_result',
          content: [{ encrypted_content: 'opaque-search-result' }],
        },
        { type: 'thinking', signature: 'opaque-thinking-signature' },
        { type: 'text', citations: [{ encrypted_index: 'opaque-citation-index' }] },
      ],
    })

    const browserEvents = await dbClient.db
      .select({ type: schema.runEvents.type, data: schema.runEvents.data })
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))
    const serializedBrowserEvents = JSON.stringify(browserEvents)
    expect(browserEvents.filter((event) => event.type === 'response.created')).toHaveLength(1)
    expect(serializedBrowserEvents).not.toContain('opaque-search-result')
    expect(serializedBrowserEvents).not.toContain('opaque-thinking-signature')
    expect(serializedBrowserEvents).not.toContain('opaque-citation-index')
    expect(browserEvents.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        'response.web_search_call.searching',
        'response.web_search_call.completed',
        'response.reasoning_summary_text.delta',
        'response.output_text.annotation.added',
        'run.done',
      ]),
    )
  })

  it('工具调用前的正文跨 pause_turn 改归 commentary，终答引用按剩余正文定位', async () => {
    const fixture = await createFixture()
    const textBlockEvents = (index: number, text: string, citation?: Record<string, unknown>) => [
      { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
      ...(citation
        ? [{ type: 'content_block_delta', index, delta: { type: 'citations_delta', citation } }]
        : []),
      { type: 'content_block_stop', index },
    ]
    const searchBlockEvents = (index: number, id: string, query: string) => [
      {
        type: 'content_block_start',
        index,
        content_block: { type: 'server_tool_use', id, name: 'web_search', input: { query } },
      },
      { type: 'content_block_stop', index },
      {
        type: 'content_block_start',
        index: index + 1,
        content_block: { type: 'web_search_tool_result', tool_use_id: id, content: [] },
      },
      { type: 'content_block_stop', index: index + 1 },
    ]
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          sseResponse([
            { type: 'message_start', message: { id: 'msg_commentary_pause' } },
            {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'thinking', thinking: '', signature: '' },
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'thinking_delta', thinking: '规划' },
            },
            { type: 'content_block_stop', index: 0 },
            ...textBlockEvents(1, '我先查一下。'),
            ...searchBlockEvents(2, 'srv_1', 'q1'),
            ...textBlockEvents(4, '再核对一项。'),
            { type: 'message_delta', delta: { stop_reason: 'pause_turn' } },
            { type: 'message_stop' },
          ]),
        )
        .mockResolvedValueOnce(
          sseResponse([
            { type: 'message_start', message: { id: 'msg_commentary_final' } },
            ...searchBlockEvents(0, 'srv_2', 'q2'),
            ...textBlockEvents(2, '前言'),
            ...textBlockEvents(3, '答案', {
              type: 'web_search_result_location',
              url: 'https://example.com/source',
              title: 'Source',
              encrypted_index: 'opaque-citation-index',
            }),
            { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
            { type: 'message_stop' },
          ]),
        ),
    )

    await runOnSingleRoute(dbClient.db, schema, anthropicEngine.runAnthropicEngine, fixture)

    const storedMessage = await dbClient.db.query.messages.findFirst({
      where: eq(schema.messages.id, fixture.assistantMessage.id),
    })
    expect(storedMessage).toMatchObject({
      status: 'complete',
      content: [{ type: 'output_text', text: '前言答案' }],
      processSteps: [
        { kind: 'reasoning', text: '规划' },
        { kind: 'commentary', text: '我先查一下。' },
        { kind: 'search', action: { type: 'search', queries: ['q1'] } },
        { kind: 'commentary', text: '再核对一项。' },
        { kind: 'search', action: { type: 'search', queries: ['q2'] } },
      ],
      annotations: [
        {
          type: 'url_citation',
          url: 'https://example.com/source',
          title: 'Source',
          start_index: 2,
          end_index: 4,
        },
      ],
    })

    const events = dbClient.db
      .select({
        type: schema.runEvents.type,
        data: schema.runEvents.data,
        sequenceNumber: schema.runEvents.sequenceNumber,
      })
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))
      .all()
      .sort((left, right) => left.sequenceNumber - right.sequenceNumber)
    const dataOf = (type: string) =>
      events.filter((event) => event.type === type).map((event) => event.data)
    expect(dataOf('answer.started')).toEqual([
      { itemId: 'anthropic-text-0:1' },
      { itemId: 'anthropic-text-0:4' },
      { itemId: 'anthropic-text-1:2' },
    ])
    expect(dataOf('response.output_item.reclassified')).toEqual([
      {
        itemId: 'anthropic-text-0:1',
        phase: 'commentary',
        commentaryText: '我先查一下。',
        answerText: '',
        annotations: [],
      },
      {
        itemId: 'anthropic-text-0:4',
        phase: 'commentary',
        commentaryText: '再核对一项。',
        answerText: '',
        annotations: [],
      },
    ])
    // 进展说明先进入过程轨，随后的搜索步骤才建行，浏览器实时顺序与持久化一致。
    const eventTypes = events.map((event) => event.type)
    expect(eventTypes.indexOf('response.output_item.reclassified')).toBeLessThan(
      eventTypes.indexOf('response.web_search_call.in_progress'),
    )
    expect(dataOf('run.done')[0]).toMatchObject({ text: '前言答案' })
  })

  it('pause_turn 续跑把历史缓存断点后移到本轮提问', async () => {
    const fixture = await createFixture()
    const cacheControl = { type: 'ephemeral' }
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sseResponse([
          { type: 'message_start', message: { id: 'msg_pause', usage: { input_tokens: 10 } } },
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'pause_turn' },
            usage: { output_tokens: 1 },
          },
          { type: 'message_stop' },
        ]),
      )
      .mockResolvedValueOnce(
        sseResponse([
          { type: 'message_start', message: { id: 'msg_final', usage: { input_tokens: 10 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '答案' } },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 1 },
          },
          { type: 'message_stop' },
        ]),
      )
    vi.stubGlobal('fetch', fetchMock)

    await runOnSingleRoute(dbClient.db, schema, anthropicEngine.runAnthropicEngine, {
      ...fixture,
      body: {
        ...fixture.body,
        cache_control: cacheControl,
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: '上一问', cache_control: cacheControl }],
          },
          { role: 'assistant', content: [{ type: 'text', text: '上一答' }] },
          { role: 'user', content: [{ type: 'text', text: '本轮提问' }] },
        ],
      },
    })

    const secondRequest = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as {
      messages: Array<{ role: string; content: unknown[] }>
    }
    expect(secondRequest.messages[0]?.content).toEqual([{ type: 'text', text: '上一问' }])
    expect(secondRequest.messages[2]?.content).toEqual([
      { type: 'text', text: '本轮提问', cache_control: cacheControl },
    ])
    expect(secondRequest.messages[3]?.role).toBe('assistant')
  })

  it('refusal 保留正文、思考、搜索、引用和用量，不回放失败轮次的签名', async () => {
    const fixture = await createFixture()
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        sseResponse([
          {
            type: 'message_start',
            message: { id: 'msg_refusal', usage: { input_tokens: 7, output_tokens: 0 } },
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '', signature: '' },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: '部分思考' },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'signature_delta', signature: 'discarded-signature' },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'content_block_start',
            index: 1,
            content_block: {
              type: 'server_tool_use',
              id: 'srv_refusal',
              name: 'web_search',
              input: {},
            },
          },
          {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'input_json_delta', partial_json: '{"query":"example query"}' },
          },
          { type: 'content_block_stop', index: 1 },
          {
            type: 'content_block_start',
            index: 2,
            content_block: {
              type: 'web_search_tool_result',
              tool_use_id: 'srv_refusal',
              content: [],
            },
          },
          { type: 'content_block_stop', index: 2 },
          {
            type: 'content_block_start',
            index: 3,
            content_block: { type: 'text', text: '' },
          },
          {
            type: 'content_block_delta',
            index: 3,
            delta: { type: 'text_delta', text: '部分正文' },
          },
          {
            type: 'content_block_delta',
            index: 3,
            delta: {
              type: 'citations_delta',
              citation: {
                type: 'web_search_result_location',
                url: 'https://example.com/partial',
                title: 'Discarded',
              },
            },
          },
          { type: 'content_block_stop', index: 3 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'refusal' },
            usage: { output_tokens: 9, output_tokens_details: { thinking_tokens: 3 } },
          },
          { type: 'message_stop' },
        ]),
      ),
    )

    await runOnSingleRoute(dbClient.db, schema, anthropicEngine.runAnthropicEngine, fixture)

    const storedMessage = await dbClient.db.query.messages.findFirst({
      where: eq(schema.messages.id, fixture.assistantMessage.id),
    })
    const storedRun = await dbClient.db.query.runs.findFirst({
      where: eq(schema.runs.id, fixture.run.id),
    })
    const usageLog = await dbClient.db.query.usageLogs.findFirst({
      where: eq(schema.usageLogs.runId, fixture.run.id),
    })
    const errorLog = await dbClient.db.query.errorLogs.findFirst({
      where: eq(schema.errorLogs.runId, fixture.run.id),
    })
    const runError = await dbClient.db.query.runEvents.findFirst({
      where: eq(schema.runEvents.runId, fixture.run.id),
      orderBy: (events, { desc }) => [desc(events.sequenceNumber)],
    })

    expect(storedMessage).toMatchObject({
      status: 'error',
      content: [{ type: 'output_text', text: '部分正文' }],
      processSteps: [
        { kind: 'reasoning', text: '部分思考' },
        { kind: 'search', action: { queries: ['example query'] } },
      ],
      annotations: [{ url: 'https://example.com/partial' }],
      providerReplayContext: null,
      inputTokens: 7,
      outputTokens: 9,
      reasoningTokens: 3,
      totalTokens: 16,
      errorMessage: '模型拒绝了此请求，请调整内容后重试。',
    })
    expect(storedRun).toMatchObject({
      state: 'failed',
      incompleteReason: null,
      errorMessage: '模型拒绝了此请求，请调整内容后重试。',
    })
    expect(usageLog).toMatchObject({ success: false, errorType: 'refusal' })
    expect(errorLog).toMatchObject({ errorType: 'refusal', httpStatus: 200 })
    expect(runError).toMatchObject({
      type: 'run.error',
      data: {
        state: 'failed',
        message: '模型拒绝了此请求，请调整内容后重试。',
        code: 'refusal',
        text: '部分正文',
      },
    })
  })

  it('tool_use 在无客户端工具执行器时作为明确失败', async () => {
    const fixture = await createFixture()
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        sseResponse([
          {
            type: 'message_start',
            message: { id: 'msg_tool_use', usage: { input_tokens: 4, output_tokens: 0 } },
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'tool_1', name: 'get_weather', input: {} },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"city":"Shanghai"}' },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use' },
            usage: { output_tokens: 6 },
          },
          { type: 'message_stop' },
        ]),
      ),
    )

    await runOnSingleRoute(dbClient.db, schema, anthropicEngine.runAnthropicEngine, fixture)

    const storedMessage = await dbClient.db.query.messages.findFirst({
      where: eq(schema.messages.id, fixture.assistantMessage.id),
    })
    const storedRun = await dbClient.db.query.runs.findFirst({
      where: eq(schema.runs.id, fixture.run.id),
    })
    const usageLog = await dbClient.db.query.usageLogs.findFirst({
      where: eq(schema.usageLogs.runId, fixture.run.id),
    })
    const errorLog = await dbClient.db.query.errorLogs.findFirst({
      where: eq(schema.errorLogs.runId, fixture.run.id),
    })
    const eventTypes = await dbClient.db
      .select({ type: schema.runEvents.type, data: schema.runEvents.data })
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))

    expect(storedMessage).toMatchObject({
      status: 'error',
      providerReplayContext: null,
      inputTokens: 4,
      outputTokens: 6,
      totalTokens: 10,
      errorMessage: '模型请求了本站不支持的客户端工具，生成已停止。',
    })
    expect(storedRun).toMatchObject({
      state: 'failed',
      incompleteReason: null,
      errorMessage: '模型请求了本站不支持的客户端工具，生成已停止。',
    })
    expect(usageLog).toMatchObject({ success: false, errorType: 'tool_use' })
    expect(errorLog).toMatchObject({ errorType: 'tool_use' })
    expect(eventTypes.at(-1)).toMatchObject({
      type: 'run.error',
      data: {
        state: 'failed',
        message: '模型请求了本站不支持的客户端工具，生成已停止。',
      },
    })
  })

  it('仅对含未解决客户端或服务端工具调用的截断响应丢弃 replay', async () => {
    const resolvedFixture = await createFixture()
    const unresolvedServerFixture = await createFixture()
    const unresolvedClientFixture = await createFixture()
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sseResponse([
          {
            type: 'message_start',
            message: { id: 'msg_resolved_server_tool', usage: { input_tokens: 2 } },
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'server_tool_use',
              id: 'srv_resolved',
              name: 'web_search',
              input: { query: 'resolved' },
            },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'content_block_start',
            index: 1,
            content_block: {
              type: 'web_search_tool_result',
              tool_use_id: 'srv_resolved',
              content: [],
            },
          },
          { type: 'content_block_stop', index: 1 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'max_tokens' },
            usage: { output_tokens: 3 },
          },
          { type: 'message_stop' },
        ]),
      )
      .mockResolvedValueOnce(
        sseResponse([
          {
            type: 'message_start',
            message: { id: 'msg_unresolved_server_tool', usage: { input_tokens: 2 } },
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'server_tool_use',
              id: 'srv_unresolved',
              name: 'web_search',
              input: { query: 'unresolved' },
            },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'model_context_window_exceeded' },
            usage: { output_tokens: 3 },
          },
          { type: 'message_stop' },
        ]),
      )
      .mockResolvedValueOnce(
        sseResponse([
          {
            type: 'message_start',
            message: { id: 'msg_unresolved_client_tool', usage: { input_tokens: 2 } },
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'tool_unresolved',
              name: 'get_weather',
              input: { city: 'Shanghai' },
            },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'max_tokens' },
            usage: { output_tokens: 3 },
          },
          { type: 'message_stop' },
        ]),
      )
    vi.stubGlobal('fetch', fetchMock)

    await runOnSingleRoute(dbClient.db, schema, anthropicEngine.runAnthropicEngine, resolvedFixture)
    await runOnSingleRoute(
      dbClient.db,
      schema,
      anthropicEngine.runAnthropicEngine,
      unresolvedServerFixture,
    )
    await runOnSingleRoute(
      dbClient.db,
      schema,
      anthropicEngine.runAnthropicEngine,
      unresolvedClientFixture,
    )

    const [resolvedMessage, unresolvedServerMessage, unresolvedClientMessage] = await Promise.all([
      dbClient.db.query.messages.findFirst({
        where: eq(schema.messages.id, resolvedFixture.assistantMessage.id),
      }),
      dbClient.db.query.messages.findFirst({
        where: eq(schema.messages.id, unresolvedServerFixture.assistantMessage.id),
      }),
      dbClient.db.query.messages.findFirst({
        where: eq(schema.messages.id, unresolvedClientFixture.assistantMessage.id),
      }),
    ])

    expect(resolvedMessage).toMatchObject({
      status: 'interrupted',
      providerReplayContext: {
        protocol: 'anthropic_messages',
        content: [
          { type: 'server_tool_use', id: 'srv_resolved' },
          { type: 'web_search_tool_result', tool_use_id: 'srv_resolved' },
        ],
      },
    })
    expect(unresolvedServerMessage).toMatchObject({
      status: 'interrupted',
      providerReplayContext: null,
    })
    expect(unresolvedClientMessage).toMatchObject({
      status: 'interrupted',
      providerReplayContext: null,
    })
  })

  it('接受完整 message_delta 后直接 EOF 的 Anthropic 兼容网关', async () => {
    const fixture = await createFixture()
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      sseResponse([
        {
          type: 'message_start',
          message: { id: 'msg_without_stop', usage: { input_tokens: 4, output_tokens: 0 } },
        },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '完成' },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 1 },
        },
      ]),
    )
    vi.stubGlobal('fetch', fetchMock)

    await runOnSingleRoute(dbClient.db, schema, anthropicEngine.runAnthropicEngine, fixture)

    const storedMessage = await dbClient.db.query.messages.findFirst({
      where: eq(schema.messages.id, fixture.assistantMessage.id),
    })
    const storedRun = await dbClient.db.query.runs.findFirst({
      where: eq(schema.runs.id, fixture.run.id),
    })
    const eventTypes = await dbClient.db
      .select({ type: schema.runEvents.type })
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(storedMessage).toMatchObject({
      status: 'complete',
      content: [{ type: 'output_text', text: '完成' }],
      inputTokens: 4,
      outputTokens: 1,
      totalTokens: 5,
    })
    expect(storedRun?.state).toBe('completed')
    expect(eventTypes.map((event) => event.type)).toContain('run.done')
    expect(eventTypes.map((event) => event.type)).not.toContain('run.error')
  })

  it('上游错误回显不会泄漏 Anthropic opaque 内容', async () => {
    const fixture = await createFixture()
    const opaqueSignature = 'opaque-signature-in-error-' + 'x'.repeat(600)
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        sseResponse([
          {
            type: 'message_start',
            message: { id: 'msg_error', usage: { input_tokens: 1, output_tokens: 0 } },
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '', signature: opaqueSignature },
          },
          {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: `Invalid signature ${opaqueSignature}`,
            },
          },
        ]),
      ),
    )

    await runOnSingleRoute(dbClient.db, schema, anthropicEngine.runAnthropicEngine, fixture)

    const storedMessage = await dbClient.db.query.messages.findFirst({
      where: eq(schema.messages.id, fixture.assistantMessage.id),
    })
    const storedRun = await dbClient.db.query.runs.findFirst({
      where: eq(schema.runs.id, fixture.run.id),
    })
    const storedErrors = await dbClient.db
      .select()
      .from(schema.errorLogs)
      .where(eq(schema.errorLogs.runId, fixture.run.id))
    const browserEvents = await dbClient.db
      .select({ data: schema.runEvents.data })
      .from(schema.runEvents)
      .where(eq(schema.runEvents.runId, fixture.run.id))

    expect(JSON.stringify({ storedMessage, storedRun, storedErrors, browserEvents })).not.toContain(
      'opaque-signature-in-error-',
    )
    expect(storedMessage?.errorMessage).toContain('[provider opaque content omitted]')
    expect(storedErrors).toEqual([
      expect.objectContaining({
        errorType: 'invalid_request_error',
        httpStatus: 200,
      }),
    ])
  })
})
