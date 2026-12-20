import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { inferModelDefaults } from '../provider/model-defaults'
import { primaryBody } from '../testing/model-routes'
import { DEFAULT_CONTEXT_POLICY } from '@shared/util/contextPolicy'
import type { ContentPart } from '@shared/types/domain'
import { sendMessageSchema } from '@shared/schemas/chat'

let tmpDir: string
let dbClient: typeof import('../db/client')
let schema: typeof import('../db/schema')
let prepare: typeof import('./prepare')
let conversationServices: typeof import('../services/conversations')
let storage: typeof import('../storage/files')
let officePdf: typeof import('../services/office-pdf')
let pdfConversion: typeof import('../services/attachment-pdf-conversion')
let fixtureSeq = 0

// 后台转 PDF 只验证发送链路的等待与替换；真实 LibreOffice 转换由 office-pdf.test.ts 覆盖。
vi.mock('../services/office-pdf', () => ({ convertOfficeToPdf: vi.fn() }))

type PrepareModule = typeof import('./prepare')
type PreparedRunResult = Extract<Awaited<ReturnType<PrepareModule['prepareRun']>>, { ok: true }>
type PreparedRunWithUser = PreparedRunResult & {
  userMessage: NonNullable<PreparedRunResult['userMessage']>
}

beforeAll(async () => {
  const testTempRoot = join(process.cwd(), '.tmp')
  mkdirSync(testTempRoot, { recursive: true })
  tmpDir = mkdtempSync(join(testTempRoot, 'happychat-prepare-'))
  process.env.NODE_ENV = 'test'
  process.env.DATA_DIR = tmpDir
  process.env.DATABASE_URL = join(tmpDir, 'happychat-test.db')
  process.env.SESSION_SECRET = 'test-session-secret-prepare'

  vi.resetModules()
  const migration = await import('../db/migrate')
  dbClient = await import('../db/client')
  schema = await import('../db/schema')
  prepare = await import('./prepare')
  conversationServices = await import('../services/conversations')
  storage = await import('../storage/files')
  officePdf = await import('../services/office-pdf')
  pdfConversion = await import('../services/attachment-pdf-conversion')
  migration.runMigrations()
})

afterAll(() => {
  dbClient?.sqlite.close()
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
})

async function createRunnableModel(overrides: Partial<typeof schema.models.$inferInsert> = {}) {
  const n = fixtureSeq++
  const userId = `user-${n}`
  const providerId = `provider-${n}`
  const modelId = `model-${n}`
  const providerBaseUrl = 'https://example.test/v1'
  const upstreamModelId = `test-model-${n}`

  await dbClient.db.insert(schema.users).values({
    id: userId,
    username: `user-${n}`,
    passwordHash: 'hash',
  })
  await dbClient.db.insert(schema.providers).values({
    id: providerId,
    name: `Provider ${n}`,
    baseUrl: providerBaseUrl,
    apiKey: 'test-key',
  })
  await dbClient.db.insert(schema.models).values({
    id: modelId,
    modelId: upstreamModelId,
    displayName: `Test Model ${n}`,
    kind: 'responses',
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
    ...overrides,
  })
  await dbClient.db.insert(schema.modelRoutes).values({ modelId, providerId })

  return { userId, modelId, providerId, providerBaseUrl, upstreamModelId }
}

async function bindAnchoredQuota(userId: string): Promise<void> {
  const appConfig = await import('../services/appConfig')
  await appConfig.updateAppConfig({ quotaEnabled: true })
  const policyId = `anchored-policy-${userId}`
  await dbClient.db.insert(schema.quotaPolicies).values({
    id: policyId,
    name: '固定周期',
    rules: [
      {
        id: 'r-anchored',
        label: null,
        scope: { type: 'all' },
        metric: 'requests',
        limit: { kind: 'amount', value: 5 },
        window: { type: 'anchored', hours: 5 },
        priority: 0,
      },
    ],
  })
  await dbClient.db.insert(schema.userQuotas).values({ userId, policyId })
}

async function createRunnableImageModel() {
  const n = fixtureSeq++
  const userId = `user-${n}`
  const providerId = `provider-${n}`
  const modelId = `model-${n}`

  await dbClient.db.insert(schema.users).values({
    id: userId,
    username: `user-${n}`,
    passwordHash: 'hash',
  })
  await dbClient.db.insert(schema.providers).values({
    id: providerId,
    name: `Provider ${n}`,
    baseUrl: 'https://example.test/v1',
    apiKey: 'test-key',
  })
  await dbClient.db.insert(schema.models).values({
    id: modelId,
    modelId: 'gpt-image-2',
    displayName: `Image Model ${n}`,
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
  })
  await dbClient.db.insert(schema.modelRoutes).values({ modelId, providerId })

  return { userId, modelId }
}

async function createImageAttachment(
  userId: string,
  mime = 'image/png',
  filename = 'reference.png',
  messageId?: string,
  bytes = Buffer.from('image-bytes'),
) {
  const n = fixtureSeq++
  const attachmentId = `attachment-${n}`
  const storagePath = storage.saveUpload(userId, attachmentId, filename, mime, bytes)

  await dbClient.db.insert(schema.attachments).values({
    id: attachmentId,
    userId,
    kind: 'image',
    mime,
    filename,
    byteSize: bytes.length,
    storagePath,
    messageId,
  })

  return { attachmentId, filename }
}

async function createRunnableFileModel(kind: 'responses' | 'chat' = 'responses') {
  const runnable = await createRunnableModel()
  dbClient.sqlite.prepare('update models set kind = ?, capabilities = ? where id = ?').run(
    kind,
    JSON.stringify({
      vision: false,
      file_input: true,
      web_search: false,
      x_search: false,
      code_execution: false,
      image_generation: false,
      reasoning: false,
      artifacts: false,
    }),
    runnable.modelId,
  )
  return runnable
}

async function createFileAttachment(
  userId: string,
  options: { filename?: string; mime?: string; byteSize?: number } = {},
) {
  const n = fixtureSeq++
  const attachmentId = `file-attachment-${n}`
  const filename = options.filename ?? `diagnostic-${n}.log`
  const mime = options.mime ?? 'application/octet-stream'
  const bytes = Buffer.from('small fixture; byteSize is metadata for budget tests')
  const byteSize = options.byteSize ?? bytes.length
  const storagePath = storage.saveUpload(userId, attachmentId, filename, mime, bytes)

  await dbClient.db.insert(schema.attachments).values({
    id: attachmentId,
    userId,
    kind: 'file',
    mime,
    filename,
    byteSize,
    storagePath,
  })

  return { attachmentId, filename, kind: 'file' as const, mime, byteSize }
}

function assertPrepared(
  result: Awaited<ReturnType<PrepareModule['prepareRun']>>,
): PreparedRunWithUser {
  if (!result.ok) throw new Error(result.message)
  if (!result.userMessage) throw new Error('Expected user message')
  return result as PreparedRunWithUser
}

