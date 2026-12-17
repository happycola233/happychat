import type {
  ContentPart,
  ImagePlacement,
  MessageUsage,
  ProcessStep,
  UrlCitation,
} from '@shared/types/domain'
import { RUN_EVENT_TYPE } from '@shared/types/events'
import { geminiCitation, resolveGeminiSources, type GeminiStep } from '../provider/gemini'
import { GeminiStreamAccumulator } from '../provider/gemini-stream'
import { GenerateContentStreamAccumulator } from '../provider/gemini-generate-stream'
import { classifyGeminiTerminal, isGeminiBlockedError } from '../provider/gemini-terminal'
import { addMessageUsage } from '../provider/usage'
import { providerClientFromRow } from '../provider/client'
import { UpstreamError } from '../provider/errors'
import { isPlainObject } from '../provider/params'
import type { ProviderReplayContext } from '../provider/reasoning-replay'
import {
  collectProviderOpaqueStrings,
  redactProviderOpaqueContent,
} from '../provider/opaque-content'
import type { AttemptResult } from './finalize'
import type { EngineContext, RunExecution } from './types'
import { executeRun, type RunAttemptRuntime } from './execute-run'
import { storeGeneratedImageAttachment } from './generated-images'
import { ToolStepTracker } from './tool-steps'

/** 长输出由服务端按 64K 分段；超过 max_output_tokens 所需段数说明上游状态异常。 */
const MAX_CONTINUATION_HOPS = 20

const EMPTY_USAGE: MessageUsage = {
  inputTokens: 0,
  cacheWriteTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
}

function replayContext(
  ctx: EngineContext,
  items: Record<string, unknown>[],
  truncated: boolean,
): ProviderReplayContext | null {
  if (!ctx.model.replayProviderContext || items.length === 0) return null
  const source = {
    providerId: ctx.provider.id,
    providerBaseUrl: ctx.provider.baseUrl,
    upstreamModelId: ctx.model.modelId,
  }
  if (ctx.model.kind === 'gemini_generate_content') {
    if (hasUnresolvedPartCall(items)) return null
    return { version: 1, protocol: 'gemini_generate_content', source, parts: items }
  }
  if (truncated && hasUnresolvedToolCall(items)) return null
  return { version: 1, protocol: 'gemini_interactions', source, steps: items }
}

/** 并行工具可能逆序返回，回放前按调用 id 配对。代码执行没有 id 时仍按数量检查。 */
function hasUnresolvedPartCall(parts: Record<string, unknown>[]): boolean {
  const pending = new Set<string>()
  let pendingCode = 0
  for (const part of parts) {
    if (part.functionCall) return true
    if (part.executableCode) pendingCode++
    if (part.codeExecutionResult) pendingCode--
    if (isPlainObject(part.toolCall)) {
      if (typeof part.toolCall.id !== 'string') return true
      pending.add(part.toolCall.id)
    }
    if (isPlainObject(part.toolResponse)) {
      if (typeof part.toolResponse.id !== 'string' || !pending.delete(part.toolResponse.id))
        return true
    }
  }
  return pending.size > 0 || pendingCode !== 0
}

/** 截断时可能留下没有结果的工具调用，这样的 steps 无法作为下一轮的历史回放。 */
function hasUnresolvedToolCall(steps: GeminiStep[]): boolean {
  const resolvedCallIds = new Set(
    steps.flatMap((step) =>
      typeof step.type === 'string' &&
      step.type.endsWith('_result') &&
      typeof step.call_id === 'string'
        ? [step.call_id]
        : [],
    ),
  )
  return steps.some(
    (step) =>
      typeof step.type === 'string' &&
      step.type.endsWith('_call') &&
      typeof step.id === 'string' &&
      !resolvedCallIds.has(step.id),
  )
}

/** 两种 Gemini 协议各自解析上游，共用过程轨、续跑、附件落库与用量结算。 */
export async function runGeminiEngine(execution: RunExecution): Promise<void> {
  await executeRun(execution, runGeminiAttempt)
}

