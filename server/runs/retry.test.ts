import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest'
import { insertModelRoute, runOnSingleRoute, runRouteOf } from '../testing/model-routes'
import type { RunRoute } from './types'
import { DEFAULT_RETRY_POLICY, type RetryPolicy } from '@shared/schemas/retry'
import type { ModelKind, ModelPricing } from '@shared/types/domain'
import { providerProtocolOfModelKind } from '@shared/util/providerProtocol'
import { initialLive, reduceEvent, reduceEvents } from '../../web/src/sse/eventReducer'

let directory: string
let client: typeof import('../db/client')
let schema: typeof import('../db/schema')
let engines: Record<ModelKind, (ctx: Parameters<typeof runOnSingleRoute>[3]) => Promise<void>>
let config: typeof import('../services/appConfig')
let stats: typeof import('../services/stats')
let activeRequests: typeof import('../services/active-requests')
let monitor: typeof import('../services/request-monitor-events')
let counter = 0

beforeAll(async () => {
  mkdirSync('.tmp', { recursive: true })
  directory = mkdtempSync(join(process.cwd(), '.tmp', 'run-retry-'))
  process.env.NODE_ENV = 'test'
  process.env.DATA_DIR = directory
  process.env.DATABASE_URL = join(directory, 'test.db')
  process.env.SESSION_SECRET = 'test-session-secret-run-retry'
  vi.resetModules()
  client = await import('../db/client')
  schema = await import('../db/schema')
  const migration = await import('../db/migrate')
  migration.runMigrations()
  config = await import('../services/appConfig')
  stats = await import('../services/stats')
  activeRequests = await import('../services/active-requests')
  monitor = await import('../services/request-monitor-events')
  const onSingleRoute =
    (engine: Parameters<typeof runOnSingleRoute>[2]) =>
    (ctx: Parameters<typeof runOnSingleRoute>[3]) =>
      runOnSingleRoute(client.db, schema, engine, ctx)
  engines = {
    responses: onSingleRoute((await import('./engine')).runEngine),
    chat: onSingleRoute((await import('./chat-engine')).runChatEngine),
    anthropic: onSingleRoute((await import('./anthropic-engine')).runAnthropicEngine),
    gemini: onSingleRoute((await import('./gemini-engine')).runGeminiEngine),
    gemini_generate_content: onSingleRoute((await import('./gemini-engine')).runGeminiEngine),
    image: onSingleRoute((await import('./image-run')).runImageEngine),
  }
})
beforeEach(async () => {
  await setPolicy()
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
afterAll(() => {
  client?.sqlite.close()
  if (directory) rmSync(directory, { recursive: true, force: true })
})

async function setPolicy(patch: Partial<RetryPolicy> = {}) {
  await config.updateAppConfig({
    upstreamRetry: {
      ...DEFAULT_RETRY_POLICY,
      enabled: true,
      initialDelaySeconds: 1,
      jitterPercent: 0,
      maxRetries: 2,
      attemptTimeoutSeconds: 5,
      maxElapsedSeconds: 60,
      streamIdleTimeoutSeconds: 5,
      ...patch,
    },
  })
}
function fixture(kind: ModelKind = 'responses', reasoning = false) {
  const user = client.db
    .insert(schema.users)
    .values({ username: `retry-user-${counter++}`, passwordHash: 'hash' })
    .returning()
    .get()
  const provider = client.db
    .insert(schema.providers)
    .values({
      name: 'Retry provider',
      baseUrl: 'https://example.test/v1',
      apiKey: 'test-key',
      protocol: providerProtocolOfModelKind(kind),
    })
    .returning()
    .get()
  const model = client.db
    .insert(schema.models)
    .values({
      modelId: 'test-model',
      displayName: 'Retry model',
      kind,
      allowedEfforts: reasoning ? ['high'] : [],
      defaultEffort: reasoning ? 'high' : null,
      capabilities: {
        vision: false,
        file_input: false,
        web_search: false,
        x_search: false,
        code_execution: false,
        reasoning,
        image_generation: kind === 'image',
        artifacts: false,
      },
    })
    .returning()
    .get()
  insertModelRoute(client.db, schema, model.id, provider.id)
  const conversation = client.db
    .insert(schema.conversations)
    .values({ userId: user.id, title: 'Retry test', modelId: model.id })
    .returning()
    .get()
  const assistantMessage = client.db
    .insert(schema.messages)
    .values({
      conversationId: conversation.id,
      role: 'assistant',
      status: 'streaming',
      content: [],
    })
    .returning()
    .get()
  const run = client.db
    .insert(schema.runs)
    .values({
      conversationId: conversation.id,
      userId: user.id,
      assistantMessageId: assistantMessage.id,
      modelId: model.id,
      state: 'queued',
    })
    .returning()
    .get()
  return {
    run,
    provider,
    model,
    conversation,
    assistantMessage,
    body: { model: model.modelId, input: [], messages: [] },
    abortController: new AbortController(),
  }
}
function snapshot(ctx: ReturnType<typeof fixture>) {
  const events = client.db
    .select()
    .from(schema.runEvents)
    .where(eq(schema.runEvents.runId, ctx.run.id))
    .orderBy(schema.runEvents.sequenceNumber)
    .all()
  return {
    run: client.db.select().from(schema.runs).where(eq(schema.runs.id, ctx.run.id)).get()!,
    message: client.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, ctx.assistantMessage.id))
      .get()!,
    logs: client.db
      .select()
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.runId, ctx.run.id))
      .all(),
    errors: client.db
      .select()
      .from(schema.errorLogs)
      .where(eq(schema.errorLogs.runId, ctx.run.id))
      .all(),
    events,
    live: reduceEvents(
      initialLive(),
      events.map((event) => ({
        type: event.type,
        seq: event.sequenceNumber,
        data: event.data,
        createdAt: event.createdAt.getTime(),
      })),
    ),
  }
}
const sseText = (events: unknown[]) =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
const sse = (...events: unknown[]) =>
  new Response(sseText(events), { headers: { 'Content-Type': 'text/event-stream' } })
const delta = (text: string) => ({
  type: 'response.output_text.delta',
  item_id: 'answer',
  delta: text,
})
const overloaded = { type: 'error', code: 'server_is_overloaded', message: 'Temporary overload' }
const http2StreamError = {
  type: 'error',
  code: 'upstream_http2_stream_error',
  message: 'Upstream HTTP/2 stream failed',
}
const done = {
  type: 'response.completed',
  response: {
    status: 'completed',
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
  },
}
const success = () => sse(delta('新回答'), done)

function controlledSse(...initialEvents: unknown[]) {
  let controller: ReadableStreamDefaultController<Uint8Array>
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(value) {
        controller = value
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  )
  const push = (...events: unknown[]) =>
    controller.enqueue(new TextEncoder().encode(sseText(events)))
  push(...initialEvents)
  return { response, push, close: () => controller.close() }
}

function reasoningProtocol(kind: 'responses' | 'chat' | 'anthropic') {
  if (kind === 'chat')
    return {
      opening: [{ choices: [{ delta: { role: 'assistant', content: '' } }] }],
      reasoning: (text: string) => ({ choices: [{ delta: { reasoning_content: text } }] }),
      answer: (text: string) => [{ choices: [{ delta: { content: text } }] }],
      failure: { error: { type: 'server_error', message: 'Temporary failure' } },
      completion: [{ choices: [{ delta: {}, finish_reason: 'stop' }] }],
    }
  if (kind === 'anthropic')
    return {
      opening: [
        {
          type: 'message_start',
          message: { id: 'thinking-test', usage: { input_tokens: 3, output_tokens: 0 } },
        },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '' },
        },
      ],
      reasoning: (text: string) => ({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: text },
      }),
      answer: (text: string) => [
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } },
      ],
      failure: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
      completion: [
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ],
    }
  return {
    opening: [{ type: 'response.created' }],
    reasoning: (text: string) => ({ type: 'response.reasoning_summary_text.delta', delta: text }),
    answer: (text: string) => [delta(text)],
    failure: overloaded,
    completion: [done],
  }
}

