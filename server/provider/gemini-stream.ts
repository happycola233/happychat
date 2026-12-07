import { safeHttpUrl } from '@shared/util/url'
import { isPlainObject } from './params'
import type { StreamEvent } from './sse-parse'
import type { GeminiStep, GeminiUsage } from './gemini'
import { UpstreamError } from './errors'
import type { ToolStepEffect } from './tool-step-effects'

export type GeminiStreamEffect =
  | { type: 'text'; index: number; delta: string }
  | { type: 'thinking'; index: number; delta: string }
  /** 注释在所属 model_output 的文本流完之后到达；区间相对该 step 的全部文本。 */
  | { type: 'citation'; index: number; annotation: unknown; stepText: string }
  /** 任一工具调用 step 开始（服务端工具或客户端函数）。 */
  | { type: 'tool_call_start'; index: number; stepType: string }
  | ToolStepEffect

interface StepState {
  step: GeminiStep
  /** function_call 的参数以 JSON 字符串分段到达，停止时再解析。 */
  argumentsJson: string
  stopped: boolean
}

/** 官方错误码与 HTTP 状态的对应关系；流内错误没有 HTTP 终态，按它还原。 */
const GEMINI_ERROR_STATUS: Record<string, number> = {
  invalid_request: 400,
  failed_precondition: 400,
  parameter_unknown: 400,
  out_of_range: 400,
  authentication: 401,
  payment_required: 402,
  permission_denied: 403,
  not_found: 404,
  model_not_found: 404,
  already_exists: 409,
  aborted: 409,
  rate_limit_exceeded: 429,
  quota_exceeded: 429,
  too_many_requests: 429,
  api_error: 500,
  unimplemented: 501,
  service_unavailable: 503,
  deadline_exceeded: 504,
  gateway_timeout: 504,
}

/** 策略拦截类错误码：重试同一请求不会成功，按请求错误处理。 */
const GEMINI_BLOCKED_CODES = new Set([
  'safety',
  'recitation',
  'language',
  'prohibited_content',
  'spii',
  'blocklist',
  'content_blocked',
  'image_safety',
  'image_prohibited_content',
  'image_recitation',
  'image_other',
])

/** 策略拦截说明内容本身不被接受：已展示的部分输出也应丢弃，且重试无意义。 */
export function isGeminiBlockedError(error: unknown): boolean {
  return (
    isPlainObject(error) && typeof error.code === 'string' && GEMINI_BLOCKED_CODES.has(error.code)
  )
}

export function geminiErrorFromObject(error: unknown, fallbackMessage: string): UpstreamError {
  const record = isPlainObject(error) ? error : {}
  const code = typeof record.code === 'string' ? record.code : 'stream_error'
  return new UpstreamError({
    status: GEMINI_ERROR_STATUS[code] ?? (GEMINI_BLOCKED_CODES.has(code) ? 400 : 500),
    code,
    rawMessage: typeof record.message === 'string' ? record.message : fallbackMessage,
  })
}

/** 上游只以 is_error 标记失败、不给错误码时使用的通用错误码。 */
const GEMINI_TOOL_ERROR = 'error'

