import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

let tmpDir: string
let dbClient: typeof import('../db/client')
let schema: typeof import('../db/schema')
let stats: typeof import('./stats')

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
let uniqueId = 0

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'happychat-stats-'))
  process.env.NODE_ENV = 'test'
  process.env.DATA_DIR = tmpDir
  process.env.DATABASE_URL = join(tmpDir, 'happychat-test.db')
  process.env.SESSION_SECRET = 'test-session-secret-stats'

  vi.resetModules()
  const migration = await import('../db/migrate')
  dbClient = await import('../db/client')
  schema = await import('../db/schema')
  stats = await import('./stats')
  migration.runMigrations()
})

afterAll(() => {
  dbClient?.sqlite.close()
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
})

async function insertUsageLog(
  createdAt: number,
  values: Partial<typeof schema.usageLogs.$inferInsert> = {},
) {
  await dbClient.db.insert(schema.usageLogs).values({ ...values, createdAt: new Date(createdAt) })
}

/** 统计会以当前时刻截断进行中的窗口；用固定时钟让测试数据的时间语义稳定。 */
async function atTime<T>(now: number, run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  try {
    return await run()
  } finally {
    vi.useRealTimers()
  }
}

async function insertUser(lastLoginAt?: number) {
  const [user] = await dbClient.db
    .insert(schema.users)
    .values({
      username: `stats_user_${Date.now()}_${uniqueId++}`,
      passwordHash: 'test-password-hash',
      lastLoginAt: lastLoginAt === undefined ? null : new Date(lastLoginAt),
    })
    .returning()
  if (!user) throw new Error('failed to insert test user')
  return user
}

async function insertProvider(name: string) {
  const [provider] = await dbClient.db
    .insert(schema.providers)
    .values({
      name,
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'test-api-key',
    })
    .returning()
  if (!provider) throw new Error('failed to insert test provider')
  return provider
}

describe('stats time buckets', () => {
  it('groups multiple usage logs into the same day bucket', async () => {
    const dayStart = Date.UTC(2026, 5, 17)
    await insertUsageLog(dayStart + HOUR_MS)
    await insertUsageLog(dayStart + 2 * HOUR_MS)
    await insertUsageLog(dayStart + 10 * HOUR_MS)
    await insertUsageLog(dayStart + DAY_MS + HOUR_MS)

    const analytics = await stats.getAnalytics({
      bucket: 'day',
      from: dayStart,
      to: dayStart + 2 * DAY_MS,
    })

    expect(analytics.series.map((p) => ({ ts: p.ts, requests: p.requests }))).toEqual([
      { ts: dayStart, requests: 3 },
      { ts: dayStart + DAY_MS, requests: 1 },
    ])
  })

  it('groups overview health data into the same hour bucket', async () => {
    const hourStart = Date.UTC(2026, 5, 19, 8)
    await insertUsageLog(hourStart + 5 * 60_000)
    await insertUsageLog(hourStart + 45 * 60_000)
    await insertUsageLog(hourStart + HOUR_MS + 5 * 60_000)

    const overview = await stats.getOverview({
      bucket: 'hour',
      from: hourStart,
      to: hourStart + 2 * HOUR_MS,
    })

    expect(overview.healthTimeline.map((p) => ({ ts: p.ts, requests: p.requests }))).toEqual([
      { ts: hourStart, requests: 2 },
      { ts: hourStart + HOUR_MS, requests: 1 },
    ])
  })

  it('aggregates and returns cache writes independently from cache reads', async () => {
    const hourStart = Date.UTC(2027, 0, 5, 8)
    await insertUsageLog(hourStart + 10_000, {
      inputTokens: 1_000,
      cacheWriteTokens: 600,
      cachedTokens: 300,
      outputTokens: 100,
      totalTokens: 1_100,
    })

    const analytics = await stats.getAnalytics({
      bucket: 'hour',
      from: hourStart,
      to: hourStart + HOUR_MS,
    })
    const events = await stats.listUsageEvents({ from: hourStart, to: hourStart + HOUR_MS })

    expect(analytics.series).toEqual([
      expect.objectContaining({
        inputTokens: 1_000,
        cacheWriteTokens: 600,
        cachedTokens: 300,
      }),
    ])
    expect(events.items[0]).toEqual(
      expect.objectContaining({ cacheWriteTokens: 600, cachedTokens: 300 }),
    )
  })
})

