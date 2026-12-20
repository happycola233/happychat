import { describe, expect, it } from 'vitest'
import { compactRunEventsForReplay, type ReplayableRunEvent } from './replay'

const ev = (
  sequenceNumber: number,
  type: string,
  data: Record<string, unknown> = {},
): ReplayableRunEvent => ({
  type,
  sequenceNumber,
  data,
})

describe('compactRunEventsForReplay', () => {
  it('合并同一次 Python 调用的代码片段，保留调用边界', () => {
    const type = 'response.code_interpreter_call_code.delta'
    expect(
      compactRunEventsForReplay([
        ev(1, type, { item_id: 'ci_a', delta: 'print' }),
        ev(2, type, { item_id: 'ci_a', delta: '(1)' }),
        ev(3, type, { item_id: 'ci_b', delta: '2' }),
      ]),
    ).toEqual([
      ev(2, type, { item_id: 'ci_a', delta: 'print(1)' }),
      ev(3, type, { item_id: 'ci_b', delta: '2' }),
    ])
  })

  it('preserves the first delta timestamp while advancing the replay cursor', () => {
    const compacted = compactRunEventsForReplay([
      {
        ...ev(1, 'response.reasoning_summary_text.delta', { delta: '第一' }),
        createdAt: new Date(1000),
      },
      {
        ...ev(2, 'response.reasoning_summary_text.delta', { delta: '段' }),
        createdAt: new Date(4000),
      },
    ])
    expect(compacted).toEqual([
      {
        ...ev(2, 'response.reasoning_summary_text.delta', { delta: '第一段' }),
        createdAt: new Date(1000),
      },
    ])
  })

  it('merges consecutive text deltas and keeps the latest sequence cursor', () => {
    const compacted = compactRunEventsForReplay([
      ev(0, 'run.created'),
      ev(1, 'response.output_text.delta', { delta: '你', item_id: 'msg_1' }),
      ev(2, 'response.output_text.delta', { delta: '好', item_id: 'msg_1' }),
      ev(3, 'run.done', { state: 'completed' }),
    ])

    expect(compacted).toEqual([
      ev(0, 'run.created'),
      ev(2, 'response.output_text.delta', { delta: '你好', item_id: 'msg_1' }),
      ev(3, 'run.done', { state: 'completed' }),
    ])
  })

  it('does not merge across event types or output slots', () => {
    const compacted = compactRunEventsForReplay([
      ev(1, 'response.output_text.delta', { delta: 'a', item_id: 'msg_1' }),
      ev(2, 'response.reasoning_summary_text.delta', {
        delta: 'b',
        item_id: 'rs_1',
        output_index: 0,
        summary_index: 0,
      }),
      ev(3, 'response.reasoning_summary_text.delta', {
        delta: 'c',
        item_id: 'rs_1',
        output_index: 0,
        summary_index: 1,
      }),
      ev(4, 'response.output_text.delta', { delta: 'd', item_id: 'msg_1' }),
    ])

    expect(compacted).toEqual([
      ev(1, 'response.output_text.delta', { delta: 'a', item_id: 'msg_1' }),
      ev(2, 'response.reasoning_summary_text.delta', {
        delta: 'b',
        item_id: 'rs_1',
        output_index: 0,
        summary_index: 0,
      }),
      ev(3, 'response.reasoning_summary_text.delta', {
        delta: 'c',
        item_id: 'rs_1',
        output_index: 0,
        summary_index: 1,
      }),
      ev(4, 'response.output_text.delta', { delta: 'd', item_id: 'msg_1' }),
    ])
  })

  it('replays stored Venice reasoning under the same event name as a live stream', () => {
    const stored = (seq: number, delta: string) =>
      ev(seq, 'response.reasoning.delta', { type: 'response.reasoning.delta', item_id: 'r', delta })
    expect(compactRunEventsForReplay([stored(1, '第一'), stored(2, '段')])).toEqual([
      ev(2, 'response.reasoning_text.delta', {
        type: 'response.reasoning_text.delta',
        item_id: 'r',
        delta: '第一段',
      }),
    ])
  })

  it('merges raw reasoning deltas only within the same content part', () => {
    const compacted = compactRunEventsForReplay([
      ev(1, 'response.reasoning_text.delta', {
        delta: '第一',
        item_id: 'rs_1',
        output_index: 0,
        content_index: 0,
      }),
      ev(2, 'response.reasoning_text.delta', {
        delta: '段',
        item_id: 'rs_1',
        output_index: 0,
        content_index: 0,
      }),
      ev(3, 'response.reasoning_text.delta', {
        delta: '第二段',
        item_id: 'rs_2',
        output_index: 1,
        content_index: 0,
      }),
    ])

    expect(compacted).toEqual([
      ev(2, 'response.reasoning_text.delta', {
        delta: '第一段',
        item_id: 'rs_1',
        output_index: 0,
        content_index: 0,
      }),
      ev(3, 'response.reasoning_text.delta', {
        delta: '第二段',
        item_id: 'rs_2',
        output_index: 1,
        content_index: 0,
      }),
    ])
  })
})
