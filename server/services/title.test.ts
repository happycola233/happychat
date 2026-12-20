import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ModelPricing, QuotaRule } from '@shared/types/domain'
import { costUsd } from '@shared/util/cost'
import { providerProtocolOfModelKind } from '@shared/util/providerProtocol'

let tmpDir: string
let dbClient: typeof import('../db/client')
let schema: typeof import('../db/schema')
let title: typeof import('./title')
let appConfig: typeof import('./appConfig')
let UpstreamError: typeof import('../provider/errors').UpstreamError
let fixtureSeq = 0

const providerMocks = vi.hoisted(() => ({
  generateContent: vi.fn(),
  createGeminiInteraction: vi.fn(),
  createAnthropicMessage: vi.fn(),
  createChat: vi.fn(),
  createResponse: vi.fn(),
}))

/** 标题调用只需要一个会返回文本与用量的假上游；其余协议共用同一批映射函数。 */
vi.mock('../provider/client', () => ({
  providerClientFromRow: () => ({
    generateContent: providerMocks.generateContent,
    createGeminiInteraction: providerMocks.createGeminiInteraction,
    createAnthropicMessage: providerMocks.createAnthropicMessage,
    createChat: providerMocks.createChat,
    createResponse: providerMocks.createResponse,
  }),
}))

beforeEach(async () => {
  providerMocks.generateContent.mockReset()
  providerMocks.createGeminiInteraction.mockReset()
  providerMocks.createAnthropicMessage.mockReset()
  providerMocks.createChat.mockReset()
  providerMocks.createResponse.mockReset()
  providerMocks.createAnthropicMessage.mockResolvedValue({
    content: [{ type: 'text', text: '关于限额的讨论' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 120, output_tokens: 8 },
  })
  providerMocks.createChat.mockResolvedValue({
    choices: [{ message: { content: '关于限额的讨论' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 },
  })
  providerMocks.createResponse.mockResolvedValue({
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: '关于限额的讨论' }] }],
    usage: { input_tokens: 120, output_tokens: 8, total_tokens: 128 },
  })
  await appConfig.updateAppConfig({ titleModelId: null })
})

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'happychat-title-'))
  process.env.NODE_ENV = 'test'
  process.env.DATA_DIR = tmpDir
  process.env.DATABASE_URL = join(tmpDir, 'happychat-test.db')
  process.env.SESSION_SECRET = 'test-session-secret-title'

  vi.resetModules()
  const migration = await import('../db/migrate')
  dbClient = await import('../db/client')
  schema = await import('../db/schema')
  const providerErrors = await import('../provider/errors')
  UpstreamError = providerErrors.UpstreamError
  title = await import('./title')
  appConfig = await import('./appConfig')
  migration.runMigrations()
  await appConfig.updateAppConfig({ titleEnabled: true, titleModelId: null, quotaEnabled: true })
})

afterAll(() => {
  dbClient?.sqlite.close()
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
})

const PRICING: ModelPricing = { input: 1_000_000, output: 1_000_000 }

/** 用户 + 可用模型 + 一轮问答（会话尚无标题）。 */
async function createFixture(
  kind: 'responses' | 'chat' | 'anthropic' | 'gemini' | 'gemini_generate_content' = 'responses',
) {
  const n = fixtureSeq++
  const userId = `title-user-${n}`
  const providerId = `title-provider-${n}`
  const modelId = `title-model-${n}`
  await dbClient.db
    .insert(schema.users)
    .values({ id: userId, username: userId, passwordHash: 'hash' })
  await dbClient.db.insert(schema.providers).values({
    id: providerId,
    name: 'OpenAI',
    baseUrl: 'https://example.test/v1',
    apiKey: 'key',
    protocol: providerProtocolOfModelKind(kind),
  })
  await dbClient.db.insert(schema.models).values({
    id: modelId,
    modelId: 'gpt-test',
    displayName: 'GPT Test',
    kind,
    pricing: PRICING,
    capabilities: {
      vision: false,
      file_input: false,
      web_search: false,
      x_search: false,
      code_execution: false,
      image_generation: false,
      reasoning: false,
      artifacts: false,
    },
  })
  await dbClient.db.insert(schema.modelRoutes).values({ modelId, providerId })
  const [conversation] = await dbClient.db
    .insert(schema.conversations)
    .values({ userId, modelId })
    .returning()
  const [userMessage] = await dbClient.db
    .insert(schema.messages)
    .values({ conversationId: conversation!.id, role: 'user', content: [] })
    .returning()
  const [assistantMessage] = await dbClient.db
    .insert(schema.messages)
    .values({
      conversationId: conversation!.id,
      parentId: userMessage!.id,
      role: 'assistant',
      content: [],
    })
    .returning()
  await dbClient.db
    .update(schema.conversations)
    .set({ activeLeafId: assistantMessage!.id })
    .where(eq(schema.conversations.id, conversation!.id))
  return { userId, conversationId: conversation!.id, modelId }
}