describe('user stats usage time', () => {
  it('uses usage log time when account lastLoginAt has never been written', async () => {
    const usageAt = Date.UTC(2026, 5, 21, 1, 35, 51)
    const user = await insertUser()
    await insertUsageLog(usageAt, { userId: user.id, modelLabel: 'gpt-5.5', totalTokens: 39430 })

    const [stat] = await stats.getUserStats({ userId: user.id })

    expect(stat?.lastUsageAt).toBe(usageAt)
  })

  it('uses the latest matching usage log instead of an older login time', async () => {
    const loginAt = Date.UTC(2026, 5, 24, 15, 44, 41)
    const firstUsageAt = Date.UTC(2026, 5, 26, 13, 48, 0)
    const latestUsageAt = Date.UTC(2026, 5, 26, 15, 5, 30)
    const user = await insertUser(loginAt)
    await insertUsageLog(firstUsageAt, {
      userId: user.id,
      modelLabel: 'gpt-5.5',
      totalTokens: 43026,
    })
    await insertUsageLog(latestUsageAt, {
      userId: user.id,
      modelLabel: 'gpt-5.5',
      totalTokens: 26722,
    })

    const [stat] = await stats.getUserStats({ userId: user.id })

    expect(stat?.lastUsageAt).toBe(latestUsageAt)
  })
})

describe('usage event duration', () => {
  it('returns raw reasoning effort, first-token latency and post-first-token speed', async () => {
    const user = await insertUser()
    const [conversation] = await dbClient.db
      .insert(schema.conversations)
      .values({ userId: user.id })
      .returning()
    if (!conversation) throw new Error('failed to insert test conversation')

    const startedAt = Date.UTC(2026, 6, 1, 8, 0, 0)
    const finishedAt = startedAt + 5_400
    const [run] = await dbClient.db
      .insert(schema.runs)
      .values({
        conversationId: conversation.id,
        userId: user.id,
        state: 'completed',
        requestParams: { reasoning_effort: 'high' },
        startedAt: new Date(startedAt),
        finishedAt: new Date(finishedAt),
      })
      .returning()
    if (!run) throw new Error('failed to insert test run')

    await dbClient.db.insert(schema.runEvents).values({
      runId: run.id,
      sequenceNumber: 7,
      type: 'response.output_text.delta',
      data: { delta: '首字' },
      createdAt: new Date(startedAt + 2_000),
    })
    await insertUsageLog(finishedAt, {
      userId: user.id,
      runId: run.id,
      outputTokens: 170,
      totalTokens: 170,
      upstreamResponseLatencyMs: 1_250,
    })

    const result = await stats.listUsageEvents({ userId: user.id })

    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.durationMs).toBe(5_400)
    expect(result.items[0]?.reasoningEffort).toBe('high')
    expect(result.items[0]?.upstreamResponseLatencyMs).toBe(1_250)
    expect(result.items[0]?.firstTokenLatencyMs).toBe(2_000)
    expect(result.items[0]?.generationTokensPerSecond).toBe(50)
  })

  it('returns null when an audit log has neither snapshots nor an associated run', async () => {
    const user = await insertUser()
    await insertUsageLog(Date.UTC(2026, 6, 1, 9), { userId: user.id })

    const result = await stats.listUsageEvents({ userId: user.id })

    expect(result.items[0]?.durationMs).toBeNull()
    expect(result.items[0]?.reasoningEffort).toBeNull()
    expect(result.items[0]?.upstreamResponseLatencyMs).toBeNull()
    expect(result.items[0]?.firstTokenLatencyMs).toBeNull()
    expect(result.items[0]?.generationTokensPerSecond).toBeNull()
  })
})

