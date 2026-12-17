import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { MODEL_DISPLAY_NAME_MAX_LENGTH, modelCreateSchema } from '@shared/schemas/model-config'
import type { ModelKind, ProviderProtocol } from '@shared/types/domain'
import { DEFAULT_MODEL_USAGE_NOTICE } from '@shared/schemas/user-notices'

let tmpDir: string
let dbClient: typeof import('../db/client')
let schema: typeof import('../db/schema')
let modelServices: typeof import('./models')
let providerServices: typeof import('./providers')
let fixtureSeq = 0

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'happychat-model-access-'))
  process.env.NODE_ENV = 'test'
  process.env.DATA_DIR = tmpDir
  process.env.DATABASE_URL = join(tmpDir, 'happychat-test.db')
  process.env.SESSION_SECRET = 'test-session-secret-model-access'

  vi.resetModules()
  const migration = await import('../db/migrate')
  dbClient = await import('../db/client')
  schema = await import('../db/schema')
  modelServices = await import('./models')
  providerServices = await import('./providers')
  migration.runMigrations()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

afterAll(() => {
  dbClient?.sqlite.close()
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
})

/** 单条默认线路（沿用模型 ID、成本价跟随用户计价）。 */
function routeTo(providerId: string) {
  return {
    providerId,
    upstreamModelId: null,
    priority: 0,
    weight: 1,
    enabled: true,
    costPricing: null,
  }
}

/** 模型当前唯一线路的供应商与模型类型。 */
async function storedRouting(modelId: string) {
  return dbClient.db
    .select({ providerId: schema.modelRoutes.providerId, kind: schema.models.kind })
    .from(schema.models)
    .innerJoin(schema.modelRoutes, eq(schema.modelRoutes.modelId, schema.models.id))
    .where(eq(schema.models.id, modelId))
}

async function createFixture(
  options: {
    sort?: number
    kind?: ModelKind
    protocol?: ProviderProtocol
  } = {},
) {
  const n = fixtureSeq++
  const adminId = `model-access-admin-${n}`
  const userId = `model-access-user-${n}`
  const providerId = `model-access-provider-${n}`
  const modelId = `model-access-model-${n}`

  await dbClient.db.insert(schema.users).values([
    {
      id: adminId,
      username: `model-access-admin-${n}`,
      passwordHash: 'hash',
      role: 'admin',
    },
    {
      id: userId,
      username: `model-access-user-${n}`,
      passwordHash: 'hash',
      role: 'user',
    },
  ])
  await dbClient.db.insert(schema.providers).values({
    id: providerId,
    name: `Provider ${n}`,
    baseUrl: 'https://example.test/v1',
    apiKey: 'test-key',
    protocol: options.protocol ?? 'openai',
  })
  await dbClient.db.insert(schema.models).values({
    id: modelId,
    modelId: `upstream-model-${n}`,
    displayName: `Model ${n}`,
    kind: options.kind ?? 'responses',
    sort: options.sort ?? n * 100,
    capabilities: {
      vision: false,
      file_input: false,
      web_search: false,
      x_search: false,
      code_execution: false,
      image_generation: options.kind === 'image',
      reasoning: false,
      artifacts: false,
    },
  })
  await dbClient.db.insert(schema.modelRoutes).values({ modelId, providerId })

  return { adminId, userId, providerId, modelId }
}

