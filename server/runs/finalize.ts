import { and, eq, inArray } from 'drizzle-orm'
import type {
  ContentPart,
  ImageGenerationUsage,
  MessageErrorDetail,
  MessageUsage,
  ModelParams,
  ProcessStep,
  RequestCostBreakdown,
  UrlCitation,
} from '@shared/types/domain'
import { RUN_EVENT_TYPE } from '@shared/types/events'
import type { RunRetrySummary } from '@shared/types/retry'
import { calculateRequestCost, imageCostAmounts } from '@shared/util/cost'
import { incompleteRunMessage } from '@shared/util/incompleteRun'
import { isReasoningEnabled, requestedReasoningEffort } from '@shared/util/reasoning'
import { db } from '../db/client'
import { conversations, errorLogs, messages, runs, usageLogs } from '../db/schema'
import { buildAssistantContent } from '../provider/normalize'
import type { ProviderReplayContext } from '../provider/reasoning-replay'
import { computeGenerationDurationMs } from '../services/run-timing'
import {
  getFirstTokenLatencySnapshot,
  getReasoningDurationSnapshot,
} from '../services/run-timing-snapshot'
import { maybeGenerateTitle } from '../services/title'
import { requestMonitorEvents } from '../services/request-monitor-events'
import type { ConvRow, ModelRow, MsgRow, RunRoute, RunRow } from './types'
import { errorTypeForAudit, terminalReasonForUsage } from './usage-audit'
import { saveRunErrorAudit } from './error-audit'

type FinalState = 'completed' | 'incomplete' | 'failed' | 'canceled'

export interface FinalizeArgs {
  retrySummary?: RunRetrySummary | null
  run: RunRow
  assistantMessage: MsgRow
  conversation: ConvRow
  /** 用户可见的模型配置；pricing 是冻结的用户计价快照。 */
  model: ModelRow
  /** 最后一次尝试所走的线路，用量日志据此记录供应商、线路与实际上游模型 ID。 */
  route: RunRoute
  /** 按各次尝试实际线路的成本价分别结算后的上游真实成本。 */
  upstreamCost: RequestCostBreakdown
  state: FinalState
  text: string
  processSteps: ProcessStep[]
  annotations: UrlCitation[]
  usage: MessageUsage
  imageTokens?: number
  imageUsage?: ImageGenerationUsage[]
  incompleteReason: string | null
  errorMessage: string | null
  errorType?: string | null
  errorCode?: string | null
  httpStatus?: number | null
  upstreamResponseId: string | null
  providerReplayContext?: ProviderReplayContext | null
  startedAt: Date
  upstreamResponseLatencyMs: number | null
  content?: ContentPart[]
  persistEmit: (type: string, data: Record<string, unknown>) => number
}

/** 协议引擎单次尝试的结果；线路与上游成本由编排器在结算前补齐。 */
export type AttemptResult = Omit<FinalizeArgs, 'route' | 'upstreamCost'>

/**
 * 终止事件会在数据库最终态落稳后才发出，因此计算时同时传入 finishedAt，覆盖无正文输出。
 */
async function finalReasoningDurationMs(a: FinalizeArgs, finishedAt: Date): Promise<number | null> {
  if (!isReasoningEnabled(a.model, a.run.requestParams as ModelParams | null)) return null

  return getReasoningDurationSnapshot(a.run.id, finishedAt)
}