describe('上下文优化请求链路', () => {
  it.each(['responses', 'chat', 'anthropic'] as const)(
    '%s 在读文件前裁剪，并对发送、重生成和编辑分支采用同一策略',
    async (kind) => {
      const { userId, modelId } = await createRunnableModel({
        kind,
        defaultParams: { max_output_tokens: 1024 },
        capabilities: {
          vision: true,
          file_input: true,
          web_search: false,
          x_search: false,
          code_execution: false,
          image_generation: false,
          reasoning: false,
          artifacts: false,
        },
      })
      const old = await createImageAttachment(userId, 'image/png', 'old.png')
      const first = assertPrepared(
        await prepare.prepareRun({
          userId,
          modelId,
          text: '旧图片',
          attachments: [{ ...old, kind: 'image' }],
        }),
      )
      const generated: ContentPart[] = []
      for (let i = 0; i < 14; i++) {
        const image = await createImageAttachment(
          userId,
          'image/png',
          `generated-${i}.png`,
          first.assistantMessage.id,
        )
        generated.push({ type: 'image_result', attachment_id: image.attachmentId })
      }
      await dbClient.db
        .update(schema.messages)
        .set({ status: 'complete', content: generated })
        .where(eq(schema.messages.id, first.assistantMessage.id))
      const contextPolicy = {
        historyTurns: null,
        uploads: { mode: 'none' },
        generatedImages: { mode: 'all' },
      } as const
      await dbClient.db
        .update(schema.conversations)
        .set({ contextPolicy })
        .where(eq(schema.conversations.id, first.conversation.id))
      const current = await createImageAttachment(userId, 'image/png', 'current.png')
      const read = vi.spyOn(storage, 'readUploadAsDataUrl')
      try {
        const second = assertPrepared(
          await prepare.prepareRun({
            userId,
            modelId,
            conversationId: first.conversation.id,
            text: '本次图片',
            attachments: [{ ...current, kind: 'image' }],
          }),
        )
        // 14 张历史生成图 + 1 张本次上传；被省略的 old.png 连 base64 都不读取。
        expect(read).toHaveBeenCalledTimes(15)
        expect(read.mock.calls.map((call) => String(call[0]))).not.toContain(
          expect.stringContaining(old.attachmentId),
        )
        const serialized = JSON.stringify(primaryBody(second))
        expect(serialized.match(/data:image\/png|"type":"image"/g)).toHaveLength(15)
        expect(second.run.requestParams?.contextPolicy).toEqual(contextPolicy)

        await dbClient.db
          .update(schema.conversations)
          .set({ contextPolicy: { ...contextPolicy, historyTurns: 0 } })
          .where(eq(schema.conversations.id, first.conversation.id))
        read.mockClear()
        const regenerated = await prepare.prepareRegenerate({
          userId,
          modelId,
          assistantMessageId: second.assistantMessage.id,
        })
        expect(regenerated.ok).toBe(true)
        expect(read).toHaveBeenCalledTimes(1)
        if (regenerated.ok) expect(JSON.stringify(primaryBody(regenerated))).not.toContain('旧图片')

        read.mockClear()
        const edited = assertPrepared(
          await prepare.prepareRun({
            userId,
            modelId,
            conversationId: first.conversation.id,
            parentId: null,
            text: '编辑首问',
            attachments: [{ ...old, kind: 'image' }],
          }),
        )
        expect(read).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(primaryBody(edited))).not.toContain('本次图片')
        const persisted = await conversationServices.getConversationMessages(first.conversation.id)
        expect(
          persisted.find((message) => message.id === first.userMessage.id)?.content,
        ).toContainEqual(expect.objectContaining({ attachment_id: old.attachmentId }))
        expect(
          persisted.find((message) => message.id === first.assistantMessage.id)?.content,
        ).toHaveLength(14)
      } finally {
        read.mockRestore()
      }
    },
  )

  it('账户默认值只在创建时快照，后续默认值不会改变已有聊天', async () => {
    const { userId, modelId } = await createRunnableModel()
    const settings = await import('../services/settings')
    const contextPolicy = { ...DEFAULT_CONTEXT_POLICY, historyTurns: 2 }
    await settings.updateUserSettings(userId, { preferences: { contextPolicy } })
    const first = assertPrepared(await prepare.prepareRun({ userId, modelId, text: '第一问' }))
    expect(first.conversation.contextPolicy).toEqual(contextPolicy)
    await settings.updateUserSettings(userId, {
      preferences: { contextPolicy: DEFAULT_CONTEXT_POLICY },
    })
    const next = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: '第二问',
        conversationId: first.conversation.id,
      }),
    )
    expect(next.conversation.contextPolicy).toEqual(contextPolicy)
  })

  it.each(['responses', 'chat', 'anthropic'] as const)(
    '%s 只读取手选的其他分支附件，不恢复其文字，也不改写消息',
    async (kind) => {
      const { userId, modelId } = await createRunnableModel({
        kind,
        defaultParams: { max_output_tokens: 1024 },
        capabilities: {
          vision: true,
          file_input: true,
          web_search: false,
          x_search: false,
          code_execution: false,
          image_generation: false,
          reasoning: false,
          artifacts: false,
        },
      })
      const old = await createImageAttachment(userId)
      const first = assertPrepared(
        await prepare.prepareRun({
          userId,
          modelId,
          text: '其他分支的文字',
          attachments: [{ ...old, kind: 'image' }],
        }),
      )
      const contextAttachments = { include: [old.attachmentId], exclude: [] }
      const read = vi.spyOn(storage, 'readUploadAsDataUrl')
      try {
        const edited = assertPrepared(
          await prepare.prepareRun({
            userId,
            modelId,
            conversationId: first.conversation.id,
            parentId: null,
            text: '新分支提问',
            contextAttachments,
          }),
        )
        expect(read).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(primaryBody(edited))).not.toContain('其他分支的文字')
        expect(edited.userMessage.content).toEqual([{ type: 'input_text', text: '新分支提问' }])
        expect(edited.run.requestParams?.contextAttachments).toEqual(contextAttachments)
        expect(primaryBody(edited)).not.toHaveProperty('contextAttachments')
        read.mockClear()
        const next = assertPrepared(
          await prepare.prepareRun({
            userId,
            modelId,
            conversationId: first.conversation.id,
            text: '继续当前分支',
          }),
        )
        expect(read).not.toHaveBeenCalled()
        expect(next.run.requestParams).not.toHaveProperty('contextAttachments')
      } finally {
        read.mockRestore()
      }
    },
  )

  it('手选不能跨聊天读取附件，校验失败不新建消息', async () => {
    const { userId, modelId } = await createRunnableImageModel()
    const image = await createImageAttachment(userId)
    const first = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: '有附件的聊天',
        attachments: [{ ...image, kind: 'image' }],
      }),
    )
    const other = assertPrepared(await prepare.prepareRun({ userId, modelId, text: '另一聊天' }))
    const result = await prepare.prepareRun({
      userId,
      modelId,
      conversationId: other.conversation.id,
      text: '跨聊天选择',
      contextAttachments: { include: [image.attachmentId], exclude: [] },
    })
    expect(result).toMatchObject({ ok: false, code: 'invalid_context_attachment' })
    expect(await conversationServices.getConversationMessages(other.conversation.id)).toHaveLength(
      2,
    )
    const selected = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        conversationId: first.conversation.id,
        text: '调整参考图',
        contextAttachments: { include: [image.attachmentId], exclude: [] },
      }),
    )
    expect(selected.imageOperation).toBe('edit')
    expect(primaryBody(selected).images).toHaveLength(1)
    expect(selected.userMessage.content).toEqual([{ type: 'input_text', text: '调整参考图' }])
  })

  it('Anthropic 校验跳过已省略的历史 Office 文件', async () => {
    const { userId, modelId } = await createRunnableFileModel()
    const file = await createFileAttachment(userId, { filename: 'report.docx' })
    const first = assertPrepared(
      await prepare.prepareRun({ userId, modelId, text: '文件', attachments: [file] }),
    )
    await dbClient.db
      .update(schema.models)
      .set({ kind: 'anthropic', defaultParams: { max_output_tokens: 1024 } })
      .where(eq(schema.models.id, modelId))
    await dbClient.db
      .update(schema.conversations)
      .set({ contextPolicy: { ...DEFAULT_CONTEXT_POLICY, uploads: { mode: 'none' } } })
      .where(eq(schema.conversations.id, first.conversation.id))
    const second = await prepare.prepareRun({
      userId,
      modelId,
      conversationId: first.conversation.id,
      text: '接着聊',
    })
    expect(second.ok).toBe(true)
  })
})

