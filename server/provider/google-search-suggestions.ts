import { parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import { isPlainObject } from './params'

const WIDGET_ELEMENTS = new Set([
  'style',
  'div',
  'span',
  'a',
  'p',
  'strong',
  'b',
  'img',
  'svg',
  'g',
  'path',
  'circle',
  'ellipse',
  'rect',
  'line',
  'polygon',
  'defs',
  'clipPath',
  'mask',
  'linearGradient',
  'radialGradient',
  'stop',
  'title',
])

function isSearchLink(value: string): boolean {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  if (url.protocol !== 'https:') return false
  return (
    ((url.hostname === 'www.google.com' || url.hostname === 'google.com') &&
      url.pathname === '/search') ||
    (url.hostname === 'vertexaisearch.cloud.google.com' &&
      url.pathname.startsWith('/grounding-api-redirect/'))
  )
}

/** 兼容网关返回的 HTML 属于外部输入。保留原样式与图标，链接只能打开 Google 搜索。 */
export function googleSearchWidget(html: string): string | null {
  const fragment = parseFragment(html)
  let hasLink = false
  function clean(parent: DefaultTreeAdapterTypes.ParentNode) {
    parent.childNodes = parent.childNodes.filter((node) => {
      if (!('tagName' in node)) return node.nodeName === '#text'
      if (!WIDGET_ELEMENTS.has(node.tagName)) return false
      const href = node.attrs.find((attr) => attr.name === 'href')?.value
      node.attrs = node.attrs.filter(
        ({ name }) =>
          !name.startsWith('on') &&
          !['href', 'target', 'rel', 'ping', 'download', 'srcset'].includes(name),
      )
      if (node.tagName === 'a') {
        if (!href || !isSearchLink(href)) return false
        node.attrs.push(
          { name: 'href', value: href },
          { name: 'target', value: '_blank' },
          { name: 'rel', value: 'noopener noreferrer' },
        )
        hasLink = true
      }
      clean(node)
      return true
    })
  }
  clean(fragment)
  return hasLink ? serialize(fragment) : null
}

export function googleSearchSuggestions(result: unknown): string[] {
  if (!Array.isArray(result)) return []
  const widgets = new Set<string>()
  for (const part of result) {
    if (!isPlainObject(part) || typeof part.search_suggestions !== 'string') continue
    const html = googleSearchWidget(part.search_suggestions)
    if (html) widgets.add(html)
  }
  return [...widgets]
}
