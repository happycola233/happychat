import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

let tmpDir: string
let dbClient: typeof import('../db/client')
let schema: typeof import('../db/schema')
let manager: typeof import('./manager')

beforeAll(async () => {
  const tempRoot = fileURLToPath(new URL('../../.tmp/', import.meta.url))
  mkdirSync(tempRoot, { recursive: true })
  tmpDir = mkdtempSync(join(tempRoot, 'happychat-manager-'))
  process.env.NODE_ENV = 'test'
  process.env.DATA_DIR = tmpDir
  process.env.DATABASE_URL = join(tmpDir, 'happychat-test.db')
  process.env.SESSION_SECRET = 'test-session-secret-manager'

  vi.resetModules()
  const migration = await import('../db/migrate')
  dbClient = await import('../db/client')
  schema = await import('../db/schema')
  manager = await import('./manager')
  migration.runMigrations()
})

afterAll(() => {
  dbClient?.sqlite.close()
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
})

describe('recoverInterruptedRuns', () => {
  it('clears an untrusted replay context left by an interrupted finalization', async () => {
    const [user] = await dbClient.db
      .insert(schema.users)
      .values({ username: 'manager-user', passwordHash: 'hash' })
      .returning()
    const [provider] = await dbClient.db
      .insert(schema.providers)
      .values({ name: 'Manager provider', baseUrl: 'https://example.test/v1', apiKey: 'key' })
      .returning()
    if (!user || !provider) throw new Error('Failed to create manager fixtures')
    const [model] = await dbClient.db
      .insert(schema.models)
      .values({
        modelId: 'gpt-manager',
        displayName: 'Manager model',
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
        allowedEfforts: ['medium'],
        defaultEffort: 'medium',
      })
      .returning()
    if (!model) throw new Error('Failed to create manager model')
    const [conversation] = await dbClient.db
      .insert(schema.conversations)
      .values({ userId: user.id, modelId: model.id })
      .returning()
    if (!conversation) throw new Error('Failed to create manager conversation')
    const [message] = await dbClient.db
      .insert(schema.messages)
      .values({
        conversationId: conversation.id,
        role: 'assistant',
        status: 'streaming',
        modelId: model.id,
        content: [],
        providerReplayContext: {
          version: 1,
          source: {
            providerId: provider.id,
            providerBaseUrl: provider.baseUrl,
            upstreamModelId: model.modelId,
          },
          reasoningContext: null,
          items: [{ type: 'reasoning', encrypted_content: 'opaque-interrupted-ciphertext' }],
        },
      })
      .returning()
    if (!message) throw new Error('Failed to create manager message')
    const startedAt = new Date(Date.now() - 5_000)
    const [run] = await dbClient.db
      .insert(schema.runs)
      .values({
        conversationId: conversation.id,
        userId: user.id,
        assistantMessageId: message.id,
        modelId: model.id,
        state: 'running',
        requestParams: { reasoning_effort: 'medium' },
        startedAt,
        // 生成中的 run 总有进度快照，恢复时据此得知最后尝试的供应商。
        progress: {
          phase: 'streaming',
          attempt: 1,
          maxAttempts: 1,
          requestStartedAt: startedAt.getTime(),
          updatedAt: startedAt.getTime(),
          nextRetryAt: null,
          upstreamResponseLatencyMs: null,
          modelLabel: model.modelId,
          modelDisplayName: model.displayName,
          providerId: provider.id,
          providerLabel: provider.name,
        },
      })
      .returning()
    if (!run) throw new Error('Failed to create manager run')
    await dbClient.db.insert(schema.runEvents).values({
      runId: run.id,
      sequenceNumber: 0,
      type: 'response.output_text.delta',
      data: { delta: '中断前正文' },
      createdAt: new Date(startedAt.getTime() + 2_000),
    })

    const { saveRunErrorAudit } = await import('./error-audit')
    saveRunErrorAudit(dbClient.db, run.id, user.id, {
      attempts: 2,
      outcome: 'running',
      failures: [
        {
          attempt: 1,
          stage: 'before_output',
          failedAt: startedAt.getTime() + 1_000,
          errorType: 'server_error',
          errorCode: 'server_error',
          httpStatus: 200,
          message: '测试上游暂时不可用',
          nextRetryAt: startedAt.getTime() + 2_000,
          stopReason: null,
        },
      ],
    })
    const pendingError = await dbClient.db.query.errorLogs.findFirst({
      where: eq(schema.errorLogs.runId, run.id),
    })

    await manager.recoverInterruptedRuns()

    const recoveredRun = await dbClient.db.query.runs.findFirst({
      where: eq(schema.runs.id, run.id),
    })
    const recoveredMessage = await dbClient.db.query.messages.findFirst({
      where: eq(schema.messages.id, message.id),
    })
    const recoveredUsage = await dbClient.db.query.usageLogs.findFirst({
      where: eq(schema.usageLogs.runId, run.id),
    })
    expect(recoveredRun?.state).toBe('interrupted')
    expect(recoveredRun?.progress).toBeNull()
    expect(recoveredMessage).toMatchObject({
      status: 'interrupted',
      providerReplayContext: null,
    })
    expect(recoveredUsage).toMatchObject({
      outcome: 'interrupted',
      terminalReason: 'server_restart',
      success: true,
      modelLabel: model.modelId,
      providerLabel: provider.name,
      reasoningEffort: 'medium',
      durationMs: expect.any(Number),
      firstTokenLatencyMs: 2_000,
      retrySummary: { outcome: 'interrupted', attempts: 2 },
    })

    // 恢复流程可重复调用，不会为同一个 run 追加第二条请求事件。
    await manager.recoverInterruptedRuns()
    const usageRows = await dbClient.db
      .select()
      .from(schema.usageLogs)
      .where(eq(schema.usageLogs.runId, run.id))
    expect(usageRows).toHaveLength(1)
    const errorRows = await dbClient.db
      .select()
      .from(schema.errorLogs)
      .where(eq(schema.errorLogs.runId, run.id))
    expect(errorRows).toHaveLength(1)
    expect(errorRows[0]).toMatchObject({
      id: pendingError?.id,
      detail: { retry: { outcome: 'interrupted', attempts: 2 } },
    })
  })
})
