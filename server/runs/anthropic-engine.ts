import type { MessageUsage, ProcessStep, SearchAction, UrlCitation } from '@shared/types/domain'
import { RUN_EVENT_TYPE } from '@shared/types/events'
import {
  anthropicCitation,
  mapAnthropicUsage,
  withHistoryCacheBreakpoint,
  type AnthropicContentBlock,
  type AnthropicMessage,
} from '../provider/anthropic'
import { addMessageUsage } from '../provider/usage'
import { AnthropicStreamAccumulator } from '../provider/anthropic-stream'
import { classifyAnthropicTerminal } from '../provider/anthropic-terminal'
import { providerClientFromRow } from '../provider/client'
import { UpstreamError } from '../provider/errors'
import { isPlainObject } from '../provider/params'
import type { AnthropicReplayContextV1 } from '../provider/reasoning-replay'
import {
  collectProviderOpaqueStrings,
  redactProviderOpaqueContent,
} from '../provider/opaque-content'
import type { AttemptResult } from './finalize'
import type { EngineContext, RunExecution } from './types'
import { executeRun, type RunAttemptRuntime } from './execute-run'

const MAX_PAUSE_TURN_CONTINUATIONS = 8

const EMPTY_USAGE: MessageUsage = {
  inputTokens: 0,
  cacheWriteTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
}

function hasImplicitSearchExecution(body: Record<string, unknown>): boolean {
  if (!Array.isArray(body.tools)) return false
  const tools = body.tools.filter(isPlainObject)
  // 只有搜索自动配备的执行器失败才归入搜索状态，显式配置的代码工具可能有其他用途。
  return (
    !tools.some((tool) => tool.name === 'code_execution') &&
    tools.some(
      (tool) =>
        (tool.type === 'web_search_20260209' || tool.type === 'web_search_20260318') &&
        (!Array.isArray(tool.allowed_callers) ||
          tool.allowed_callers.includes('code_execution_20260120')),
    )
  )
}

function continuationMessages(body: Record<string, unknown>): AnthropicMessage[] {
  if (!Array.isArray(body.messages)) {
    throw new Error('Anthropic Messages 请求体中的 messages 必须是数组')
  }
  return body.messages as AnthropicMessage[]
}

function replayContext(
  ctx: EngineContext,
  content: AnthropicContentBlock[],
): AnthropicReplayContextV1 | null {
  if (!ctx.model.replayProviderContext || content.length === 0) return null
  return {
    version: 1,
    protocol: 'anthropic_messages',
    source: {
      providerId: ctx.provider.id,
      providerBaseUrl: ctx.provider.baseUrl,
      upstreamModelId: ctx.model.modelId,
    },
    content,
  }
}

function hasUnresolvedToolUse(content: AnthropicContentBlock[]): boolean {
  const resolvedServerToolIds = new Set(
    content.flatMap((block) =>
      typeof block.type === 'string' &&
      block.type.endsWith('_tool_result') &&
      typeof block.tool_use_id === 'string'
        ? [block.tool_use_id]
        : [],
    ),
  )
  return content.some(
    (block) =>
      block.type === 'tool_use' ||
      (block.type === 'server_tool_use' &&
        typeof block.id === 'string' &&
        !resolvedServerToolIds.has(block.id)),
  )
}

/** Anthropic Messages 引擎：原生消费 block SSE，并翻译成本站统一事件协议。 */
export async function runAnthropicEngine(execution: RunExecution): Promise<void> {
  await executeRun(execution, runAnthropicAttempt)
}

