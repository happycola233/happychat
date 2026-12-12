export type ChatTerminalState = 'completed' | 'incomplete' | 'failed'

export interface ChatTerminalOutcome {
  state: ChatTerminalState
  incompleteReason: string | null
  errorType: string | null
}

interface ClassifyChatTerminalInput {
  finishReason?: string | null
  refusalObserved?: boolean
  toolCallObserved?: boolean
  /** 部分兼容网关只用 [DONE] 表示正常完成。 */
  doneObserved?: boolean
}

/** 只归一 Chat Completions 的业务终态；错误文案与持久化由调用方负责。 */
export function classifyChatTerminal(input: ClassifyChatTerminalInput): ChatTerminalOutcome {
  if (input.refusalObserved) {
    return {
      state: 'failed',
      incompleteReason: null,
      errorType: 'refusal',
    }
  }
  if (input.toolCallObserved) {
    return {
      state: 'failed',
      incompleteReason: null,
      errorType: 'tool_calls',
    }
  }

  switch (input.finishReason) {
    case 'stop':
      return {
        state: 'completed',
        incompleteReason: null,
        errorType: null,
      }
    case 'length':
      return {
        state: 'incomplete',
        incompleteReason: 'max_output_tokens',
        errorType: null,
      }
    case 'content_filter':
      return {
        state: 'failed',
        incompleteReason: null,
        errorType: 'content_filter',
      }
    case 'tool_calls':
    case 'function_call':
      return {
        state: 'failed',
        incompleteReason: null,
        errorType: 'tool_calls',
      }
    case null:
    case undefined:
    case '':
      return input.doneObserved
        ? {
            state: 'completed',
            incompleteReason: null,
            errorType: null,
          }
        : {
            state: 'failed',
            incompleteReason: null,
            errorType: 'invalid_response',
          }
    default:
      return {
        state: 'failed',
        incompleteReason: null,
        errorType: 'unsupported_finish_reason',
      }
  }
}
