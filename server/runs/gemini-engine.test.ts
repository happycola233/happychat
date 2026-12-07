import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { runOnSingleRoute } from '../testing/model-routes'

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

  it('安全策略拦截时丢弃已展示的部分输出且不重试', async () => {
    const fixture = await createFixture()
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        sseResponse([
          { event_type: 'interaction.created', interaction: { id: 'int_blocked' } },
          ...stepEvents(0, { type: 'model_output' }, { type: 'text', text: '部分' }),
          completed('failed', { errors: [{ code: 'safety', message: 'blocked' }] }),
        ]),
      )
    vi.stubGlobal('fetch', fetchMock)

    await runOnSingleRoute(dbClient.db, schema, geminiEngine.runGeminiEngine, fixture)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const saved = savedMessage(fixture.assistantMessage.id)
    expect(saved.status).toBe('error')
    expect(saved.content).toEqual([])
    expect(saved.processSteps).toEqual([])
    expect(saved.providerReplayContext).toBeNull()
  })
})