describe('usage event outcomes', () => {
  it('filters mutually exclusive visible results while keeping the legacy success filter', async () => {
    const user = await insertUser()
    const start = Date.UTC(2026, 6, 1, 10)
    const fixtures = [
      { outcome: 'completed', terminalReason: null, result: 'completed', success: true },
      {
        outcome: 'incomplete',
        terminalReason: 'max_output_tokens',
        result: 'incomplete',
        success: true,
      },
      { outcome: 'failed', terminalReason: 'refusal', result: 'refused', success: false },
      {
        outcome: 'failed',
        terminalReason: 'content_filter',
        result: 'filtered',
        success: false,
      },
      { outcome: 'failed', terminalReason: 'rate_limit_error', result: 'failed', success: false },
      { outcome: 'canceled', terminalReason: 'user_cancelled', result: 'canceled', success: true },
      {
        outcome: 'interrupted',
        terminalReason: 'server_restart',
        result: 'interrupted',
        success: true,
      },
    ] as const

    for (const [index, fixture] of fixtures.entries()) {
      await insertUsageLog(start + index, {
        userId: user.id,
        outcome: fixture.outcome,
        terminalReason: fixture.terminalReason,
        success: fixture.success,
      })
    }

    for (const fixture of fixtures) {
      const result = await stats.listUsageEvents({ userId: user.id, result: fixture.result })
      expect(result.items).toHaveLength(1)
      expect(result.items[0]).toEqual(
        expect.objectContaining({
          outcome: fixture.outcome,
          terminalReason: fixture.terminalReason,
          result: fixture.result,
        }),
      )
    }

    const legacyFailures = await stats.listUsageEvents({ userId: user.id, success: false })
    expect(legacyFailures.items.map((item) => item.result).sort()).toEqual([
      'failed',
      'filtered',
      'refused',
    ])
  })

  it('retains request metrics and terminal details after the conversation is deleted', async () => {
    const user = await insertUser()
    const [conversation] = await dbClient.db
      .insert(schema.conversations)
      .values({ userId: user.id })
      .returning()
    if (!conversation) throw new Error('failed to insert test conversation')

    const [run] = await dbClient.db
      .insert(schema.runs)
      .values({ conversationId: conversation.id, userId: user.id, state: 'failed' })
      .returning()
    if (!run) throw new Error('failed to insert test run')

    await insertUsageLog(Date.UTC(2026, 6, 1, 11), {
      userId: user.id,
      runId: run.id,
      conversationId: conversation.id,
      outcome: 'failed',
      terminalReason: 'refusal',
      success: false,
      outputTokens: 170,
      totalTokens: 170,
      reasoningEffort: 'high',
      durationMs: 5_400,
      firstTokenLatencyMs: 2_000,
    })
    await dbClient.db
      .delete(schema.conversations)
      .where(eq(schema.conversations.id, conversation.id))

    const result = await stats.listUsageEvents({ userId: user.id })
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toEqual(
      expect.objectContaining({
        runId: null,
        conversationId: conversation.id,
        outcome: 'failed',
        terminalReason: 'refusal',
        result: 'refused',
        reasoningEffort: 'high',
        durationMs: 5_400,
        firstTokenLatencyMs: 2_000,
        generationTokensPerSecond: 50,
      }),
    )
  })
})

describe('usage event provider labels', () => {
  it('uses the current provider name while the provider still exists', async () => {
    const provider = await insertProvider('Original Provider')
    await insertUsageLog(Date.UTC(2026, 6, 2, 8), {
      providerId: provider.id,
      providerLabel: provider.name,
    })

    await dbClient.db
      .update(schema.providers)
      .set({ name: 'Renamed Provider' })
      .where(eq(schema.providers.id, provider.id))

    const result = await stats.listUsageEvents({ providerId: provider.id })

    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.providerLabel).toBe('Renamed Provider')
  })

  it('falls back to the usage log snapshot after the provider is deleted', async () => {
    const user = await insertUser()
    const provider = await insertProvider('Deleted Provider')
    await insertUsageLog(Date.UTC(2026, 6, 2, 9), {
      userId: user.id,
      providerId: provider.id,
      providerLabel: provider.name,
    })

    await dbClient.db
      .update(schema.usageLogs)
      .set({ providerId: null })
      .where(eq(schema.usageLogs.providerId, provider.id))
    await dbClient.db.delete(schema.providers).where(eq(schema.providers.id, provider.id))

    const result = await stats.listUsageEvents({ userId: user.id })

    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.providerId).toBeNull()
    expect(result.items[0]?.providerLabel).toBe('Deleted Provider')
  })
})

