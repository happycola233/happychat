import type { UrlCitation } from '../types/domain'
import { safeHttpUrl } from './url'

/**
 * 引用在正文中的统一写法是「(」+ 以主机名为文字的链接 +「)」：
 * OpenAI web_search 本身就这样输出 `([nvidianews.nvidia.com](https://…))`，
 * 本地 1937 条引用的链接文字全部等于去掉 `www.` 的主机名；
 * Anthropic 等只给出被引用文字区间的上游，渲染前由 {@link withCitationLinks} 补成同一写法。
 * 聊天渲染据此把它们换成引用胶囊。
 */
export function citationHostLabel(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '') || null
  } catch {
    return null
  }
}

/** 链接文字是否就是目标网址的主机名（引用写法的判定条件）。 */
export function isCitationLinkLabel(label: string, url: string): boolean {
  const host = citationHostLabel(url)
  return (
    host !== null &&
    label
      .trim()
      .toLowerCase()
      .replace(/^www\./, '') === host
  )
}

/**
 * 部分网关会把 ChatGPT 网页端的内部引用标记原样透传：`\uE200cite\uE202turn3search5\uE202…\uE201`。
 * 其中的编号指向网关那一侧的检索结果，这里无法还原成网址；有引用注释恰好覆盖它时换成引用，否则删除，
 * 不让「citeturn3search5」这类乱码出现在正文里。
 */
const CHATGPT_CITE_TOKEN_PATTERN = /\uE200cite(?:\uE202[^\uE200-\uE202]*)*\uE201/g

interface TextEdit {
  start: number
  end: number
  urls: string[]
}

function citationMarkup(urls: string[]): string {
  return urls
    .map((url) => {
      // 尖括号形式的链接目标允许括号等字符；空白与尖括号本身需要编码。
      const destination = url.replace(/[\s<>]/g, (char) => encodeURIComponent(char))
      return `([${citationHostLabel(url)}](<${destination}>))`
    })
    .join(' ')
}

function pushUnique(list: string[], url: string) {
  if (!list.includes(url)) list.push(url)
}

/**
 * 把正文里还没有内联链接的引用补成 `([主机名](url))`，供聊天渲染统一换成引用胶囊。
 *
 * - 正文已含该网址的内联链接（OpenAI）：不改动。
 * - 只给出被引用区间的引用（Anthropic，区间由服务端按 UTF-16 计算）：同一位置的多个来源合并，
 *   插在被引用文字末尾。
 * - ChatGPT 内部引用标记：见 {@link CHATGPT_CITE_TOKEN_PATTERN}。
 *
 * 只影响显示：复制、导出与回放给模型的历史仍是原文。
 */
export function withCitationLinks(text: string, annotations: readonly UrlCitation[]): string {
  const edits: TextEdit[] = []
  for (const match of text.matchAll(CHATGPT_CITE_TOKEN_PATTERN)) {
    edits.push({ start: match.index, end: match.index + match[0].length, urls: [] })
  }
  const insertions = new Map<number, string[]>()

  for (const annotation of annotations) {
    const url = safeHttpUrl(annotation.url)
    if (!url || text.includes(`](${annotation.url})`)) continue
    const token = edits.find(
      (edit) => annotation.start_index >= edit.start && annotation.end_index <= edit.end,
    )
    if (token) {
      pushUnique(token.urls, url)
      continue
    }
    // 被引用的文字常以换行结尾；插在换行之后会落到下一行行首，打断列表编号与段落。
    const start = Math.max(annotation.start_index, 0)
    let position = Math.min(Math.max(annotation.end_index, 0), text.length)
    while (position > start && /\s/.test(text[position - 1]!)) position -= 1
    const urls = insertions.get(position) ?? []
    pushUnique(urls, url)
    insertions.set(position, urls)
  }

  for (const [position, urls] of insertions) {
    // 落在标记内部的插入点已由标记替换处理。
    if (!edits.some((edit) => position > edit.start && position < edit.end)) {
      edits.push({ start: position, end: position, urls })
    }
  }
  if (!edits.length) return text

  edits.sort((a, b) => b.start - a.start || b.end - a.end)
  let result = text
  for (const edit of edits) {
    result = result.slice(0, edit.start) + citationMarkup(edit.urls) + result.slice(edit.end)
  }
  return result
}

/** 流式输出停在半截引用（`([host](https://…`）时的末尾片段。 */
const PENDING_CITATION_TAIL = /\s?\(\[[^\]\n]*(?:\](?:\([^)\s]*\)?)?)?$/

/** 生成中先不显示写到一半的引用，等它写完再整体换成引用胶囊，避免闪出 Markdown 原文。 */
export function trimPendingCitation(text: string): string {
  return text.replace(PENDING_CITATION_TAIL, '')
}

const INLINE_CITATION_PATTERN = /\s*\(\[([^\]\n]+)\]\(<?([^)\s>]+)>?\)\)/g

/**
 * 纯文本摘要（完成通知、分享卡片、搜索结果、标题总结）不显示引用胶囊，
 * 去掉 `([主机名](url))` 与 ChatGPT 内部引用标记，只留正文。
 */
export function stripInlineCitations(text: string): string {
  return text
    .replace(CHATGPT_CITE_TOKEN_PATTERN, '')
    .replace(INLINE_CITATION_PATTERN, (match, label: string, url: string) =>
      isCitationLinkLabel(label, url) ? '' : match,
    )
}