/** 终态处理（一次性 CAS）：落最终消息内容、usage_logs、run 状态，并发终止事件。 */
export async function finalizeRun(a: FinalizeArgs): Promise<void> {
  const content = a.content ?? buildAssistantContent(a.text)
  const generatedImageCount = new Set(
    content.flatMap((part) =>
      part.type === 'image_result' && !part.placement ? [part.attachment_id] : [],
    ),
  ).size
  const msgStatus =
    a.state === 'completed' ? 'complete' : a.state === 'failed' ? 'error' : 'interrupted'
  const finishedAt = new Date()
  const generationDurationMs = computeGenerationDurationMs(a.startedAt, finishedAt)
  const [reasoningDurationMs, firstTokenLatencyMs] = await Promise.all([
    finalReasoningDurationMs(a, finishedAt),
    getFirstTokenLatencySnapshot(a.run.id, a.startedAt),
  ])
  const reasoningEffort = requestedReasoningEffort(a.run.requestParams)
  const imageUsage = a.imageUsage ?? []
  const costBreakdown = calculateRequestCost(
    {
      billingSegments: a.usage.billingSegments,
      inputTokens: a.usage.inputTokens,
      cacheWriteTokens: a.usage.cacheWriteTokens,
      cachedTokens: a.usage.cachedTokens,
      outputTokens: a.usage.outputTokens,
      imageTokens: a.imageTokens ?? 0,
    },
    a.model.pricing,
    a.model.kind,
    imageUsage,
    a.startedAt?.getTime() ?? a.run.createdAt.getTime(),
  )
  const messageCostUsd = costBreakdown.totalUsd
  const imageCost = imageCostAmounts(costBreakdown)
  const terminalReason = terminalReasonForUsage(a.state, {
    incompleteReason: a.incompleteReason,
    errorType: a.errorType,
    errorCode: a.errorCode,
  })
  const persistedErrorType =
    a.state === 'failed' ? errorTypeForAudit(a.errorType, a.errorCode) : null
  const lastFailure = a.retrySummary?.failures.at(-1)
  // HTTP 状态取最后一次尝试的真实响应；Anthropic 流内错误推断的状态只用于重试分类。
  const errorDetail: MessageErrorDetail | null =
    a.state === 'failed'
      ? {
          errorType: a.errorType ?? null,
          errorCode: a.errorCode ?? null,
          httpStatus: lastFailure ? lastFailure.httpStatus : (a.httpStatus ?? null),
          retryCount: Math.max(0, (a.retrySummary?.attempts ?? 1) - 1),
        }
      : null

  const finalized = db.transaction((tx) => {
    // 先做一次性 CAS；未命中说明已有终结者完成了全部落库，不能重复写日志或发事件。
    const finalizedRun = tx
      .update(runs)
      .set({
        state: a.state,
        progress: null,
        finishedAt,
        upstreamResponseId: a.upstreamResponseId,
        incompleteReason: a.incompleteReason,
        errorMessage: a.errorMessage,
        errorCode: a.errorCode,
      })
      .where(and(eq(runs.id, a.run.id), inArray(runs.state, ['queued', 'running'])))
      .returning({ id: runs.id })
      .get()
    if (!finalizedRun) return false

    tx.update(messages)
      .set({
        content,
        status: msgStatus,
        processSteps: a.processSteps,
        annotations: a.annotations.length ? a.annotations : null,
        runId: a.run.id,
        reasoningDurationMs,
        generationDurationMs,
        inputTokens: a.usage.inputTokens,
        lastInputTokens: a.usage.lastInputTokens ?? a.usage.inputTokens,
        cacheWriteTokens: a.usage.cacheWriteTokens,
        cachedTokens: a.usage.cachedTokens,
        outputTokens: a.usage.outputTokens,
        reasoningTokens: a.usage.reasoningTokens,
        totalTokens: a.usage.totalTokens,
        costUsd: messageCostUsd,
        costCny: costBreakdown.totalCny,
        costBreakdown,
        // 仅写消息私有列；run.done、日志与面向浏览器的 DTO 都不携带该信封。
        providerReplayContext:
          a.state === 'completed' || a.state === 'incomplete'
            ? (a.providerReplayContext ?? null)
            : null,
        errorMessage:
          a.errorMessage ??
          (a.state === 'incomplete'
            ? incompleteRunMessage(a.incompleteReason)
            : a.state === 'canceled'
              ? '已停止生成'
              : null),
        errorDetail,
      })
      .where(eq(messages.id, a.assistantMessage.id))
      .run()

    tx.update(conversations)
      .set({ activeLeafId: a.assistantMessage.id, modelId: a.model.id, updatedAt: finishedAt })
      .where(eq(conversations.id, a.conversation.id))
      .run()

    tx.insert(usageLogs)
      .values({
        runId: a.run.id,
        userId: a.run.userId,
        modelId: a.model.id,
        providerId: a.route.provider.id,
        routeId: a.route.route.id,
        modelLabel: a.route.upstreamModelId,
        modelDisplayName: a.model.displayName,
        providerLabel: a.route.provider.name,
        pricingSnapshot: a.model.pricing,
        costUsd: messageCostUsd,
        costCny: costBreakdown.totalCny,
        costBreakdown,
        imageCostUsd: imageCost.usd,
        imageCostCny: imageCost.cny,
        upstreamCostUsd: a.upstreamCost.totalUsd,
        upstreamCostCny: a.upstreamCost.totalCny,
        upstreamCostBreakdown: a.upstreamCost,
        imageUsage,
        conversationId: a.conversation.id,
        inputTokens: a.usage.inputTokens,
        cacheWriteTokens: a.usage.cacheWriteTokens,
        cachedTokens: a.usage.cachedTokens,
        outputTokens: a.usage.outputTokens,
        reasoningTokens: a.usage.reasoningTokens,
        totalTokens: a.usage.totalTokens,
        reasoningEffort,
        imageTokens:
          imageUsage.reduce((sum, image) => sum + (image.imageOutputTokens ?? 0), 0) ||
          (a.imageTokens ?? 0),
        generatedImageCount,
        durationMs: generationDurationMs,
        upstreamResponseLatencyMs: a.upstreamResponseLatencyMs,
        firstTokenLatencyMs,
        retrySummary: a.retrySummary ?? null,
        quotaAt: a.run.createdAt,
        outcome: a.state,
        terminalReason,
        success: a.state !== 'failed',
        errorType: persistedErrorType,
      })
      .run()

    if (lastFailure) {
      saveRunErrorAudit(tx, a.run.id, a.run.userId, a.retrySummary!)
    } else if (a.state === 'failed' && a.errorMessage) {
      tx.insert(errorLogs)
        .values({
          runId: a.run.id,
          userId: a.run.userId,
          scope: 'upstream',
          errorType: persistedErrorType,
          code: a.errorCode ?? null,
          httpStatus: a.httpStatus ?? null,
          message: a.errorMessage,
        })
        .run()
    }
    return true
  })

  if (!finalized) return
  requestMonitorEvents.notify()

  if (a.state === 'failed') {
    const terminalErrorCode = a.errorCode ?? persistedErrorType
    a.persistEmit(RUN_EVENT_TYPE.error, {
      state: 'failed',
      reasoningDurationMs,
      message: a.errorMessage ?? '生成失败',
      ...(terminalErrorCode ? { code: terminalErrorCode } : {}),
      ...(errorDetail ? { detail: errorDetail } : {}),
      // 有些上游只在失败终态补齐正文或引用。和成功终态一样同步本轮最终可见内容。
      ...(a.text ? { text: a.text } : {}),
      ...(a.processSteps.length ? { processSteps: a.processSteps } : {}),
      ...(a.annotations.length ? { annotations: a.annotations } : {}),
    })
  } else if (a.state === 'canceled') {
    a.persistEmit(RUN_EVENT_TYPE.canceled, { state: 'canceled', reasoningDurationMs })
  } else {
    a.persistEmit(RUN_EVENT_TYPE.done, {
      state: a.state,
      reasoningDurationMs,
      messageId: a.assistantMessage.id,
      // 与终态状态同帧交给前端，避免先清空流式内容再读取数据库造成闪烁。
      text: a.text,
      processSteps: a.processSteps,
      annotations: a.annotations,
      usage: a.usage,
      incompleteReason: a.incompleteReason,
    })
    // 成功生成后异步总结标题（仅当会话尚无标题），不阻塞终结。
    if (a.model.kind !== 'image') void maybeGenerateTitle(a.conversation.id, a.run.id)
  }
}