/** 一次 URL Context 调用可读取多个网址，过程轨按网址分行。 */
function urlContextRowId(callId: string, url: string): string {
  return `${callId}:${url}`
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function textOfContentList(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : ''
  return content
    .filter(isPlainObject)
    .map((item) => (typeof item.text === 'string' ? item.text : ''))
    .join('')
}

/**
 * 单个 Interactions 流的确定性聚合器：按 step index 还原完整 steps（供私有回放），
 * 同时把可展示的正文、思考摘要、引用与工具调用状态作为 effect 交给引擎。
 */
export class GeminiStreamAccumulator {
  private readonly steps = new Map<number, StepState>()

  interactionId: string | null = null
  status: string | null = null
  continuationToken: string | null = null
  usage: GeminiUsage = {}
  /** 终态 interaction 上记录的诊断错误（status=failed 时说明原因）。 */
  errors: unknown[] = []

  accept(event: StreamEvent): GeminiStreamEffect[] {
    const eventType = typeof event.data.event_type === 'string' ? event.data.event_type : event.type
    switch (eventType) {
      case 'interaction.created':
      case 'interaction.completed':
        this.acceptInteraction(event.data.interaction)
        return []
      case 'interaction.status_update':
        if (typeof event.data.status === 'string') this.status = event.data.status
        if (typeof event.data.continuation_token === 'string') {
          this.continuationToken = event.data.continuation_token
        }
        if (isPlainObject(event.data.usage)) this.usage = event.data.usage as GeminiUsage
        return []
      case 'step.start':
        return this.startStep(event.data)
      case 'step.delta':
        return this.applyDelta(event.data)
      case 'step.stop':
        return this.stopStep(event.data)
      case 'error':
        throw geminiErrorFromObject(event.data.error, 'Gemini 流式响应失败')
      // done 与未来新增事件不影响聚合。
      default:
        return []
    }
  }

  /** 按 index 排序的完整 steps；终态缺失或仍有未结束的 step 都说明流被截断。 */
  finish(): GeminiStep[] {
    if ([...this.steps.values()].some((state) => !state.stopped)) {
      throw new UpstreamError({
        message: 'Gemini 流在 step.stop 前结束',
        status: 200,
        type: 'incomplete_stream',
      })
    }
    if (!this.status || this.status === 'in_progress') {
      throw new UpstreamError({
        message: 'Gemini 流在 interaction.completed 前结束',
        status: 200,
        type: 'incomplete_stream',
      })
    }
    return [...this.steps.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, state]) => state.step)
  }

  private acceptInteraction(interaction: unknown): void {
    if (!isPlainObject(interaction)) return
    if (typeof interaction.id === 'string') this.interactionId = interaction.id
    if (typeof interaction.status === 'string') this.status = interaction.status
    if (typeof interaction.continuation_token === 'string') {
      this.continuationToken = interaction.continuation_token
    }
    if (isPlainObject(interaction.usage)) this.usage = interaction.usage as GeminiUsage
    if (Array.isArray(interaction.errors)) this.errors = interaction.errors
  }

  private stateOf(data: Record<string, unknown>, eventType: string): [number, StepState] {
    if (typeof data.index !== 'number') throw new Error(`Gemini ${eventType} 事件缺少 index`)
    const state = this.steps.get(data.index)
    if (!state) throw new Error(`Gemini ${eventType} 引用了未知 index ${data.index}`)
    return [data.index, state]
  }

  private startStep(data: Record<string, unknown>): GeminiStreamEffect[] {
    if (typeof data.index !== 'number' || !isPlainObject(data.step)) {
      throw new Error('Gemini step.start 事件缺少 index 或 step')
    }
    const step = structuredClone(data.step)
    this.steps.set(data.index, { step, argumentsJson: '', stopped: false })
    const stepType = typeof step.type === 'string' ? step.type : ''
    if (!stepType.endsWith('_call')) return []
    const effects: GeminiStreamEffect[] = [{ type: 'tool_call_start', index: data.index, stepType }]
    const id = typeof step.id === 'string' ? step.id : `call-${data.index}`
    // 参数随后的 delta 才到达；URL Context 要等网址列表齐全才按网址分行。
    if (stepType === 'google_search_call') {
      effects.push({ type: 'search_start', id, action: { type: 'search' } })
    } else if (stepType === 'code_execution_call') {
      effects.push({ type: 'code_start', id, execution: { code: '' } })
    }
    return effects
  }

  private applyDelta(data: Record<string, unknown>): GeminiStreamEffect[] {
    const [index, state] = this.stateOf(data, 'step.delta')
    if (!isPlainObject(data.delta)) return []
    const { type: deltaType, ...delta } = data.delta
    const step = state.step
    switch (deltaType) {
      case 'text': {
        const text = typeof delta.text === 'string' ? delta.text : ''
        const content = Array.isArray(step.content) ? step.content : (step.content = [])
        const last = content.at(-1)
        if (isPlainObject(last) && last.type === 'text' && typeof last.text === 'string') {
          last.text += text
        } else {
          content.push({ type: 'text', text })
        }
        return text ? [{ type: 'text', index, delta: text }] : []
      }
      case 'text_annotation_delta': {
        const annotations = Array.isArray(delta.annotations) ? delta.annotations : []
        const content = Array.isArray(step.content) ? step.content : []
        const last = content.at(-1)
        if (isPlainObject(last)) {
          last.annotations = [
            ...(Array.isArray(last.annotations) ? last.annotations : []),
            ...structuredClone(annotations),
          ]
        }
        const stepText = textOfContentList(content)
        return annotations.map((annotation) => ({ type: 'citation', index, annotation, stepText }))
      }
      case 'thought_summary': {
        const summary = Array.isArray(step.summary) ? step.summary : (step.summary = [])
        const item = isPlainObject(delta.content) ? structuredClone(delta.content) : null
        if (!item) return []
        const last = summary.at(-1)
        // 摘要文本可能分多段到达，同类文本块合并为一段，与非流式响应的形态一致。
        if (
          isPlainObject(last) &&
          last.type === 'text' &&
          typeof last.text === 'string' &&
          (item.type === undefined || item.type === 'text') &&
          typeof item.text === 'string'
        ) {
          last.text += item.text
        } else {
          summary.push(item.type === undefined ? { type: 'text', ...item } : item)
        }
        return typeof item.text === 'string' && item.text
          ? [{ type: 'thinking', index, delta: item.text }]
          : []
      }
      case 'thought_signature':
        if (typeof delta.signature === 'string') step.signature = delta.signature
        return []
      case 'arguments_delta':
        if (typeof delta.arguments === 'string') state.argumentsJson += delta.arguments
        return []
      default:
        // 服务端工具的参数、结果与签名都在同名 delta 中整体到达，按字段写回 step。
        Object.assign(step, structuredClone(delta))
        return []
    }
  }

  private stopStep(data: Record<string, unknown>): GeminiStreamEffect[] {
    const [, state] = this.stateOf(data, 'step.stop')
    state.stopped = true
    const step = state.step
    if (state.argumentsJson) step.arguments = JSON.parse(state.argumentsJson)
    const id = typeof step.id === 'string' ? step.id : ''
    const callId = typeof step.call_id === 'string' ? step.call_id : ''
    const args = isPlainObject(step.arguments) ? step.arguments : {}
    const failed = step.is_error === true
    switch (step.type) {
      case 'google_search_call': {
        const queries = stringArray(args.queries)
        return [
          {
            type: 'search_update',
            id,
            action: { type: 'search', ...(queries.length ? { queries } : {}) },
          },
        ]
      }
      case 'google_search_result':
        // 结果只含搜索建议的展示片段，没有网页列表；失败也没有错误码。
        return [
          {
            type: 'search_done',
            id: callId,
            patch: failed ? { error: GEMINI_TOOL_ERROR } : {},
            fallback: { type: 'search' },
          },
        ]
      case 'url_context_call':
        return stringArray(args.urls).flatMap((rawUrl): GeminiStreamEffect[] => {
          const url = safeHttpUrl(rawUrl)
          return url
            ? [
                {
                  type: 'search_start',
                  id: urlContextRowId(id, url),
                  action: { type: 'open_page', url },
                },
              ]
            : []
        })
      case 'url_context_result':
        return (Array.isArray(step.result) ? step.result : [])
          .filter(isPlainObject)
          .flatMap((result): GeminiStreamEffect[] => {
            const url = typeof result.url === 'string' ? safeHttpUrl(result.url) : null
            if (!url) return []
            const status = typeof result.status === 'string' ? result.status : 'success'
            const readFailed = failed || status !== 'success'
            return [
              {
                type: 'search_done',
                id: urlContextRowId(callId, url),
                patch: readFailed
                  ? { error: status === 'success' ? GEMINI_TOOL_ERROR : status }
                  : { sources: [{ url }] },
                fallback: { type: 'open_page', url },
              },
            ]
          })
      case 'code_execution_call': {
        const language = typeof args.language === 'string' ? args.language.toLowerCase() : ''
        return [
          {
            type: 'code_update',
            id,
            execution: {
              ...(language ? { language } : {}),
              code: typeof args.code === 'string' ? args.code : '',
            },
          },
        ]
      }
      case 'code_execution_result': {
        const output = textOfContentList(step.result).trimEnd()
        return [
          {
            type: 'code_done',
            id: callId,
            patch: { ...(output ? { output } : {}), ...(failed ? { failed: true } : {}) },
          },
        ]
      }
      default:
        return []
    }
  }
}