describe('selectResponsesReplayItems', () => {
  const items = [
    {
      id: 'reasoning-source',
      type: 'reasoning',
      content: [],
      encrypted_content: 'opaque-ciphertext',
      summary: [],
    },
    { id: 'ci_1', type: 'code_interpreter_call', container_id: 'private-container' },
    { id: 'ws_1', type: 'web_search_call', action: { type: 'search', queries: ['query'] } },
  ]
  const source = {
    providerId: 'provider-source',
    providerBaseUrl: 'https://source.test/v1',
    upstreamModelId: 'model-source',
  }
  const context = {
    version: 1 as const,
    source,
    reasoningContext: 'all_turns',
    items,
  }

  it('returns the original item array only when the full source tuple matches', () => {
    expect(prepare.selectResponsesReplayItems({ enabled: true, context, ...source })).toBe(items)
    expect(
      prepare.selectResponsesReplayItems({ enabled: false, context, ...source }),
    ).toBeUndefined()
  })

  it.each([
    { providerId: 'other-provider' },
    { providerBaseUrl: 'https://other.test/v1' },
    { upstreamModelId: 'other-model' },
  ])('silently skips a source mismatch: %o', (mismatch) => {
    expect(
      prepare.selectResponsesReplayItems({
        enabled: true,
        context,
        ...source,
        ...mismatch,
      }),
    ).toBeUndefined()
  })

  it.each([
    { version: 2 },
    { protocol: 'gemini_interactions' },
    { items: 'not-an-array' },
    { items: [null] },
  ])('silently skips foreign or malformed envelopes: %o', (invalid) => {
    expect(
      prepare.selectResponsesReplayItems({
        enabled: true,
        context: { ...context, ...invalid },
        ...source,
      }),
    ).toBeUndefined()
  })
})

describe('selectAnthropicReplayContent', () => {
  const content = [
    { type: 'thinking', thinking: 'summary', signature: 'opaque-signature' },
    { type: 'redacted_thinking', data: 'opaque-redacted-data' },
  ]
  const source = {
    providerId: 'anthropic-provider',
    providerBaseUrl: 'https://api.anthropic.com',
    upstreamModelId: 'claude-sonnet-5',
  }
  const context = {
    version: 1 as const,
    protocol: 'anthropic_messages' as const,
    source,
    content,
  }

  it('只在私有信封来源完全一致时返回完整 content blocks', () => {
    expect(prepare.selectAnthropicReplayContent({ enabled: true, context, ...source })).toEqual(
      content,
    )
    expect(
      prepare.selectAnthropicReplayContent({
        enabled: true,
        context,
        ...source,
        upstreamModelId: 'claude-opus-5',
      }),
    ).toBeUndefined()
    expect(
      prepare.selectAnthropicReplayContent({ enabled: false, context, ...source }),
    ).toBeUndefined()
  })
})

