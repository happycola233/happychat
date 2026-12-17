import { isGeminiBlockedCode } from '@shared/util/runError'
import { UpstreamError } from './errors'
import { mapGeminiUsage } from './gemini'
import { GeminiGrounding } from './gemini-grounding'
import type { GeminiStreamEffect } from './gemini-stream'
import { geminiFailure } from './gemini-terminal'
import { isPlainObject } from './params'
import type { StreamEvent } from './sse-parse'

interface UsageMetadata {
  promptTokenCount?: number
  cachedContentTokenCount?: number
  candidatesTokenCount?: number
  thoughtsTokenCount?: number
  toolUsePromptTokenCount?: number
  totalTokenCount?: number
}

/** 流中每帧都是 GenerateContentResponse。本站展示第一个候选，计费用上游的整次用量。 */
export class GenerateContentStreamAccumulator {
  private readonly parts: Record<string, unknown>[] = []
  private readonly usage: UsageMetadata = {}
  private readonly grounding: GeminiGrounding
  private readonly partOffsets = new Map<number, number>()
  private text = ''
  private thoughtIndex: number | undefined
  private codeId: string | undefined
  private resultId: string | undefined
  private hasInlineImage = false
  private functionCall = false
  private finishReason: string | null = null
  private blockReason: string | null = null
  responseId: string | null = null
  continuationToken: string | null = null
  receivedTerminalEvent = false

  constructor(private readonly hop = 0) {
    this.grounding = new GeminiGrounding(hop)
  }

  get messageUsage() {
    return mapGeminiUsage({
      total_input_tokens: this.usage.promptTokenCount,
      total_cached_tokens: this.usage.cachedContentTokenCount,
      total_output_tokens: this.usage.candidatesTokenCount,
      total_thought_tokens: this.usage.thoughtsTokenCount,
      total_tool_use_tokens: this.usage.toolUsePromptTokenCount,
      total_tokens: this.usage.totalTokenCount,
    })
  }

  get status() {
    if (this.finishReason === 'CONTINUATION') return 'requires_continuation'
    if (this.finishReason === 'MAX_TOKENS') return 'incomplete'
    if (this.functionCall) return 'requires_action'
    return this.finishReason === 'STOP' ? 'completed' : 'failed'
  }

  accept({ data }: StreamEvent): GeminiStreamEffect[] {
    if (typeof data.responseId === 'string') this.responseId = data.responseId
    // 同一段是累计快照，不逐帧相加。部分网关只在首帧给 promptTokenCount。
    if (isPlainObject(data.usageMetadata)) Object.assign(this.usage, data.usageMetadata)
    if (data.error) throw geminiFailure(data.error)
    const feedback = data.promptFeedback
    if (isPlainObject(feedback) && typeof feedback.blockReason === 'string') {
      this.blockReason = feedback.blockReason.toLowerCase()
    }
    const candidate = Array.isArray(data.candidates)
      ? data.candidates.find((c) => isPlainObject(c) && (c.index ?? 0) === 0)
      : undefined
    if (isPlainObject(candidate) && typeof candidate.finishReason === 'string') {
      this.finishReason = candidate.finishReason
    }
    // 部分网关把最终用量单独放在 finishReason 后的一帧。若没有用量则读取到流关闭。
    this.receivedTerminalEvent = !!this.blockReason || (!!this.finishReason && !!data.usageMetadata)
    if (!isPlainObject(candidate)) return []
    const effects: GeminiStreamEffect[] = []
    const content = candidate.content
    if (isPlainObject(content) && Array.isArray(content.parts)) {
      for (const part of content.parts) {
        if (isPlainObject(part)) this.acceptPart(part, effects)
      }
    }
    if (typeof candidate.continuationToken === 'string')
      this.continuationToken = candidate.continuationToken
    this.grounding.accept(candidate, this.text, this.partOffsets, effects)
    return effects
  }

