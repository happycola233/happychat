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

/**
 * generateContent 通常到最后一帧才给检索元数据。groundingChunkIndices 跨帧编号，
 * 必须保留没有网页链接的槽位。晚到的检索记录不能把已输出的答案改成进展说明。
 */
export class GeminiGrounding {
  private readonly chunks: Array<SearchSource | null> = []
  private readonly queries = new Set<string>()
  private readonly widgets = new Set<string>()
  private readonly cited = new Set<string>()
  private searching = false
  private readonly searchId: string

  constructor(hop: number) {
    this.searchId = `gemini-search-${hop}`
  }

  search(queries: unknown, effects: GeminiStreamEffect[]) {
    if (Array.isArray(queries)) {
      for (const query of queries) if (typeof query === 'string' && query) this.queries.add(query)
    }
    const action: SearchAction = { type: 'search' }
    if (this.queries.size) action.queries = [...this.queries]
    effects.push({
      type: this.searching ? 'search_update' : 'search_start',
      id: this.searchId,
      action,
    })
    this.searching = true
  }

  accept(
    candidate: Record<string, unknown>,
    text: string,
    partOffsets: Map<number, number>,
    effects: GeminiStreamEffect[],
  ) {
    const context = candidate.urlContextMetadata
    if (isPlainObject(context) && Array.isArray(context.urlMetadata)) {
      for (const entry of context.urlMetadata) {
        if (!isPlainObject(entry) || typeof entry.retrievedUrl !== 'string') continue
        const url = safeHttpUrl(entry.retrievedUrl)
        if (!url) continue
        const status =
          typeof entry.urlRetrievalStatus === 'string'
            ? entry.urlRetrievalStatus.replace(/^URL_RETRIEVAL_STATUS_/, '').toLowerCase()
            : 'success'
        effects.push({
          type: 'search_done',
          id: `${this.searchId}:${url}`,
          fallback: { type: 'open_page', url },
          patch: status === 'success' ? { sources: [{ url }] } : { error: status },
        })
      }
    }

    const metadata = candidate.groundingMetadata
    if (isPlainObject(metadata)) {
      const entry = metadata.searchEntryPoint
      if (isPlainObject(entry) && typeof entry.renderedContent === 'string') {
        const html = googleSearchWidget(entry.renderedContent)
        if (html) this.widgets.add(html)
      }
      if (Array.isArray(metadata.groundingChunks)) {
        for (const chunk of metadata.groundingChunks) {
          this.chunks.push(isPlainObject(chunk) ? webSource(chunk.web) : null)
        }
      }
      if (metadata.webSearchQueries || this.widgets.size || (this.chunks.length && !context)) {
        this.search(metadata.webSearchQueries, effects)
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
    if (candidate.finishReason && this.searching) {
      const sources = this.chunks.filter((source): source is SearchSource => !!source)
      effects.push({
        type: 'search_done',
        id: this.searchId,
        fallback: { type: 'search' },
        patch: {
          ...(sources.length ? { sources } : {}),
          ...(this.widgets.size ? { googleSearchSuggestions: [...this.widgets] } : {}),
        },
      })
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