describe('prepareRun active leaf', () => {
  it('returns a new conversation with activeLeafId set to the assistant placeholder', async () => {
    const { userId, modelId } = await createRunnableModel()

    const result = assertPrepared(await prepare.prepareRun({ userId, modelId, text: 'hello' }))

    expect(result.conversation.activeLeafId).toBe(result.assistantMessage.id)

    const all = await conversationServices.getConversationMessages(result.conversation.id)
    const path = conversationServices.buildPath(all, result.conversation.activeLeafId)
    expect(path.map((m) => m.id)).toEqual([result.userMessage.id, result.assistantMessage.id])
  })

  it('固定周期锚点与 run 使用同一事务、同一请求时刻', async () => {
    const { userId, modelId } = await createRunnableModel()
    await bindAnchoredQuota(userId)

    const result = assertPrepared(await prepare.prepareRun({ userId, modelId, text: 'hello' }))
    const [cycle] = await dbClient.db
      .select()
      .from(schema.quotaCycles)
      .where(eq(schema.quotaCycles.userId, userId))

    expect(cycle?.startedAt.getTime()).toBe(result.run.createdAt.getTime())
    expect(cycle?.endsAt.getTime()).toBe(result.run.createdAt.getTime() + 5 * 3_600_000)
  })

  it('run 写入失败会连同本次新建的固定周期锚点一起回滚', async () => {
    const { userId, modelId } = await createRunnableModel()
    await bindAnchoredQuota(userId)
    const idempotencyKey = `duplicate-${userId}`
    await prepare.prepareRun({ userId, modelId, text: 'first', idempotencyKey })
    await dbClient.db.delete(schema.quotaCycles).where(eq(schema.quotaCycles.userId, userId))

    await expect(
      prepare.prepareRun({ userId, modelId, text: 'duplicate', idempotencyKey }),
    ).rejects.toThrow()
    const cycles = await dbClient.db
      .select()
      .from(schema.quotaCycles)
      .where(eq(schema.quotaCycles.userId, userId))
    expect(cycles).toHaveLength(0)
  })

  it('为 Anthropic 模型构建顶层 system、原生 messages 与可见高级 JSON 默认值', async () => {
    const runnable = await createRunnableModel()
    await dbClient.db
      .update(schema.providers)
      .set({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com' })
      .where(eq(schema.providers.id, runnable.providerId))
    await dbClient.db
      .update(schema.models)
      .set({
        modelId: 'claude-sonnet-5',
        kind: 'anthropic',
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
        allowedEfforts: ['none', 'high'],
        defaultEffort: 'high',
        defaultParams: { max_output_tokens: 16000 },
        replayProviderContext: true,
        hardParams: {
          cache_control: { type: 'ephemeral' },
          thinking: { type: 'adaptive', display: 'summarized' },
          tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        },
      })
      .where(eq(schema.models.id, runnable.modelId))

    const result = assertPrepared(
      await prepare.prepareRun({
        userId: runnable.userId,
        modelId: runnable.modelId,
        text: 'hello Claude',
        params: { web_search: true },
        clientTimezone: 'Asia/Shanghai',
      }),
    )

    expect(primaryBody(result)).toMatchObject({
      model: 'claude-sonnet-5',
      max_tokens: 16000,
      cache_control: { type: 'ephemeral' },
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'high' },
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: expect.stringContaining('<runtime_context>') },
            { type: 'text', text: 'hello Claude' },
          ],
        },
      ],
    })
    expect(primaryBody(result).system).toEqual(
      expect.stringContaining('<runtime_context_protocol>'),
    )
  })

  it('Anthropic 发送和重试时按实际编码声明误标为 JPEG 的 PNG', async () => {
    const { userId, modelId } = await createRunnableModel({
      kind: 'anthropic',
      defaultParams: { max_output_tokens: 1024 },
      capabilities: {
        vision: true,
        file_input: false,
        web_search: false,
        x_search: false,
        code_execution: false,
        image_generation: false,
        reasoning: false,
        artifacts: false,
      },
    })
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } })
      .png()
      .toBuffer()
    const attachment = await createImageAttachment(
      userId,
      'image/jpeg',
      'clipboard.jpg',
      undefined,
      png,
    )
    const first = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: '描述这张图片',
        attachments: [{ ...attachment, kind: 'image' }],
      }),
    )
    const retried = await prepare.prepareRegenerate({
      userId,
      assistantMessageId: first.assistantMessage.id,
    })
    if (!retried.ok) throw new Error(retried.message)

    for (const result of [first, retried]) {
      expect(primaryBody(result).messages).toMatchObject([
        {
          role: 'user',
          content: [
            { type: 'text', text: expect.stringContaining('<runtime_context>') },
            { type: 'text', text: '描述这张图片' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') },
            },
          ],
        },
      ])
    }
  })

  it('Anthropic 请求体校验失败时不创建 assistant、run 或改动 active leaf', async () => {
    const runnable = await createRunnableModel()
    await dbClient.db
      .update(schema.providers)
      .set({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com' })
      .where(eq(schema.providers.id, runnable.providerId))
    await dbClient.db
      .update(schema.models)
      .set({
        modelId: 'claude-sonnet-5',
        kind: 'anthropic',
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
        allowedEfforts: ['enabled'],
        defaultEffort: 'enabled',
        defaultParams: { max_output_tokens: 16000 },
        hardParams: { thinking: { type: 'enabled', budget_tokens: 8192 } },
      })
      .where(eq(schema.models.id, runnable.modelId))

    const first = assertPrepared(
      await prepare.prepareRun({
        userId: runnable.userId,
        modelId: runnable.modelId,
        text: 'first',
      }),
    )
    const messagesBefore = await dbClient.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.conversationId, first.conversation.id))
    const runsBefore = await dbClient.db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.conversationId, first.conversation.id))

    await expect(
      prepare.prepareRun({
        userId: runnable.userId,
        modelId: runnable.modelId,
        conversationId: first.conversation.id,
        text: 'conflicting turn',
        params: { max_output_tokens: 8192 },
      }),
    ).rejects.toThrow('budget_tokens')

    const messagesAfter = await dbClient.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.conversationId, first.conversation.id))
    const runsAfter = await dbClient.db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.conversationId, first.conversation.id))
    const [conversationAfter] = await dbClient.db
      .select()
      .from(schema.conversations)
      .where(eq(schema.conversations.id, first.conversation.id))
      .limit(1)

    expect(messagesAfter.filter((message) => message.role === 'assistant')).toHaveLength(
      messagesBefore.filter((message) => message.role === 'assistant').length,
    )
    // 用户消息仍遵循既有事务边界持久化；失败只阻止 worker 状态进入队列。
    expect(messagesAfter.filter((message) => message.role === 'user')).toHaveLength(
      messagesBefore.filter((message) => message.role === 'user').length + 1,
    )
    expect(runsAfter).toHaveLength(runsBefore.length)
    expect(conversationAfter?.activeLeafId).toBe(first.assistantMessage.id)
  })

  it('在持久化消息前拒绝 Anthropic 不支持的 Office 文件', async () => {
    const runnable = await createRunnableFileModel()
    await dbClient.db
      .update(schema.providers)
      .set({ protocol: 'anthropic' })
      .where(eq(schema.providers.id, runnable.providerId))
    await dbClient.db
      .update(schema.models)
      .set({ kind: 'anthropic' })
      .where(eq(schema.models.id, runnable.modelId))
    const attachment = await createFileAttachment(runnable.userId, {
      filename: 'unsupported.docx',
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    })

    const result = await prepare.prepareRun({
      userId: runnable.userId,
      modelId: runnable.modelId,
      text: 'read it',
      attachments: [attachment],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'unsupported_file_type',
      message: expect.stringContaining('PDF 与纯文本'),
    })
  })

  it('等待后台转 PDF 落盘后再校验与写入消息，Anthropic 收到 PDF 文档', async () => {
    const runnable = await createRunnableFileModel()
    await dbClient.db
      .update(schema.providers)
      .set({ protocol: 'anthropic' })
      .where(eq(schema.providers.id, runnable.providerId))
    await dbClient.db
      .update(schema.models)
      .set({ kind: 'anthropic', defaultParams: { max_output_tokens: 1024 } })
      .where(eq(schema.models.id, runnable.modelId))
    const attachment = await createFileAttachment(runnable.userId, {
      filename: '讲义.docx',
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    })
    const stored = dbClient.db
      .select()
      .from(schema.attachments)
      .where(eq(schema.attachments.id, attachment.attachmentId))
      .get()!
    const pdf = Buffer.from('%PDF-1.7 synthetic')
    let finishConversion!: () => void
    vi.mocked(officePdf.convertOfficeToPdf).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishConversion = () =>
            resolve({ buffer: pdf, filename: '讲义.pdf', mime: 'application/pdf' })
        }),
    )
    pdfConversion.convertAttachmentToPdfInBackground(stored, {
      buffer: readFileSync(stored.storagePath),
      filename: stored.filename,
      mime: stored.mime,
    })

    let settled = false
    const pending = prepare
      .prepareRun({
        userId: runnable.userId,
        modelId: runnable.modelId,
        text: '总结',
        attachments: [attachment],
      })
      .finally(() => {
        settled = true
      })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    finishConversion()
    const result = assertPrepared(await pending)

    expect(result.userMessage.content).toContainEqual({
      type: 'input_file',
      attachment_id: attachment.attachmentId,
      filename: '讲义.pdf',
      mime: 'application/pdf',
      byte_size: pdf.length,
    })
    const [userTurn] = primaryBody(result).messages as { content: unknown[] }[]
    expect(userTurn!.content).toContainEqual(
      expect.objectContaining({
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: pdf.toString('base64') },
      }),
    )
  })

  it('uses admin web search defaults for new runs without persisting a synthetic override', async () => {
    const { userId, modelId } = await createRunnableModel()
    dbClient.sqlite
      .prepare('update models set capabilities = ?, default_web_search = 1 where id = ?')
      .run(
        JSON.stringify({
          vision: false,
          file_input: false,
          web_search: true,
          x_search: false,
          code_execution: false,
          image_generation: false,
          reasoning: false,
          artifacts: false,
        }),
        modelId,
      )

    const result = assertPrepared(
      await prepare.prepareRun({ userId, modelId, text: '需要查一下今天的信息', params: {} }),
    )
    const lastRun = await conversationServices.getConversationLastRun(result.conversation.id)

    expect(primaryBody(result).tools).toEqual([{ type: 'web_search' }])
    expect(result.run.requestParams).not.toHaveProperty('web_search')
    expect(lastRun.params?.web_search).toBe(true)
  })

  const reasoningConfig = {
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
    allowedEfforts: ['none', 'high', 'vendor-max'],
  }

  it.each(['responses', 'chat', 'anthropic'] as const)(
    'rejects %s sends without a selected effort before creating any records',
    async (kind) => {
      const { userId, modelId, providerId } = await createRunnableModel({
        ...reasoningConfig,
        kind,
      })
      if (kind === 'anthropic') {
        await dbClient.db
          .update(schema.providers)
          .set({ protocol: 'anthropic' })
          .where(eq(schema.providers.id, providerId))
      }
      await bindAnchoredQuota(userId)

      for (const params of [undefined, {}, { reasoning_effort: 'removed-level' }]) {
        const result = await prepare.prepareRun({ userId, modelId, text: 'test message', params })
        expect(result).toMatchObject({
          ok: false,
          status: 400,
          code: 'reasoning_effort_required',
          message: '请选择推理强度后发送消息',
        })
      }
      expect(
        await dbClient.db
          .select()
          .from(schema.conversations)
          .where(eq(schema.conversations.userId, userId)),
      ).toEqual([])
      expect(
        await dbClient.db.select().from(schema.runs).where(eq(schema.runs.userId, userId)),
      ).toEqual([])
      expect(
        await dbClient.db
          .select()
          .from(schema.quotaCycles)
          .where(eq(schema.quotaCycles.userId, userId)),
      ).toEqual([])
    },
  )

  it.each(['none', 'vendor-max'])(
    'sends an explicitly selected %s unchanged without an admin default',
    async (effort) => {
      const { userId, modelId } = await createRunnableModel(reasoningConfig)
      const result = assertPrepared(
        await prepare.prepareRun({
          userId,
          modelId,
          text: 'test message',
          params: { reasoning_effort: effort },
        }),
      )
      expect(primaryBody(result).reasoning).toEqual({ effort })
      expect(result.run.requestParams?.reasoning_effort).toBe(effort)
    },
  )

  it('rejects edit and regenerate after the selected level is removed without changing the branch', async () => {
    const { userId, modelId } = await createRunnableModel({
      ...reasoningConfig,
      defaultEffort: 'high',
    })
    const first = assertPrepared(
      await prepare.prepareRun({ userId, modelId, text: 'test message' }),
    )
    await dbClient.db
      .update(schema.models)
      .set({ allowedEfforts: ['none'], defaultEffort: null })
      .where(eq(schema.models.id, modelId))

    const edited = await prepare.prepareRun({
      userId,
      modelId,
      conversationId: first.conversation.id,
      parentId: null,
      text: 'edited test message',
      params: { reasoning_effort: 'high' },
    })
    const regenerated = await prepare.prepareRegenerate({
      userId,
      assistantMessageId: first.assistantMessage.id,
      params: {},
    })
    expect(edited).toMatchObject({ ok: false, code: 'reasoning_effort_required' })
    expect(regenerated).toMatchObject({ ok: false, code: 'reasoning_effort_required' })
    expect(
      await dbClient.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.conversationId, first.conversation.id)),
    ).toHaveLength(2)
    expect(
      await dbClient.db.select().from(schema.runs).where(eq(schema.runs.userId, userId)),
    ).toHaveLength(1)
    const [conversation] = await dbClient.db
      .select()
      .from(schema.conversations)
      .where(eq(schema.conversations.id, first.conversation.id))
    expect(conversation?.activeLeafId).toBe(first.assistantMessage.id)

    const retry = await prepare.prepareRegenerate({
      userId,
      assistantMessageId: first.assistantMessage.id,
      params: { reasoning_effort: 'none' },
    })
    if (!retry.ok) throw new Error(retry.message)
    expect(primaryBody(retry).reasoning).toEqual({ effort: 'none' })
  })

  it('drops a pinned reasoning effort unsupported by the selected model', async () => {
    const { userId, modelId } = await createRunnableModel()
    dbClient.sqlite
      .prepare(
        'update models set capabilities = ?, allowed_efforts = ?, default_effort = ? where id = ?',
      )
      .run(
        JSON.stringify({
          vision: false,
          file_input: false,
          web_search: false,
          x_search: false,
          code_execution: false,
          image_generation: false,
          reasoning: true,
          artifacts: false,
        }),
        JSON.stringify(['low', 'medium']),
        'low',
        modelId,
      )

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: 'hello',
        params: { reasoning_effort: 'xhigh' },
      }),
    )
    const lastRun = await conversationServices.getConversationLastRun(result.conversation.id)

    expect(primaryBody(result).reasoning).toEqual({ effort: 'low' })
    expect(result.run.requestParams).not.toHaveProperty('reasoning_effort')
    expect(lastRun.params?.reasoning_effort).toBe('low')
  })

  it('continues an existing conversation from the previous active leaf', async () => {
    const { userId, modelId } = await createRunnableModel()
    const first = assertPrepared(await prepare.prepareRun({ userId, modelId, text: 'first' }))

    const second = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        conversationId: first.conversation.id,
        text: 'second',
      }),
    )

    expect(second.conversation.activeLeafId).toBe(second.assistantMessage.id)
    expect(second.userMessage.parentId).toBe(first.assistantMessage.id)

    const all = await conversationServices.getConversationMessages(second.conversation.id)
    const path = conversationServices.buildPath(all, second.conversation.activeLeafId)
    expect(path.map((m) => m.id)).toEqual([
      first.userMessage.id,
      first.assistantMessage.id,
      second.userMessage.id,
      second.assistantMessage.id,
    ])
  })

  it('按原顺序回传上轮推理、进度说明、检索和执行结果，即使本轮关闭工具', async () => {
    const { runEngine } = await import('./engine')
    const { userId, modelId } = await createRunnableModel({
      ...inferModelDefaults('gpt-6.2-sol'),
      defaultWebSearch: true,
      defaultCodeExecution: true,
      replayProviderContext: true,
    })
    const first = assertPrepared(await prepare.prepareRun({ userId, modelId, text: '检索后计算' }))
    const conversationId = first.conversation.id
    await dbClient.db
      .update(schema.conversations)
      .set({ title: '工具历史' })
      .where(eq(schema.conversations.id, conversationId))
    const reasoning = {
      id: 'rs_1',
      type: 'reasoning',
      summary: [],
      encrypted_content: 'private-reasoning',
    }
    const search = {
      id: 'ws_1',
      type: 'web_search_call',
      status: 'completed',
      action: { type: 'search', queries: ['test'] },
      results: [{ type: 'text_result', text: 'private-search-result' }],
    }
    const code = {
      id: 'ci_1',
      type: 'code_interpreter_call',
      status: 'completed',
      container_id: 'private-container',
      code: 'print(13 * 7)',
      outputs: [{ type: 'logs', logs: '91\n' }],
    }
    const message = (phase: string, text: string) => ({
      type: 'message',
      role: 'assistant',
      status: 'completed',
      phase,
      content: [{ type: 'output_text', text, annotations: [] }],
    })
    const progress = message('commentary', '开始查询。')
    const answer = message('final_answer', '计算完成。')
    const completed = (output: unknown[]) => {
      const event = { type: 'response.completed', response: { status: 'completed', output } }
      return new Response('data: ' + JSON.stringify(event) + '\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        completed([
          reasoning,
          { ...progress, id: 'msg_1' },
          search,
          code,
          { ...answer, id: 'msg_2' },
        ]),
      )
      .mockResolvedValueOnce(completed([message('final_answer', '91')]))
    try {
      await runEngine({ ...first, abortController: new AbortController() })
      const second = assertPrepared(
        await prepare.prepareRun({
          userId,
          modelId,
          conversationId,
          text: '刚才输出了什么？',
          params: { web_search: false, code_execution: false },
        }),
      )
      await runEngine({ ...second, abortController: new AbortController() })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const body = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))
      expect(body.store).toBe(false)
      expect(body.tools).toBeUndefined()
      const input = body.input as Array<Record<string, unknown>>
      expect(input.filter((item) => item.role === 'assistant' || item.type !== 'message')).toEqual([
        reasoning,
        progress,
        search,
        code,
        answer,
      ])
      const events = await dbClient.db
        .select()
        .from(schema.runEvents)
        .where(eq(schema.runEvents.runId, first.run.id))
      expect(JSON.stringify(events)).not.toContain('private-')
    } finally {
      fetchMock.mockRestore()
    }
  })

  it('injects a matching private reasoning context before its historical assistant message', async () => {
    const { userId, modelId, providerId, providerBaseUrl, upstreamModelId } =
      await createRunnableModel()
    await dbClient.db
      .update(schema.models)
      .set({
        replayProviderContext: true,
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
        allowedEfforts: [{ value: 'medium', description: '中等思考' }],
        defaultEffort: 'medium',
      })
      .where(eq(schema.models.id, modelId))

    const first = assertPrepared(await prepare.prepareRun({ userId, modelId, text: '第一问' }))
    const reasoningItem = {
      id: 'reasoning-history',
      type: 'reasoning',
      content: [],
      encrypted_content: 'opaque-history-ciphertext',
      summary: [{ type: 'summary_text', text: '历史摘要' }],
    }
    await dbClient.db
      .update(schema.messages)
      .set({
        status: 'complete',
        content: [{ type: 'output_text', text: '第一答', annotations: [] }],
        providerReplayContext: {
          version: 1,
          source: { providerId, providerBaseUrl, upstreamModelId },
          reasoningContext: 'all_turns',
          items: [reasoningItem],
        },
      })
      .where(eq(schema.messages.id, first.assistantMessage.id))

    const second = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        conversationId: first.conversation.id,
        text: '第二问',
      }),
    )
    const input = primaryBody(second).input as Array<Record<string, unknown>>
    const reasoningIndex = input.findIndex((item) => item.id === reasoningItem.id)
    const assistantIndex = input.findIndex(
      (item) => item.type === 'message' && item.role === 'assistant',
    )

    expect(input[reasoningIndex]).toEqual(reasoningItem)
    expect(reasoningIndex).toBeGreaterThan(-1)
    expect(assistantIndex).toBe(reasoningIndex + 1)
    expect(input[assistantIndex + 1]).toMatchObject({ type: 'message', role: 'developer' })
    expect(input[assistantIndex + 2]).toMatchObject({ type: 'message', role: 'user' })
  })

  it('replays assistant generated images as visual context for the next Responses run', async () => {
    const { userId, modelId } = await createRunnableModel()
    dbClient.sqlite.prepare('update models set capabilities = ? where id = ?').run(
      JSON.stringify({
        vision: true,
        file_input: false,
        web_search: false,
        x_search: false,
        code_execution: false,
        image_generation: false,
        reasoning: false,
        artifacts: false,
      }),
      modelId,
    )
    const first = assertPrepared(await prepare.prepareRun({ userId, modelId, text: '画一颗星星' }))
    const generated = await createImageAttachment(
      userId,
      'image/png',
      'generated.png',
      first.assistantMessage.id,
    )
    dbClient.sqlite.prepare('update messages set status = ?, content = ? where id = ?').run(
      'complete',
      JSON.stringify([
        { type: 'output_text', text: '已生成。' },
        { type: 'image_result', attachment_id: generated.attachmentId },
      ]),
      first.assistantMessage.id,
    )

    const second = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        conversationId: first.conversation.id,
        text: '把刚才那张图改成红色',
      }),
    )

    expect(primaryBody(second).input).toEqual(
      expect.arrayContaining([
        {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: 'Context: The following image was generated by the assistant earlier in this conversation. Treat it as visual context for subsequent user requests.',
            },
            {
              type: 'input_image',
              detail: 'auto',
              image_url: expect.stringMatching(/^data:image\/png;base64,/),
            },
          ],
        },
      ]),
    )
  })

  it('returns the regenerated assistant branch as the active leaf', async () => {
    const { userId, modelId } = await createRunnableModel()
    const first = assertPrepared(await prepare.prepareRun({ userId, modelId, text: 'first' }))

    const regenerated = await prepare.prepareRegenerate({
      userId,
      modelId,
      assistantMessageId: first.assistantMessage.id,
    })
    if (!regenerated.ok) throw new Error(regenerated.message)

    expect(regenerated.conversation.activeLeafId).toBe(regenerated.assistantMessage.id)
    expect(regenerated.assistantMessage.parentId).toBe(first.userMessage.id)

    const all = await conversationServices.getConversationMessages(regenerated.conversation.id)
    const path = conversationServices.buildPath(all, regenerated.conversation.activeLeafId)
    expect(path.map((m) => m.id)).toEqual([first.userMessage.id, regenerated.assistantMessage.id])
  })

  it('preserves the request prefix and cache key when appending a new runtime context', async () => {
    const { userId, modelId } = await createRunnableModel()

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: 'hello',
        clientTimezone: 'Asia/Shanghai',
      }),
    )
    const input = primaryBody(result).input as Array<Record<string, unknown>>

    expect(result.userMessage.runtimeContext).toMatch(
      /^<runtime_context>\ndatetime: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00\ntimezone: Asia\/Shanghai\n<\/runtime_context>$/,
    )
    expect(input[0]).toEqual({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: result.userMessage.runtimeContext }],
    })
    expect(input[1]).toMatchObject({ type: 'message', role: 'user' })
    expect(primaryBody(result).prompt_cache_key).toBe(
      `happychat:conversation:${result.conversation.id}`,
    )
    expect(primaryBody(result)).not.toHaveProperty('prompt_cache_retention')
    expect(primaryBody(result).instructions).toContain('<runtime_context_protocol>')

    await dbClient.db
      .update(schema.messages)
      .set({ status: 'complete', content: [{ type: 'output_text', text: 'hi' }] })
      .where(eq(schema.messages.id, result.assistantMessage.id))
    const followUp = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        conversationId: result.conversation.id,
        text: 'next question',
        clientTimezone: 'UTC',
      }),
    )
    const followUpBody = primaryBody(followUp)
    const followUpInput = followUpBody.input as Array<Record<string, unknown>>

    expect(followUp.userMessage.runtimeContext).not.toBe(result.userMessage.runtimeContext)
    expect(followUpInput.slice(0, input.length)).toEqual(input)
    expect(followUpInput.at(-2)).toEqual({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: followUp.userMessage.runtimeContext }],
    })
    expect(followUpInput.some((item) => item.role === 'system')).toBe(false)
    expect(followUpBody.instructions).toBe(primaryBody(result).instructions)
    expect(followUpBody.prompt_cache_key).toBe(primaryBody(result).prompt_cache_key)
  })

  it('uses the latest admin model prompt in an existing conversation', async () => {
    const { userId, modelId } = await createRunnableModel()
    dbClient.sqlite
      .prepare('update models set default_system_prompt = ? where id = ?')
      .run('Old instructions.', modelId)
    const first = assertPrepared(await prepare.prepareRun({ userId, modelId, text: 'first' }))

    dbClient.sqlite
      .prepare('update conversations set system_prompt_override = ? where id = ?')
      .run('Stale conversation override.', first.conversation.id)
    dbClient.sqlite
      .prepare('update models set default_system_prompt = ? where id = ?')
      .run('New instructions.', modelId)
    const second = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        conversationId: first.conversation.id,
        text: 'second',
      }),
    )

    expect(primaryBody(second).instructions).toMatch(/^New instructions\./)
    expect(primaryBody(second).instructions).not.toContain('Old instructions.')
    expect(primaryBody(second).instructions).not.toContain('Stale conversation override.')
  })

  it('reuses the original user runtime context when regenerating', async () => {
    const { userId, modelId } = await createRunnableModel()
    const first = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: 'first',
        clientTimezone: 'Asia/Shanghai',
      }),
    )

    const regenerated = await prepare.prepareRegenerate({
      userId,
      modelId,
      assistantMessageId: first.assistantMessage.id,
    })
    if (!regenerated.ok) throw new Error(regenerated.message)
    const input = primaryBody(regenerated).input as Array<Record<string, unknown>>

    expect(input[0]).toEqual({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: first.userMessage.runtimeContext }],
    })
  })

  it('lets advanced hard params override the key and pass prompt_cache_retention unchanged', async () => {
    const { userId, modelId } = await createRunnableModel()
    dbClient.sqlite
      .prepare('update models set hard_params = ? where id = ?')
      .run(
        JSON.stringify({ prompt_cache_key: 'manual-key', prompt_cache_retention: '24h' }),
        modelId,
      )

    const result = assertPrepared(await prepare.prepareRun({ userId, modelId, text: 'hello' }))

    expect(primaryBody(result).prompt_cache_key).toBe('manual-key')
    expect(primaryBody(result).prompt_cache_retention).toBe('24h')
  })
})

