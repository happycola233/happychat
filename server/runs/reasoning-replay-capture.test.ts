import { describe, expect, it, vi } from 'vitest'
import type { ModelParams } from '@shared/types/domain'
import type { UpstreamResponse } from '../provider/upstream-types'
import { buildResponsesReplayContext } from './reasoning-replay-capture'

const provider = { id: 'provider-1', baseUrl: 'https://example.test/v1' }
const model = {
  kind: 'responses' as const,
  modelId: 'gpt-test',
  replayProviderContext: true,
  capabilities: { reasoning: true },
  allowedEfforts: ['none', 'medium'],
  defaultParams: null,
  defaultEffort: 'medium',
}
const reasoningItem = {
  id: 'rs_1',
  type: 'reasoning',
  content: [],
  encrypted_content: 'opaque-cipher',
  summary: [{ type: 'summary_text', text: '摘要' }],
}
const response: UpstreamResponse = {
  output: [reasoningItem, { id: 'msg_1', type: 'message', content: [] }],
  reasoning: { context: 'all_turns' },
}

function capture(overrides: Partial<Parameters<typeof buildResponsesReplayContext>[0]> = {}) {
  return buildResponsesReplayContext({
    runId: 'run-1',
    terminalState: 'completed',
    model,
    provider,
    response,
    ...overrides,
  })
}

describe('Responses replay capture', () => {
  it('keeps terminal reasoning items verbatim with the source snapshot and echoed context', () => {
    const context = capture()

    expect(context).toEqual({
      version: 1,
      source: {
        providerId: 'provider-1',
        providerBaseUrl: 'https://example.test/v1',
        upstreamModelId: 'gpt-test',
      },
      reasoningContext: 'all_turns',
      items: [reasoningItem],
    })
    expect(context?.items[0]).toBe(reasoningItem)
  })

  it.each([
    ['switch off', { model: { ...model, replayProviderContext: false } }],
    ['effort none', { requestParams: { reasoning_effort: 'none' } satisfies ModelParams }],
    ['chat protocol', { model: { ...model, kind: 'chat' as const } }],
    ['failed response', { terminalState: 'failed' as const }],
    ['canceled response', { terminalState: 'canceled' as const }],
  ])('does not capture for %s', (_label, overrides) => {
    expect(capture(overrides)).toBeNull()
  })

  it('captures a completed part from an incomplete terminal response', () => {
    expect(capture({ terminalState: 'incomplete' })?.items).toEqual([reasoningItem])
  })

  it('关闭思考仍保留已结束的工具和错误日志，不回放未结束或缺少标识的工具', () => {
    const code = {
      id: 'ci_1',
      type: 'code_interpreter_call',
      container_id: 'container-1',
      status: 'failed',
      code: '1 / 0',
      outputs: [{ type: 'logs', logs: 'ZeroDivisionError\n' }],
    }
    const response = {
      output: [
        reasoningItem,
        { ...code, created_by: 'assistant' },
        { ...code, id: 'ci_2', status: 'in_progress' },
        { ...code, id: 'ci_3', container_id: undefined },
        { id: 'fc_1', type: 'function_call', status: 'completed' },
        { id: 'ws_1', type: 'web_search_call', status: 'searching' },
      ],
    }
    expect(capture({ response, requestParams: { reasoning_effort: 'none' } })?.items).toEqual([
      code,
    ])
    expect(capture({ response, model: { ...model, replayProviderContext: false } })).toBeNull()
    expect(capture({ response, terminalState: 'failed' })).toBeNull()
  })

  it('drops the whole context above 256KB and warns with the run id', () => {
    const warn = vi.fn()
    const oversizedResponse: UpstreamResponse = {
      output: [{ type: 'reasoning', encrypted_content: 'x'.repeat(256 * 1024) }],
    }

    expect(capture({ response: oversizedResponse, warn })).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('run run-1'))
  })
})