describe('model user access', () => {
  it('模型使用提示随创建、修改和复制完整保留，并向可用用户公开', async () => {
    const fixture = await createFixture()
    const usageNotice = {
      ...DEFAULT_MODEL_USAGE_NOTICE,
      enabled: true,
      body: '请为深入推理留出时间。',
    }
    const created = await modelServices.createModel(
      modelCreateSchema.parse({
        routes: [{ providerId: fixture.providerId }],
        modelId: 'notice-test-model',
        displayName: '提示模型',
        usageNotice,
      }),
    )
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.model.usageNotice).toEqual(usageNotice)
    expect(
      (await modelServices.listEnabledModels(fixture.userId)).find(
        (model) => model.id === created.model.id,
      )?.usageNotice,
    ).toEqual(usageNotice)

    const changed = { ...usageNotice, body: '更新后的注意事项', tone: 'warning' as const }
    await modelServices.updateModel(created.model.id, { usageNotice: changed })
    const copy = await modelServices.duplicateModel(created.model.id)
    expect(copy.ok).toBe(true)
    if (copy.ok) expect(copy.model.usageNotice).toEqual(changed)
    await modelServices.updateModel(created.model.id, { usageNotice: null })
    expect(
      (await modelServices.listEnabledModels(fixture.userId)).find(
        (model) => model.id === created.model.id,
      )?.usageNotice,
    ).toBeNull()
  })

  it('keeps replay configuration private to the administrator model DTO', async () => {
    const fixture = await createFixture()
    await dbClient.db
      .update(schema.models)
      .set({ replayProviderContext: true })
      .where(eq(schema.models.id, fixture.modelId))

    const publicModel = (await modelServices.listEnabledModels(fixture.userId)).find(
      (model) => model.id === fixture.modelId,
    )
    const adminModel = (await modelServices.listAdminModels()).find(
      (model) => model.id === fixture.modelId,
    )

    expect(publicModel).toBeDefined()
    expect(publicModel).not.toHaveProperty('replayProviderContext')
    expect(adminModel?.replayProviderContext).toBe(true)
  })

  it('persists the explicit replay setting when an administrator creates a model', async () => {
    const fixture = await createFixture()
    const result = await modelServices.createModel({
      routes: [routeTo(fixture.providerId)],
      modelId: `created-upstream-${fixtureSeq}`,
      displayName: 'Created replay model',
      tags: [],
      icon: null,
      groupId: null,
      kind: 'responses',
      enabled: true,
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
      allowedEfforts: [{ value: 'medium', description: '中等' }],
      replayProviderContext: true,
      defaultWebSearch: false,
      defaultXSearch: false,
      defaultCodeExecution: false,
      sort: 0,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.replayProviderContext).toBe(true)
    const [stored] = await dbClient.db
      .select({ replayProviderContext: schema.models.replayProviderContext })
      .from(schema.models)
      .where(eq(schema.models.id, result.model.id))
    expect(stored?.replayProviderContext).toBe(true)
  })

  it('复制完整模型配置与指定用户名单，且副本可独立修改', async () => {
    const fixture = await createFixture({ sort: 700 })
    const longDisplayName = '模'.repeat(MODEL_DISPLAY_NAME_MAX_LENGTH)
    await dbClient.db
      .update(schema.models)
      .set({
        displayName: longDisplayName,
        description: '用于验证副本的模型',
        tags: [{ label: '测试', color: '#38bdf8' }],
        icon: { type: 'emoji', char: '🧠' },
        enabled: false,
        capabilities: {
          vision: true,
          file_input: true,
          web_search: true,
          x_search: true,
          code_execution: false,
          image_generation: false,
          reasoning: true,
          artifacts: false,
        },
        defaultSystemPrompt: '你是测试助手',
        defaultParams: { temperature: 0.4, max_output_tokens: 4096 },
        hardParams: { store: false, custom_gateway_field: true },
        pricing: { input: 1.5, output: 6 },
        allowedEfforts: [{ value: 'medium', description: '中等' }],
        defaultEffort: 'medium',
        replayProviderContext: true,
        defaultWebSearch: true,
        defaultXSearch: true,
        defaultCodeExecution: false,
      })
      .where(eq(schema.models.id, fixture.modelId))
    await modelServices.updateModelAccess(fixture.modelId, {
      accessMode: 'selected',
      userIds: [fixture.userId],
    })

    const result = await modelServices.duplicateModel(fixture.modelId)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model).toMatchObject({
      routes: [{ providerId: fixture.providerId, upstreamModelId: null, priority: 0, weight: 1 }],
      modelId: expect.stringMatching(/^upstream-model-/),
      description: '用于验证副本的模型',
      tags: [{ label: '测试', color: '#38bdf8' }],
      icon: { type: 'emoji', char: '🧠' },
      enabled: false,
      accessMode: 'selected',
      allowedUserCount: 1,
      defaultSystemPrompt: '你是测试助手',
      defaultParams: { temperature: 0.4, max_output_tokens: 4096 },
      hardParams: { store: false, custom_gateway_field: true },
      pricing: { input: 1.5, output: 6 },
      allowedEfforts: [{ value: 'medium', description: '中等' }],
      defaultEffort: 'medium',
      replayProviderContext: true,
      defaultWebSearch: true,
      defaultXSearch: true,
      defaultCodeExecution: false,
      sort: 700,
    })
    expect(result.model.id).not.toBe(fixture.modelId)
    expect(result.model.displayName).toHaveLength(MODEL_DISPLAY_NAME_MAX_LENGTH)
    expect(result.model.displayName.endsWith(' 副本')).toBe(true)
    expect(await modelServices.getModelAccess(result.model.id)).toEqual({
      accessMode: 'selected',
      userIds: [fixture.userId],
    })

    await modelServices.updateModelAccess(result.model.id, { accessMode: 'all', userIds: [] })
    expect(await modelServices.getModelAccess(fixture.modelId)).toEqual({
      accessMode: 'selected',
      userIds: [fixture.userId],
    })
  })

  it('允许切换同协议供应商，并原子校验跨协议迁移', async () => {
    const fixture = await createFixture()
    const openAiProviderId = `model-access-target-openai-${fixtureSeq++}`
    const anthropicProviderId = `model-access-target-anthropic-${fixtureSeq++}`
    await dbClient.db.insert(schema.providers).values([
      {
        id: openAiProviderId,
        name: 'Target OpenAI Provider',
        baseUrl: 'https://openai-target.example.test/v1',
        apiKey: 'test-key',
        protocol: 'openai',
      },
      {
        id: anthropicProviderId,
        name: 'Target Anthropic Provider',
        baseUrl: 'https://anthropic-target.example.test',
        apiKey: 'test-key',
        protocol: 'anthropic',
      },
    ])

    expect(
      await modelServices.updateModel(fixture.modelId, { routes: [routeTo(openAiProviderId)] }),
    ).toEqual({ ok: true })
    expect(
      (await modelServices.listAdminModels()).find((model) => model.id === fixture.modelId),
    ).toMatchObject({
      routes: [{ providerId: openAiProviderId, providerName: 'Target OpenAI Provider' }],
    })

    expect(
      await modelServices.updateModel(fixture.modelId, { routes: [routeTo(anthropicProviderId)] }),
    ).toEqual({ ok: false, code: 'provider_protocol_mismatch' })
    const [storedBeforeMigration] = await storedRouting(fixture.modelId)
    expect(storedBeforeMigration).toEqual({ providerId: openAiProviderId, kind: 'responses' })

    expect(
      await modelServices.updateModel(fixture.modelId, {
        routes: [routeTo(anthropicProviderId)],
        kind: 'anthropic',
        defaultParams: { max_output_tokens: 16_000 },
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
      }),
    ).toEqual({ ok: true })
    const [storedAfterMigration] = await storedRouting(fixture.modelId)
    expect(storedAfterMigration).toEqual({
      providerId: anthropicProviderId,
      kind: 'anthropic',
    })

    expect(
      await modelServices.updateModel(fixture.modelId, { routes: [routeTo('missing-provider')] }),
    ).toEqual({ ok: false, code: 'provider_missing' })
    const [afterMissingProvider] = await storedRouting(fixture.modelId)
    expect(afterMissingProvider).toEqual({
      providerId: anthropicProviderId,
      kind: 'anthropic',
    })
  })

  it('removes Web/X Search and code execution settings from newly created Chat models', async () => {
    const fixture = await createFixture()
    const result = await modelServices.createModel({
      routes: [routeTo(fixture.providerId)],
      modelId: `created-chat-${fixtureSeq}`,
      displayName: 'Created Chat model',
      tags: [],
      icon: null,
      groupId: null,
      kind: 'chat',
      enabled: true,
      capabilities: {
        vision: true,
        file_input: true,
        web_search: true,
        x_search: true,
        code_execution: true,
        image_generation: false,
        reasoning: true,
        artifacts: false,
      },
      allowedEfforts: [{ value: 'medium', description: '中等' }],
      replayProviderContext: false,
      defaultWebSearch: true,
      defaultXSearch: true,
      defaultCodeExecution: true,
      defaultParams: { temperature: 0.4, web_search: true, x_search: true },
      sort: 0,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model).toMatchObject({
      capabilities: { web_search: false, x_search: false, code_execution: false },
      defaultWebSearch: false,
      defaultXSearch: false,
      defaultCodeExecution: false,
      defaultParams: { temperature: 0.4 },
    })
    const [stored] = await dbClient.db
      .select({
        capabilities: schema.models.capabilities,
        defaultWebSearch: schema.models.defaultWebSearch,
        defaultXSearch: schema.models.defaultXSearch,
        defaultCodeExecution: schema.models.defaultCodeExecution,
        defaultParams: schema.models.defaultParams,
      })
      .from(schema.models)
      .where(eq(schema.models.id, result.model.id))
    expect(stored).toMatchObject({
      capabilities: { web_search: false, x_search: false, code_execution: false },
      defaultWebSearch: false,
      defaultXSearch: false,
      defaultCodeExecution: false,
      defaultParams: { temperature: 0.4 },
    })
  })

  it('does not expose stale Web/X Search settings from existing Chat records', async () => {
    const fixture = await createFixture({ kind: 'chat' })
    await dbClient.db
      .update(schema.models)
      .set({
        capabilities: {
          vision: false,
          file_input: false,
          web_search: true,
          x_search: true,
          code_execution: false,
          image_generation: false,
          reasoning: false,
          artifacts: false,
        },
        defaultWebSearch: true,
        defaultXSearch: true,
        defaultCodeExecution: false,
        defaultParams: { temperature: 0.6, web_search: true, x_search: true },
      })
      .where(eq(schema.models.id, fixture.modelId))

    const publicModel = (await modelServices.listEnabledModels(fixture.userId)).find(
      (candidate) => candidate.id === fixture.modelId,
    )
    const adminModel = (await modelServices.listAdminModels()).find(
      (candidate) => candidate.id === fixture.modelId,
    )

    expect(publicModel).toMatchObject({
      capabilities: { web_search: false, x_search: false },
      defaultWebSearch: false,
      defaultXSearch: false,
      defaultCodeExecution: false,
      defaultParams: { temperature: 0.6 },
    })
    expect(adminModel).toMatchObject({
      capabilities: { web_search: false, x_search: false },
      defaultWebSearch: false,
      defaultXSearch: false,
      defaultCodeExecution: false,
      defaultParams: { temperature: 0.6 },
    })
  })

  it('rejects a model whose configured icon does not exist', async () => {
    const fixture = await createFixture()
    const result = await modelServices.createModel({
      routes: [routeTo(fixture.providerId)],
      modelId: `missing-icon-${fixtureSeq}`,
      displayName: 'Missing icon model',
      tags: [],
      icon: { type: 'lobe', slug: 'definitely-not-installed' },
      groupId: null,
      kind: 'responses',
      enabled: true,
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
      allowedEfforts: [],
      replayProviderContext: false,
      defaultWebSearch: false,
      defaultXSearch: false,
      defaultCodeExecution: false,
      sort: 0,
    })

    expect(result).toEqual({ ok: false, code: 'icon_missing' })
  })

  it('rejects a model engine that does not match its provider protocol', async () => {
    const fixture = await createFixture()
    const result = await modelServices.createModel({
      routes: [routeTo(fixture.providerId)],
      modelId: 'claude-sonnet-5',
      displayName: 'Mismatched Claude',
      tags: [],
      icon: null,
      groupId: null,
      kind: 'anthropic',
      enabled: true,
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
      allowedEfforts: [],
      replayProviderContext: true,
      defaultWebSearch: false,
      defaultXSearch: false,
      defaultCodeExecution: false,
      sort: 0,
    })

    expect(result).toEqual({ ok: false, code: 'provider_protocol_mismatch' })
  })

  it('requires a visible max_output_tokens default for Anthropic models', async () => {
    const fixture = await createFixture()
    await dbClient.db
      .update(schema.providers)
      .set({ protocol: 'anthropic' })
      .where(eq(schema.providers.id, fixture.providerId))

    const result = await modelServices.createModel({
      routes: [routeTo(fixture.providerId)],
      modelId: 'claude-sonnet-5',
      displayName: 'Claude without max tokens',
      tags: [],
      icon: null,
      groupId: null,
      kind: 'anthropic',
      enabled: true,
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
      allowedEfforts: [],
      replayProviderContext: true,
      defaultWebSearch: false,
      defaultXSearch: false,
      defaultCodeExecution: false,
      sort: 0,
    })

    expect(result).toEqual({ ok: false, code: 'anthropic_max_output_tokens_required' })
  })

  it('rejects an Anthropic manual thinking budget that exhausts the output limit', async () => {
    const fixture = await createFixture()
    await dbClient.db
      .update(schema.providers)
      .set({ protocol: 'anthropic' })
      .where(eq(schema.providers.id, fixture.providerId))

    const result = await modelServices.createModel({
      routes: [routeTo(fixture.providerId)],
      modelId: 'claude-haiku-4-5',
      displayName: 'Claude with invalid thinking budget',
      tags: [],
      icon: null,
      groupId: null,
      kind: 'anthropic',
      enabled: true,
      capabilities: {
        vision: true,
        file_input: true,
        web_search: false,
        x_search: false,
        code_execution: false,
        image_generation: false,
        reasoning: true,
        artifacts: false,
      },
      defaultParams: { max_output_tokens: 4096 },
      hardParams: { thinking: { type: 'enabled', budget_tokens: 8192 } },
      allowedEfforts: [{ value: 'enabled', description: '开启' }],
      defaultEffort: 'enabled',
      replayProviderContext: true,
      defaultWebSearch: false,
      defaultXSearch: false,
      defaultCodeExecution: false,
      sort: 0,
    })

    expect(result).toEqual({ ok: false, code: 'anthropic_thinking_budget_conflict' })
  })

  it('同步与挑选模型使用相同的 GPT 预设，重复同步保留已保存的档位', async () => {
    const { providerId } = await createFixture()
    const provider = dbClient.db
      .select()
      .from(schema.providers)
      .where(eq(schema.providers.id, providerId))
      .get()!
    const modelId = 'gpt-6.3-astra'
    vi.stubGlobal('fetch', async () => Response.json({ data: [{ id: modelId }] }))
    const instances = () =>
      dbClient.db.select().from(schema.models).where(eq(schema.models.modelId, modelId)).all()

    expect(await providerServices.syncProviderModels(provider)).toMatchObject({ added: 1 })
    const first = instances()[0]!
    expect(first.defaultEffort).toBe('medium')
    await modelServices.updateModel(first.id, { defaultEffort: 'max' })
    expect(await providerServices.syncProviderModels(provider)).toMatchObject({ added: 0 })
    expect(instances()[0]?.defaultEffort).toBe('max')

    await providerServices.importProviderModels(provider, [modelId])
    const copy = instances().find((item) => item.id !== first.id)!
    expect(copy.defaultEffort).toBe('medium')
    expect(copy.allowedEfforts).toEqual(first.allowedEfforts)
    expect(copy.hardParams).toEqual(first.hardParams)
  })

  it('Gemini 同步保留已有接口，挑选同一型号可添加另一种接口', async () => {
    const { providerId } = await createFixture({ kind: 'gemini', protocol: 'gemini' })
    const provider = dbClient.db
      .select()
      .from(schema.providers)
      .where(eq(schema.providers.id, providerId))
      .get()!
    const modelId = 'gemini-4-hydrogen'
    vi.stubGlobal('fetch', async () => Response.json({ models: [{ name: 'models/' + modelId }] }))

    expect(
      await providerServices.syncProviderModels(provider, 'gemini_generate_content'),
    ).toMatchObject({ added: 1 })
    expect(await providerServices.syncProviderModels(provider)).toMatchObject({ added: 0 })
    await providerServices.importProviderModels(provider, [modelId])
    const instances = dbClient.db
      .select()
      .from(schema.models)
      .where(eq(schema.models.modelId, modelId))
      .all()
    expect(instances).toHaveLength(2)
    expect(instances.find((m) => m.kind === 'gemini_generate_content')).toMatchObject({
      hardParams: { generationConfig: { thinkingConfig: { includeThoughts: true } } },
      defaultCodeExecution: true,
    })
    expect(instances.find((m) => m.kind === 'gemini')).toMatchObject({
      hardParams: { generation_config: { thinking_summaries: 'auto' } },
    })
  })

  it('does not import a catalog fetched from stale provider connection settings', async () => {
    const fixture = await createFixture()
    const [provider] = await dbClient.db
      .select()
      .from(schema.providers)
      .where(eq(schema.providers.id, fixture.providerId))
      .limit(1)
    if (!provider) throw new Error('provider fixture missing')

    let resolveFetch!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockReturnValue(
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
      ),
    )
    const syncPromise = providerServices.syncProviderModels(provider)
    await dbClient.db
      .update(schema.providers)
      .set({ baseUrl: 'https://changed.example.test/v1' })
      .where(eq(schema.providers.id, provider.id))
    resolveFetch(
      new Response(JSON.stringify({ data: [{ id: 'catalog-model-from-stale-provider' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    await expect(syncPromise).rejects.toBeInstanceOf(
      providerServices.ProviderConnectionChangedError,
    )
    const inserted = await dbClient.db
      .select()
      .from(schema.models)
      .where(eq(schema.models.modelId, 'catalog-model-from-stale-provider'))
    expect(inserted).toEqual([])
  })

  it('normalizes legacy model tags and safely preserves custom colors', async () => {
    const fixture = await createFixture()
    await dbClient.db
      .update(schema.models)
      .set({
        tags: [
          ' 内测 ',
          { label: '推荐', color: '#ABCDEF' },
          { label: '安全回退', color: 'not-a-color' },
        ],
      })
      .where(eq(schema.models.id, fixture.modelId))

    const model = (await modelServices.listEnabledModels(fixture.userId)).find(
      (candidate) => candidate.id === fixture.modelId,
    )

    expect(model?.tags).toEqual([
      { label: '内测', color: null },
      { label: '推荐', color: '#abcdef' },
      { label: '安全回退', color: null },
    ])
  })

  it('keeps existing and newly inserted models available to all users by default', async () => {
    const fixture = await createFixture()

    const adminModels = await modelServices.listEnabledModels(fixture.adminId)
    const userModels = await modelServices.listEnabledModels(fixture.userId)
    expect(adminModels.some((model) => model.id === fixture.modelId)).toBe(true)
    expect(userModels.some((model) => model.id === fixture.modelId)).toBe(true)
    expect(await modelServices.getRunnableModel(fixture.modelId, fixture.adminId)).not.toBeNull()
    expect(await modelServices.getRunnableModel(fixture.modelId, fixture.userId)).not.toBeNull()
    expect(await modelServices.getModelAccess(fixture.modelId)).toEqual({
      accessMode: 'all',
      userIds: [],
    })
  })

  it('does not grant administrators an implicit user-side bypass', async () => {
    const fixture = await createFixture()
    const updated = await modelServices.updateModelAccess(fixture.modelId, {
      accessMode: 'selected',
      userIds: [fixture.userId],
    })

    expect(updated).toEqual({
      ok: true,
      access: { accessMode: 'selected', userIds: [fixture.userId] },
    })
    expect(await modelServices.getRunnableModel(fixture.modelId, fixture.userId)).not.toBeNull()
    expect(await modelServices.getRunnableModel(fixture.modelId, fixture.adminId)).toBeNull()
    expect(
      (await modelServices.listEnabledModels(fixture.adminId)).some(
        (model) => model.id === fixture.modelId,
      ),
    ).toBe(false)

    const adminModel = (await modelServices.listAdminModels()).find(
      (model) => model.id === fixture.modelId,
    )
    expect(adminModel).toMatchObject({ accessMode: 'selected', allowedUserCount: 1 })
  })

  it('keeps global model and provider switches above the preserved user policy', async () => {
    const fixture = await createFixture()
    await modelServices.updateModelAccess(fixture.modelId, {
      accessMode: 'selected',
      userIds: [fixture.userId],
    })

    await dbClient.db
      .update(schema.models)
      .set({ enabled: false })
      .where(eq(schema.models.id, fixture.modelId))
    expect(await modelServices.getRunnableModel(fixture.modelId, fixture.userId)).toBeNull()
    await dbClient.db
      .update(schema.models)
      .set({ enabled: true })
      .where(eq(schema.models.id, fixture.modelId))

    await dbClient.db
      .update(schema.providers)
      .set({ enabled: false })
      .where(eq(schema.providers.id, fixture.providerId))
    expect(await modelServices.getRunnableModel(fixture.modelId, fixture.userId)).toBeNull()
    await dbClient.db
      .update(schema.providers)
      .set({ enabled: true })
      .where(eq(schema.providers.id, fixture.providerId))

    expect(await modelServices.getRunnableModel(fixture.modelId, fixture.userId)).not.toBeNull()
    expect(await modelServices.getModelAccess(fixture.modelId)).toEqual({
      accessMode: 'selected',
      userIds: [fixture.userId],
    })
  })

  it('rejects unknown users without partially changing the access policy', async () => {
    const fixture = await createFixture()
    const result = await modelServices.updateModelAccess(fixture.modelId, {
      accessMode: 'selected',
      userIds: [fixture.userId, 'deleted-user'],
    })

    expect(result).toEqual({
      ok: false,
      code: 'unknown_users',
      unknownUserIds: ['deleted-user'],
    })
    expect(await modelServices.getModelAccess(fixture.modelId)).toEqual({
      accessMode: 'all',
      userIds: [],
    })
    const rows = await dbClient.db
      .select()
      .from(schema.modelUserAccess)
      .where(eq(schema.modelUserAccess.modelId, fixture.modelId))
    expect(rows).toEqual([])
  })

  it('replaces the full list, preserves deny-all, and clears rows when switching to all', async () => {
    const fixture = await createFixture()
    await modelServices.updateModelAccess(fixture.modelId, {
      accessMode: 'selected',
      userIds: [fixture.adminId, fixture.userId],
    })
    await modelServices.updateModelAccess(fixture.modelId, {
      accessMode: 'selected',
      userIds: [fixture.userId],
    })
    expect(await modelServices.getModelAccess(fixture.modelId)).toEqual({
      accessMode: 'selected',
      userIds: [fixture.userId],
    })

    await modelServices.updateModelAccess(fixture.modelId, {
      accessMode: 'selected',
      userIds: [],
    })
    expect(await modelServices.getRunnableModel(fixture.modelId, fixture.userId)).toBeNull()
    expect(await modelServices.getModelAccess(fixture.modelId)).toEqual({
      accessMode: 'selected',
      userIds: [],
    })

    // all 模式会先忽略客户端残留名单，因此其中的未知 ID 也不会阻止清空关联行。
    await modelServices.updateModelAccess(fixture.modelId, {
      accessMode: 'all',
      userIds: ['deleted-user'],
    })
    expect(await modelServices.getModelAccess(fixture.modelId)).toEqual({
      accessMode: 'all',
      userIds: [],
    })
    expect(await modelServices.getRunnableModel(fixture.modelId, fixture.adminId)).not.toBeNull()
    const rows = await dbClient.db
      .select()
      .from(schema.modelUserAccess)
      .where(eq(schema.modelUserAccess.modelId, fixture.modelId))
    expect(rows).toEqual([])
  })

  it('cascades deleted users and models without turning selected mode into all', async () => {
    const fixture = await createFixture()
    await modelServices.updateModelAccess(fixture.modelId, {
      accessMode: 'selected',
      userIds: [fixture.userId],
    })

    await dbClient.db.delete(schema.users).where(eq(schema.users.id, fixture.userId))
    expect(await modelServices.getModelAccess(fixture.modelId)).toEqual({
      accessMode: 'selected',
      userIds: [],
    })
    expect(await modelServices.getRunnableModel(fixture.modelId, fixture.adminId)).toBeNull()

    await dbClient.db.delete(schema.models).where(eq(schema.models.id, fixture.modelId))
    const rows = await dbClient.db
      .select()
      .from(schema.modelUserAccess)
      .where(eq(schema.modelUserAccess.modelId, fixture.modelId))
    expect(rows).toEqual([])
  })

  it('stores a selection larger than one insert batch', async () => {
    const fixture = await createFixture()
    const userIds = Array.from(
      { length: 251 },
      (_, index) => `model-access-batch-user-${fixtureSeq}-${index}`,
    )
    for (let offset = 0; offset < userIds.length; offset += 100) {
      await dbClient.db.insert(schema.users).values(
        userIds.slice(offset, offset + 100).map((id) => ({
          id,
          username: id,
          passwordHash: 'hash',
        })),
      )
    }

    const result = await modelServices.updateModelAccess(fixture.modelId, {
      accessMode: 'selected',
      userIds,
    })

    expect(result.ok).toBe(true)
    expect((await modelServices.getModelAccess(fixture.modelId))?.userIds).toHaveLength(251)
    const adminModel = (await modelServices.listAdminModels()).find(
      (model) => model.id === fixture.modelId,
    )
    expect(adminModel?.allowedUserCount).toBe(251)
  })

  it('uses the same user filter for the title-model text fallback', async () => {
    const fixture = await createFixture({ sort: -1_000_000 })
    await modelServices.updateModelAccess(fixture.modelId, {
      accessMode: 'selected',
      userIds: [fixture.userId],
    })

    expect((await modelServices.getFirstRunnableTextModel(fixture.userId))?.model.id).toBe(
      fixture.modelId,
    )
    expect((await modelServices.getFirstRunnableTextModel(fixture.adminId))?.model.id).not.toBe(
      fixture.modelId,
    )
  })
})
