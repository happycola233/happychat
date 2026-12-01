import { defaultTreeAdapter, parse } from 'parse5'
import type { DefaultTreeAdapterTypes } from 'parse5'

/**
 * 从网站首页解析展示用的站点名与图标候选（纯函数，便于单测）。
 * 只读 <head> 里的 meta / link / title，不执行脚本，也不跟随其中的任何其他资源。
 */

type ParentNode = DefaultTreeAdapterTypes.ParentNode
type Element = DefaultTreeAdapterTypes.Element

const MAX_SITE_NAME_LENGTH = 40
/**
 * 首页标题常见的分隔写法：「NVIDIA Newsroom | Home」「百度百科_全球领先的中文百科全书」
 * 「BBC - Home」；中文标题的连字符常不带空格：「澎湃新闻-专注时政与思想-ThePaper.cn」。
 */
const TITLE_SEPARATOR =
  /\s*[|｜_]\s*|\s+[-–—·•:]{1,2}\s+|(?<=\p{Script=Han})\s*[-–—]\s*|\s*[-–—]\s*(?=\p{Script=Han})/u
/** 「首页」「财经首页」「Home」这类片段说的是页面，不是网站名。 */
const GENERIC_TITLE_SEGMENT = /(?:首页|主页)$|^(?:home|homepage|welcome)$/i

export interface SiteHead {
  name: string | null
  /** 按偏好排序的图标地址（已按页面地址解析为绝对地址）。 */
  icons: URL[]
}

function attribute(element: Element, name: string): string {
  return element.attrs.find((attr) => attr.name === name)?.value.trim() ?? ''
}

function textContent(element: Element): string {
  return element.childNodes
    .map((child) => (defaultTreeAdapter.isTextNode(child) ? child.value : ''))
    .join('')
}

function collectElements(parent: ParentNode, result: Element[]) {
  for (const child of parent.childNodes) {
    if (!defaultTreeAdapter.isElementNode(child)) continue
    if (child.tagName === 'link' || child.tagName === 'meta' || child.tagName === 'title') {
      result.push(child)
    }
    // 正文里的同名元素不是站点信息，只看 <html> 与 <head>。
    if (child.tagName === 'html' || child.tagName === 'head') collectElements(child, result)
  }
}

function cleanName(value: string): string | null {
  const name = value.replace(/\s+/g, ' ').trim()
  return name && Array.from(name).length <= MAX_SITE_NAME_LENGTH ? name : null
}

function titleSiteName(title: string): string | null {
  for (const segment of title.split(TITLE_SEPARATOR)) {
    const name = cleanName(segment)
    if (name && !GENERIC_TITLE_SEGMENT.test(name)) return name
  }
  return null
}

/** sizes="32x32 64x64" / "any"；未声明时按常见尺寸估计。 */
function iconSize(element: Element, rel: string[]): number {
  const sizes = attribute(element, 'sizes').toLowerCase()
  if (sizes === 'any') return 64
  const declared = [...sizes.matchAll(/(\d+)x(\d+)/g)].map((match) => Number(match[1]))
  if (declared.length) return Math.max(...declared)
  return rel.some((token) => token.startsWith('apple-touch-icon')) ? 180 : 32
}

/** 越接近 64px 越优先；胶囊只显示 16px 左右，两倍分辨率足够清晰。 */
function iconPreference(size: number): number {
  return Math.abs(Math.log2(size / 64))
}

export function parseSiteHead(html: string, pageUrl: URL): SiteHead {
  const elements: Element[] = []
  collectElements(parse(html), elements)

  const metaName = (key: string) => {
    const element = elements.find(
      (candidate) =>
        candidate.tagName === 'meta' &&
        (attribute(candidate, 'property').toLowerCase() === key ||
          attribute(candidate, 'name').toLowerCase() === key),
    )
    return element ? cleanName(attribute(element, 'content')) : null
  }
  const title = elements.find((element) => element.tagName === 'title')
  const name =
    metaName('og:site_name') ??
    metaName('application-name') ??
    metaName('apple-mobile-web-app-title') ??
    (title ? titleSiteName(textContent(title)) : null)

  const icons = elements
    .flatMap((element) => {
      if (element.tagName !== 'link') return []
      const rel = attribute(element, 'rel').toLowerCase().split(/\s+/)
      // mask-icon 是 Safari 固定标签页用的单色剪影，不适合直接展示。
      if (!rel.some((token) => token === 'icon' || token.startsWith('apple-touch-icon'))) return []
      const href = attribute(element, 'href')
      if (!href || href.startsWith('data:')) return []
      try {
        return [{ url: new URL(href, pageUrl), size: iconSize(element, rel) }]
      } catch {
        return []
      }
    })
    .sort((a, b) => iconPreference(a.size) - iconPreference(b.size))
    .map((icon) => icon.url)

  return { name, icons }
}

/**
 * 按响应头或页面开头的 <meta charset> 选择编码；国内不少站点仍是 GBK。
 * 运行时不认识的编码名退回 UTF-8。
 */
export function decodeHtml(body: Buffer, contentType: string): string {
  const head = body.subarray(0, 2048).toString('latin1')
  const charset =
    /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1] ??
    'utf-8'
  try {
    return new TextDecoder(charset).decode(body)
  } catch {
    return new TextDecoder('utf-8').decode(body)
  }
}

/** 按文件内容识别图标格式；站点把 HTML 错误页当图标返回时得到 null。 */
export function sniffImageMime(body: Buffer): string | null {
  if (body.length < 4) return null
  if (body[0] === 0x89 && body.subarray(1, 4).toString('latin1') === 'PNG') return 'image/png'
  if (body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'image/jpeg'
  if (body.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif'
  if (
    body.subarray(0, 4).toString('latin1') === 'RIFF' &&
    body.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp'
  }
  if (body[0] === 0 && body[1] === 0 && body[2] === 1 && body[3] === 0) return 'image/x-icon'
  const text = body.subarray(0, 1024).toString('utf8').trimStart()
  if (text.startsWith('<svg') || (text.startsWith('<?xml') && text.includes('<svg'))) {
    return 'image/svg+xml'
  }
  return null
}

export const ICON_EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/x-icon': '.ico',
  'image/svg+xml': '.svg',
}

/** 只接受普通主机名（国际化域名转为 punycode），统一去掉 `www.`。 */
export function normalizeSiteHost(input: string): string | null {
  if (!input || input.length > 253) return null
  try {
    const url = new URL(`https://${input}/`)
    if (url.host !== url.hostname || url.pathname !== '/' || url.search || url.hash) return null
    if (url.username || url.password) return null
    const host = url.hostname.toLowerCase().replace(/^www\./, '')
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) ? host : null
  } catch {
    return null
  }
}
