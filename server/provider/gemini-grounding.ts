import type { SearchAction, SearchSource } from '@shared/types/domain'
import { safeHttpUrl } from '@shared/util/url'
import type { GeminiStreamEffect } from './gemini-stream'
import { googleSearchWidget } from './google-search-suggestions'
import { isPlainObject } from './params'

function webSource(value: unknown): SearchSource | null {
  if (!isPlainObject(value) || typeof value.uri !== 'string') return null
  const url = safeHttpUrl(value.uri)
  if (!url) return null
  return { url, ...(typeof value.title === 'string' ? { title: value.title } : {}) }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item) : []
}

/** 工具调用按 id 实时展示，候选级元数据补充引用和来源。旧网关可能只有后者。 */
export class GeminiGrounding {
  private readonly chunks: Array<SearchSource | null> = []
  private readonly queries = new Set<string>()
  private readonly widgets = new Set<string>()
  private readonly cited = new Set<string>()
  private readonly pendingSearches = new Set<string>()
  private readonly calls = new Map<string, string>()
  private readonly pageIds = new Map<string, string>()
  private readonly completedPages = new Set<string>()
  private readonly prefix: string
  private lastSearchId?: string
  private receivedSuggestions = false

  constructor(hop: number) {
    this.prefix = `gemini-search-${hop}`
  }

  /** 过程轨使用段号和 part 序号。原始工具 id 只用于服务端配对与私有回放。 */
  private registerCall(call: Record<string, unknown>, index: number) {
    const id = `${this.prefix}:${index}`
    if (typeof call.id === 'string') this.calls.set(call.id, id)
    return id
  }

  startSearch(call: Record<string, unknown>, index: number, effects: GeminiStreamEffect[]) {
    const id = this.registerCall(call, index)
    const queries = isPlainObject(call.args) ? strings(call.args.queries) : []
    this.lastSearchId = id
    this.pendingSearches.add(id)
    effects.push({
      type: 'search_start',
      id,
      action: { type: 'search', ...(queries.length ? { queries } : {}) },
    })
  }

  startPages(call: Record<string, unknown>, index: number, effects: GeminiStreamEffect[]) {
    const callId = this.registerCall(call, index)
    if (!isPlainObject(call.args)) return
    for (const raw of strings(call.args.urls)) {
      const url = safeHttpUrl(raw)
      if (!url) continue
      const id = `${callId}:${url}`
      this.pageIds.set(url, id)
      effects.push({ type: 'search_start', id, action: { type: 'open_page', url } })
    }
  }

  finishTool(tool: Record<string, unknown>, effects: GeminiStreamEffect[]) {
    if (typeof tool.id !== 'string') return
    const id = this.calls.get(tool.id)
    if (!id) return
    this.calls.delete(tool.id)
    const response = isPlainObject(tool.response) ? tool.response : {}
    if (tool.toolType === 'URL_CONTEXT') {
      this.finishPages(response.url_metadata ?? response.urlMetadata, effects, id)
      return
    }
    if (!this.pendingSearches.delete(id)) return
    const suggestions = response.search_suggestions ?? response.searchSuggestions
    const html = typeof suggestions === 'string' ? googleSearchWidget(suggestions) : null
    if (html) this.receivedSuggestions = true
    effects.push({
      type: 'search_done',
      id,
      fallback: { type: 'search' },
      patch: response.error ? { error: 'error' } : html ? { googleSearchSuggestions: [html] } : {},
    })
  }

  private finishPages(metadata: unknown, effects: GeminiStreamEffect[], callId?: string) {
    if (!Array.isArray(metadata)) return
    for (const entry of metadata) {
      if (!isPlainObject(entry)) continue
      const raw = entry.retrieved_url ?? entry.retrievedUrl
      const url = typeof raw === 'string' ? safeHttpUrl(raw) : null
      if (!url) continue
      // toolResponse 逐次给出页面状态，末帧 urlContextMetadata 可能再汇总一次。
      const id = callId ? `${callId}:${url}` : (this.pageIds.get(url) ?? `${this.prefix}:${url}`)
      if (this.completedPages.has(id)) continue
      this.completedPages.add(id)
      this.pageIds.set(url, id)
      const status = entry.url_retrieval_status ?? entry.urlRetrievalStatus
      const result =
        typeof status === 'string'
          ? status.replace(/^URL_RETRIEVAL_STATUS_/, '').toLowerCase()
          : 'success'
      effects.push({
        type: 'search_done',
        id,
        fallback: { type: 'open_page', url },
        patch: result === 'success' ? { sources: [{ url }] } : { error: result },
      })
    }
  }