async function drain(run: Promise<void>, ms = 3000) {
  await vi.advanceTimersByTimeAsync(ms)
  await run
}

describe('整次生成自动重试与审计', () => {
  it.each([
    ['responses', 'max_output_tokens'],
    ['chat', 'max_output_tokens'],
    ['anthropic', 'max_tokens'],
    ['anthropic', 'model_context_window_exceeded'],
  ] as const)('%s 的 %s 在实时终态、回放与历史消息中保留同一原因', async (kind, reason) => {
    const ctx = fixture(kind, true)
    const protocol = reasoningProtocol(kind)
    const ending =
      kind === 'responses'
        ? [
            {
              type: 'response.incomplete',
              response: {
                status: 'incomplete',
                incomplete_details: { reason },
                output: [
                  { type: 'reasoning', summary: [{ type: 'summary_text', text: '已有思考' }] },
                ],
                usage: {
                  input_tokens: 3,
                  output_tokens: 4,
                  output_tokens_details: { reasoning_tokens: 4 },
                  total_tokens: 7,
                },
              },
            },
          ]
        : kind === 'chat'
          ? [
              {
                choices: [{ delta: {}, finish_reason: 'length' }],
                usage: {
                  prompt_tokens: 3,
                  completion_tokens: 4,
                  completion_tokens_details: { reasoning_tokens: 4 },
                  total_tokens: 7,
                },
              },
            ]
          : [
              { type: 'content_block_stop', index: 0 },
              {
                type: 'message_delta',
                delta: { stop_reason: reason },
                usage: { output_tokens: 4 },
              },
              { type: 'message_stop' },
            ]
    const fetch = vi
      .fn()
      .mockResolvedValue(sse(...protocol.opening, protocol.reasoning('已有思考'), ...ending))
    vi.stubGlobal('fetch', fetch)
    await drain(engines[kind](ctx))
    const saved = snapshot(ctx)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(saved.run).toMatchObject({ state: 'incomplete', incompleteReason: reason })
    expect(saved.message).toMatchObject({
      status: 'interrupted',
      processSteps: [{ kind: 'reasoning', text: '已有思考' }],
      errorMessage:
        reason === 'model_context_window_exceeded'
          ? '已达到模型的上下文长度上限，回复未完成。'
          : '已达到输出长度上限，回复未完成。',
    })
    expect(saved.live).toMatchObject({ status: 'incomplete', incompleteReason: reason, text: '' })
    expect(saved.message.content.every((part) => part.type === 'output_text' && !part.text)).toBe(
      true,
    )
    expect(saved.events.at(-1)).toMatchObject({
      type: 'run.done',
      data: { incompleteReason: reason, text: '' },
    })
    expect(saved.logs[0]).toMatchObject({ outcome: 'incomplete', terminalReason: reason })
    expect(saved.errors).toHaveLength(0)
  })

  it.each(['responses', 'chat', 'anthropic', 'image'] as const)(
    '%s 的 max_tokens 参数错误仍进入错误提示，不与正常截断混淆',
    async (kind) => {
      const ctx = fixture(kind)
      const fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              type: 'invalid_request_error',
              code: 'invalid_max_tokens',
              message: 'max_tokens exceeds the model output limit',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      vi.stubGlobal('fetch', fetch)
      await drain(engines[kind](ctx))
      const saved = snapshot(ctx)
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(saved.run.state).toBe('failed')
      expect(saved.message).toMatchObject({
        status: 'error',
        errorMessage: expect.stringContaining('max_tokens'),
      })
      expect(saved.live).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('max_tokens'),
      })
      expect(saved.events.at(-1)).toMatchObject({
        type: 'run.error',
        data: { code: 'invalid_max_tokens' },
      })
    },
  )

  it('每次失败保存独立的上游请求起点与实际重试时刻，耗时不包含此前请求或退避', async () => {
    await setPolicy({
      initialDelaySeconds: 5,
      maxDelaySeconds: 5,
      attemptTimeoutSeconds: 60,
      streamIdleTimeoutSeconds: 60,
    })
    const ctx = fixture()
    const first = controlledSse({ type: 'response.created' })
    let rejectSecond!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(first.response)
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              rejectSecond = resolve
            }),
        )
        .mockResolvedValueOnce(success()),
    )
    const startedAt = Date.now()
    const task = engines.responses(ctx)
    await vi.advanceTimersByTimeAsync(12000)
    first.push(overloaded)
    await vi.advanceTimersByTimeAsync(0)
    expect(
      (await stats.listErrorEvents({ userId: ctx.run.userId })).items[0]?.retrySummary?.failures[0],
    ).toMatchObject({
      requestStartedAt: startedAt,
      failedAt: startedAt + 12000,
      nextRetryAt: startedAt + 17000,
    })
    await vi.advanceTimersByTimeAsync(5000)
    expect(
      activeRequests.listActiveRequests({ userId: ctx.run.userId }).items[0]?.progress,
    ).toMatchObject({ requestStartedAt: startedAt + 17000, attempt: 2 })
    await vi.advanceTimersByTimeAsync(7000)
    rejectSecond(new Response('{}', { status: 503 }))
    await vi.advanceTimersByTimeAsync(0)
    const pending = (await stats.listErrorEvents({ userId: ctx.run.userId })).items[0]!
      .retrySummary!
    expect(pending.failures).toMatchObject([
      { requestStartedAt: startedAt, failedAt: startedAt + 12000, retriedAt: startedAt + 17000 },
      {
        requestStartedAt: startedAt + 17000,
        failedAt: startedAt + 24000,
        nextRetryAt: startedAt + 29000,
      },
    ])
    expect(pending.failures[1]?.retriedAt).toBeUndefined()
    await drain(task, 5000)
    const saved = snapshot(ctx)
    expect(saved.logs[0]?.retrySummary).toMatchObject({
      outcome: 'completed',
      attempts: 3,
      failures: [
        { requestStartedAt: startedAt, failedAt: startedAt + 12000, retriedAt: startedAt + 17000 },
        {
          requestStartedAt: startedAt + 17000,
          failedAt: startedAt + 24000,
          retriedAt: startedAt + 29000,
        },
      ],
    })
    expect(saved.errors[0]?.detail?.retry).toEqual(saved.logs[0]?.retrySummary)
  })

  it('请求结束前可查询连接、输出与失败，重试恢复后原位更新错误并只结算一次', async () => {
    const ctx = fixture()
    const first = controlledSse({ type: 'response.created' })
    const second = controlledSse({ type: 'response.created' })
    let connect!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              connect = resolve
            }),
        )
        .mockResolvedValueOnce(second.response),
    )
    const filter = { userId: ctx.run.userId, providerId: ctx.provider.id, modelId: ctx.model.id }
    const notifiedSnapshot = vi.fn(() => ({
      active: activeRequests.listActiveRequests(filter).items[0],
      saved: snapshot(ctx),
    }))
    onTestFinished(monitor.requestMonitorEvents.subscribe(notifiedSnapshot))
    expect(activeRequests.listActiveRequests(filter).items[0]?.progress).toBeNull()
    const task = engines.responses(ctx)
    await vi.advanceTimersByTimeAsync(100)
    expect(activeRequests.listActiveRequests(filter).items[0]?.progress).toMatchObject({
      phase: 'connecting',
      attempt: 1,
      maxAttempts: 3,
    })
    expect(snapshot(ctx).logs).toHaveLength(0)
    expect(notifiedSnapshot.mock.results.at(-1)?.value.active?.progress?.phase).toBe('connecting')
    connect(first.response)
    await vi.advanceTimersByTimeAsync(100)
    expect(activeRequests.listActiveRequests(filter).items[0]?.progress?.phase).toBe(
      'waiting_output',
    )
    first.push(delta('测试输出'))
    await vi.advanceTimersByTimeAsync(100)
    expect(activeRequests.listActiveRequests(filter).items[0]?.progress?.phase).toBe('streaming')
    first.push(overloaded)
    await vi.advanceTimersByTimeAsync(0)
    const waiting = activeRequests.listActiveRequests(filter).items[0]!
    expect(waiting.progress).toMatchObject({
      phase: 'retry_wait',
      attempt: 1,
      nextRetryAt: Date.now() + 1000,
    })
    expect(waiting.retrySummary).toMatchObject({
      outcome: 'running',
      attempts: 1,
      failures: [{ httpStatus: 200, stage: 'after_output' }],
    })
    expect(notifiedSnapshot.mock.results.at(-1)?.value.active).toMatchObject({
      progress: { phase: 'retry_wait' },
      retrySummary: { failures: [{ httpStatus: 200, stage: 'after_output' }] },
    })
    const error = (await stats.listErrorEvents({ userId: ctx.run.userId })).items[0]!
    expect(error.retrySummary?.outcome).toBe('running')
    expect(snapshot(ctx).logs).toHaveLength(0)

    // 运行中改名不改变这次请求的身份快照；诊断原文和正文不进入监控列表。
    client.db
      .update(schema.models)
      .set({ displayName: '新名称' })
      .where(eq(schema.models.id, ctx.model.id))
      .run()
    expect(activeRequests.listActiveRequests(filter).items[0]?.modelDisplayName).toBe('Retry model')
    expect(JSON.stringify(waiting)).not.toContain('测试输出')
    expect(JSON.stringify(waiting)).not.toContain('test-key')
    expect(waiting.retrySummary?.failures[0]?.rawMessage).toBeUndefined()
    for (const mismatch of [
      { providerId: 'other' },
      { modelId: 'other' },
      { userId: 'other' },
      { kind: 'title' as const },
      { result: 'completed' as const },
      { from: Date.now() + 1 },
    ])
      expect(activeRequests.listActiveRequests({ ...filter, ...mismatch }).total).toBe(0)

    await vi.advanceTimersByTimeAsync(1000)
    expect(activeRequests.listActiveRequests(filter).items[0]?.progress).toMatchObject({
      phase: 'waiting_output',
      attempt: 2,
      nextRetryAt: null,
    })
    expect(
      (await stats.listErrorEvents({ userId: ctx.run.userId })).items[0]?.retrySummary?.attempts,
    ).toBe(2)
    second.push(delta('恢复输出'))
    await vi.advanceTimersByTimeAsync(100)
    expect(activeRequests.listActiveRequests(filter).items[0]?.progress?.phase).toBe('streaming')
    second.push(done)
    await vi.advanceTimersByTimeAsync(0)
    await task
    expect(activeRequests.listActiveRequests(filter).total).toBe(0)
    const saved = snapshot(ctx)
    expect(saved.run.progress).toBeNull()
    expect(saved.logs).toHaveLength(1)
    expect(saved.errors).toHaveLength(1)
    expect(saved.errors[0]?.id).toBe(error.id)
    expect(saved.errors[0]?.detail?.retry).toMatchObject({ outcome: 'completed', attempts: 2 })
    const finalNotification = notifiedSnapshot.mock.results.at(-1)?.value
    expect(finalNotification?.active).toBeUndefined()
    expect(finalNotification?.saved.logs).toHaveLength(1)
    expect(finalNotification?.saved.errors[0]?.detail?.retry).toMatchObject({
      outcome: 'completed',
    })

    client.db
      .delete(schema.conversations)
      .where(eq(schema.conversations.id, ctx.conversation.id))
      .run()
    const retained = (await stats.listErrorEvents({ userId: ctx.run.userId })).items[0]!
    expect(retained.id).toBe(error.id)
    expect(retained.runId).toBeNull()
    expect(retained.retrySummary?.outcome).toBe('completed')
    expect((await stats.listUsageEvents({ userId: ctx.run.userId })).total).toBe(1)
  })

  it('活跃请求按开始时间分页，完成后页码收缩且不会遗漏排队请求', () => {
    const first = fixture()
    const later = client.db
      .insert(schema.runs)
      .values({
        conversationId: first.conversation.id,
        userId: first.run.userId,
        modelId: first.model.id,
        createdAt: new Date(Date.now() + 1000),
      })
      .returning()
      .get()
    const filter = { userId: first.run.userId, pageSize: 1 }
    expect(activeRequests.listActiveRequests(filter)).toMatchObject({
      total: 2,
      page: 1,
      items: [{ runId: later.id }],
    })
    expect(activeRequests.listActiveRequests({ ...filter, page: 2 }).items[0]?.runId).toBe(
      first.run.id,
    )
    client.db
      .update(schema.runs)
      .set({ state: 'completed' })
      .where(eq(schema.runs.id, later.id))
      .run()
    expect(activeRequests.listActiveRequests({ ...filter, page: 2 })).toMatchObject({
      page: 1,
      total: 1,
      items: [{ runId: first.run.id }],
    })
  })

  it('生成期间删除会话后，保留的错误不再显示为处理中', async () => {
    const ctx = fixture()
    const { saveRunErrorAudit } = await import('./error-audit')
    saveRunErrorAudit(client.db, ctx.run.id, ctx.run.userId, {
      attempts: 1,
      outcome: 'running',
      failures: [
        {
          attempt: 1,
          stage: 'connecting',
          requestStartedAt: Date.now() - 5000,
          failedAt: Date.now(),
          errorType: 'server_error',
          errorCode: null,
          httpStatus: 503,
          message: '测试错误',
          nextRetryAt: Date.now() + 1000,
          stopReason: null,
        },
      ],
    })
    client.db
      .delete(schema.conversations)
      .where(eq(schema.conversations.id, ctx.conversation.id))
      .run()
    const retained = (await stats.listErrorEvents({ userId: ctx.run.userId })).items[0]!
    expect(retained.runId).toBeNull()
    expect(retained.retrySummary?.outcome).toBe('interrupted')
    expect(retained.detail?.retry).toEqual(retained.retrySummary)
  })

  it.each(['chat', 'anthropic'] as const)(
    '%s 等待上游消息开始前保持等待状态，思考耗时不包含连接与心跳等待',
    async (kind) => {
      await setPolicy({ enabled: false })
      const ctx = fixture(kind, true)
      const protocol = reasoningProtocol(kind)
      const upstream = controlledSse()
      let resolveResponse!: (response: Response) => void
      const fetch = vi.fn().mockReturnValue(
        new Promise<Response>((resolve) => {
          resolveResponse = resolve
        }),
      )
      vi.stubGlobal('fetch', fetch)
      const task = engines[kind](ctx)
      await vi.advanceTimersByTimeAsync(1000)
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(snapshot(ctx).live.upstreamStartedAt).toBeNull()
      expect(snapshot(ctx).events.map((event) => event.type)).toEqual(['run.created'])

      resolveResponse(upstream.response)
      if (kind === 'anthropic') upstream.push({ type: 'ping' })
      await vi.advanceTimersByTimeAsync(1000)
      expect(snapshot(ctx).live.upstreamStartedAt).toBeNull()

      const messageStartedAt = Date.now()
      upstream.push(...protocol.opening)
      await vi.advanceTimersByTimeAsync(2000)
      expect(snapshot(ctx).live.upstreamStartedAt).toBe(messageStartedAt)
      upstream.push(protocol.reasoning('测试思考'))
      await vi.advanceTimersByTimeAsync(1000)
      upstream.push(...protocol.answer('测试回答'), ...protocol.completion)
      upstream.close()
      await vi.advanceTimersByTimeAsync(0)
      await task

      const saved = snapshot(ctx)
      expect(saved.run.state).toBe('completed')
      expect(saved.events.filter((event) => event.type === 'response.created')).toHaveLength(1)
      expect(saved.live.reasoningDurationMs).toBe(3000)
      expect(saved.message.reasoningDurationMs).toBe(3000)
      expect(saved.message.generationDurationMs).toBe(5000)
      expect(saved.logs[0]?.upstreamResponseLatencyMs).toBe(1000)
      expect(saved.logs[0]?.firstTokenLatencyMs).toBe(5000)
    },
  )

  it.each([
    { kind: 'chat', failure: 'http' },
    { kind: 'chat', failure: 'stream' },
    { kind: 'anthropic', failure: 'http' },
    { kind: 'anthropic', failure: 'stream' },
  ] as const)('$kind 在消息开始前 $failure 失败时不伪造思考', async ({ kind, failure }) => {
    await setPolicy({ enabled: false })
    const ctx = fixture(kind, true)
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          failure === 'http'
            ? new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), { status: 401 })
            : sse(reasoningProtocol(kind).failure),
        ),
    )
    await engines[kind](ctx)
    const saved = snapshot(ctx)
    expect(saved.run.state).toBe('failed')
    expect(saved.live.upstreamStartedAt).toBeNull()
    expect(saved.message.reasoningDurationMs).toBeNull()
    expect(saved.events.some((event) => event.type === 'response.created')).toBe(false)
  })

  it.each(['responses', 'chat', 'anthropic'] as const)(
    '%s 重试期间实时展示思考，实时、回放、消息读取只计当前尝试',
    async (kind) => {
      const ctx = fixture(kind, true)
      let live = initialLive()
      const { runEmitter } = await import('./emitter')
      onTestFinished(
        runEmitter.subscribe(ctx.run.id, (event) => {
          live = reduceEvent(live, {
            type: event.type,
            seq: event.sequenceNumber,
            data: event.data,
            createdAt: event.createdAt.getTime(),
          })
        }),
      )
      const protocol = reasoningProtocol(kind)
      const first = controlledSse(...protocol.opening, protocol.reasoning('旧思考'))
      const second = controlledSse(...protocol.opening)
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response),
      )
      const task = engines[kind](ctx)
      await vi.advanceTimersByTimeAsync(2000)
      first.push(protocol.failure)
      await vi.advanceTimersByTimeAsync(0)
      expect(snapshot(ctx).live).toMatchObject({
        reasoningDurationMs: 2000,
        retry: { phase: 'waiting' },
      })

      await vi.advanceTimersByTimeAsync(3000)
      expect(snapshot(ctx).live.processSteps).toContainEqual(
        expect.objectContaining({ text: '旧思考' }),
      )
      expect(snapshot(ctx).live.reasoningDurationMs).toBe(2000)
      second.push(protocol.reasoning('新思考'))
      await vi.advanceTimersByTimeAsync(0)
      const streaming = snapshot(ctx)
      expect(streaming.run.state).toBe('running')
      expect(streaming.live).toMatchObject({
        text: '',
        reasoningDurationMs: null,
        answerStarted: false,
      })
      expect(streaming.live.retry).toBeUndefined()
      expect(streaming.live.processSteps).toContainEqual(
        expect.objectContaining({ text: '新思考' }),
      )
      expect(streaming.live.upstreamStartedAt).toBe(Date.now() - 2000)
      expect(live).toEqual(streaming.live)

      await vi.advanceTimersByTimeAsync(1000)
      second.push(protocol.reasoning('继续'))
      await vi.advanceTimersByTimeAsync(0)
      expect(snapshot(ctx).live.processSteps).toContainEqual(
        expect.objectContaining({ text: '新思考继续' }),
      )
      await vi.advanceTimersByTimeAsync(500)
      second.push(...protocol.answer('新回答'))
      await vi.advanceTimersByTimeAsync(0)
      expect(snapshot(ctx).live.reasoningDurationMs).toBe(3500)
      await vi.advanceTimersByTimeAsync(1000)
      second.push(...protocol.completion)
      second.close()
      await vi.advanceTimersByTimeAsync(0)
      await task

      const saved = snapshot(ctx)
      expect(saved.message.reasoningDurationMs).toBe(3500)
      expect(live.reasoningDurationMs).toBe(3500)
      expect(saved.message.generationDurationMs).toBe(7500)
      vi.setSystemTime(Date.now() + 60_000)
      expect(snapshot(ctx).live.reasoningDurationMs).toBe(3500)
      const { getMessageTimingByMessageId } = await import('../services/conversations')
      expect(
        (await getMessageTimingByMessageId([saved.message])).get(saved.message.id)
          ?.reasoningDurationMs,
      ).toBe(3500)
    },
  )

  it('新尝试始终无输出而取消时，保留的思考耗时不包含重试等待', async () => {
    const ctx = fixture('responses', true)
    const first = controlledSse(
      { type: 'response.created' },
      { type: 'response.reasoning_summary_text.delta', delta: '保留的思考' },
    )
    const fetch = vi.fn().mockResolvedValueOnce(first.response).mockResolvedValue(sse(overloaded))
    vi.stubGlobal('fetch', fetch)
    const task = engines.responses(ctx)
    await vi.advanceTimersByTimeAsync(2000)
    first.push(overloaded)
    await vi.advanceTimersByTimeAsync(2500)
    ctx.abortController.abort()
    await vi.advanceTimersByTimeAsync(0)
    await task
    const saved = snapshot(ctx)
    expect(saved.run.state).toBe('canceled')
    expect(saved.message.reasoningDurationMs).toBe(2000)
    expect(saved.live.reasoningDurationMs).toBe(2000)
    expect(saved.message.generationDurationMs).toBe(4500)
    expect(saved.message.processSteps).toEqual([{ kind: 'reasoning', text: '保留的思考' }])
  })

  it('空正文 delta 不结束思考，只有真实终答才开始折叠', async () => {
    const ctx = fixture('responses', true)
    const upstream = controlledSse({ type: 'response.created' }, delta(''))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream.response))
    const task = engines.responses(ctx)
    await vi.advanceTimersByTimeAsync(1000)
    expect(snapshot(ctx).live.answerStarted).toBe(false)
    upstream.push({ type: 'response.reasoning_summary_text.delta', delta: '思考中' })
    await vi.advanceTimersByTimeAsync(2000)
    upstream.push(delta('回答'), done)
    await vi.advanceTimersByTimeAsync(0)
    await task
    expect(snapshot(ctx).message.reasoningDurationMs).toBe(3000)
  })

  it('始终没有正文时，空 delta 不把整次思考耗时截为零', async () => {
    const ctx = fixture('responses', true)
    const upstream = controlledSse({ type: 'response.created' }, delta(''))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream.response))
    const task = engines.responses(ctx)
    await vi.advanceTimersByTimeAsync(1000)
    upstream.push({ type: 'response.reasoning_summary_text.delta', delta: '思考中' })
    await vi.advanceTimersByTimeAsync(2000)
    upstream.push(done)
    await vi.advanceTimersByTimeAsync(0)
    await task
    expect(snapshot(ctx).message.reasoningDurationMs).toBe(3000)
    expect(snapshot(ctx).logs[0]?.firstTokenLatencyMs).toBeNull()
  })

  it('成批交付的响应在实时终态、快照与历史读取中都保留未知思考时长', async () => {
    await setPolicy({ enabled: false })
    const ctx = fixture('responses', true)
    const upstream = controlledSse()
    const requestStartedAt = Date.now()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream.response))
    const task = engines.responses(ctx)
    await vi.advanceTimersByTimeAsync(60000)
    upstream.push(
      { type: 'response.created' },
      { type: 'response.reasoning_summary_text.delta', delta: '测试思考摘要' },
    )
    await vi.advanceTimersByTimeAsync(417)
    upstream.push(delta('测试回答'), {
      ...done,
      response: {
        ...done.response,
        created_at: Math.floor(requestStartedAt / 1000) + 10,
        completed_at: Math.floor(requestStartedAt / 1000) + 59,
      },
    })
    await vi.advanceTimersByTimeAsync(0)
    await task

    const saved = snapshot(ctx)
    expect(saved.run.state).toBe('completed')
    expect(saved.events.find((event) => event.type === 'answer.started')?.data).toMatchObject({
      reasoningDurationMs: 417,
    })
    expect(saved.live.reasoningDurationMs).toBeNull()
    expect(saved.message.reasoningDurationMs).toBeNull()
    expect(saved.message.generationDurationMs).toBe(60417)
    const { getReasoningTimingSnapshot } = await import('../services/run-timing-snapshot')
    expect(
      (await getReasoningTimingSnapshot(ctx.run.id, saved.run.finishedAt)).reasoningDurationMs,
    ).toBeNull()

    // 旧消息曾固化错误秒数；现算的未知值必须覆盖它，不能被 ?? 回退重新引入。
    const legacyMessage = { ...saved.message, reasoningDurationMs: 417 }
    const { getMessageTimingByMessageId, toMessageDTO } = await import('../services/conversations')
    const timings = await getMessageTimingByMessageId([legacyMessage])
    // 未知时长仍要让界面显示「已思考若干秒」，不能与未思考混为一谈。
    expect(toMessageDTO(legacyMessage, timings.get(legacyMessage.id))).toMatchObject({
      reasoningDurationMs: null,
      reasoningStarted: true,
    })
  })

  it('只有 commentary 与生成图时，恢复、结算和历史都计时到回复结束', async () => {
    await setPolicy({ enabled: false })
    const ctx = fixture('responses', true)
    const upstream = controlledSse({ type: 'response.created' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream.response))
    const task = engines.responses(ctx)
    await vi.advanceTimersByTimeAsync(45)
    upstream.push(
      {
        type: 'response.output_item.added',
        item: { id: 'progress', type: 'message', phase: 'commentary' },
      },
      { ...delta('正在处理图片'), item_id: 'progress' },
    )
    await vi.advanceTimersByTimeAsync(2955)
    const { getReasoningTimingSnapshot } = await import('../services/run-timing-snapshot')
    expect((await getReasoningTimingSnapshot(ctx.run.id)).reasoningDurationMs).toBeNull()
    expect(snapshot(ctx).live.answerStarted).toBe(false)
    upstream.push({
      type: 'response.output_item.added',
      item: { id: 'image', type: 'image_generation_call' },
    })
    await vi.advanceTimersByTimeAsync(1000)
    upstream.push(
      {
        type: 'response.output_item.done',
        item: { id: 'image', type: 'image_generation_call', result: 'aW1hZ2U=' },
      },
      done,
    )
    await vi.advanceTimersByTimeAsync(0)
    await task

    const saved = snapshot(ctx)
    expect(saved.run.state).toBe('completed')
    expect(saved.message.content.some((part) => part.type === 'image_result')).toBe(true)
    expect(saved.events.some((event) => event.type === 'answer.started')).toBe(false)
    expect(saved.message.reasoningDurationMs).toBe(4000)
    expect(saved.live.reasoningDurationMs).toBe(4000)
    const { getMessageTimingByMessageId } = await import('../services/conversations')
    expect(
      (await getMessageTimingByMessageId([saved.message])).get(saved.message.id),
    ).toMatchObject({ reasoningDurationMs: 4000 })
  })

  it.each([
    { status: 520, format: 'html', message: '上游服务暂时不可用（HTTP 520）。' },
    { status: 520, format: 'json', message: '上游服务暂时不可用（HTTP 520）。' },
    { status: 524, format: 'html', message: '上游服务响应超时（HTTP 524）。' },
    { status: 524, format: 'json', message: '上游服务响应超时（HTTP 524）。' },
  ])(
    '$status 的 $format 错误页重试后恢复，原文仅进入脱敏诊断',
    async ({ status, format, message }) => {
      const ctx = fixture()
      const rawHtml =
        `<!DOCTYPE html><html><title>${status}: Upstream error</title>` +
        '<body>"signature":"test-private-signature"' +
        'x'.repeat(9000) +
        '</body></html>'
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            format === 'html'
              ? rawHtml
              : JSON.stringify({
                  error: { type: 'server_error', code: 'internal_server_error', message: rawHtml },
                }),
            { status, headers: { 'Retry-After': '2' } },
          ),
        )
        .mockImplementation(success)
      vi.stubGlobal('fetch', fetch)
      const task = engines.responses(ctx)
      await vi.advanceTimersByTimeAsync(1999)
      expect(fetch).toHaveBeenCalledTimes(1)
      await drain(task, 1)

      const saved = snapshot(ctx)
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(saved.run.state).toBe('completed')
      expect(saved.live.text).toBe('新回答')
      expect(saved.logs).toHaveLength(1)
      expect(saved.logs[0]?.retrySummary).toMatchObject({ attempts: 2, outcome: 'completed' })
      const failure = saved.logs[0]?.retrySummary?.failures[0]
      expect(failure).toMatchObject({
        attempt: 1,
        stage: 'connecting',
        httpStatus: status,
        message,
        stopReason: null,
      })
      expect(failure?.rawMessage).toHaveLength(8192)
      expect(failure?.rawMessage).toContain('"signature":null')
      expect(failure?.rawMessage).not.toContain('test-private-signature')
      expect(saved.errors).toHaveLength(1)
      expect(saved.errors[0]?.message).toBe(failure?.message)
      expect(saved.errors[0]?.detail).toMatchObject({
        retry: { failures: [{ rawMessage: failure?.rawMessage }] },
      })
      expect(JSON.stringify(saved.events)).not.toContain('<!DOCTYPE html>')
    },
  )

  it.each([
    ['responses', 'eof'],
    ['responses', 'timeout'],
    ['chat', 'eof'],
    ['chat', 'timeout'],
    ['anthropic', 'eof'],
    ['anthropic', 'timeout'],
  ] as const)('%s 拒绝标记之后断流或超时不进入自动重试：%s', async (kind, ending) => {
    const ctx = fixture(kind)
    const events =
      kind === 'responses'
        ? [delta('部分内容'), { type: 'response.refusal.delta', delta: 'Refused' }]
        : kind === 'chat'
          ? [{ choices: [{ delta: { content: '部分内容', refusal: 'Refused' } }] }]
          : [
              {
                type: 'message_start',
                message: {
                  id: 'refused',
                  content: [],
                  usage: { input_tokens: 1, output_tokens: 0 },
                },
              },
              { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
              {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: '部分内容' },
              },
              { type: 'content_block_stop', index: 0 },
              {
                type: 'message_delta',
                delta: { stop_reason: 'refusal' },
                usage: { output_tokens: 1 },
              },
            ]
    const fetch = vi.fn().mockImplementation(
      (_url, init: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sseText(events)))
              if (ending === 'eof') controller.close()
              else
                init.signal?.addEventListener(
                  'abort',
                  () => controller.error(init.signal?.reason),
                  { once: true },
                )
            },
          }),
        ),
    )
    vi.stubGlobal('fetch', fetch)
    await drain(engines[kind](ctx), 6000)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(snapshot(ctx).live.text).toBe('部分内容')
    expect(snapshot(ctx).message.content).toMatchObject([{ type: 'output_text', text: '部分内容' }])
    expect(snapshot(ctx).logs[0]?.terminalReason).toBe('refusal')
  })
  it('已收到 HTTP 错误前没有连接成功，网络失败不伪造 HTTP 状态', async () => {
    const ctx = fixture()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')).mockImplementation(success),
    )
    await drain(engines.responses(ctx))
    expect(snapshot(ctx).logs[0]?.retrySummary?.failures[0]).toMatchObject({
      stage: 'connecting',
      httpStatus: null,
    })
  })

  it('关闭自动重试仍完整记录首次失败，不设置超时或发起额外请求', async () => {
    await setPolicy({ enabled: false })
    const ctx = fixture()
    const fetch = vi.fn().mockResolvedValue(sse(overloaded))
    vi.stubGlobal('fetch', fetch)
    await engines.responses(ctx)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(snapshot(ctx).logs[0]?.retrySummary?.failures[0]?.stopReason).toBe('disabled')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('新尝试开始后停止，不清空上一次内容，也不继续重试', async () => {
    const ctx = fixture()
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(sse(delta('保留部分'), overloaded))
      .mockImplementation(
        (_url, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            })
          }),
      )
    vi.stubGlobal('fetch', fetch)
    const task = engines.responses(ctx)
    await vi.advanceTimersByTimeAsync(1000)
    ctx.abortController.abort()
    await task
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(snapshot(ctx).live.text).toBe('保留部分')
    expect(snapshot(ctx).live.status).toBe('canceled')
    expect(snapshot(ctx).logs).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('正常输出可以超过重试总时间，关闭停滞超时后仍可等待完成', async () => {
    await setPolicy({ attemptTimeoutSeconds: 1, maxElapsedSeconds: 2, streamIdleTimeoutSeconds: 0 })
    const ctx = fixture()
    const fetch = vi.fn().mockImplementation(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sseText([delta('正常输出')])))
              setTimeout(() => {
                controller.enqueue(new TextEncoder().encode(sseText([done])))
                controller.close()
              }, 10000)
            },
          }),
        ),
    )
    vi.stubGlobal('fetch', fetch)
    await drain(engines.responses(ctx), 10000)
    expect(snapshot(ctx).run.state).toBe('completed')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('重试替换已生成图片后仍保留其独立费用，不按可见图片数重算', async () => {
    const ctx = fixture()
    ctx.model.pricing = { imageGeneration: { mode: 'per_image', price: 0.05 } }
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          sse(
            {
              type: 'response.output_item.done',
              output_index: 0,
              item: {
                id: 'billed-image',
                type: 'image_generation_call',
                result: 'aW1hZ2U=',
              },
            },
            overloaded,
          ),
        )
        .mockImplementation(success),
    )
    await drain(engines.responses(ctx))
    const saved = snapshot(ctx)
    expect(saved.message.content.some((part) => part.type === 'image_result')).toBe(false)
    expect(saved.logs[0]).toMatchObject({
      generatedImageCount: 0,
      costUsd: 0.05,
      costBreakdown: { imageCount: 1, imageUsd: 0.05, imageStatus: 'complete' },
    })
  })

  it.each([undefined, 'USD'] as const)(
    '按次生图跨自动重试只收取一次费用（%s）',
    async (currency) => {
      const ctx = fixture()
      ctx.model.pricing = { currency, imageGeneration: { mode: 'per_request', price: 0.05 } }
      const imageDone = (id: string) => ({
        type: 'response.output_item.done',
        output_index: 0,
        item: { id, type: 'image_generation_call', result: 'aW1hZ2U=' },
      })
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(sse(imageDone('first-image'), overloaded))
          .mockResolvedValueOnce(sse(imageDone('retry-image'), done)),
      )
      await drain(engines.responses(ctx))
      const saved = snapshot(ctx)
      expect(saved.run.state).toBe('completed')
      expect(saved.logs[0]).toMatchObject({
        generatedImageCount: 1,
        costUsd: 0.05,
        costBreakdown: { imageCount: 2, imageUsd: 0.05, imageStatus: 'complete' },
      })
      expect(saved.logs[0]?.imageUsage).toHaveLength(2)
    },
  )

  it('重试取代图片预览后清理旧附件，刷新回放不恢复已删除图片', async () => {
    const ctx = fixture()
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          sse(
            {
              type: 'response.image_generation_call.partial_image',
              item_id: 'image-1',
              partial_image_b64: 'aW1hZ2U=',
              partial_image_index: 0,
            },
            overloaded,
          ),
        )
        .mockImplementation(success),
    )
    const task = engines.responses(ctx)
    await vi.advanceTimersByTimeAsync(0)
    const before = snapshot(ctx)
    expect(before.live.imageGenerations).toHaveLength(1)
    expect(
      client.db
        .select()
        .from(schema.attachments)
        .where(eq(schema.attachments.messageId, ctx.assistantMessage.id))
        .all(),
    ).toHaveLength(1)
    await drain(task)
    expect(snapshot(ctx).live.imageGenerations).toEqual([])
    expect(
      client.db
        .select()
        .from(schema.attachments)
        .where(eq(schema.attachments.messageId, ctx.assistantMessage.id))
        .all(),
    ).toEqual([])
    expect(
      snapshot(ctx).events.find((event) => event.type === 'image.generation.partial')?.data,
    ).toMatchObject({ attachmentId: null, attachmentDeleted: true })
  })
  it.each([
    overloaded,
    http2StreamError,
    {
      type: 'error',
      error: { type: 'server_error', code: 'server_is_overloaded', message: 'Temporary overload' },
    },
    {
      type: 'response.failed',
      response: { status: 'failed', error: { code: 'server_error', message: 'Temporary failure' } },
    },
  ])('HTTP 200 后尚未输出的流内错误可恢复：%j', async (error) => {
    const ctx = fixture()
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(sse({ type: 'response.created' }, error))
      .mockImplementation(success)
    vi.stubGlobal('fetch', fetch)
    await drain(engines.responses(ctx))
    const saved = snapshot(ctx)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(saved.run.state).toBe('completed')
    expect(saved.logs).toHaveLength(1)
    expect(saved.logs[0]?.retrySummary).toMatchObject({
      attempts: 2,
      outcome: 'completed',
      failures: [{ stage: 'before_output', httpStatus: 200 }],
    })
    expect(saved.errors).toHaveLength(1)
    expect(saved.errors[0]?.detail?.retry).toMatchObject({ outcome: 'completed' })
    expect(saved.live.text).toBe('新回答')
    expect(saved.live.retry).toBeUndefined()
    expect(fetch.mock.calls[0]?.[1].body).toBe(fetch.mock.calls[1]?.[1].body)
  })

  it.each([
    http2StreamError,
    {
      type: 'response.failed',
      response: {
        status: 'failed',
        error: { code: http2StreamError.code, message: http2StreamError.message },
      },
    },
  ])('服务错误重试后遇到 HTTP/2 断流仍可继续重试并保留真实审计：%j', async (error) => {
    const ctx = fixture()
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        sse(delta('首次部分回答'), {
          type: 'response.failed',
          response: {
            status: 'failed',
            error: { code: 'server_error', message: 'Temporary failure' },
          },
        }),
      )
      .mockResolvedValueOnce(sse(delta('第二次部分回答'), error))
      .mockImplementation(success)
    vi.stubGlobal('fetch', fetch)
    await drain(engines.responses(ctx))
    const saved = snapshot(ctx)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(saved.run.state).toBe('completed')
    expect(saved.logs).toHaveLength(1)
    expect(saved.logs[0]?.retrySummary).toMatchObject({
      attempts: 3,
      outcome: 'completed',
      failures: [
        { errorCode: 'server_error', stage: 'after_output', httpStatus: 200, stopReason: null },
        {
          errorCode: http2StreamError.code,
          stage: 'after_output',
          httpStatus: 200,
          stopReason: null,
        },
      ],
    })
    expect(saved.errors).toHaveLength(1)
    expect(saved.errors[0]?.detail?.retry).toMatchObject({ attempts: 3, outcome: 'completed' })
    expect(saved.live.text).toBe('新回答')
    expect(saved.message.content).toEqual([{ type: 'output_text', text: '新回答' }])
    expect(saved.events.filter((event) => event.type === 'run.output_reset')).toHaveLength(2)
    expect(saved.events.filter((event) => event.type === 'run.done')).toHaveLength(1)
    expect(saved.live.retry).toBeUndefined()
  })

  it('尚未输出就 EOF 也能重试；元数据、空 delta 不算首次输出', async () => {
    const ctx = fixture()
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sse({ type: 'response.created' }, delta('')))
        .mockImplementation(success),
    )
    await drain(engines.responses(ctx))
    expect(snapshot(ctx).logs[0]?.retrySummary?.failures[0]).toMatchObject({
      stage: 'before_output',
      errorType: 'incomplete_stream',
    })
  })

  it.each([delta('旧回答'), { type: 'response.reasoning_summary_text.delta', delta: '旧思考' }])(
    '输出后重试原子替换正文和思考，并累加已知用量',
    async (output) => {
      const ctx = fixture()
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(
            sse(output, {
              type: 'response.failed',
              response: {
                status: 'failed',
                error: { code: 'server_error', message: 'Temporary failure' },
                usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
              },
            }),
          )
          .mockImplementation(success),
      )
      const task = engines.responses(ctx)
      await vi.advanceTimersByTimeAsync(0)
      expect(snapshot(ctx).live.retry?.stage).toBe('after_output')
      expect(snapshot(ctx).live.text || snapshot(ctx).live.processSteps.length).toBeTruthy()
      await drain(task)
      const saved = snapshot(ctx)
      expect(saved.live.text).toBe('新回答')
      expect(saved.live.processSteps).toEqual([])
      expect(saved.message.content).toEqual([{ type: 'output_text', text: '新回答' }])
      expect(saved.logs[0]?.totalTokens).toBe(16)
      expect(saved.events.filter((event) => event.type === 'run.output_reset')).toHaveLength(1)
      expect(saved.events.filter((event) => event.type === 'run.done')).toHaveLength(1)
    },
  )

  it('关闭输出后重试时保留已有回答', async () => {
    await setPolicy({ retryAfterOutput: false })
    const ctx = fixture()
    const fetch = vi.fn().mockResolvedValue(sse(delta('保留部分'), overloaded))
    vi.stubGlobal('fetch', fetch)
    await engines.responses(ctx)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(snapshot(ctx).live.text).toBe('保留部分')
    expect(snapshot(ctx).logs[0]?.retrySummary?.failures[0]?.stopReason).toBe(
      'output_retry_disabled',
    )
  })

  it('下一次尝试一直没有输出，失败时仍保留原有内容与唯一结算', async () => {
    const ctx = fixture()
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(sse(delta('保留部分'), overloaded))
      .mockImplementation(() => sse(overloaded))
    vi.stubGlobal('fetch', fetch)
    await drain(engines.responses(ctx))
    const saved = snapshot(ctx)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(saved.live.text).toBe('保留部分')
    expect(saved.message.content).toEqual([{ type: 'output_text', text: '保留部分' }])
    expect(saved.logs).toHaveLength(1)
    expect(saved.logs[0]?.retrySummary?.failures.at(-1)?.stopReason).toBe('attempts_exhausted')
    expect(saved.events.some((event) => event.type === 'run.output_reset')).toBe(false)
  })

  it('等待时停止立即结束，不再发请求，保留原回答和取消审计', async () => {
    const ctx = fixture()
    const fetch = vi.fn().mockResolvedValue(sse(delta('保留部分'), overloaded))
    vi.stubGlobal('fetch', fetch)
    const task = engines.responses(ctx)
    await vi.advanceTimersByTimeAsync(0)
    const pendingErrorId = snapshot(ctx).errors[0]?.id
    expect(pendingErrorId).toBeTruthy()
    ctx.abortController.abort()
    await task
    await vi.advanceTimersByTimeAsync(60000)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(snapshot(ctx).run.state).toBe('canceled')
    expect(snapshot(ctx).live.text).toBe('保留部分')
    expect(snapshot(ctx).logs[0]?.retrySummary?.failures[0]?.stopReason).toBe('canceled')
    expect(snapshot(ctx).errors).toHaveLength(1)
    expect(snapshot(ctx).errors[0]).toMatchObject({
      id: pendingErrorId,
      detail: { retry: { outcome: 'canceled' } },
    })
    expect(activeRequests.listActiveRequests({ userId: ctx.run.userId }).total).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('HTTP 错误和流内错误共用次数预算，遵守 Retry-After', async () => {
    const ctx = fixture()
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 503, headers: { 'Retry-After': '4' } }))
      .mockImplementation(() => sse(overloaded))
    vi.stubGlobal('fetch', fetch)
    const task = engines.responses(ctx)
    await vi.advanceTimersByTimeAsync(3999)
    expect(fetch).toHaveBeenCalledTimes(1)
    await drain(task, 2001)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(snapshot(ctx).logs[0]?.retrySummary?.failures.map((failure) => failure.stage)).toEqual([
      'connecting',
      'before_output',
      'before_output',
    ])
  })

  it('重试事件向用户说明上一次失败原因，失败消息记录重试次数且不含诊断原文', async () => {
    await setPolicy({ maxRetries: 1 })
    const ctx = fixture()
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { type: 'overloaded_error', message: 'node-7 overloaded' } }),
          { status: 529 },
        ),
      )
      .mockImplementation(() => sse(overloaded))
    vi.stubGlobal('fetch', fetch)
    await drain(engines.responses(ctx), 2000)

    const saved = snapshot(ctx)
    const retryEvents = saved.events
      .filter((event) => event.type === 'run.retry')
      .map((event) => event.data)
    expect(retryEvents).toEqual([
      expect.objectContaining({
        phase: 'waiting',
        attempt: 2,
        stage: 'connecting',
        lastFailure: {
          message: '上游服务当前负载过高。',
          errorType: 'overloaded_error',
          errorCode: null,
          httpStatus: 529,
          failedAt: expect.any(Number),
        },
      }),
      expect.objectContaining({
        phase: 'attempting',
        attempt: 2,
        lastFailure: expect.objectContaining({ httpStatus: 529 }),
      }),
    ])
    expect(JSON.stringify(retryEvents)).not.toContain('node-7')
    expect(saved.message).toMatchObject({
      status: 'error',
      errorMessage: '上游服务当前负载过高。',
      errorDetail: {
        errorType: 'response_error',
        errorCode: 'server_is_overloaded',
        // 第二次失败发生在 HTTP 200 的流内，审计不伪造 HTTP 状态。
        httpStatus: 200,
        retryCount: 1,
      },
    })
    expect(saved.live).toMatchObject({
      status: 'failed',
      errorDetail: expect.objectContaining({ retryCount: 1 }),
    })
  })

  it.each([
    'insufficient_quota',
    'invalid_api_key',
    'invalid_request_error',
    'content_filter',
    'unknown_error',
  ])('不重试永久或未知错误：%s', async (code) => {
    const ctx = fixture()
    const fetch = vi.fn().mockResolvedValue(sse({ type: 'error', code, message: 'Stopped' }))
    vi.stubGlobal('fetch', fetch)
    await engines.responses(ctx)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(snapshot(ctx).logs[0]?.retrySummary?.failures[0]?.stopReason).toBe('not_retryable')
  })

  it('禁用的错误类别不会被 SSE code 绕过', async () => {
    await setPolicy({ retryStatusCodes: [429] })
    const ctx = fixture()
    const fetch = vi.fn().mockResolvedValue(sse(overloaded))
    vi.stubGlobal('fetch', fetch)
    await engines.responses(ctx)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])(
    '已连通但挂起会按首次输出或停滞超时重试：已有输出=%s',
    async (withOutput) => {
      const ctx = fixture()
      const fetch = vi
        .fn()
        .mockImplementationOnce(
          (_url, init: RequestInit) =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(
                      sseText([
                        { type: 'response.created' },
                        ...(withOutput ? [delta('旧回答')] : []),
                      ]),
                    ),
                  )
                  init.signal?.addEventListener(
                    'abort',
                    () => controller.error(init.signal?.reason),
                    { once: true },
                  )
                },
              }),
            ),
        )
        .mockImplementation(success)
      vi.stubGlobal('fetch', fetch)
      await drain(engines.responses(ctx), 6000)
      expect(fetch).toHaveBeenCalledTimes(2)
      const failure = snapshot(ctx).logs[0]?.retrySummary?.failures[0]
      expect(failure?.stage).toBe(withOutput ? 'after_output' : 'before_output')
      expect(failure?.errorType).toBe(withOutput ? 'stream_idle_timeout' : 'first_output_timeout')
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('重试总时间耗尽后不再发下一次请求', async () => {
    await setPolicy({ attemptTimeoutSeconds: 1, maxElapsedSeconds: 2 })
    const ctx = fixture()
    const fetch = vi.fn().mockImplementation(() => sse(overloaded))
    vi.stubGlobal('fetch', fetch)
    await drain(engines.responses(ctx))
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(snapshot(ctx).logs[0]?.retrySummary?.failures.at(-1)?.stopReason).toBe(
      'budget_exhausted',
    )
  })

  it('请求与错误审计在删除聊天后保留重试经过', async () => {
    const ctx = fixture()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(sse(overloaded)).mockImplementation(success),
    )
    await drain(engines.responses(ctx))
    client.db
      .delete(schema.conversations)
      .where(eq(schema.conversations.id, ctx.conversation.id))
      .run()
    const usage = await stats.listUsageEvents({ userId: ctx.run.userId })
    const errors = await stats.listErrorEvents({ userId: ctx.run.userId })
    expect(usage.items[0]).toMatchObject({
      runId: null,
      retrySummary: { attempts: 2, outcome: 'completed' },
    })
    expect(errors.items[0]).toMatchObject({
      runId: null,
      retrySummary: { attempts: 2, outcome: 'completed' },
    })
  })

  it('Chat Completions 首字后的断流重试不会拼接两次回答', async () => {
    const ctx = fixture('chat')
    const chunk = (text: string, finish: string | null = null) => ({
      choices: [{ delta: { content: text }, finish_reason: finish }],
    })
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(sse(chunk('旧回答')))
      .mockResolvedValue(sse(chunk('新回答', 'stop')))
    vi.stubGlobal('fetch', fetch)
    await drain(engines.chat(ctx))
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(snapshot(ctx).live.text).toBe('新回答')
  })

  it('Anthropic 流内过载重试保留失败用量，使用新的 block 累积器', async () => {
    const ctx = fixture('anthropic')
    const start = {
      type: 'message_start',
      message: { id: 'msg-test', usage: { input_tokens: 3, output_tokens: 0 } },
    }
    const block = {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    }
    const text = (value: string) => ({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: value },
    })
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          sse(start, block, text('旧回答'), {
            type: 'error',
            error: { type: 'overloaded_error', message: 'Overloaded' },
          }),
        )
        .mockResolvedValue(
          sse(
            start,
            block,
            text('新回答'),
            { type: 'content_block_stop', index: 0 },
            {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 2 },
            },
            { type: 'message_stop' },
          ),
        ),
    )
    await drain(engines.anthropic(ctx))
    expect(snapshot(ctx).live.text).toBe('新回答')
    expect(snapshot(ctx).logs[0]?.inputTokens).toBe(6)
    expect(snapshot(ctx).logs[0]?.retrySummary?.attempts).toBe(2)
  })

  it('Images API 的 HTTP 200 错误同样进入重试和审计', async () => {
    const ctx = fixture('image')
    const fetch = vi
      .fn()
      .mockImplementation(
        () =>
          new Response(
            JSON.stringify({ error: { code: 'server_is_overloaded', message: 'Overloaded' } }),
          ),
      )
    vi.stubGlobal('fetch', fetch)
    await drain(engines.image(ctx))
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(snapshot(ctx).logs[0]?.retrySummary?.failures[0]?.stage).toBe('before_output')
  })
})

