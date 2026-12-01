import { createContext, useContext, useMemo } from 'react'
import type { SiteProfileDTO } from '@shared/types/api'
import type { SearchAction, UrlCitation } from '@shared/types/domain'
import { citationHostLabel } from '@shared/util/citations'
import { safeHttpUrl } from '@shared/util/url'

/** 一个来源网页；同一网址只出现一次。 */
export interface CitationSource {
  /** 规范化后的网址，也是查找标题的键。 */
  url: string
  /** 去掉 `www.` 的主机名，用来读取网站名称与图标。 */
  host: string
  title: string | null
}

export interface MessageSources {
  /** 回答中引用到的网页，按首次出现的顺序。 */
  cited: CitationSource[]
  /** 检索读到、但回答没有引用的网页。 */
  more: CitationSource[]
}

/** 正文链接经过 Markdown 编码，与引用注释里的原始网址统一成同一种写法再比较。 */
export function citationSourceKey(url: string): string | null {
  return safeHttpUrl(url)
}

function sourceFrom(url: string, title: string | undefined): CitationSource | null {
  const key = citationSourceKey(url)
  const host = key ? citationHostLabel(key) : null
  if (!key || !host) return null
  return { url: key, host, title: title?.trim() || null }
}

function addSource(
  list: CitationSource[],
  seen: Map<string, CitationSource>,
  url: string,
  title?: string,
) {
  const source = sourceFrom(url, title)
  if (!source) return
  const existing = seen.get(source.url)
  if (existing) {
    // 引用注释可能没有标题，而检索结果有。
    existing.title ??= source.title
    return
  }
  seen.set(source.url, source)
  list.push(source)
}

/** 持久化与实时过程条目共用：实时检索在调用完成前还没有 action。 */
interface SourceStep {
  kind: string
  action?: SearchAction | null
}

export function collectMessageSources(
  annotations: readonly UrlCitation[],
  steps: readonly SourceStep[],
): MessageSources {
  const seen = new Map<string, CitationSource>()
  const cited: CitationSource[] = []
  const more: CitationSource[] = []
  const ordered = [...annotations].sort((a, b) => a.start_index - b.start_index)
  for (const annotation of ordered) addSource(cited, seen, annotation.url, annotation.title)
  for (const step of steps) {
    for (const source of step.action?.sources ?? []) addSource(more, seen, source.url, source.title)
  }
  return { cited, more }
}

const EMPTY_SOURCES = new Map<string, CitationSource>()

/** 正文中的引用胶囊据此找到网页标题；没有提供时只显示网站信息。 */
export const CitationSourcesContext =
  createContext<ReadonlyMap<string, CitationSource>>(EMPTY_SOURCES)

export function citationSourceMap(sources: MessageSources): ReadonlyMap<string, CitationSource> {
  return new Map([...sources.cited, ...sources.more].map((source) => [source.url, source]))
}

/** 胶囊里的网址来自正文链接（空格分隔）；上下文里没有时仍能从网址得到主机名。 */
export function useCitationSources(urlList: string): CitationSource[] {
  const sources = useContext(CitationSourcesContext)
  return useMemo(() => {
    const list: CitationSource[] = []
    for (const url of urlList.split(' ')) {
      const key = citationSourceKey(url)
      const source = (key && sources.get(key)) || sourceFrom(url, undefined)
      if (source && !list.some((item) => item.url === source.url)) list.push(source)
    }
    return list
  }, [sources, urlList])
}

/** 主机名 + 路径的可读地址，去掉 `utm_source=openai` 等查询参数。 */
export function readableSourceUrl(url: string): string {
  try {
    const parsed = new URL(url)
    let path = parsed.pathname
    try {
      path = decodeURIComponent(path)
    } catch {
      // 保留无法解码的原始路径。
    }
    const host = parsed.hostname.replace(/^www\./, '')
    return path === '/' ? host : `${host}${path.replace(/\/$/, '')}`
  } catch {
    return url
  }
}

/** 站点名称：取不到时退回主机名。 */
export function siteDisplayName(host: string, profile: SiteProfileDTO | undefined): string {
  return profile?.name ?? host
}
