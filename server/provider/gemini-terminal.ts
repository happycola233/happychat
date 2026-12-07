export type GeminiTerminalState = 'completed' | 'incomplete' | 'failed'

export interface GeminiTerminalOutcome {
  state: GeminiTerminalState
  incompleteReason: string | null
  errorType: string | null
}

/** 归一 Interactions 的终态 status；requires_continuation 的续跑由流式引擎负责。 */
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
