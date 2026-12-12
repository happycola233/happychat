import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { GoogleSearchSuggestions } from './GoogleSearchSuggestions'

function renderWidget(html: string) {
  return renderToStaticMarkup(
    <GoogleSearchSuggestions
      steps={[
        {
          kind: 'search',
          id: 'search',
          status: 'completed',
          action: { type: 'search', googleSearchSuggestions: [html, html] },
        },
      ]}
    />,
  )
}

describe('Google 搜索建议', () => {
  const link = '<a href="https://www.google.com/search?q=demo">示例</a>'

  it('无图标的建议加上本地彩色 G，重复建议只展示一次', () => {
    const html = renderWidget(link)
    expect(html.match(/<img /g)).toHaveLength(1)
    expect(html).toContain('alt="Google"')
    expect(html.match(/<iframe /g)).toHaveLength(1)
    expect(html).toContain('sandbox="allow-popups allow-popups-to-escape-sandbox"')
  })

  it('组件自带图标时沿用原图标', () => {
    const html = renderWidget('<svg class="logo"></svg>' + link)
    expect(html).not.toContain('<img ')
    expect(html).toContain('&lt;svg')
  })
})