describe('cache-write cost integration', () => {
  it('uses cache-write pricing across overview, analytics, user stats and events', async () => {
    const hourStart = Date.UTC(2027, 0, 6, 8)
    const user = await insertUser()
    const provider = await insertProvider('Cache Cost Provider')
    const [model] = await dbClient.db
      .insert(schema.models)
      .values({
        modelId: `cache-cost-model-${uniqueId++}`,
        displayName: 'Cache Cost Model',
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
        pricing: { input: 2.5, cacheWriteInput: 3.125, cachedInput: 0.25, output: 10 },
      })
      .returning()
    if (!model) throw new Error('failed to insert test model')

    await insertUsageLog(hourStart + 10_000, {
      userId: user.id,
      providerId: provider.id,
      modelId: model.id,
      pricingSnapshot: model.pricing,
      inputTokens: 1_000_000,
      cacheWriteTokens: 300_000,
      cachedTokens: 200_000,
      outputTokens: 500_000,
      totalTokens: 1_500_000,
    })
    const filter = { from: hourStart, to: hourStart + HOUR_MS, userId: user.id }

    const [overview, analytics, userStats, events] = await Promise.all([
      stats.getOverview(filter),
      stats.getAnalytics({ ...filter, bucket: 'hour' }),
      stats.getUserStats(filter),
      stats.listUsageEvents(filter),
    ])

    expect(overview.totals.cost).toBeCloseTo(7.2375, 6)
    expect(analytics.series[0]?.cost).toBeCloseTo(7.2375, 6)
    expect(userStats[0]?.cost).toBeCloseTo(7.2375, 6)
    expect(events.items[0]?.cost).toBeCloseTo(7.2375, 6)
    expect(events.items[0]?.modelDisplayName).toBe('Cache Cost Model')
  })
})