describe('prepareRun model user access', () => {
  it('rejects a forged restricted model id before creating conversation data', async () => {
    const { userId, modelId } = await createRunnableModel()
    const allowedUserId = `allowed-user-${fixtureSeq++}`
    await dbClient.db.insert(schema.users).values({
      id: allowedUserId,
      username: allowedUserId,
      passwordHash: 'hash',
    })
    await dbClient.db
      .update(schema.models)
      .set({ accessMode: 'selected' })
      .where(eq(schema.models.id, modelId))
    await dbClient.db.insert(schema.modelUserAccess).values({ modelId, userId: allowedUserId })

    const result = await prepare.prepareRun({ userId, modelId, text: 'hello' })

    expect(result).toMatchObject({
      ok: false,
      status: 400,
      code: 'model_unavailable',
    })
    const conversations = await dbClient.db
      .select()
      .from(schema.conversations)
      .where(eq(schema.conversations.userId, userId))
    expect(conversations).toEqual([])
  })

  it('rechecks access when regenerating with a previously allowed model', async () => {
    const { userId, modelId } = await createRunnableModel()
    const first = assertPrepared(await prepare.prepareRun({ userId, modelId, text: 'hello' }))
    const beforeMessages = await dbClient.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.conversationId, first.conversation.id))

    await dbClient.db
      .update(schema.models)
      .set({ accessMode: 'selected' })
      .where(eq(schema.models.id, modelId))
    const regenerated = await prepare.prepareRegenerate({
      userId,
      assistantMessageId: first.assistantMessage.id,
    })

    expect(regenerated).toMatchObject({ ok: false, status: 400, code: 'model_unavailable' })
    const afterMessages = await dbClient.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.conversationId, first.conversation.id))
    expect(afterMessages).toHaveLength(beforeMessages.length)
  })
})

