import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { MessageDTO } from '@shared/types/api'
import { SharedMessage } from './SharedChatPage'

const LONG_URL = `https://example.com/${'a'.repeat(160)}`

function userMessage(text: string): MessageDTO {
  return {
    id: 'user-1',
    conversationId: 'conversation-1',
    parentId: null,
    role: 'user',
    status: 'complete',
    content: [{ type: 'input_text', text }],
    modelId: null,
    modelLabel: null,
    runId: null,
    processSteps: [],
    reasoningDurationMs: null,
    generationDurationMs: null,
    annotations: null,
    usage: null,
    errorMessage: null,
    createdAt: 1,
  }
}

describe('shared user message', () => {
  it.each([
    ['content_filter', 'safety', '安全策略'],
    ['refusal', null, '拒绝继续生成'],
    ['content_filter', null, '安全策略'],
  ])(
    '图文按原顺序展示，图片只使用分享地址，%s 提示跟在部分回答后面（%s）',
    (errorType, errorCode, reason) => {
      const html = renderToStaticMarkup(
        <SharedMessage
          m={{
            ...userMessage(''),
            role: 'assistant',
            status: 'error',
            content: [
              { type: 'output_text', text: '图前图后' },
              {
                type: 'image_result',
                attachment_id: 'chart',
                placement: { kind: 'inline', textOffset: 2 },
              },
            ],
            errorMessage: '已停止',
            errorDetail: {
              errorType,
              errorCode,
              httpStatus: 200,
              retryCount: 0,
            },
          }}
          token="share-token"
          showCost={false}
          costDisplay={{ currency: 'USD', usdToCnyRate: null }}
        />,
      )
      // React 会在正文前输出预加载链接，顺序只看实际显示的 img 元素。
      const image = html.indexOf('<img ')
      expect(html).toContain('src="/api/shares/share-token/attachments/chart"')
      expect(html.indexOf('图前')).toBeGreaterThan(-1)
      expect(image).toBeGreaterThan(html.indexOf('图前'))
      expect(html.indexOf('图后')).toBeGreaterThan(image)
      expect(html.indexOf(reason!)).toBeGreaterThan(html.indexOf('图后'))
      expect(html).not.toContain('/api/attachments/')
      expect(html.match(/<img /g)).toHaveLength(1)
    },
  )

  it('allows an uninterrupted URL to wrap inside the message bubble', () => {
    const html = renderToStaticMarkup(
      <SharedMessage
        m={userMessage(LONG_URL)}
        token="share-token"
        showCost={false}
        costDisplay={{ currency: 'USD', usdToCnyRate: null }}
      />,
    )

    expect(html).toContain('[overflow-wrap:anywhere]')
    expect(html).toContain(LONG_URL)
  })
})

describe('shared interrupted replies', () => {
  it.each([null, 45])('分享快照缺少可靠思考时长（%s）时显示若干秒', (reasoningDurationMs) => {
    const html = renderToStaticMarkup(
      <SharedMessage
        m={{
          ...userMessage(''),
          role: 'assistant',
          processSteps: [{ kind: 'reasoning', text: '测试思考摘要' }],
          reasoningDurationMs,
        }}
        token="share-token"
        showCost={false}
        costDisplay={{ currency: 'USD', usdToCnyRate: null }}
      />,
    )
    expect(html).toContain('已思考若干秒')
    expect(html).not.toContain('已思考 0s')
  })

  it.each([
    { reasoningStarted: true, expected: true },
    { reasoningStarted: undefined, expected: false },
  ])('没有思考摘要的未知时长按快照标记显示（%o）', ({ reasoningStarted, expected }) => {
    const html = renderToStaticMarkup(
      <SharedMessage
        m={{ ...userMessage('回答'), role: 'assistant', reasoningStarted }}
        token="share-token"
        showCost={false}
        costDisplay={{ currency: 'USD', usdToCnyRate: null }}
      />,
    )
    expect(html.includes('已思考若干秒')).toBe(expected)
  })

  it('keeps truncation explanations in a shared snapshot without an answer', () => {
    const html = renderToStaticMarkup(
      <SharedMessage
        m={{
          ...userMessage(''),
          role: 'assistant',
          status: 'interrupted',
          content: [],
          errorMessage: '生成因长度限制被截断',
        }}
        token="share-token"
        showCost={false}
        costDisplay={{ currency: 'USD', usdToCnyRate: null }}
      />,
    )
    expect(html).toContain('run-interruption-notice')
    expect(html).toContain('生成因长度限制被截断')
    expect(html).toContain('尚未生成最终回复。')
  })
})