  accept(
    candidate: Record<string, unknown>,
    text: string,
    partOffsets: Map<number, number>,
    effects: GeminiStreamEffect[],
  ) {
    const context = candidate.urlContextMetadata
    if (isPlainObject(context)) this.finishPages(context.urlMetadata, effects)

    const metadata = candidate.groundingMetadata
    if (isPlainObject(metadata)) {
      const entry = metadata.searchEntryPoint
      if (
        !this.receivedSuggestions &&
        isPlainObject(entry) &&
        typeof entry.renderedContent === 'string'
      ) {
        const html = googleSearchWidget(entry.renderedContent)
        if (html) this.widgets.add(html)
      }
      if (Array.isArray(metadata.groundingChunks)) {
        // groundingChunkIndices 跨帧编号，必须保留没有网页链接的槽位。
        for (const chunk of metadata.groundingChunks) {
          this.chunks.push(isPlainObject(chunk) ? webSource(chunk.web) : null)
        }
      }
      // 没有原始调用时才用整段的检索信息建行，此时不能撤回已经生成的正文。
      if (!this.lastSearchId || this.lastSearchId === this.prefix) {
        for (const query of strings(metadata.webSearchQueries)) this.queries.add(query)
        if (this.queries.size || this.widgets.size || (this.chunks.length && !this.pageIds.size)) {
          const action: SearchAction = { type: 'search' }
          if (this.queries.size) action.queries = [...this.queries]
          effects.push({
            type: this.lastSearchId ? 'search_update' : 'search_start',
            id: this.prefix,
            action,
          })
          this.lastSearchId = this.prefix
          this.pendingSearches.add(this.prefix)
        }
      }
      if (Array.isArray(metadata.groundingSupports)) {
        for (const support of metadata.groundingSupports) {
          if (!isPlainObject(support) || !Array.isArray(support.groundingChunkIndices)) continue
          for (const index of support.groundingChunkIndices) {
            if (typeof index === 'number') {
              this.cite(this.chunks[index], support.segment, text, partOffsets, effects)
            }
          }
        }
      }
    }

    const citations = candidate.citationMetadata
    if (isPlainObject(citations) && Array.isArray(citations.citationSources)) {
      for (const source of citations.citationSources) {
        this.cite(webSource(source), source, text, partOffsets, effects)
      }
    }
    if (candidate.finishReason && this.lastSearchId) {
      // 汇总来源没有调用 id，挂到本段最后一次搜索，供回答的「来源」列表统一去重。
      const sources = this.chunks.filter((source): source is SearchSource => !!source)
      const patch: Partial<SearchAction> = {}
      if (sources.length) patch.sources = sources
      if (this.widgets.size && !this.receivedSuggestions)
        patch.googleSearchSuggestions = [...this.widgets]
      for (const id of this.pendingSearches) {
        effects.push({
          type: 'search_done',
          id,
          fallback: { type: 'search' },
          patch: id === this.lastSearchId ? patch : {},
        })
      }
      if (!this.pendingSearches.has(this.lastSearchId) && Object.keys(patch).length) {
        effects.push({ type: 'search_metadata', id: this.lastSearchId, patch })
      }
    }
  }

  private cite(
    source: SearchSource | null | undefined,
    segment: unknown,
    text: string,
    partOffsets: Map<number, number>,
    effects: GeminiStreamEffect[],
  ) {
    if (!source || !text || !isPlainObject(segment)) return
    const index = typeof segment.partIndex === 'number' ? segment.partIndex : 0
    const offset = partOffsets.get(index) ?? 0
    const start = typeof segment.startIndex === 'number' ? segment.startIndex : 0
    const end = typeof segment.endIndex === 'number' ? segment.endIndex : undefined
    const key = `${offset}:${start}:${end}:${source.url}`
    if (this.cited.has(key)) return
    this.cited.add(key)
    effects.push({
      type: 'citation',
      index,
      blockText: text.slice(offset),
      annotation: { type: 'url_citation', ...source, start_index: start, end_index: end },
    })
  }
}