describe('historical cost snapshots', () => {
  it('combines frozen image bills and legacy token bills without dropping either group', async () => {
    const hourStart = Date.UTC(2027, 0, 8, 8)
    const user = await insertUser()
    const pricingSnapshot = { input: 2, output: 8 }
    await insertUsageLog(hourStart, {
      userId: user.id,
      pricingSnapshot,
      inputTokens: 1_000_000,
      outputTokens: 500_000,
    })
    await insertUsageLog(hourStart + 1, {
      userId: user.id,
      pricingSnapshot,
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      costUsd: 0.1,
      generatedImageCount: 2,
    })
    await insertUsageLog(hourStart + 2, {
      userId: user.id,
      pricingSnapshot,
      inputTokens: 1_000_000,
      costUsd: 0,
    })
    const filter = { userId: user.id, from: hourStart, to: hourStart + HOUR_MS }
    const overview = await stats.getOverview(filter)
    const analytics = await stats.getAnalytics({ ...filter, bucket: 'hour' })
    const users = await stats.getUserStats(filter)
    expect(overview.totals.cost).toBeCloseTo(6.1)
    expect(analytics.series[0]?.cost).toBeCloseTo(6.1)
    expect(analytics.models[0]?.cost).toBeCloseTo(6.1)
    expect(analytics.providers[0]?.cost).toBeCloseTo(6.1)
    expect(users[0]?.cost).toBeCloseTo(6.1)
    expect(users[0]?.imageGenerations).toBe(1)
  })
  it('keeps past costs stable across price changes and model deletion', async () => {
    const hourStart = Date.UTC(2027, 0, 7, 8)
    const user = await insertUser()
    const provider = await insertProvider('Snapshot Cost Provider')
    const initialPricing = { input: 2, output: 8 }
    const updatedPricing = { input: 20, output: 80 }
    const modelLabel = `snapshot-cost-model-${uniqueId++}`
    const [model] = await dbClient.db
      .insert(schema.models)
      .values({
        modelId: modelLabel,
        displayName: 'Snapshot Cost Model',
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
        pricing: initialPricing,
      })
      .returning()
    if (!model) throw new Error('failed to insert snapshot cost model')

    const usage = {
      userId: user.id,
      providerId: provider.id,
      modelId: model.id,
      modelLabel,
      modelDisplayName: 'Snapshot Cost Model',
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      totalTokens: 1_500_000,
    }
    await insertUsageLog(hourStart + 10_000, {
      ...usage,
      pricingSnapshot: initialPricing,
    })

    await dbClient.db
      .update(schema.models)
      .set({ pricing: updatedPricing, displayName: 'Renamed Snapshot Cost Model' })
      .where(eq(schema.models.id, model.id))

    const historicalFilter = {
      from: hourStart,
      to: hourStart + 5 * 60_000,
      userId: user.id,
    }
    const [historicalOverview, historicalAnalytics, historicalUsers, historicalEvents] =
      await Promise.all([
        stats.getOverview(historicalFilter),
        stats.getAnalytics({ ...historicalFilter, bucket: 'hour' }),
        stats.getUserStats(historicalFilter),
        stats.listUsageEvents(historicalFilter),
      ])

    for (const cost of [
      historicalOverview.totals.cost,
      historicalAnalytics.series[0]?.cost,
      historicalUsers[0]?.cost,
      historicalEvents.items[0]?.cost,
    ]) {
      expect(cost).toBeCloseTo(6, 6)
    }
    expect(historicalEvents.items[0]?.modelDisplayName).toBe('Snapshot Cost Model')

    await insertUsageLog(hourStart + 10 * 60_000, {
      ...usage,
      pricingSnapshot: updatedPricing,
    })
    await dbClient.db.delete(schema.models).where(eq(schema.models.id, model.id))

    const fullFilter = { from: hourStart, to: hourStart + HOUR_MS, userId: user.id }
    const [overview, analytics, userStats, events] = await Promise.all([
      stats.getOverview(fullFilter),
      stats.getAnalytics({ ...fullFilter, bucket: 'hour' }),
      stats.getUserStats(fullFilter),
      stats.listUsageEvents(fullFilter),
    ])

    for (const cost of [overview.totals.cost, analytics.series[0]?.cost, userStats[0]?.cost]) {
      expect(cost).toBeCloseTo(66, 6)
    }
    expect(events.items[0]?.cost).toBeCloseTo(60, 6)
    expect(events.items[1]?.cost).toBeCloseTo(6, 6)
    expect(userStats[0]?.topModels).toEqual([{ model: modelLabel, calls: 2 }])
    expect(analytics.models).toEqual([
      expect.objectContaining({ id: null, label: 'Snapshot Cost Model', requests: 2, cost: 66 }),
    ])
    expect(analytics.providers).toEqual([
      expect.objectContaining({ id: provider.id, requests: 2, cost: 66 }),
    ])

    const persistedLogs = await dbClient.db
      .select({
        modelId: schema.usageLogs.modelId,
        modelDisplayName: schema.usageLogs.modelDisplayName,
        pricingSnapshot: schema.usageLogs.pricingSnapshot,
      })
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.userId, user.id))
      .orderBy(schema.usageLogs.createdAt)
    expect(persistedLogs).toEqual([
      {
        modelId: null,
        modelDisplayName: 'Snapshot Cost Model',
        pricingSnapshot: initialPricing,
      },
      {
        modelId: null,
        modelDisplayName: 'Snapshot Cost Model',
        pricingSnapshot: updatedPricing,
      },
    ])
  })
})