describe('prepareRun file inputs', () => {
  it('builds an official Chat file content part and strips unsupported search preferences', async () => {
    const { userId, modelId } = await createRunnableFileModel('chat')
    const attachment = await createFileAttachment(userId, { filename: 'notes.txt' })

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: '',
        attachments: [attachment],
        params: { web_search: true, x_search: true },
      }),
    )

    expect(primaryBody(result).messages).toEqual(
      expect.arrayContaining([
        {
          role: 'user',
          content: [
            {
              type: 'file',
              file: {
                filename: 'notes.txt',
                file_data: expect.stringMatching(/^data:text\/plain;base64,/),
              },
            },
          ],
        },
      ]),
    )
    expect(result.run.requestParams).not.toHaveProperty('web_search')
    expect(result.run.requestParams).not.toHaveProperty('x_search')
  })

  it('does not impose a fixed per-file upstream size limit on Chat models', async () => {
    const { userId, modelId } = await createRunnableFileModel('chat')
    const attachment = await createFileAttachment(userId, { byteSize: 50 * 1024 * 1024 })

    const result = await prepare.prepareRun({
      userId,
      modelId,
      text: '读取日志',
      attachments: [attachment],
    })

    expect(result.ok).toBe(true)
  })

  it('repairs a historic application/octet-stream MIME using the .log extension', async () => {
    const { userId, modelId } = await createRunnableFileModel()
    const attachment = await createFileAttachment(userId)

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: '读取日志',
        attachments: [attachment],
      }),
    )

    expect(primaryBody(result)).toMatchObject({
      input: [
        {
          role: 'developer',
          content: [
            {
              type: 'input_text',
              text: expect.stringMatching(/^<runtime_context>/),
            },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'input_text', text: '读取日志' },
            {
              type: 'input_file',
              filename: attachment.filename,
              file_data: expect.stringMatching(/^data:text\/plain;base64,/),
            },
          ],
        },
      ],
    })
  })

  it('does not impose a fixed per-file upstream size limit', async () => {
    const { userId, modelId } = await createRunnableFileModel()
    const attachment = await createFileAttachment(userId, { byteSize: 50 * 1024 * 1024 })

    const result = await prepare.prepareRun({
      userId,
      modelId,
      text: '读取日志',
      attachments: [attachment],
    })

    expect(result.ok).toBe(true)
  })

  it('does not impose an upstream-specific budget on historical files', async () => {
    const { userId, modelId } = await createRunnableFileModel()
    const firstAttachment = await createFileAttachment(userId, { byteSize: 30 * 1024 * 1024 })
    const first = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: '第一份文件',
        attachments: [firstAttachment],
      }),
    )
    const secondAttachment = await createFileAttachment(userId, { byteSize: 21 * 1024 * 1024 })

    const result = await prepare.prepareRun({
      userId,
      modelId,
      conversationId: first.conversation.id,
      text: '第二份文件',
      attachments: [secondAttachment],
    })

    expect(result.ok).toBe(true)
  })

  it('allows multiple sub-50 MB files whose combined size is exactly 50 MB', async () => {
    const { userId, modelId } = await createRunnableFileModel()
    const firstAttachment = await createFileAttachment(userId, { byteSize: 25 * 1024 * 1024 })
    const secondAttachment = await createFileAttachment(userId, { byteSize: 25 * 1024 * 1024 })

    const result = await prepare.prepareRun({
      userId,
      modelId,
      text: '读取两份文件',
      attachments: [firstAttachment, secondAttachment],
    })

    expect(result.ok).toBe(true)
  })

  it('reuses a retained file attachment when editing a user message into a sibling branch', async () => {
    const { userId, modelId } = await createRunnableFileModel()
    const attachment = await createFileAttachment(userId, { filename: 'retained.txt' })
    const first = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: '原始文本',
        attachments: [attachment],
      }),
    )

    const edited = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        conversationId: first.conversation.id,
        parentId: first.userMessage.parentId,
        text: '编辑后的文本',
        attachments: [attachment],
      }),
    )

    expect(edited.userMessage.parentId).toBe(first.userMessage.parentId)
    expect(edited.userMessage.content).toContainEqual({
      type: 'input_file',
      attachment_id: attachment.attachmentId,
      filename: attachment.filename,
      mime: attachment.mime,
      byte_size: attachment.byteSize,
    })

    const [oldUserMessage] = await dbClient.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, first.userMessage.id))
      .limit(1)
    expect(oldUserMessage?.content).toContainEqual({
      type: 'input_file',
      attachment_id: attachment.attachmentId,
      filename: attachment.filename,
      mime: attachment.mime,
      byte_size: attachment.byteSize,
    })

    const attachmentRow = dbClient.sqlite
      .prepare('select message_id as messageId from attachments where id = ?')
      .get(attachment.attachmentId) as { messageId: string | null } | undefined
    expect(attachmentRow?.messageId).toBe(edited.userMessage.id)
  })
})