  private acceptPart(part: Record<string, unknown>, effects: GeminiStreamEffect[]) {
    // 空文本也可能带 thoughtSignature。逐个保留原始 part，展示层只读取可见字段。
    const index = this.parts.push(part) - 1
    if (part.thought === true) {
      if (typeof part.text === 'string' && part.text) {
        this.thoughtIndex ??= index
        effects.push({ type: 'thinking', index: this.thoughtIndex, delta: part.text })
      }
      return
    }
    this.thoughtIndex = undefined
    if (typeof part.text === 'string' && part.text) {
      this.resultId = undefined
      this.partOffsets.set(index, this.text.length)
      this.text += part.text
      effects.push({ type: 'text', index, delta: part.text })
    } else if (isPlainObject(part.executableCode)) {
      const { id, language, code } = part.executableCode
      this.codeId = `gemini-code-${this.hop}:${typeof id === 'string' ? id : index}`
      this.startTool(index, 'code_execution_call', effects)
      effects.push({
        type: 'code_start',
        id: this.codeId,
        execution: {
          code: typeof code === 'string' ? code : '',
          ...(typeof language === 'string' ? { language: language.toLowerCase() } : {}),
        },
      })
    } else if (isPlainObject(part.codeExecutionResult)) {
      const { id, outcome, output } = part.codeExecutionResult
      this.resultId =
        typeof id === 'string'
          ? `gemini-code-${this.hop}:${id}`
          : (this.codeId ?? `gemini-code-${this.hop}:${index}`)
      this.codeId = undefined
      effects.push({
        type: 'code_done',
        id: this.resultId,
        patch: {
          ...(typeof output === 'string' && output ? { output: output.trimEnd() } : {}),
          ...(typeof outcome === 'string' && outcome !== 'OUTCOME_OK'
            ? { failed: true, error: outcome }
            : {}),
        },
      })
    } else if (isPlainObject(part.inlineData)) {
      const { mimeType, data } = part.inlineData
      if (
        typeof mimeType === 'string' &&
        mimeType.startsWith('image/') &&
        typeof data === 'string' &&
        data
      ) {
        if (!this.resultId) this.hasInlineImage = true
        effects.push({ type: 'image', index, data, callId: this.resultId })
      }
    } else if (isPlainObject(part.toolCall)) {
      const call = part.toolCall
      if (call.toolType === 'URL_CONTEXT') {
        this.startTool(index, 'url_context_call', effects)
        this.grounding.startPages(call, index, effects)
      } else if (
        call.toolType === 'GOOGLE_SEARCH_WEB' ||
        call.toolType === 'GOOGLE_SEARCH_IMAGE' ||
        call.toolType === 'GOOGLE_SEARCH'
      ) {
        this.startTool(index, 'google_search_call', effects)
        this.grounding.startSearch(call, index, effects)
      }
    } else if (isPlainObject(part.toolResponse)) {
      this.grounding.finishTool(part.toolResponse, effects)
    } else if (part.functionCall) {
      this.functionCall = true
    }
  }

  private startTool(index: number, stepType: string, effects: GeminiStreamEffect[]) {
    this.resultId = undefined
    // 与引擎的进展说明重分类一致，后续字节引用从正式回答开始计算。
    if (!this.hasInlineImage) {
      this.text = ''
      this.partOffsets.clear()
    }
    effects.push({ type: 'tool_call_start', index, stepType })
  }

  finish(): Record<string, unknown>[] {
    const reason = this.finishReason?.toLowerCase()
    if (this.blockReason || isGeminiBlockedCode(reason)) {
      const code = this.blockReason ?? reason
      throw geminiFailure({ code: isGeminiBlockedCode(code) ? code : 'content_blocked' })
    }
    if (!this.finishReason) {
      throw new UpstreamError({
        message: 'Gemini 流在 finishReason 前结束',
        status: 200,
        type: 'incomplete_stream',
      })
    }
    if (this.status === 'failed') {
      throw new UpstreamError({
        message: 'Gemini 未能完成本次生成。',
        status: 200,
        type: 'invalid_response',
        code: reason,
      })
    }
    return this.parts
  }
}
