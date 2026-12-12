import { describe, expect, it } from 'vitest'
import { GeminiStreamAccumulator } from './gemini-stream'
import { isGeminiBlockedError } from './gemini-terminal'
import { UpstreamError } from './errors'
import type { StreamEvent } from './sse-parse'

function event(eventType: string, data: Record<string, unknown> = {}): StreamEvent {
  return { type: 'message', data: { event_type: eventType, ...data } }
}

function feed(accumulator: GeminiStreamAccumulator, events: StreamEvent[]) {
  return events.flatMap((item) => accumulator.accept(item))
}

describe('GeminiStreamAccumulator', () => {
  it('还原完整 steps，并把工具调用、思考摘要与引用转换为 effect', () => {
    const accumulator = new GeminiStreamAccumulator()
    const effects = feed(accumulator, [
      event('interaction.created', { interaction: { id: 'int_1', status: 'in_progress' } }),
      event('step.start', { index: 0, step: { type: 'thought' } }),
      event('step.delta', {
        index: 0,
        delta: { type: 'thought_summary', content: { text: '**规划**\n\n' } },
      }),
      event('step.delta', {
        index: 0,
        delta: { type: 'thought_summary', content: { text: '先搜' } },
      }),
      event('step.delta', { index: 0, delta: { type: 'thought_signature', signature: 'sig-0' } }),
      event('step.stop', { index: 0 }),
      event('step.start', { index: 1, step: { type: 'url_context_call', id: 'call_url' } }),
      event('step.delta', {
        index: 1,
        delta: {
          type: 'url_context_call',
          signature: 'sig-1',
          arguments: { urls: ['https://example.com/a', 'https://example.com/b'] },
        },
      }),
      event('step.stop', { index: 1 }),
      event('step.start', { index: 2, step: { type: 'google_search_call', id: 'call_search' } }),
      event('step.delta', {
        index: 2,
        delta: { type: 'google_search_call', arguments: { queries: ['nobel 2024'] } },
      }),
      event('step.stop', { index: 2 }),
      event('step.start', { index: 3, step: { type: 'code_execution_call', id: 'call_code' } }),
      event('step.delta', {
        index: 3,
        delta: {
          type: 'code_execution_call',
          arguments: { language: 'PYTHON', code: 'print(1)' },
        },
      }),
      event('step.stop', { index: 3 }),
      event('step.start', { index: 4, step: { type: 'url_context_result', call_id: 'call_url' } }),
      event('step.delta', {
        index: 4,
        delta: {
          type: 'url_context_result',
          result: [
            { url: 'https://example.com/a', status: 'success' },
            { url: 'https://example.com/b', status: 'paywall' },
          ],
          is_error: false,
        },
      }),
      event('step.stop', { index: 4 }),
      event('step.start', {
        index: 5,
        step: { type: 'google_search_result', call_id: 'call_search' },
      }),
      event('step.delta', {
        index: 5,
        delta: { type: 'google_search_result', result: [{ search_suggestions: '<div/>' }] },
      }),
      event('step.stop', { index: 5 }),
      event('step.start', {
        index: 6,
        step: { type: 'code_execution_result', call_id: 'call_code' },
      }),
      event('step.delta', {
        index: 6,
        delta: { type: 'code_execution_result', result: '1\n', is_error: false },
      }),
      event('step.stop', { index: 6 }),
      event('step.start', { index: 7, step: { type: 'model_output' } }),
      event('step.delta', { index: 7, delta: { type: 'text', text: '答案' } }),
      event('step.delta', { index: 7, delta: { type: 'text', text: '。' } }),
      event('step.delta', {
        index: 7,
        delta: {
          type: 'text_annotation_delta',
          annotations: [
            { type: 'url_citation', url: 'https://example.com/a', start_index: 0, end_index: 6 },
          ],
        },
      }),
      event('step.stop', { index: 7 }),
      event('interaction.completed', {
        interaction: {
          id: 'int_1',
          status: 'completed',
          usage: { total_input_tokens: 10, total_output_tokens: 3 },
        },
      }),
      event('done'),
    ])

    expect(effects).toEqual([
      { type: 'thinking', index: 0, delta: '**规划**\n\n' },
      { type: 'thinking', index: 0, delta: '先搜' },
      { type: 'tool_call_start', index: 1, stepType: 'url_context_call' },
      {
        type: 'search_start',
        id: 'call_url:https://example.com/a',
        action: { type: 'open_page', url: 'https://example.com/a' },
      },
      {
        type: 'search_start',
        id: 'call_url:https://example.com/b',
        action: { type: 'open_page', url: 'https://example.com/b' },
      },
      { type: 'tool_call_start', index: 2, stepType: 'google_search_call' },
      { type: 'search_start', id: 'call_search', action: { type: 'search' } },
      {
        type: 'search_update',
        id: 'call_search',
        action: { type: 'search', queries: ['nobel 2024'] },
      },
      { type: 'tool_call_start', index: 3, stepType: 'code_execution_call' },
      { type: 'code_start', id: 'call_code', execution: { code: '' } },
      {
        type: 'code_update',
        id: 'call_code',
        execution: { language: 'python', code: 'print(1)' },
      },
      {
        type: 'search_done',
        id: 'call_url:https://example.com/a',
        patch: { sources: [{ url: 'https://example.com/a' }] },
        fallback: { type: 'open_page', url: 'https://example.com/a' },
      },
      {
        type: 'search_done',
        id: 'call_url:https://example.com/b',
        patch: { error: 'paywall' },
        fallback: { type: 'open_page', url: 'https://example.com/b' },
      },
      { type: 'search_done', id: 'call_search', patch: {}, fallback: { type: 'search' } },
      { type: 'code_done', id: 'call_code', patch: { output: '1' } },
      { type: 'text', index: 7, delta: '答案' },
      { type: 'text', index: 7, delta: '。' },
      {
        type: 'citation',
        index: 7,
        annotation: {
          type: 'url_citation',
          url: 'https://example.com/a',
          start_index: 0,
          end_index: 6,
        },
        blockText: '答案。',
      },
    ])

    const steps = accumulator.finish()
    expect(steps[0]).toEqual({
      type: 'thought',
      summary: [{ type: 'text', text: '**规划**\n\n先搜' }],
      signature: 'sig-0',
    })
    expect(steps[1]).toEqual({
      type: 'url_context_call',
      id: 'call_url',
      signature: 'sig-1',
      arguments: { urls: ['https://example.com/a', 'https://example.com/b'] },
    })
    expect(steps[7]).toEqual({
      type: 'model_output',
      content: [
        {
          type: 'text',
          text: '答案。',
          annotations: [
            { type: 'url_citation', url: 'https://example.com/a', start_index: 0, end_index: 6 },
          ],
        },
      ],
    })
    expect(accumulator.interactionId).toBe('int_1')
    expect(accumulator.status).toBe('completed')
    expect(accumulator.usage).toEqual({ total_input_tokens: 10, total_output_tokens: 3 })
  })

  it('函数调用的参数分段到达，停止时解析为对象', () => {
    const accumulator = new GeminiStreamAccumulator()
    feed(accumulator, [
      event('step.start', { index: 0, step: { type: 'function_call', id: 'fn', name: 'f' } }),
      event('step.delta', { index: 0, delta: { type: 'arguments_delta', arguments: '{"a":' } }),
      event('step.delta', { index: 0, delta: { type: 'arguments_delta', arguments: '1}' } }),
      event('step.stop', { index: 0 }),
      event('interaction.status_update', { status: 'requires_action' }),
    ])
    expect(accumulator.finish()).toEqual([
      { type: 'function_call', id: 'fn', name: 'f', arguments: { a: 1 } },
    ])
  })

  it('截断的流与流内错误分别报告', () => {
    const truncated = new GeminiStreamAccumulator()
    feed(truncated, [event('step.start', { index: 0, step: { type: 'model_output' } })])
    expect(() => truncated.finish()).toThrow(UpstreamError)

    const noTerminal = new GeminiStreamAccumulator()
    feed(noTerminal, [event('interaction.status_update', { status: 'in_progress' })])
    expect(() => noTerminal.finish()).toThrow(/interaction.completed/)
    feed(noTerminal, [event('interaction.status_update', { status: 'completed' })])
    expect(() => noTerminal.finish()).toThrow(/interaction.completed/)

    expect(() =>
      new GeminiStreamAccumulator().accept(
        event('error', { error: { code: 'rate_limit_exceeded', message: 'slow down' } }),
      ),
    ).toThrow(expect.objectContaining({ status: 429, code: 'rate_limit_exceeded' }))
    expect(() =>
      new GeminiStreamAccumulator().accept(event('error', { error: { code: 400 } })),
    ).toThrow(expect.objectContaining({ status: 400, code: '400' }))
  })

  it('续跑令牌与策略拦截错误', () => {
    const accumulator = new GeminiStreamAccumulator()
    feed(accumulator, [
      event('interaction.completed', {
        interaction: {
          id: 'int_hop',
          status: 'requires_continuation',
          continuation_token: 'token-1',
        },
      }),
    ])
    expect(accumulator.status).toBe('requires_continuation')
    expect(accumulator.continuationToken).toBe('token-1')
    expect(isGeminiBlockedError({ code: 'safety' })).toBe(true)
    expect(isGeminiBlockedError({ code: 'api_error' })).toBe(false)
  })
})