describe('多线路故障转移', () => {
  async function routedFixture(options: { backupCostPricing?: ModelPricing | null } = {}) {
    const ctx = fixture()
    client.db
      .update(schema.models)
      .set({ pricing: { input: 1_000_000, output: 1_000_000 } })
      .where(eq(schema.models.id, ctx.model.id))
      .run()
    const model = { ...ctx.model, pricing: { input: 1_000_000, output: 1_000_000 } }
    const backupProvider = client.db
      .insert(schema.providers)
      .values({ name: 'Backup provider', baseUrl: 'https://backup.test/v1', apiKey: 'backup-key' })
      .returning()
      .get()
    const primaryRoute = client.db
      .update(schema.modelRoutes)
      .set({ upstreamModelId: 'vendor/test-model', priority: 10 })
      .where(eq(schema.modelRoutes.modelId, model.id))
      .returning()
      .get()!
    const backupRoute = insertModelRoute(client.db, schema, model.id, backupProvider.id, {
      costPricing: options.backupCostPricing ?? null,
    })
    const { provider: _provider, body: _body, ...base } = ctx
    const execution = {
      ...base,
      model,
      routing: {
        candidates: [
          runRouteOf(primaryRoute, ctx.provider, model),
          runRouteOf(backupRoute, backupProvider, model),
        ],
        bodyFor: (route: RunRoute) => ({ model: route.upstreamModelId, input: [], stream: true }),
      },
    }
    return { ctx, execution, primaryRoute, backupRoute, backupProvider }
  }
  const unavailable = () =>
    new Response(JSON.stringify({ error: { type: 'server_error', message: 'down' } }), {
      status: 503,
    })

  it('线路级故障立即切到下一条线路，即使未开启自动重试', async () => {
    await setPolicy({ enabled: false })
    const { ctx, execution, primaryRoute, backupRoute, backupProvider } = await routedFixture({
      backupCostPricing: { input: 500_000, output: 500_000 },
    })
    const fetch = vi.fn().mockResolvedValueOnce(unavailable()).mockResolvedValueOnce(success())
    vi.stubGlobal('fetch', fetch)
    const { runEngine } = await import('./engine')
    const { routeHealth } = await import('../services/model-routes')
    await drain(runEngine(execution))

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(String(fetch.mock.calls[0]![0])).toContain('example.test')
    expect(JSON.parse(fetch.mock.calls[0]![1].body).model).toBe('vendor/test-model')
    expect(String(fetch.mock.calls[1]![0])).toContain('backup.test')
    expect(JSON.parse(fetch.mock.calls[1]![1].body).model).toBe('test-model')
    const { logs, live } = snapshot(ctx)
    expect(live.text).toBe('新回答')
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({
      outcome: 'completed',
      routeId: backupRoute.id,
      providerId: backupProvider.id,
      providerLabel: 'Backup provider',
      modelLabel: 'test-model',
      // 计费按模型用户价：10 输入 + 2 输出 Token，每百万 1,000,000。
      costUsd: 12,
      // 成本按实际线路成本价：备用线路每百万 500,000。
      upstreamCostUsd: 6,
    })
    expect(logs[0]?.retrySummary?.failures[0]).toMatchObject({
      routeId: primaryRoute.id,
      providerLabel: 'Retry provider',
      upstreamModelId: 'vendor/test-model',
      httpStatus: 503,
      nextAction: 'failover',
      stopReason: null,
    })
    expect(routeHealth.snapshot(primaryRoute.id).consecutiveFailures).toBe(1)
    expect(routeHealth.snapshot(backupRoute.id).lastSuccessAt).not.toBeNull()
  })

  it('请求本身的错误不切换线路', async () => {
    await setPolicy({ enabled: false })
    const { ctx, execution, primaryRoute } = await routedFixture()
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ error: { type: 'invalid_request_error', message: 'bad parameter' } }),
          { status: 400 },
        ),
      )
    vi.stubGlobal('fetch', fetch)
    const { runEngine } = await import('./engine')
    const { routeHealth } = await import('../services/model-routes')
    await drain(runEngine(execution))

    expect(fetch).toHaveBeenCalledTimes(1)
    expect(snapshot(ctx).logs[0]).toMatchObject({ outcome: 'failed', routeId: primaryRoute.id })
    expect(routeHealth.snapshot(primaryRoute.id).consecutiveFailures).toBe(0)
  })

  it('一轮线路都失败后按重试策略退避，再从首选线路开始新一轮', async () => {
    await setPolicy({ enabled: true, maxRetries: 1 })
    const { ctx, execution, primaryRoute, backupRoute } = await routedFixture()
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(unavailable())
      .mockResolvedValueOnce(unavailable())
      .mockResolvedValueOnce(success())
    vi.stubGlobal('fetch', fetch)
    const { runEngine } = await import('./engine')
    await drain(runEngine(execution), 6000)

    expect(fetch).toHaveBeenCalledTimes(3)
    const summary = snapshot(ctx).logs[0]?.retrySummary
    expect(summary?.attempts).toBe(3)
    expect(summary?.failures.map((failure) => [failure.routeId, failure.nextAction])).toEqual([
      [primaryRoute.id, 'failover'],
      [backupRoute.id, 'retry'],
    ])
    expect(snapshot(ctx).logs[0]?.routeId).toBe(primaryRoute.id)
  })
})
