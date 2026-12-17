import { isGeminiBlockedCode } from '@shared/util/runError'
import { upstreamCode, UpstreamError } from './errors'
import { isPlainObject } from './params'

export type GeminiTerminalState = 'completed' | 'incomplete' | 'failed'

export interface GeminiTerminalOutcome {
  state: GeminiTerminalState
  incompleteReason: string | null
  errorType: string | null
}

/** 两种 Gemini 接口共用终态与结算规则，requires_continuation 由流式引擎负责。 */
export function classifyGeminiTerminal(status: string | null | undefined): GeminiTerminalOutcome {
  switch (status) {
    case 'completed':
      return { state: 'completed', incompleteReason: null, errorType: null }
    case 'incomplete':
      return { state: 'incomplete', incompleteReason: 'max_output_tokens', errorType: null }
    // 模型请求执行客户端函数；本站不提供客户端工具执行器。
    case 'requires_action':
      return { state: 'failed', incompleteReason: null, errorType: 'tool_use' }
    case 'failed':
    case 'cancelled':
      return { state: 'failed', incompleteReason: null, errorType: status }
    default:
      return { state: 'failed', incompleteReason: null, errorType: 'invalid_response' }
  }
}

/** 流式 error 和 HTTP 200 的失败终态共用同一套错误码映射。 */
const GEMINI_ERROR_STATUS: Record<string, number> = {
  invalid_argument: 400,
  unauthenticated: 401,
  resource_exhausted: 429,
  unavailable: 503,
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

/** 拦截时保留已收到的内容，不再重试，也不把拦截当作线路故障。 */
export function isGeminiBlockedError(error: unknown): boolean {
  return isPlainObject(error) && isGeminiBlockedCode(error.code)
}

export function geminiFailure(errors: unknown): UpstreamError {
  // 同一终态中可能同时包含数个诊断，策略拦截应优先于可重试的故障。
  const error = Array.isArray(errors) ? (errors.find(isGeminiBlockedError) ?? errors[0]) : errors
  const record = isPlainObject(error) ? error : {}
  // generateContent 使用数字 code 和状态名，Interactions 直接将错误名写在 code 中。
  const rawCode = upstreamCode(record.code)
  const httpStatus = rawCode && /^[45]\d{2}$/.test(rawCode) ? Number(rawCode) : undefined
  const code =
    (httpStatus || !rawCode) && typeof record.status === 'string'
      ? record.status.toLowerCase()
      : (rawCode ?? 'stream_error')
  const blocked = isGeminiBlockedCode(code)
  return new UpstreamError({
    status: blocked ? 400 : (httpStatus ?? GEMINI_ERROR_STATUS[code] ?? 500),
    type: blocked ? 'content_filter' : undefined,
    code,
    rawMessage: typeof record.message === 'string' ? record.message : 'Gemini 生成失败',
  })
}
