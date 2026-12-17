import { and, eq, inArray } from 'drizzle-orm'
import type { ModelParams } from '@shared/types/domain'
import { isGeminiKind } from '@shared/util/providerProtocol'
import type { RetryAuditSummary, RunRetrySummary } from '@shared/types/retry'
import { isReasoningEnabled, requestedReasoningEffort } from '@shared/util/reasoning'
import { db } from '../db/client'
import { errorLogs, messages, modelRoutes, models, providers, runs, usageLogs } from '../db/schema'
import { computeGenerationDurationMs } from '../services/run-timing'
import {
  getFirstTokenLatencySnapshot,
  getReasoningDurationSnapshot,
} from '../services/run-timing-snapshot'
import { runChatEngine } from './chat-engine'
import { runAnthropicEngine } from './anthropic-engine'
import { runGeminiEngine } from './gemini-engine'
import { runEngine } from './engine'
import { runImageEngine } from './image-run'
import type { RunTask } from './types'
import { saveRunErrorAudit } from './error-audit'

/** 进程内 run 管理器单例：保活生成（客户端断开不影响），支持中止。 */
class RunManager {
  private active = new Map<string, AbortController>()
  private settledListeners = new Set<(conversationId: string) => void>()

  onSettled(listener: (conversationId: string) => void): () => void {
    this.settledListeners.add(listener)
    return () => {
      this.settledListeners.delete(listener)
    }
  }

  start(task: RunTask): void {
    const ac = new AbortController()
    this.active.set(task.run.id, ac)
    const engine =
      task.model.kind === 'image'
        ? runImageEngine
        : task.model.kind === 'anthropic'
          ? runAnthropicEngine
          : isGeminiKind(task.model.kind)
            ? runGeminiEngine
            : task.model.kind === 'chat'
              ? runChatEngine
              : runEngine
    void engine({ ...task, abortController: ac })
      .catch((e) => console.error('run engine 未捕获错误:', e))
      .finally(() => {
        this.active.delete(task.run.id)
        this.settledListeners.forEach((listener) => listener(task.conversation.id))
      })
  }

  abort(runId: string): boolean {
    const ac = this.active.get(runId)
    if (!ac) return false
    ac.abort()
    return true
  }

  isActive(runId: string): boolean {
    return this.active.has(runId)
  }
}

export const runManager = new RunManager()

/** 启动恢复：进程重启时把未完成的 run 标记为 interrupted（无 worker/Redis 的已知限制）。 */
export async function recoverInterruptedRuns(): Promise<void> {
  const stuck = await db
    .select()
    .from(runs)
    .where(inArray(runs.state, ['queued', 'running']))
  let recoveredCount = 0
  for (const r of stuck) {
    const finishedAt = new Date()
    const [model] = r.modelId
      ? await db.select().from(models).where(eq(models.id, r.modelId)).limit(1)
      : []
    // 进行中的快照记录了当时尝试的供应商与线路；尚未发起上游调用的 queued run 没有归属。
    const [provider] = r.progress?.providerId
      ? await db.select().from(providers).where(eq(providers.id, r.progress.providerId)).limit(1)
      : []
    const [route] = r.progress?.routeId
      ? await db
          .select({ id: modelRoutes.id })
          .from(modelRoutes)
          .where(eq(modelRoutes.id, r.progress.routeId))
          .limit(1)
      : []
    const generationDurationMs = computeGenerationDurationMs(r.startedAt, finishedAt)
    const [reasoningDurationMs, firstTokenLatencyMs] = await Promise.all([
      isReasoningEnabled(model, r.requestParams as ModelParams | null)
        ? getReasoningDurationSnapshot(r.id, finishedAt)
        : Promise.resolve(null),
      getFirstTokenLatencySnapshot(r.id, r.startedAt),
    ])
    const recovered = db.transaction((tx) => {
      const recoveredRun = tx
        .update(runs)
        .set({ state: 'interrupted', finishedAt, progress: null })
        .where(and(eq(runs.id, r.id), inArray(runs.state, ['queued', 'running'])))
        .returning({ id: runs.id })
        .get()
      if (!recoveredRun) return false

      const errorAudit = tx
        .select({ detail: errorLogs.detail })
        .from(errorLogs)
        .where(and(eq(errorLogs.runId, r.id), eq(errorLogs.scope, 'upstream')))
        .get()
      const runningRetry = errorAudit?.detail?.retry as RetryAuditSummary | undefined
      const retrySummary: RunRetrySummary | null = runningRetry
        ? { ...runningRetry, outcome: 'interrupted' }
        : null
      if (retrySummary) saveRunErrorAudit(tx, r.id, r.userId, retrySummary)

      if (r.assistantMessageId) {
        tx.update(messages)
          .set({
            status: 'interrupted',
            errorMessage: '生成被中断（服务已重启）',
            // 进程中断没有可信终态 Response，不能保留可能在终结写入中途留下的重放信封。
            providerReplayContext: null,
            reasoningDurationMs,
            generationDurationMs,
          })
          .where(eq(messages.id, r.assistantMessageId))
          .run()
      }

      // queued 尚未发起上游调用；running 才补一条零用量终态，使请求审计能解释服务重启。
      if (r.state === 'running') {
        const existingUsage = tx
          .select({ id: usageLogs.id })
          .from(usageLogs)
          .where(eq(usageLogs.runId, r.id))
          .get()
        if (!existingUsage) {
          tx.insert(usageLogs)
            .values({
              runId: r.id,
              userId: r.userId,
              modelId: model?.id ?? null,
              providerId: provider?.id ?? null,
              routeId: route?.id ?? null,
              modelLabel: r.progress?.modelLabel ?? model?.modelId ?? null,
              modelDisplayName: r.progress?.modelDisplayName ?? model?.displayName ?? null,
              providerLabel: r.progress?.providerLabel ?? provider?.name ?? null,
              pricingSnapshot: model?.pricing ?? null,
              conversationId: r.conversationId,
              reasoningEffort: requestedReasoningEffort(r.requestParams),
              durationMs: generationDurationMs,
              firstTokenLatencyMs,
              upstreamResponseLatencyMs: r.progress?.upstreamResponseLatencyMs ?? null,
              retrySummary,
              quotaAt: r.createdAt,
              outcome: 'interrupted',
              terminalReason: 'server_restart',
              // 与取消一致：不是上游失败，且已开始的请求仍沿用既有请求额度口径。
              success: true,
            })
            .run()
        }
      }
      return true
    })
    if (recovered) recoveredCount += 1
  }
  if (recoveredCount) {
    console.log(`已将 ${recoveredCount} 个未完成的生成标记为 interrupted`)
  }
}