describe('prepareRun image inputs', () => {
  it('uses image edits when an image model receives image attachments', async () => {
    const { userId, modelId } = await createRunnableImageModel()
    const attachment = await createImageAttachment(userId)

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: 'Make this reference warmer',
        params: { image: { size: '1024x1024', quality: 'low' } },
        attachments: [{ ...attachment, kind: 'image' }],
      }),
    )

    expect(result.imageOperation).toBe('edit')
    expect(primaryBody(result)).toMatchObject({
      model: 'gpt-image-2',
      prompt: 'Make this reference warmer',
      size: '1024x1024',
      quality: 'low',
      images: [{ image_url: expect.stringMatching(/^data:image\/png;base64,/) }],
    })
    expect(result.userMessage.content).toContainEqual({
      type: 'input_image',
      attachment_id: attachment.attachmentId,
      detail: 'auto',
    })
  })

  it('rejects a missing attachment file before creating the conversation or user message', async () => {
    const { userId, modelId } = await createRunnableImageModel()
    const attachment = await createImageAttachment(userId)
    const row = dbClient.sqlite
      .prepare('select storage_path as storagePath from attachments where id = ?')
      .get(attachment.attachmentId) as { storagePath: string }
    storage.removeUploadStrict(row.storagePath)

    const result = await prepare.prepareRun({
      userId,
      modelId,
      text: 'Use the missing reference',
      attachments: [{ ...attachment, kind: 'image' }],
    })

    expect(result).toMatchObject({ ok: false, status: 400, code: 'invalid_attachment' })
    const conversationCount = dbClient.sqlite
      .prepare('select count(*) as count from conversations where user_id = ?')
      .get(userId) as { count: number }
    expect(conversationCount.count).toBe(0)
  })

  it('keeps plain image prompts on the generation endpoint', async () => {
    const { userId, modelId } = await createRunnableImageModel()

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: 'Draw a blue square',
      }),
    )

    expect(result.imageOperation).toBe('generate')
    expect(primaryBody(result)).toMatchObject({
      model: 'gpt-image-2',
      prompt: 'Draw a blue square',
    })
    expect(primaryBody(result).images).toBeUndefined()
  })

  it('normalizes valid custom sizes before building the upstream body', async () => {
    const { userId, modelId } = await createRunnableImageModel()

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: 'Draw a poster',
        params: { image: { size: ' 3840X2160 ', quality: 'high' } },
      }),
    )

    expect(primaryBody(result)).toMatchObject({
      size: '3840x2160',
      quality: 'high',
    })
  })

  it('persists the browser locale separately from upstream request parameters', async () => {
    const { userId, modelId } = await createRunnableModel()

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: 'hello',
        params: { web_search: true },
        clientLocale: 'ja-JP',
      }),
    )

    expect(result.run.requestParams).toMatchObject({
      web_search: true,
      clientLocale: 'ja-JP',
    })
    expect(primaryBody(result)).not.toHaveProperty('clientLocale')
  })

  it('renders the browser locale in model system prompt variables', async () => {
    const { userId, modelId } = await createRunnableModel()
    dbClient.sqlite
      .prepare('update models set default_system_prompt = ? where id = ?')
      .run('Reply using {{locale}}.', modelId)

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: 'hello',
        clientLocale: 'en-US',
      }),
    )

    const row = dbClient.sqlite
      .prepare('select instructions from runs where id = ?')
      .get(result.run.id) as { instructions: string | null } | undefined
    expect(row?.instructions).toMatch(/^Reply using .+ \(en-US\)\.\n\n<runtime_context_protocol>/)
  })

  it('builds the image request from the user choice and keeps sizes within model limits', async () => {
    const { userId, modelId } = await createRunnableImageModel()

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: 'Draw a poster',
        // 超出 3:1 的尺寸换到最接近的预设比例（21:9）的 1K 档。
        params: { image: { size: '4000x1024', quality: 'high' } },
      }),
    )

    expect(result.imageOperation).toBe('generate')
    expect(primaryBody(result)).toMatchObject({
      size: '2384x1024',
      quality: 'high',
      output_format: 'png',
      moderation: 'low',
      stream: true,
      partial_images: 3,
    })
  })

  it('rejects malformed image sizes at the request boundary', () => {
    expect(
      sendMessageSchema.safeParse({
        modelId: 'model',
        text: 'hi',
        params: { image: { size: 'big' } },
      }).success,
    ).toBe(false)
  })

  it('sends explicit edit sources first and uploaded images after them as references', async () => {
    const { userId, modelId } = await createRunnableImageModel()
    const source = await createImageAttachment(userId, 'image/png', 'source.png')
    const reference = await createImageAttachment(userId, 'image/jpeg', 'reference.jpg')

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: 'Put the hat from the reference on this cat',
        attachments: [{ ...reference, kind: 'image' }],
        imageSources: [{ attachmentId: source.attachmentId }],
      }),
    )

    expect(result.imageOperation).toBe('edit')
    expect(primaryBody(result).images).toEqual([
      { image_url: expect.stringMatching(/^data:image\/png;base64,/) },
      { image_url: expect.stringMatching(/^data:image\/jpeg;base64,/) },
    ])
  })

  it('uses explicit existing image sources without reassigning their attachment message', async () => {
    const { userId, modelId } = await createRunnableImageModel()
    const attachment = await createImageAttachment(
      userId,
      'image/png',
      'generated.png',
      'assistant-message-1',
    )

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: 'Make the background darker',
        imageSources: [{ attachmentId: attachment.attachmentId }],
      }),
    )

    expect(result.imageOperation).toBe('edit')
    expect(primaryBody(result)).toMatchObject({
      prompt: 'Make the background darker',
      images: [{ image_url: expect.stringMatching(/^data:image\/png;base64,/) }],
    })
    expect(result.userMessage.content).toContainEqual({
      type: 'input_image',
      attachment_id: attachment.attachmentId,
      detail: 'auto',
    })

    const row = dbClient.sqlite
      .prepare('select message_id as messageId from attachments where id = ?')
      .get(attachment.attachmentId) as { messageId: string | null } | undefined
    expect(row?.messageId).toBe('assistant-message-1')
  })

  it('binds an unbound explicit image source to the new user message', async () => {
    const { userId, modelId } = await createRunnableImageModel()
    const attachment = await createImageAttachment(userId)

    const result = assertPrepared(
      await prepare.prepareRun({
        userId,
        modelId,
        text: 'Use this uploaded image as a reference',
        imageSources: [{ attachmentId: attachment.attachmentId }],
      }),
    )

    const row = dbClient.sqlite
      .prepare('select message_id as messageId from attachments where id = ?')
      .get(attachment.attachmentId) as { messageId: string | null } | undefined
    expect(row?.messageId).toBe(result.userMessage.id)
  })

  it('rejects unsupported image edit input formats before calling upstream', async () => {
    const { userId, modelId } = await createRunnableImageModel()
    const attachment = await createImageAttachment(userId, 'image/gif', 'reference.gif')

    const result = await prepare.prepareRun({
      userId,
      modelId,
      text: 'Use this as a reference',
      attachments: [{ ...attachment, kind: 'image' }],
    })

    expect(result).toMatchObject({
      ok: false,
      status: 400,
      code: 'unsupported_image_input',
    })
  })
})

