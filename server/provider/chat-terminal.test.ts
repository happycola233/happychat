import { describe, expect, it } from 'vitest'
import { classifyChatTerminal } from './chat-terminal'

describe('classifyChatTerminal', () => {
  it.each([
    [{ finishReason: 'stop' }, 'completed'],
    [{ doneObserved: true }, 'completed'],
    [{ finishReason: 'length' }, 'incomplete'],
  ] as const)('归一正常与截断终态 %#', (input, state) => {
    expect(classifyChatTerminal(input).state).toBe(state)
  })

  it.each([
    [{ refusalObserved: true }, 'refusal'],
    [{ finishReason: 'content_filter' }, 'content_filter'],
    [{ toolCallObserved: true }, 'tool_calls'],
    [{ finishReason: 'function_call' }, 'tool_calls'],
  ] as const)('归一拒绝、过滤与工具调用 %#', (input, errorType) => {
    expect(classifyChatTerminal(input)).toMatchObject({
      state: 'failed',
      errorType,
    })
  })

  it('非流式响应缺少 finish_reason 时不猜测为成功', () => {
    expect(classifyChatTerminal({})).toMatchObject({
      state: 'failed',
      errorType: 'invalid_response',
    })
  })
})
