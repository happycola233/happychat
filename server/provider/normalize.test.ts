import { describe, expect, it } from 'vitest'
import { reasoningTextOf } from '@shared/util/processTrack'
import { parseResponse } from './normalize'
import type { UpstreamResponse } from './upstream-types'

describe('parseResponse', () => {
  it('按输出顺序保留 Python 运行记录、失败状态与多段日志，不把工具结果拼入终答', () => {
    const parsed = parseResponse({
      output: [
        {
          type: 'message',
          phase: 'commentary',
          content: [{ type: 'output_text', text: '计算中' }],
        },
        {
          type: 'code_interpreter_call',
          status: 'failed',
          code: '1/0',
          outputs: [{ type: 'logs', logs: 'ZeroDivisionError\n' }],
        },
        { type: 'code_interpreter_call', status: 'completed', code: 'x = 1', outputs: [] },
        {
          type: 'code_interpreter_call',
          status: 'completed',
          code: 'print(1, 2)',
          outputs: [
            { type: 'logs', logs: '1\n' },
            { type: 'image', url: 'https://example.test/image' },
            { type: 'logs', logs: '2' },
          ],
        },
        { type: 'message', content: [{ type: 'output_text', text: '回答' }] },
      ],
    })
    expect(parsed.text).toBe('回答')
    expect(parsed.processSteps).toEqual([
      { kind: 'commentary', text: '计算中' },
      {
        kind: 'code',
        execution: { language: 'python', code: '1/0', output: 'ZeroDivisionError', failed: true },
      },
      { kind: 'code', execution: { language: 'python', code: 'x = 1' } },
      { kind: 'code', execution: { language: 'python', code: 'print(1, 2)', output: '1\n2' } },
    ])
  })

  it('preserves every reasoning summary part as a separate Markdown paragraph', () => {
    const response: UpstreamResponse = {
      output: [
        {
          type: 'reasoning',
          summary: [
            { type: 'summary_text', text: '**Planning**' },
            { type: 'summary_text', text: '**Checking**' },
          ],
        },
        {
          type: 'message',
          content: [{ type: 'output_text', text: 'answer' }],
        },
        {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: '**Answering**' }],
        },
      ],
    }

    const parsed = parseResponse(response)
    expect(parsed.text).toBe('answer')
    expect(reasoningTextOf(parsed)).toBe('**Planning**\n\n**Checking**\n\n**Answering**')
  })

  it('uses raw reasoning_text when an upstream returns no summary', () => {
    const response: UpstreamResponse = {
      output: [
        {
          type: 'reasoning',
          summary: [],
          content: [{ type: 'reasoning_text', text: '第一段推理' }],
        },
        {
          type: 'reasoning',
          summary: [],
          content: [{ type: 'reasoning_text', text: '第二段推理' }],
        },
      ],
    }

    expect(reasoningTextOf(parseResponse(response))).toBe('第一段推理\n\n第二段推理')
  })

  it('reads Venice string summaries in order and keeps summary precedence over raw text', () => {
    const parsed = parseResponse({
      output: [
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: '原始推理' }] },
        { type: 'reasoning', summary: ['第一段', '', '第二段'] },
        { type: 'message', content: [{ type: 'output_text', text: '回答' }] },
      ],
    })

    expect(parsed.processSteps).toEqual([{ kind: 'reasoning', text: '第一段\n\n第二段' }])
    expect(parsed.text).toBe('回答')
  })

  it('prefers a reasoning summary when summary and raw text are both present', () => {
    const response: UpstreamResponse = {
      output: [
        {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: '可展示摘要' }],
          content: [{ type: 'reasoning_text', text: '不应重复展示的原始推理' }],
        },
      ],
    }

    expect(reasoningTextOf(parseResponse(response))).toBe('可展示摘要')
  })
})