async function bindPolicy(userId: string, rules: QuotaRule[]) {
  const policyId = `title-policy-${userId}`
  await dbClient.db.insert(schema.quotaPolicies).values({
    id: policyId,
    name: `Title policy ${userId}`,
    rules,
  })
  await dbClient.db.insert(schema.userQuotas).values({ userId, policyId })
}

async function readTitleResult(userId: string, conversationId: string) {
  const [conversation] = await dbClient.db
    .select({ title: schema.conversations.title })
    .from(schema.conversations)
    .where(eq(schema.conversations.id, conversationId))
  const [usageLog] = await dbClient.db
    .select()
    .from(schema.usageLogs)
    .where(eq(schema.usageLogs.userId, userId))
  return { title: conversation?.title, usageLog }
}

describe('标题总结', () => {
  it.each([
    ['chat', 'opaque-alias', 'max_tokens'],
    ['chat', 'deepseek-flash', 'max_completion_tokens'],
    ['responses', 'opaque-alias', 'max_output_tokens'],
  ] as const)(
    '%s 标题任务按配置原名发送 %s 的 %s，不根据模型名称选择',
    async (kind, upstreamId, field) => {
      const { conversationId, modelId } = await createFixture(kind)
      onTestFinished(async () => {
        await dbClient.db
          .update(schema.models)
          .set({ enabled: false })
          .where(eq(schema.models.id, modelId))
      })
      await dbClient.db
        .update(schema.models)
        .set({ modelId: upstreamId, defaultParams: { [field]: 256 } })
        .where(eq(schema.models.id, modelId))
      await appConfig.updateAppConfig({ titleModelId: modelId })
      await title.maybeGenerateTitle(conversationId)
      const body = (kind === 'chat' ? providerMocks.createChat : providerMocks.createResponse).mock
        .calls[0]![0]
      expect(body[field]).toBe(256)
      expect(body).not.toHaveProperty(
        field === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens',
      )
      expect(body).not.toHaveProperty('reasoning_effort')
      expect(body).not.toHaveProperty('reasoning')
    },
  )

  it('写入标题并把上游用量记为 kind=title 的用量日志', async () => {
    const { userId, conversationId, modelId } = await createFixture()
    await bindPolicy(userId, [
      {
        id: 'anchored-title-rule',
        label: null,
        scope: { type: 'all' },
        metric: 'requests',
        limit: { kind: 'amount', value: 10 },
        window: { type: 'anchored', hours: 168 },
        priority: 0,
      },
    ])
    await title.maybeGenerateTitle(conversationId)

    const [conversation] = await dbClient.db
      .select({ title: schema.conversations.title })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId))
    expect(conversation?.title).toBe('关于限额的讨论')

    const logs = await dbClient.db
      .select()
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.userId, userId))
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({
      kind: 'title',
      runId: null,
      conversationId,
      modelId,
      inputTokens: 120,
      outputTokens: 8,
      totalTokens: 128,
      success: true,
      outcome: 'completed',
      terminalReason: null,
      durationMs: expect.any(Number),
    })
    // 价格快照随行落库，标题请求的成本口径与对话请求完全一致。
    expect(logs[0]?.pricingSnapshot).toEqual({ ...PRICING, cacheWriteInput: 0 })
    expect(logs[0]?.quotaAt).toBeNull()

    // 标题是后台维护调用，不得成为“首次请求起算”规则的首次请求。
    const cycles = await dbClient.db
      .select()
      .from(schema.quotaCycles)
      .where(eq(schema.quotaCycles.userId, userId))
    expect(cycles).toEqual([])
  })

  it('用户对话额度已经耗尽时仍调用标题模型，并继续单独记录请求日志', async () => {
    const { userId, conversationId, modelId } = await createFixture()
    await bindPolicy(userId, [
      {
        id: 'exhausted-chat-rule',
        label: null,
        scope: { type: 'all' },
        metric: 'requests',
        limit: { kind: 'amount', value: 1 },
        window: { type: 'calendar', period: 'day' },
        priority: 0,
      },
    ])
    await dbClient.db.insert(schema.usageLogs).values({
      userId,
      modelId,
      kind: 'chat',
      success: true,
    })

    await title.maybeGenerateTitle(conversationId)

    const [conversation] = await dbClient.db
      .select({ title: schema.conversations.title })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId))
    expect(conversation?.title).toBe('关于限额的讨论')

    const logs = await dbClient.db
      .select({ kind: schema.usageLogs.kind })
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.userId, userId))
    expect(logs.map((row) => row.kind).sort()).toEqual(['chat', 'title'])
  })

  it('Responses 返回失败终态时记为失败事件并使用本地回退标题', async () => {
    providerMocks.createResponse.mockResolvedValueOnce({
      status: 'failed',
      error: { code: 'server_error', message: 'failed' },
      usage: { input_tokens: 12, output_tokens: 0, total_tokens: 12 },
    })
    const { userId, conversationId } = await createFixture()

    await title.maybeGenerateTitle(conversationId)

    const [conversation] = await dbClient.db
      .select({ title: schema.conversations.title })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId))
    expect(conversation?.title).toBe('新聊天')

    const [log] = await dbClient.db
      .select()
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.userId, userId))
    expect(log).toMatchObject({
      kind: 'title',
      inputTokens: 12,
      totalTokens: 12,
      success: false,
      errorType: 'server_error',
      outcome: 'failed',
      terminalReason: 'server_error',
    })
  })

  it.each([
    [
      '拒绝内容',
      {
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'refused' }] }],
        usage: { input_tokens: 14, output_tokens: 0, total_tokens: 14 },
      },
      'refusal',
    ],
    [
      '内容过滤截断',
      {
        status: 'incomplete',
        incomplete_details: { reason: 'content_filter' },
        output: [],
        usage: { input_tokens: 15, output_tokens: 0, total_tokens: 15 },
      },
      'content_filter',
    ],
  ] as const)('Responses %s时记为失败事件', async (_label, response, errorType) => {
    providerMocks.createResponse.mockResolvedValueOnce(response)
    const { userId, conversationId } = await createFixture()

    await title.maybeGenerateTitle(conversationId)

    const [conversation] = await dbClient.db
      .select({ title: schema.conversations.title })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId))
    expect(conversation?.title).toBe('新聊天')

    const [log] = await dbClient.db
      .select()
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.userId, userId))
    expect(log).toMatchObject({
      kind: 'title',
      success: false,
      errorType,
      outcome: 'failed',
      terminalReason: errorType,
    })
  })

  it('Responses 输出上限截断时保留可用标题并记录具体终态', async () => {
    providerMocks.createResponse.mockResolvedValueOnce({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: '可用的部分标题' }] }],
      usage: { input_tokens: 18, output_tokens: 4, total_tokens: 22 },
    })
    const { userId, conversationId } = await createFixture()

    await title.maybeGenerateTitle(conversationId)

    const [conversation] = await dbClient.db
      .select({ title: schema.conversations.title })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId))
    expect(conversation?.title).toBe('可用的部分标题')

    const [log] = await dbClient.db
      .select()
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.userId, userId))
    expect(log).toMatchObject({
      kind: 'title',
      success: true,
      outcome: 'incomplete',
      terminalReason: 'max_output_tokens',
    })
  })

  it('标题缓存写入价格留空时按 0 计费，并在快照中保留该默认值', async () => {
    providerMocks.createAnthropicMessage.mockResolvedValueOnce({
      content: [{ type: 'text', text: '缓存计费测试' }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 120,
        cache_creation_input_tokens: 60,
        cache_read_input_tokens: 20,
        output_tokens: 8,
      },
    })
    const { userId, conversationId, modelId } = await createFixture('anthropic')
    await appConfig.updateAppConfig({ titleModelId: modelId })

    await title.maybeGenerateTitle(conversationId)

    const { usageLog } = await readTitleResult(userId, conversationId)
    expect(usageLog).toMatchObject({
      inputTokens: 200,
      cacheWriteTokens: 60,
      cachedTokens: 20,
      pricingSnapshot: { ...PRICING, cacheWriteInput: 0 },
    })
    expect(costUsd(usageLog!, usageLog!.pricingSnapshot)).toBe(148)
  })

  it('上游请求异常时仍写失败事件并使用本地回退标题', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    providerMocks.createResponse.mockRejectedValueOnce(new Error('network down'))
    const { userId, conversationId } = await createFixture()

    await title.maybeGenerateTitle(conversationId)

    const [conversation] = await dbClient.db
      .select({ title: schema.conversations.title })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId))
    expect(conversation?.title).toBe('新聊天')

    const [log] = await dbClient.db
      .select()
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.userId, userId))
    expect(log).toMatchObject({
      kind: 'title',
      inputTokens: 0,
      totalTokens: 0,
      success: false,
      errorType: 'upstream_error',
      outcome: 'failed',
      terminalReason: 'upstream_error',
    })
    expect(consoleError).toHaveBeenCalledOnce()
    consoleError.mockRestore()
  })

  it('标题 HTTP 错误只有 code 时仍把具体代码写入终止原因', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    providerMocks.createResponse.mockRejectedValueOnce(
      new UpstreamError({
        message: 'request failed',
        status: 429,
        code: 'rate_limit_exceeded',
      }),
    )
    const { userId, conversationId } = await createFixture()

    await title.maybeGenerateTitle(conversationId)

    const result = await readTitleResult(userId, conversationId)
    expect(result.title).toBe('新聊天')
    expect(result.usageLog).toMatchObject({
      success: false,
      errorType: 'upstream_error',
      outcome: 'failed',
      terminalReason: 'rate_limit_exceeded',
    })
    expect(consoleError).toHaveBeenCalledOnce()
    consoleError.mockRestore()
  })

  it('Chat Completions 内容过滤终态记为失败并使用本地回退标题', async () => {
    providerMocks.createChat.mockResolvedValueOnce({
      choices: [{ message: { content: null }, finish_reason: 'content_filter' }],
      usage: { prompt_tokens: 20, completion_tokens: 0, total_tokens: 20 },
    })
    const { userId, conversationId, modelId } = await createFixture('chat')
    await appConfig.updateAppConfig({ titleModelId: modelId })

    await title.maybeGenerateTitle(conversationId)

    const [conversation] = await dbClient.db
      .select({ title: schema.conversations.title })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId))
    expect(conversation?.title).toBe('新聊天')

    const [log] = await dbClient.db
      .select()
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.userId, userId))
    expect(log).toMatchObject({
      kind: 'title',
      inputTokens: 20,
      totalTokens: 20,
      success: false,
      errorType: 'content_filter',
      outcome: 'failed',
      terminalReason: 'content_filter',
    })
  })

  it('Chat Completions 非流响应缺少 finish_reason 时记为无效响应', async () => {
    providerMocks.createChat.mockResolvedValueOnce({
      choices: [{ message: { content: '缺少终止原因的标题' } }],
      usage: { prompt_tokens: 14, completion_tokens: 4, total_tokens: 18 },
    })
    const { userId, conversationId, modelId } = await createFixture('chat')
    await appConfig.updateAppConfig({ titleModelId: modelId })

    await title.maybeGenerateTitle(conversationId)

    const result = await readTitleResult(userId, conversationId)
    expect(result.title).toBe('新聊天')
    expect(result.usageLog).toMatchObject({
      inputTokens: 14,
      totalTokens: 18,
      success: false,
      errorType: 'invalid_response',
      outcome: 'failed',
      terminalReason: 'invalid_response',
    })
  })

  it('Responses 非流响应缺少 status 时记为无效响应', async () => {
    providerMocks.createResponse.mockResolvedValueOnce({
      output: [{ type: 'message', content: [{ type: 'output_text', text: '缺少状态的标题' }] }],
      usage: { input_tokens: 15, output_tokens: 4, total_tokens: 19 },
    })
    const { userId, conversationId } = await createFixture()

    await title.maybeGenerateTitle(conversationId)

    const result = await readTitleResult(userId, conversationId)
    expect(result.title).toBe('新聊天')
    expect(result.usageLog).toMatchObject({
      inputTokens: 15,
      totalTokens: 19,
      success: false,
      errorType: 'invalid_response',
      outcome: 'failed',
      terminalReason: 'invalid_response',
    })
  })

  it.each([
    ['claude-opus-5-5', undefined, 4096],
    ['claude-sonnet-5-5', { type: 'between_tools' }, 512],
    ['claude-sonnet-5', { type: 'disabled' }, 512],
  ])('标题模型 %s 使用合法的最低思考设置', async (upstreamId, thinking, maxTokens) => {
    const { conversationId, modelId } = await createFixture('anthropic')
    await dbClient.db
      .update(schema.models)
      .set({ modelId: upstreamId as string })
      .where(eq(schema.models.id, modelId))
    await appConfig.updateAppConfig({ titleModelId: modelId })
    await title.maybeGenerateTitle(conversationId)
    const body = providerMocks.createAnthropicMessage.mock.calls[0]![0]
    expect(body.thinking).toEqual(thinking)
    expect(body.max_tokens).toBe(maxTokens)
    if (upstreamId !== 'claude-sonnet-5') expect(body.output_config).toEqual({ effort: 'low' })
  })

  it.each(['end_turn', 'stop_sequence'] as const)(
    'Anthropic %s 终态记为完成并使用生成标题',
    async (stopReason) => {
      providerMocks.createAnthropicMessage.mockResolvedValueOnce({
        content: [{ type: 'text', text: '明确完成的标题' }],
        stop_reason: stopReason,
        usage: { input_tokens: 16, output_tokens: 4 },
      })
      const { userId, conversationId, modelId } = await createFixture('anthropic')
      await appConfig.updateAppConfig({ titleModelId: modelId })

      await title.maybeGenerateTitle(conversationId)

      const result = await readTitleResult(userId, conversationId)
      expect(result.title).toBe('明确完成的标题')
      expect(result.usageLog).toMatchObject({
        kind: 'title',
        success: true,
        errorType: null,
        outcome: 'completed',
        terminalReason: null,
      })
    },
  )

  it.each(['max_tokens', 'model_context_window_exceeded'] as const)(
    'Anthropic %s 终态保留部分标题并记为未完整完成',
    async (stopReason) => {
      providerMocks.createAnthropicMessage.mockResolvedValueOnce({
        content: [{ type: 'text', text: '仍可使用的部分标题' }],
        stop_reason: stopReason,
        usage: { input_tokens: 16, output_tokens: 4 },
      })
      const { userId, conversationId, modelId } = await createFixture('anthropic')
      await appConfig.updateAppConfig({ titleModelId: modelId })

      await title.maybeGenerateTitle(conversationId)

      const result = await readTitleResult(userId, conversationId)
      expect(result.title).toBe('仍可使用的部分标题')
      expect(result.usageLog).toMatchObject({
        kind: 'title',
        success: true,
        errorType: null,
        outcome: 'incomplete',
        terminalReason: stopReason,
      })
    },
  )

  it.each(['tool_use', 'future_stop_reason'] as const)(
    'Anthropic 不支持的 %s 终态记为失败并保留原始原因',
    async (stopReason) => {
      providerMocks.createAnthropicMessage.mockResolvedValueOnce({
        content: [{ type: 'text', text: '不应采用的标题' }],
        stop_reason: stopReason,
        usage: { input_tokens: 16, output_tokens: 4 },
      })
      const { userId, conversationId, modelId } = await createFixture('anthropic')
      await appConfig.updateAppConfig({ titleModelId: modelId })

      await title.maybeGenerateTitle(conversationId)

      const result = await readTitleResult(userId, conversationId)
      expect(result.title).toBe('新聊天')
      expect(result.usageLog).toMatchObject({
        kind: 'title',
        inputTokens: 16,
        totalTokens: 20,
        success: false,
        errorType: stopReason,
        outcome: 'failed',
        terminalReason: stopReason,
      })
    },
  )

  it('Anthropic 非流响应缺少 stop_reason 时记为无效响应', async () => {
    providerMocks.createAnthropicMessage.mockResolvedValueOnce({
      content: [{ type: 'text', text: '缺少终止原因的标题' }],
      usage: { input_tokens: 16, output_tokens: 4 },
    })
    const { userId, conversationId, modelId } = await createFixture('anthropic')
    await appConfig.updateAppConfig({ titleModelId: modelId })

    await title.maybeGenerateTitle(conversationId)

    const result = await readTitleResult(userId, conversationId)
    expect(result.title).toBe('新聊天')
    expect(result.usageLog).toMatchObject({
      inputTokens: 16,
      totalTokens: 20,
      success: false,
      errorType: 'invalid_response',
      outcome: 'failed',
      terminalReason: 'invalid_response',
    })
  })

  it('Anthropic 拒绝终态记为失败并使用本地回退标题', async () => {
    providerMocks.createAnthropicMessage.mockResolvedValueOnce({
      content: [],
      stop_reason: 'refusal',
      usage: { input_tokens: 16, output_tokens: 0 },
    })
    const { userId, conversationId, modelId } = await createFixture('anthropic')
    await appConfig.updateAppConfig({ titleModelId: modelId })

    await title.maybeGenerateTitle(conversationId)

    const [conversation] = await dbClient.db
      .select({ title: schema.conversations.title })
      .from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId))
    expect(conversation?.title).toBe('新聊天')

    const [log] = await dbClient.db
      .select()
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.userId, userId))
    expect(log).toMatchObject({
      kind: 'title',
      inputTokens: 16,
      totalTokens: 16,
      success: false,
      errorType: 'refusal',
      outcome: 'failed',
      terminalReason: 'refusal',
    })
  })

  it('Interactions 标题按线路实际使用的 Helium 选择 minimal 档位', async () => {
    const { conversationId, modelId } = await createFixture('gemini')
    await dbClient.db
      .update(schema.modelRoutes)
      .set({ upstreamModelId: 'gemini-helium' })
      .where(eq(schema.modelRoutes.modelId, modelId))
    await appConfig.updateAppConfig({ titleModelId: modelId })
    providerMocks.createGeminiInteraction.mockResolvedValue({
      status: 'completed',
      steps: [{ type: 'model_output', content: [{ type: 'text', text: '新标题' }] }],
    })
    await title.maybeGenerateTitle(conversationId)
    expect(providerMocks.createGeminiInteraction).toHaveBeenCalledWith({
      model: 'gemini-helium',
      input: expect.any(Array),
      store: false,
      generation_config: { thinking_level: 'minimal' },
    })
  })

  it('generateContent 标题只取可见文字，使用线路型号的最低档位并保留思考用量', async () => {
    const { userId, conversationId, modelId } = await createFixture('gemini_generate_content')
    await dbClient.db
      .update(schema.modelRoutes)
      .set({ upstreamModelId: 'gemini-3-flash-preview' })
      .where(eq(schema.modelRoutes.modelId, modelId))
    await appConfig.updateAppConfig({ titleModelId: modelId })
    providerMocks.generateContent.mockResolvedValue({
      candidates: [
        {
          content: { parts: [{ thought: true, text: '摘要' }, { text: '新标题' }] },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 3 },
    })
    await title.maybeGenerateTitle(conversationId)
    expect(providerMocks.generateContent).toHaveBeenCalledWith('gemini-3-flash-preview', {
      contents: [{ role: 'user', parts: [{ text: expect.any(String) }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' } },
    })
    expect(await readTitleResult(userId, conversationId)).toMatchObject({
      title: '新标题',
      usageLog: { success: true, kind: 'title', totalTokens: 15, outputTokens: 5 },
    })
  })

  it.each(['service_unavailable', 'safety'])(
    'Gemini HTTP 200 的失败终态按 %s 判断线路并保留用量',
    async (code) => {
      const { userId, conversationId, modelId } = await createFixture('gemini')
      const { db } = dbClient
      const provider = db
        .insert(schema.providers)
        .values({
          name: 'Gemini 备用',
          protocol: 'gemini',
          baseUrl: 'https://backup.test',
          apiKey: 'test',
        })
        .returning()
        .get()
      db.insert(schema.modelRoutes).values({ modelId, providerId: provider.id }).run()
      await appConfig.updateAppConfig({ titleModelId: modelId })
      providerMocks.createGeminiInteraction
        .mockResolvedValueOnce({
          status: 'failed',
          errors: [{ code }],
          usage: { total_input_tokens: 4, total_tokens: 4 },
        })
        .mockResolvedValueOnce({
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: '备用标题' }] }],
        })
      await title.maybeGenerateTitle(conversationId)
      const { title: savedTitle } = await readTitleResult(userId, conversationId)
      const logs = db
        .select()
        .from(schema.usageLogs)
        .where(eq(schema.usageLogs.userId, userId))
        .all()
      const first = logs.find((log) => !log.success)!
      const blocked = code === 'safety'
      expect(logs).toHaveLength(blocked ? 1 : 2)
      expect(savedTitle).toBe(blocked ? '新聊天' : '备用标题')
      expect(first).toMatchObject({
        terminalReason: blocked ? 'content_filter' : code,
        totalTokens: 4,
      })
      const { routeHealth } = await import('./model-routes')
      expect(routeHealth.snapshot(first.routeId!)).toMatchObject({
        consecutiveFailures: blocked ? 0 : 1,
        lastSuccessAt: null,
      })
    },
  )
})