describe('prepareRun 线路计划', () => {
  async function addProvider(name: string, enabled = true) {
    const id = `${name}-${fixtureSeq++}`
    await dbClient.db.insert(schema.providers).values({
      id,
      name,
      baseUrl: `https://${name}.test/v1`,
      apiKey: 'test-key',
      enabled,
    })
    return id
  }

  it('按优先级排出候选线路，排除停用线路与停用供应商，并按线路改写 model 字段', async () => {
    const { userId, modelId, providerId, upstreamModelId } = await createRunnableModel()
    const primaryProvider = await addProvider('primary')
    const disabledProvider = await addProvider('disabled', false)
    await dbClient.db.insert(schema.modelRoutes).values([
      { modelId, providerId: primaryProvider, upstreamModelId: 'vendor/primary', priority: 10 },
      { modelId, providerId: disabledProvider, priority: 50 },
      { modelId, providerId, upstreamModelId: 'paused', priority: 99, enabled: false },
    ])
    const result = assertPrepared(await prepare.prepareRun({ userId, modelId, text: 'hello' }))

    const candidates = result.routing.candidates
    expect(candidates.map((route) => route.provider.id)).toEqual([primaryProvider, providerId])
    expect(primaryBody(result).model).toBe('vendor/primary')
    expect(result.routing.bodyFor(candidates[1]!).model).toBe(upstreamModelId)
    // 同一线路的请求体只构建一次。
    expect(result.routing.bodyFor(candidates[0]!)).toBe(primaryBody(result))
  })

  it('没有可调度线路的模型对用户不可用', async () => {
    const { userId, modelId } = await createRunnableModel()
    await dbClient.db.delete(schema.modelRoutes).where(eq(schema.modelRoutes.modelId, modelId))
    const models = await import('../services/models')
    expect((await models.listEnabledModels(userId)).some((model) => model.id === modelId)).toBe(
      false,
    )
    expect(await prepare.prepareRun({ userId, modelId, text: 'hello' })).toMatchObject({
      ok: false,
      code: 'model_unavailable',
    })
  })

  it('生图额度用尽时保留文字对话，但去掉 Responses 生图工具', async () => {
    const { userId, modelId } = await createRunnableModel({
      capabilities: {
        vision: false,
        file_input: false,
        web_search: false,
        x_search: false,
        code_execution: true,
        image_generation: false,
        reasoning: false,
        artifacts: false,
      },
      defaultCodeExecution: true,
      hardParams: { tools: [{ type: 'image_generation' }] },
    })
    const appConfig = await import('../services/appConfig')
    await appConfig.updateAppConfig({ quotaEnabled: true })
    const policyId = `image-policy-${userId}`
    await dbClient.db.insert(schema.quotaPolicies).values({
      id: policyId,
      name: '每日生图',
      rules: [
        {
          id: 'r-images',
          label: null,
          scope: { type: 'all' },
          metric: 'images',
          limit: { kind: 'amount', value: 1 },
          window: { type: 'total' },
          priority: 0,
        },
      ],
    })
    await dbClient.db.insert(schema.userQuotas).values({ userId, policyId })
    const before = assertPrepared(await prepare.prepareRun({ userId, modelId, text: 'draw' }))
    expect(primaryBody(before).tools).toEqual([
      { type: 'code_interpreter', container: { type: 'auto' } },
      { type: 'image_generation' },
    ])

    await dbClient.db.insert(schema.usageLogs).values({
      userId,
      modelId,
      kind: 'chat',
      generatedImageCount: 1,
    })
    const after = assertPrepared(await prepare.prepareRun({ userId, modelId, text: 'draw again' }))
    expect(primaryBody(after).tools).toEqual([
      { type: 'code_interpreter', container: { type: 'auto' } },
    ])
    await appConfig.updateAppConfig({ quotaEnabled: false })
  })
})