async function runGeminiAttempt(
  ctx: EngineContext,
  runtime: RunAttemptRuntime,
): Promise<AttemptResult> {
  const { startedAt, persistEmit, upstreamResponseTiming, recordError } = runtime
  const sensitiveProviderContent = new Set(collectProviderOpaqueStrings(ctx.body))
  let text = ''
  const processSteps: ProcessStep[] = []
  const reasoningStepByPartKey = new Map<string, Extract<ProcessStep, { kind: 'reasoning' }>>()
  const annotations: UrlCitation[] = []
  const images: Extract<ContentPart, { type: 'image_result' }>[] = []
  const toolSteps = new ToolStepTracker(processSteps, persistEmit)
  let usage = { ...EMPTY_USAGE }
  let state: 'completed' | 'incomplete' | 'failed' | 'canceled'
  let incompleteReason: string | null = null
  let errorMessage: string | null = null
  let errorType: string | null = null
  let errorCode: string | null = null
  let httpStatus: number | null = null
  let upstreamResponseId: string | null = null
  /**
   * 与 Anthropic 引擎相同：model_output 流出时无法预知其后是否还有工具调用。正文先照常下发，
   * 随后出现工具调用时，把尚未配图的前置说明改归 commentary。跨续跑分段保留。
   */
  let pendingAnswer: { itemId: string; processStepIndex: number } | null = null
  const replayItems: Record<string, unknown>[] = []
  const generateContent = ctx.model.kind === 'gemini_generate_content'

  try {
    const client = providerClientFromRow(ctx.provider, upstreamResponseTiming)
    let requestBody = ctx.body
    let finalStatus: string | null = null

    for (let hop = 0; ; hop++) {
      const billingStartedAt = Date.now()
      const accumulator = generateContent
        ? new GenerateContentStreamAccumulator(hop)
        : new GeminiStreamAccumulator()
      const stream = generateContent
        ? client.streamGenerateContent(ctx.model.modelId, requestBody, ctx.abortController.signal)
        : client.createGeminiInteractionStream(requestBody, ctx.abortController.signal)
      let firstEvent = true

      try {
        for await (const event of stream) {
          const eventType =
            typeof event.data.event_type === 'string' ? event.data.event_type : event.type
          // generateContent 没有独立的 created 事件，使用首帧。续跑沿用第一段起点。
          if (hop === 0 && (generateContent ? firstEvent : eventType === 'interaction.created')) {
            persistEmit('response.created', {})
          }
          firstEvent = false
          collectProviderOpaqueStrings(event.data).forEach((value) =>
            sensitiveProviderContent.add(value),
          )
          for (const effect of accumulator.accept(event)) {
            if (
              effect.type === 'text' ||
              (effect.type === 'image' && effect.callId === undefined)
            ) {
              if (!pendingAnswer) {
                pendingAnswer = {
                  itemId: `gemini-text-${hop}:${effect.index}`,
                  processStepIndex: processSteps.length,
                }
                persistEmit(RUN_EVENT_TYPE.answerStarted, { itemId: pendingAnswer.itemId })
              }
              if (effect.type === 'text') {
                text += effect.delta
                persistEmit('response.output_text.delta', {
                  item_id: pendingAnswer.itemId,
                  delta: effect.delta,
                })
                continue
              }
            }
            if (effect.type === 'image') {
              const image = storeGeneratedImageAttachment({
                b64Json: effect.data,
                userId: ctx.run.userId,
                messageId: ctx.assistantMessage.id,
                filenamePrefix: `gemini-${images.length + 1}`,
              })
              const placement: ImagePlacement =
                effect.callId !== undefined
                  ? { kind: 'code', codeIndex: toolSteps.codeIndex(effect.callId) }
                  : { kind: 'inline', textOffset: text.length }
              images.push({
                type: 'image_result',
                attachment_id: image.attachmentId,
                mime: image.mime,
                placement,
              })
              // 复用图片附件的重试清理机制，按 placement 区分正文、工具输出和独立生图。
              persistEmit('image.generation.completed', {
                attachmentId: image.attachmentId,
                mime: image.mime,
                placement,
              })
            } else if (effect.type === 'tool_call_start') {
              // 图文混排已形成可交付的正文，后续工具调用不能撤回插图的文字定位。
              if (pendingAnswer && !images.some((image) => image.placement?.kind === 'inline')) {
                processSteps.splice(pendingAnswer.processStepIndex, 0, {
                  kind: 'commentary',
                  text,
                })
                persistEmit(RUN_EVENT_TYPE.outputItemReclassified, {
                  itemId: pendingAnswer.itemId,
                  phase: 'commentary',
                  commentaryText: text,
                  answerText: '',
                  annotations: [],
                })
                text = ''
                annotations.length = 0
                pendingAnswer = null
              }
            } else if (effect.type === 'thinking') {
              const partKey = `${hop}:${effect.index}`
              let reasoningStep = reasoningStepByPartKey.get(partKey)
              if (!reasoningStep) {
                reasoningStep = { kind: 'reasoning', text: '' }
                reasoningStepByPartKey.set(partKey, reasoningStep)
                processSteps.push(reasoningStep)
              }
              reasoningStep.text += effect.delta
              persistEmit('response.reasoning_summary_text.delta', {
                delta: effect.delta,
                item_id: `gemini-thought-${partKey}`,
                summary_index: 0,
              })
            } else if (effect.type === 'citation') {
              // blockText 从引用所属块开始，可能跨多个流式片段。
              const citation = geminiCitation(
                effect.annotation,
                effect.blockText,
                text.length - effect.blockText.length,
              )
              if (citation) {
                annotations.push(citation)
                persistEmit('response.output_text.annotation.added', { annotation: citation })
              }
            } else {
              toolSteps.apply(effect)
            }
          }
          // 终态已携带完整用量，后续传输层断开不应覆盖它或触发重新生成。
          if (accumulator.receivedTerminalEvent) break
        }
      } finally {
        // 流内报错或断流时也保留已经上报的用量，重试不会抹去失败尝试的成本。
        const segment = accumulator.messageUsage
        usage = addMessageUsage(usage, {
          ...segment,
          billingSegments: [{ ...segment, startedAt: billingStartedAt }],
        })
        upstreamResponseId = accumulator.responseId ?? upstreamResponseId
      }

      for (const item of accumulator.finish()) replayItems.push(item)
      finalStatus = accumulator.status

      if (finalStatus !== 'requires_continuation') break
      if (!accumulator.continuationToken || hop >= MAX_CONTINUATION_HOPS - 1) {
        throw new UpstreamError({
          message: 'Gemini 长输出续跑次数过多，已停止继续请求。',
          status: 500,
          type: 'continuation_limit',
        })
      }
      // 两种接口都重发原始请求，不能把本段输出再拼进历史。
      requestBody = {
        ...ctx.body,
        [generateContent ? 'continuationToken' : 'continuation_token']:
          accumulator.continuationToken,
      }
    }

    const terminal = classifyGeminiTerminal(finalStatus)
    state = terminal.state
    incompleteReason = terminal.incompleteReason
    errorType = terminal.errorType
    if (terminal.errorType === 'tool_use') {
      errorMessage = '模型请求了本站不支持的客户端工具，生成已停止。'
    } else if (terminal.errorType === 'invalid_response') {
      errorMessage = `Gemini 返回了不支持的状态：${finalStatus ?? '无'}`
    } else if (terminal.state === 'failed') {
      errorMessage = 'Gemini 未能完成本次生成。'
    }
  } catch (error) {
    if (ctx.abortController.signal.aborted) {
      state = 'canceled'
    } else {
      const upstreamError = error instanceof UpstreamError ? error : null
      recordError(upstreamError, [...sensitiveProviderContent])
      state = 'failed'
      errorMessage = upstreamError
        ? upstreamError.toUserMessage([...sensitiveProviderContent])
        : redactProviderOpaqueContent(error instanceof Error ? error.message : '生成失败', [
            ...sensitiveProviderContent,
          ])
      errorType = upstreamError?.type
        ? redactProviderOpaqueContent(upstreamError.type, [...sensitiveProviderContent])
        : error instanceof Error
          ? error.name
          : null
      errorCode = upstreamError?.code
        ? redactProviderOpaqueContent(upstreamError.code, [...sensitiveProviderContent])
        : null
      httpStatus = upstreamError?.status ?? null
      if (isGeminiBlockedError(upstreamError)) {
        errorType = 'content_filter'
        errorMessage = '模型的安全策略已停止本次生成。'
      }
    }
  }

  return {
    run: ctx.run,
    assistantMessage: ctx.assistantMessage,
    conversation: ctx.conversation,
    model: ctx.model,
    state,
    text,
    ...(images.length
      ? { content: [...(text ? [{ type: 'output_text' as const, text }] : []), ...images] }
      : {}),
    ...(state === 'completed' || state === 'incomplete'
      ? await resolveGeminiSources(annotations, processSteps, ctx.abortController.signal)
      : { annotations, processSteps }),
    usage,
    incompleteReason,
    errorMessage,
    errorType,
    errorCode,
    httpStatus,
    upstreamResponseId,
    providerReplayContext: replayContext(ctx, replayItems, state === 'incomplete'),
    startedAt,
    upstreamResponseLatencyMs: upstreamResponseTiming.latencyMs,
    persistEmit,
  }
}