async function runAnthropicAttempt(
  ctx: EngineContext,
  runtime: RunAttemptRuntime,
): Promise<AttemptResult> {
  const { startedAt, persistEmit, upstreamResponseTiming, recordError } = runtime
  const sensitiveProviderContent = new Set(collectProviderOpaqueStrings(ctx.body))
  let text = ''
  const processSteps: ProcessStep[] = []
  const reasoningStepByPartKey = new Map<string, Extract<ProcessStep, { kind: 'reasoning' }>>()
  const annotations: UrlCitation[] = []
  let usage = { ...EMPTY_USAGE }
  let state: 'completed' | 'incomplete' | 'failed' | 'canceled'
  let incompleteReason: string | null = null
  let errorMessage: string | null = null
  let errorType: string | null = null
  let errorCode: string | null = null
  let httpStatus: number | null = null
  let upstreamResponseId: string | null = null
  let discardPartialOutput = false
  let refusalObserved = false
  /**
   * Anthropic 没有 Responses 的 message phase，text block 流出时无法预知其后是否还有工具调用。
   * 正文先照常流式下发；随后一旦出现工具调用，就把上一个工具调用之后的全部正文改归
   * commentary，与 Responses 调用前的进展说明同样进入过程轨。该状态跨 pause_turn 续跑保留。
   */
  let pendingAnswer: { itemId: string; processStepIndex: number } | null = null
  const rawContent: AnthropicContentBlock[] = []
  const searchActionById = new Map<string, SearchAction>()
  const searchStepById = new Map<string, Extract<ProcessStep, { kind: 'search' }>>()
  const searchOutputIndexById = new Map<string, number>()
  const implicitSearchExecution = hasImplicitSearchExecution(ctx.body)

  try {
    const client = providerClientFromRow(ctx.provider, upstreamResponseTiming)
    let requestBody = ctx.body
    let messages = continuationMessages(requestBody)
    let finalStopReason: string | null

    for (let continuation = 0; ; continuation++) {
      const billingStartedAt = Date.now()
      const accumulator = new AnthropicStreamAccumulator()

      try {
        for await (const event of client.createAnthropicMessageStream(
          requestBody,
          ctx.abortController.signal,
        )) {
          // message_start 才表示上游开始响应；连接等待和 ping 不应提前触发思考。
          // pause_turn 续跑仍属于同次尝试，沿用第一段的起点。
          if (continuation === 0 && event.type === 'message_start') {
            persistEmit('response.created', {})
          }
          collectProviderOpaqueStrings(event.data).forEach((value) =>
            sensitiveProviderContent.add(value),
          )
          for (const effect of accumulator.accept(event)) {
            if (effect.type === 'text') {
              if (!pendingAnswer) {
                pendingAnswer = {
                  itemId: `anthropic-text-${continuation}:${effect.index}`,
                  processStepIndex: processSteps.length,
                }
                persistEmit(RUN_EVENT_TYPE.answerStarted, { itemId: pendingAnswer.itemId })
              }
              text += effect.delta
              persistEmit('response.output_text.delta', {
                item_id: pendingAnswer.itemId,
                delta: effect.delta,
              })
            } else if (effect.type === 'tool_call_start') {
              if (pendingAnswer) {
                // 正文只含上一个工具调用之后的文本，整体就是这次调用前的进展说明；
                // 按其开始时的位置插回过程轨，中间若夹着 thinking 也保持真实顺序。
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
              const partKey = `${continuation}:${effect.index}`
              let reasoningStep = reasoningStepByPartKey.get(partKey)
              if (!reasoningStep) {
                reasoningStep = { kind: 'reasoning', text: '' }
                reasoningStepByPartKey.set(partKey, reasoningStep)
                processSteps.push(reasoningStep)
              }
              reasoningStep.text += effect.delta
              persistEmit('response.reasoning_summary_text.delta', {
                delta: effect.delta,
                item_id: `anthropic-thinking-${partKey}`,
                summary_index: 0,
              })
            } else if (effect.type === 'citation') {
              // 引用在所属 text block 结束时到达，此时该 block 的文本正好位于正文末尾。
              const citation = anthropicCitation(
                effect.citation,
                text.length - effect.textLength,
                text.length,
              )
              if (citation) {
                annotations.push(citation)
                persistEmit('response.output_text.annotation.added', { annotation: citation })
              }
            } else if (effect.type === 'web_search_start') {
              const outputIndex = searchOutputIndexById.size
              searchOutputIndexById.set(effect.id, outputIndex)
              const searchStep: Extract<ProcessStep, { kind: 'search' }> = {
                kind: 'search',
                action: { type: 'search' },
              }
              searchStepById.set(effect.id, searchStep)
              processSteps.push(searchStep)
              persistEmit('response.output_item.added', {
                output_index: outputIndex,
                item: { type: 'web_search_call', id: effect.id, status: 'in_progress' },
              })
              persistEmit('response.web_search_call.in_progress', { item_id: effect.id })
              persistEmit('response.web_search_call.searching', { item_id: effect.id })
            } else if (effect.type === 'web_search_input') {
              const query = typeof effect.input.query === 'string' ? effect.input.query : undefined
              const action: SearchAction = {
                type: 'search',
                ...(query ? { queries: [query] } : {}),
              }
              searchActionById.set(effect.id, action)
              const searchStep = searchStepById.get(effect.id)
              if (searchStep) searchStep.action = action
              persistEmit('response.output_item.added', {
                output_index: searchOutputIndexById.get(effect.id) ?? 0,
                item: {
                  type: 'web_search_call',
                  id: effect.id,
                  status: 'in_progress',
                  action,
                },
              })
            } else if (
              effect.type === 'web_search_result' ||
              (effect.type === 'code_execution_error' && implicitSearchExecution)
            ) {
              const currentAction = searchActionById.get(effect.toolUseId) ?? { type: 'search' }
              const action: SearchAction = {
                ...currentAction,
                ...(effect.errorCode ? { error: effect.errorCode } : {}),
                ...(effect.type === 'web_search_result' && effect.sources
                  ? { sources: effect.sources }
                  : {}),
              }
              searchActionById.set(effect.toolUseId, action)
              let searchStep = searchStepById.get(effect.toolUseId)
              if (searchStep) {
                searchStep.action = action
              } else {
                // 动态过滤可能在发起实际搜索前失败，此时没有 web_search_start 事件。
                searchStep = { kind: 'search', action }
                searchStepById.set(effect.toolUseId, searchStep)
                processSteps.push(searchStep)
                searchOutputIndexById.set(effect.toolUseId, searchOutputIndexById.size)
              }
              persistEmit('response.output_item.done', {
                output_index: searchOutputIndexById.get(effect.toolUseId)!,
                item: {
                  type: 'web_search_call',
                  id: effect.toolUseId,
                  status: 'completed',
                  action,
                },
              })
              persistEmit('response.web_search_call.completed', {
                item_id: effect.toolUseId,
                ...(effect.errorCode ? { error: effect.errorCode } : {}),
              })
            }
          }
          if (event.type === 'message_stop') break
        }
      } finally {
        // 流内报错或断流时也保留已经上报的用量，重试不会抹去失败尝试的成本。
        const segment = mapAnthropicUsage(accumulator.usage)
        usage = addMessageUsage(usage, {
          ...segment,
          billingSegments: [{ ...segment, startedAt: billingStartedAt }],
        })
        upstreamResponseId = accumulator.messageId ?? upstreamResponseId
        refusalObserved ||= accumulator.stopReason === 'refusal'
      }

      const segmentContent = accumulator.finish()
      rawContent.push(...segmentContent)
      finalStopReason = accumulator.stopReason

      if (accumulator.stopReason !== 'pause_turn') break
      if (continuation >= MAX_PAUSE_TURN_CONTINUATIONS - 1) {
        throw new UpstreamError({
          message: 'Anthropic 服务端工具连续暂停次数过多，已停止继续请求。',
          status: 500,
          type: 'pause_turn_limit',
        })
      }
      messages = [...messages, { role: 'assistant', content: segmentContent }]
      // 动态搜索在服务端容器内执行；同轮暂停后沿用容器，保留执行状态及未完成调用。
      requestBody = {
        ...requestBody,
        messages: withHistoryCacheBreakpoint(messages, requestBody.cache_control),
        ...(accumulator.containerId ? { container: accumulator.containerId } : {}),
      }
    }

    const terminal = classifyAnthropicTerminal(finalStopReason)
    state = terminal.state
    incompleteReason = terminal.incompleteReason
    errorType = terminal.errorType
    discardPartialOutput = terminal.discardPartialOutput

    if (terminal.errorType === 'tool_use') {
      errorMessage = '模型请求了本站不支持的客户端工具，生成已停止。'
    } else if (terminal.errorType === 'invalid_response') {
      errorMessage = 'Anthropic 流未返回 stop_reason'
    } else if (terminal.state === 'failed') {
      errorMessage = `Anthropic 返回了不支持的结束原因：${finalStopReason}`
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
    }
  }

  if (refusalObserved) {
    // 拒绝后即使断流或超时也丢弃部分输出，避免传输错误触发自动重试。
    state = 'failed'
    errorType = 'refusal'
    errorCode = null
    errorMessage = '模型拒绝了此请求，请调整内容后重试。'
    discardPartialOutput = true
    text = ''
    annotations.length = 0
    processSteps.length = 0
    rawContent.length = 0
  }

  const truncatedWithUnresolvedToolUse = state === 'incomplete' && hasUnresolvedToolUse(rawContent)

  return {
    run: ctx.run,
    assistantMessage: ctx.assistantMessage,
    conversation: ctx.conversation,
    model: ctx.model,
    state,
    text,
    ...(discardPartialOutput ? { content: [] } : {}),
    processSteps: discardPartialOutput ? [] : processSteps,
    annotations,
    usage,
    incompleteReason,
    errorMessage,
    errorType,
    errorCode,
    httpStatus,
    upstreamResponseId,
    providerReplayContext: truncatedWithUnresolvedToolUse ? null : replayContext(ctx, rawContent),
    discardPartialOutput,
    startedAt,
    upstreamResponseLatencyMs: upstreamResponseTiming.latencyMs,
    persistEmit,
  }
}
