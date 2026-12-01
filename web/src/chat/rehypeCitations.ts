import type { Element, ElementContent, Root, Text } from 'hast'
import { isCitationLinkLabel } from '@shared/util/citations'

/** 引用胶囊的占位元素；`data-citation-urls` 为空格分隔的来源网址，组件见 CitationChip。 */
export const CITATION_TAG = 'cite'
export const CITATION_URLS_PROPERTY = 'dataCitationUrls'

// 代码与公式里的同形文字不是引用。
const SKIP_TAGS = new Set(['code', 'pre', 'script', 'style', 'svg', 'math'])
const OPEN_PAREN_SUFFIX = /\s*\($/
const GROUP_SEPARATOR = /^\s*\($/

function textOf(node: ElementContent): string {
  if (node.type === 'text') return node.value
  return node.type === 'element' ? node.children.map(textOf).join('') : ''
}

/** 链接文字等于主机名的 http(s) 链接。 */
function citationHref(node: ElementContent | undefined): string | null {
  if (node?.type !== 'element' || node.tagName !== 'a') return null
  const href = node.properties?.href
  if (typeof href !== 'string' || !/^https?:\/\//i.test(href)) return null
  return isCitationLinkLabel(textOf(node), href) ? href : null
}

function isText(node: ElementContent | undefined): node is Text {
  return node?.type === 'text'
}

function citationElement(urls: string[], label: string): Element {
  return {
    type: 'element',
    tagName: CITATION_TAG,
    properties: { [CITATION_URLS_PROPERTY]: urls.join(' ') },
    // 保留主机名文字：拖选复制时得到可读的来源，而不是空白。
    children: [{ type: 'text', value: label }],
  }
}

/**
 * 把一组兄弟节点中的「(」+ 主机名链接 +「)」换成引用元素，紧挨着的多个引用合并为一个。
 * 括号前的空白一并去掉，胶囊自身留有间距。
 */
function replaceCitations(children: ElementContent[]): ElementContent[] {
  const result: ElementContent[] = []
  let index = 0
  while (index < children.length) {
    const node = children[index]!
    const href = citationHref(node)
    const before = result[result.length - 1]
    const after = children[index + 1]
    if (
      !href ||
      !isText(before) ||
      !OPEN_PAREN_SUFFIX.test(before.value) ||
      !isText(after) ||
      !after.value.startsWith(')')
    ) {
      result.push(node)
      index += 1
      continue
    }

    const label = textOf(node)
    const urls = [href]
    let rest = after.value.slice(1)
    index += 2
    while (GROUP_SEPARATOR.test(rest)) {
      const nextHref = citationHref(children[index])
      const nextAfter = children[index + 1]
      if (!nextHref || !isText(nextAfter) || !nextAfter.value.startsWith(')')) break
      if (!urls.includes(nextHref)) urls.push(nextHref)
      rest = nextAfter.value.slice(1)
      index += 2
    }

    const trimmedBefore = before.value.replace(OPEN_PAREN_SUFFIX, '')
    if (trimmedBefore) result[result.length - 1] = { type: 'text', value: trimmedBefore }
    else result.pop()
    result.push(citationElement(urls, label))
    if (rest) result.push({ type: 'text', value: rest })
  }
  return result
}

function visit(node: Root | Element) {
  if (node.type === 'element' && SKIP_TAGS.has(node.tagName)) return
  if (node.children.some((child) => child.type === 'element' && child.tagName === 'a')) {
    node.children = replaceCitations(node.children as ElementContent[])
  }
  for (const child of node.children) {
    if (child.type === 'element') visit(child)
  }
}

/**
 * 正文中的网页引用 → 引用元素。须排在 rehype-sanitize 之后：
 * 引用元素由这里生成，不经过 HTML 白名单；链接地址已由 sanitizer 限定为安全协议。
 */
export function rehypeCitations() {
  return (tree: Root) => visit(tree)
}
