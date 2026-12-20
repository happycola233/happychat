import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { liveStepsFromPersisted, type LiveProcessStep } from '../sse/eventReducer'
import { ProcessTrack } from './ProcessTrack'
import { SearchStepContent } from './SearchStep'

const reasoningStep = (text: string): LiveProcessStep => ({
  kind: 'reasoning',
  id: 'reasoning-1',
  text,
  partKey: null,
})

describe('ProcessTrack', () => {
  it.each([null, undefined, 0, 417])('时长 %s 不足以显示整秒时保留思考与检索汇总', (durationMs) => {
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={[
          reasoningStep('正在整理结果'),
          ...liveStepsFromPersisted([
            { kind: 'search', action: { type: 'search', queries: ['测试资料'] } },
          ]),
        ]}
        status="completed"
        startedAt={null}
        durationMs={durationMs}
        reasoningStarted
        answerStarted
      />,
    )

    expect(html.match(/已思考若干秒/g)).toHaveLength(2)
    expect(html).toContain('搜索 1 个关键词')
    expect(html).not.toContain('已思考 0s')
  })

  it('没有思考摘要且耗时未知时仍按是否开始思考显示若干秒', () => {
    const render = (reasoningStarted: boolean) =>
      renderToStaticMarkup(
        <ProcessTrack
          steps={[]}
          status="completed"
          startedAt={null}
          durationMs={null}
          reasoningStarted={reasoningStarted}
          answerStarted
        />,
      )

    expect(render(true)).toContain('已思考若干秒')
    expect(render(false)).toBe('')
  })

  it('把 reasoning 小节平铺到统一时间线并保留完成页脚', () => {
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={[reasoningStep('**分析 edge cases**\n\n- item\n\n`code`')]}
        status="completed"
        startedAt={null}
        durationMs={3500}
        reasoningStarted
        answerStarted
      />,
    )

    expect(html).toContain('分析 edge cases')
    expect(html).toContain('<code>code</code>')
    expect(html).toContain('已思考 3s')
    expect(html).toContain('reasoning-summary-footer')
    expect(html).toContain('space-y-2 pt-2 pr-2 pb-1')
    expect(html).not.toContain('hc-stream-seg')
  })

  it('进行中为 reasoning 标题和正文保留渐入动效', () => {
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={[reasoningStep('**分析 edge cases**\n\nbody')]}
        status="working"
        startedAt={1000}
        reasoningStarted
        answerStarted={false}
      />,
    )

    expect(html).toMatch(/animation-delay:0ms">分<\/span>/)
    expect(html).toMatch(/animation-delay:24ms">析<\/span>/)
    expect(html).toContain('hc-reasoning-dot-in')
    expect(html).toContain('hc-reasoning-shimmer')
  })

  it('思考中把最新小标题作为状态行文字，并显示点阵与秒表', () => {
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={[reasoningStep('**梳理需求**\n\n先看约束。\n\n**对比方案**\n\n令牌桶更合适。')]}
        status="working"
        startedAt={Date.now() - 5_000}
        reasoningStarted
        answerStarted={false}
      />,
    )
    const label = html.match(/data-testid="process-track-label">([\s\S]*?)<\/span><\/span>/)?.[1]

    expect(label).toContain('对比方案')
    expect(label).not.toContain('正在思考')
    expect(html).toContain('hc-status-ticker-in')
    expect(html).toContain('data-phase="thinking"')
    expect(html).toMatch(/data-testid="process-track-timer">5s</)
    expect(html).not.toContain('data-testid="reasoning-peek"')
  })

  it('没有小标题的思考在折叠时显示滚动预览窗', () => {
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={[reasoningStep('用户想要一个限流器，先确认是单机还是分布式。')]}
        status="working"
        startedAt={Date.now()}
        reasoningStarted
        answerStarted={false}
      />,
    )

    expect(html).toContain('正在思考')
    expect(html).toContain('data-testid="reasoning-peek"')
    expect(html).toContain('hc-reasoning-peek')
    expect(html).toContain('grid-rows-[1fr]')
  })

  it('完成后不再挂载点阵，超过一分钟按分秒显示', () => {
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={[reasoningStep('思考内容')]}
        status="completed"
        startedAt={null}
        durationMs={65_400}
        reasoningStarted
        answerStarted
      />,
    )

    expect(html).toContain('已思考 1m 05s')
    expect(html).not.toContain('data-testid="thinking-glyph"')
    expect(html).not.toContain('data-testid="process-track-timer"')
    expect(html).not.toContain('hc-status-ticker-in')
    expect(html).not.toContain('data-testid="reasoning-peek"')
  })

  it('把 commentary 渲染为层级独立的消息步骤', () => {
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={[{ kind: 'commentary', id: 'commentary-1', text: '我正在核对官方文档。' }]}
        status="working"
        startedAt={1000}
        reasoningStarted={false}
        answerStarted={false}
      />,
    )

    expect(html).toContain('data-testid="commentary-step"')
    expect(html).toContain('hc-process-commentary')
    expect(html).toContain('M16.279 13.793')
    expect(html).toContain('<span class="hc-stream-seg">我正在核对官方文档。</span>')
    expect(html).not.toContain('正在思考')
  })

  it('纯检索轮复用搜索步骤、汇总和来源图标', () => {
    const steps = liveStepsFromPersisted([
      { kind: 'search', action: { type: 'search', queries: ['react 19', 'vite 7'] } },
      { kind: 'search', action: { type: 'open_page', url: 'https://react.dev/blog' } },
    ])
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={steps}
        status="completed"
        startedAt={null}
        reasoningStarted={false}
        answerStarted
      />,
    )

    expect(html).toContain('已搜索 2 个关键词')
    expect(html).toContain('浏览 1 个页面')
    expect(html).toContain('react 19')
    expect(html).toContain('href="https://react.dev/blog"')
    expect(html.match(/data-testid="search-step"/g)).toHaveLength(2)
    expect(html).toContain('data-testid="process-track-source-icon"')
  })

  it('存在 reasoning 步骤或思考耗时时不显示纯检索前置图标', () => {
    const searchStep = liveStepsFromPersisted([
      { kind: 'search', action: { type: 'search', queries: ['phase'] } },
    ])[0]!
    const withReasoning = renderToStaticMarkup(
      <ProcessTrack
        steps={[reasoningStep(''), searchStep]}
        status="completed"
        startedAt={null}
        reasoningStarted
        answerStarted
      />,
    )
    const withDuration = renderToStaticMarkup(
      <ProcessTrack
        steps={[searchStep]}
        status="completed"
        startedAt={null}
        durationMs={1000}
        reasoningStarted
        answerStarted
      />,
    )

    expect(withReasoning).not.toContain('data-testid="process-track-source-icon"')
    expect(withDuration).not.toContain('data-testid="process-track-source-icon"')
  })

  it('进行中的混合检索按仍在跑的来源显示唯一状态行', () => {
    const steps: LiveProcessStep[] = [
      {
        kind: 'search',
        id: 'web',
        status: 'searching',
        action: { type: 'search', queries: ['phase'] },
      },
      {
        kind: 'search',
        id: 'x',
        status: 'in_progress',
        action: { type: 'x_semantic_search' },
      },
    ]
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={steps}
        status="working"
        startedAt={1000}
        reasoningStarted={false}
        answerStarted={false}
      />,
    )

    expect(html).toContain('正在搜索网页与 X')
    expect(html.match(/data-testid="process-track-label"/g)).toHaveLength(1)
  })

  it('页面阅读与页内查找的长地址允许完整换行', () => {
    const openPage = renderToStaticMarkup(
      <SearchStepContent
        action={{
          type: 'open_page',
          url: 'https://example.com/a/very-long-page-address-that-needs-to-wrap',
        }}
      />,
    )
    const findInPage = renderToStaticMarkup(
      <SearchStepContent
        action={{
          type: 'find_in_page',
          url: 'https://example.com/a/very-long-page-address-that-needs-to-wrap',
          pattern: 'keyword',
        }}
      />,
    )

    expect(openPage).toContain('[overflow-wrap:anywhere]')
    expect(findInPage).toContain('[overflow-wrap:anywhere]')
    expect(openPage).not.toContain('truncate')
    expect(findInPage).not.toContain('truncate')
  })

  it('代码执行行以一体式单元展示高亮代码、折行输出与失败原因，并计入完成汇总', () => {
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={liveStepsFromPersisted([
          {
            kind: 'code',
            execution: { language: 'python', code: 'print(6765)', output: '6765' },
          },
          {
            kind: 'code',
            execution: { language: 'bash', code: 'sleep 999', error: 'execution_time_exceeded' },
          },
          {
            kind: 'code',
            execution: {
              language: 'unknown_custom_dsl',
              code: 'run --fast',
              output: `[{"content":"${'a'.repeat(1200)}"}]`,
            },
          },
        ])}
        status="completed"
        startedAt={null}
        durationMs={null}
        reasoningStarted={false}
        answerStarted
      />,
    )

    expect(html.match(/data-testid="code-step"/g)).toHaveLength(3)
    expect(html.match(/hc-code-exec /g)).toHaveLength(3)
    // 输出直连在同一执行单元下方，不再额外渲染一个顶栏为 Text 的独立代码块
    expect(html).not.toContain('>Text<')
    expect(html).toContain('hljs-built_in')
    expect(html.replace(/<[^>]+>/g, '')).toContain('print(6765)')
    expect(html).toContain('输出')
    expect(html).toContain('whitespace-pre-wrap')
    expect(html).toContain('展开完整输出')
    expect(html).toContain('运行失败（execution_time_exceeded）')
    expect(html).toContain('运行了 3 段代码')
    expect(html).not.toContain('已运行了')
    expect(html).toContain('data-testid="process-track-code-icon"')
  })

  it('上游省略源码时仍可查看和复制 Python 日志', () => {
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={liveStepsFromPersisted([
          { kind: 'code', execution: { language: 'python', code: '', output: 'result: 123' } },
        ])}
        status="completed"
        startedAt={null}
        reasoningStarted={false}
        answerStarted
      />,
    )
    expect(html).toContain('result: 123')
    expect(html).toContain('复制输出')
    expect(html).not.toContain('复制代码')
  })

  it('代码运行中显示专属状态行，代码未到达时以骨架占位、到达后在单元顶栏提示运行中', () => {
    const skeletonHtml = renderToStaticMarkup(
      <ProcessTrack
        steps={[{ kind: 'code', id: 'code-1', status: 'running', execution: { code: '' } }]}
        status="working"
        startedAt={1000}
        reasoningStarted={false}
        answerStarted={false}
      />,
    )
    const executingHtml = renderToStaticMarkup(
      <ProcessTrack
        steps={[
          {
            kind: 'code',
            id: 'code-1',
            status: 'running',
            execution: {
              language: 'python',
              code: 'r = await web_fetch({"url": "https://a.test"})',
            },
          },
        ]}
        status="working"
        startedAt={1000}
        reasoningStarted
        answerStarted={false}
      />,
    )

    expect(skeletonHtml).toContain('正在运行代码')
    expect(skeletonHtml).toContain('hc-search-skeleton')
    expect(executingHtml).toContain('正在运行 Python')
    expect(executingHtml).not.toContain('data-testid="process-track-code-icon"')
  })

  it('读取失败的网页显示失败说明与原因，并单独汇总', () => {
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={liveStepsFromPersisted([
          {
            kind: 'search',
            action: { type: 'open_page', url: 'https://example.com/a', error: 'paywall' },
          },
          {
            kind: 'search',
            action: { type: 'open_page', url: 'https://example.com/b', error: 'error' },
          },
        ])}
        status="completed"
        startedAt={null}
        durationMs={null}
        reasoningStarted={false}
        answerStarted
      />,
    )

    expect(html).toContain('无法读取')
    expect(html).toContain('（paywall）')
    expect(html).not.toContain('（error）')
    expect(html).toContain('2 个页面无法读取')
    expect(html).not.toContain('次搜索失败')
  })

  it('停止态只显示停止文案，不追加完成页脚', () => {
    const html = renderToStaticMarkup(
      <ProcessTrack
        steps={[reasoningStep('部分思考')]}
        status="stopped"
        startedAt={null}
        durationMs={3500}
        reasoningStarted
        answerStarted={false}
      />,
    )

    expect(html).toContain('已停止思考')
    expect(html).not.toContain('reasoning-summary-footer')
  })
})
