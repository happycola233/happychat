// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { GoogleSearchSuggestions } from './GoogleSearchSuggestions'

function renderSuggestions(...groups: string[][]) {
  return renderToStaticMarkup(
    <GoogleSearchSuggestions
      steps={groups.map((googleSearchSuggestions, index) => ({
        kind: 'search',
        id: String(index),
        status: 'completed',
        action: { type: 'search', googleSearchSuggestions },
      }))}
    />,
  )
}

describe('Google 搜索建议', () => {
  const link = '<a href="https://www.google.com/search?q=demo">示例</a>'
  const widget = `<style>.container{background:#fafafa}</style>
    <div class="container"><svg class="logo"></svg><div class="carousel">${link}</div></div>`

  it('完整组件和纯文字链接共用本地渐变 G，不沿用上游图标、背景和固定高度', () => {
    const html = renderSuggestions([widget])
    expect(html).toBe(renderSuggestions([link]))
    expect(html).toContain('alt="Google"')
    expect(html).not.toMatch(/<iframe|<svg|<style|#fafafa/)
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
  })

  it('按出现顺序合并各次搜索，保留跳转参数、嵌套文本和原始链接', () => {
    const url = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/demo?x=1&amp;y=2'
    const other = `<a href="${url}"><span>咖啡</span> &amp; 茶</a>`
    const html = renderSuggestions([widget, link + other], [other, widget])
    expect(html.match(/<img /g)).toHaveLength(1)
    expect(html.match(/<a /g)).toHaveLength(2)
    expect(html).toContain(`href="${url}"`)
    expect(html).toContain('咖啡 &amp; 茶')
    expect(html.indexOf('示例')).toBeLessThan(html.indexOf('咖啡'))
  })

  it('只呈现可点击的 Google 搜索文字，不把上游的图片、事件或标签带到页面', () => {
    const invalid =
      '<a href="javascript:bad()">无效</a><a href="https://example.com/search">其他</a>' +
      '<a href="https://www.google.com/search?q=x"><img src="https://example.com/x"></a>'
    expect(renderSuggestions([invalid])).toBe('')
    const html = renderSuggestions([
      invalid +
        '<a href="https://google.com/search?q=css" onclick="bad()">&lt;b&gt;CSS&lt;/b&gt;</a>',
    ])
    expect(html).not.toMatch(/bad\(|example\.com|onclick|<b>/)
    expect(html).toContain('&lt;b&gt;CSS&lt;/b&gt;')
  })
})