describe('admin dashboard summaries', () => {
  it('compares adjacent windows without counting the boundary twice and ignores missing timings', async () => {
    const start = Date.UTC(2027, 2, 1)
    const user = await insertUser()
    await insertUsageLog(start - HOUR_MS, { userId: user.id, totalTokens: 50 })
    await insertUsageLog(start - 1, { userId: user.id, totalTokens: 75 })
    await insertUsageLog(start, {
      userId: user.id,
      totalTokens: 200,
      durationMs: 4000,
      firstTokenLatencyMs: 800,
    })
    await insertUsageLog(start + 1, { userId: user.id, totalTokens: 300, durationMs: 6000 })
    const result = await atTime(start + DAY_MS, () =>
      stats.getOverview({
        userId: user.id,
        from: start,
        to: start + HOUR_MS - 1,
      }),
    )
    expect(result.previous).toEqual({
      requests: 2,
      tokens: 125,
      cost: 0,
      billedCost: 0,
      activeUsers: 1,
    })
    expect(result.totals).toEqual(
      expect.objectContaining({
        requests: 2,
        tokens: 500,
        activeUsers: 1,
        avgDurationMs: 5000,
        avgFirstTokenLatencyMs: 800,
      }),
    )
    expect((await stats.getOverview({ userId: user.id })).previous).toBeNull()
  })

  it('compares an ongoing window with the same elapsed part of the previous window', async () => {
    const start = Date.UTC(2027, 4, 1)
    const user = await insertUser()
    await insertUsageLog(start - DAY_MS + 4 * HOUR_MS, { userId: user.id, totalTokens: 40 })
    await insertUsageLog(start - 5 * HOUR_MS, { userId: user.id, totalTokens: 60 })
    await insertUsageLog(start + HOUR_MS, { userId: user.id, totalTokens: 100 })
    const result = await atTime(start + 10 * HOUR_MS, () =>
      stats.getOverview({
        userId: user.id,
        from: start,
        to: start + DAY_MS - 1,
      }),
    )
    expect(result.totals.requests).toBe(1)
    expect(result.previous).toEqual(expect.objectContaining({ requests: 1, tokens: 40 }))
  })

  it('keeps outcome categories exclusive and applies request-kind filters to all breakdowns', async () => {
    const user = await insertUser()
    const start = Date.UTC(2027, 3, 1)
    const base = {
      userId: user.id,
      modelLabel: 'dashboard-test',
      providerLabel: 'Example',
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      pricingSnapshot: { input: 2, output: 8 },
    }
    await insertUsageLog(start, { ...base, kind: 'title', outcome: 'completed', success: true })
    await insertUsageLog(start + 1, {
      ...base,
      outcome: 'failed',
      terminalReason: 'refusal',
      success: false,
    })
    await insertUsageLog(start + 2, {
      ...base,
      outcome: 'failed',
      terminalReason: 'content_filter',
      success: false,
    })
    await insertUsageLog(start + 3, { ...base, outcome: 'canceled', success: true })
    const filter = { userId: user.id, from: start, to: start + 10, kind: 'chat' as const }
    const overview = await stats.getOverview(filter)
    expect(overview.totals).toEqual(expect.objectContaining({ requests: 3, failedRequests: 2 }))
    expect(overview.outcomes).toEqual(
      expect.arrayContaining([
        { result: 'refused', count: 1 },
        { result: 'filtered', count: 1 },
        { result: 'canceled', count: 1 },
      ]),
    )
    expect(overview.outcomes.reduce((sum, row) => sum + row.count, 0)).toBe(3)
    const analytics = await stats.getAnalytics(filter)
    expect(analytics.series[0]).toEqual(expect.objectContaining({ requests: 3, totalTokens: 450 }))
    for (const rows of [analytics.models, analytics.providers]) {
      expect(rows).toHaveLength(1)
      expect(rows[0]).toEqual(
        expect.objectContaining({ requests: 3, totalTokens: 450, failedRequests: 2 }),
      )
      expect(rows[0]!.cost).toBeCloseTo(overview.totals.cost)
    }
  })
})
