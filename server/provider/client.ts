import type { ProviderProtocol } from '@shared/types/domain'
import type { AnthropicCatalogCapabilities } from '@shared/util/anthropic'
import { modelIdLeaf } from '@shared/util/modelId'
import {
  geminiGenerateContentPath,
  joinAnthropicUrl,
  joinBaseUrl,
  joinGeminiUrl,
} from '@shared/util/url'
import type { providers } from '../db/schema'
import { type ChatStreamEvent, parseChatStream } from './chat'
import { UpstreamError, networkError, toUpstreamError } from './errors'
import type { UpstreamResponseTimingObserver } from './response-timing'
import { parseSSEStream, type StreamEvent } from './sse-parse'
import type { UpstreamResponse } from './upstream-types'
import { buildProviderHeaders } from './request-headers'

export interface UpstreamModel {
  id: string
  created?: number
  owned_by?: string
  display_name?: string
  created_at?: string
  capabilities?: AnthropicCatalogCapabilities
  max_input_tokens?: number
  max_tokens?: number
}

/** Gemini Models API 的目录条目（只列出本站用到的字段）。 */
interface GeminiCatalogModel {
  name?: string
  displayName?: string
  inputTokenLimit?: number
  outputTokenLimit?: number
  supportedGenerationMethods?: string[]
  supportedOutputModalities?: string[]
}

/**
 * 集中封装的上游客户端：OpenAI 兼容、Anthropic 与 Gemini Provider 的请求都经此类，
 * 不在各处散落 fetch。各协议分别通过对应 URL helper 兼容根地址和已含版本路径的网关。
 */
export class ProviderClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly protocol: ProviderProtocol = 'openai',
    private readonly responseTimingObserver?: UpstreamResponseTimingObserver,
    private readonly extraHeaders: Record<string, string> = {},
  ) {}

  private endpoint(path: string): string {
    return joinBaseUrl(this.baseUrl, path)
  }

  private authHeaders(json = false): Record<string, string> {
    return buildProviderHeaders('openai', this.apiKey, this.extraHeaders, json)
  }

  private anthropicHeaders(json = false): Record<string, string> {
    return buildProviderHeaders('anthropic', this.apiKey, this.extraHeaders, json)
  }

  private geminiHeaders(json = false): Record<string, string> {
    return buildProviderHeaders('gemini', this.apiKey, this.extraHeaders, json)
  }

  /** GET /models —— 拉取上游可用模型列表。 */
  async listModels(): Promise<UpstreamModel[]> {
    if (this.protocol === 'anthropic') return this.listAnthropicModels()
    if (this.protocol === 'gemini') return this.listGeminiModels()
    let res: Response
    try {
      res = await fetch(this.endpoint('/models'), { headers: this.authHeaders() })
    } catch (e) {
      throw e instanceof UpstreamError ? e : networkError(e)
    }
    if (!res.ok) throw await toUpstreamError(res)
    const data = (await res.json()) as { data?: UpstreamModel[] }
    return data.data ?? []
  }

  private async listAnthropicModels(): Promise<UpstreamModel[]> {
    const models: UpstreamModel[] = []
    let afterId: string | null = null
    for (;;) {
      const url = new URL(joinAnthropicUrl(this.baseUrl, '/v1/models'))
      url.searchParams.set('limit', '100')
      if (afterId) url.searchParams.set('after_id', afterId)

      let res: Response
      try {
        res = await fetch(url, { headers: this.anthropicHeaders() })
      } catch (e) {
        throw e instanceof UpstreamError ? e : networkError(e)
      }
      if (!res.ok) throw await toUpstreamError(res)
      const page = (await res.json()) as {
        data?: UpstreamModel[]
        has_more?: boolean
        last_id?: string | null
      }
      models.push(...(page.data ?? []))
      if (!page.has_more) return models
      if (!page.last_id) throw new Error('Anthropic Models 分页响应缺少 last_id')
      afterId = page.last_id
    }
  }

  /** Gemini 目录按 pageToken 分页；只保留能生成文本的模型，嵌入、语音等模型不进入同步。 */
  private async listGeminiModels(): Promise<UpstreamModel[]> {
    const models: UpstreamModel[] = []
    let pageToken: string | null = null
    for (;;) {
      const url = new URL(joinGeminiUrl(this.baseUrl, '/models'))
      url.searchParams.set('pageSize', '1000')
      if (pageToken) url.searchParams.set('pageToken', pageToken)

      let res: Response
      try {
        res = await fetch(url, { headers: this.geminiHeaders() })
      } catch (e) {
        throw e instanceof UpstreamError ? e : networkError(e)
      }
      if (!res.ok) throw await toUpstreamError(res)
      const page = (await res.json()) as { models?: GeminiCatalogModel[]; nextPageToken?: string }
      for (const model of page.models ?? []) {
        const id = model.name?.replace(/^models\//, '')
        if (!id) continue
        // TTS 也提供 generateContent，部分网关还会省略 Live 专用型号的方法和模态。
        const leaf = modelIdLeaf(id)
        if (/(?:^|-)tts(?:-|$)/.test(leaf) || /^gemini-.*-live(?:-|$)/.test(leaf)) continue
        if (
          Array.isArray(model.supportedOutputModalities) &&
          !model.supportedOutputModalities.some(
            (mode) => typeof mode === 'string' && mode.toLowerCase() === 'text',
          )
        )
          continue
        if (
          model.supportedGenerationMethods &&
          !model.supportedGenerationMethods.includes('generateContent')
        ) {
          continue
        }
        models.push({
          id,
          ...(model.displayName ? { display_name: model.displayName } : {}),
          ...(model.inputTokenLimit ? { max_input_tokens: model.inputTokenLimit } : {}),
          ...(model.outputTokenLimit ? { max_tokens: model.outputTokenLimit } : {}),
        })
      }
      if (!page.nextPageToken) return models
      pageToken = page.nextPageToken
    }
  }

  /** 重试由生成编排层统一管理，此处只执行一次网络请求。 */
  private async post(
    url: string,
    headers: Record<string, string>,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    try {
      const serializedBody = JSON.stringify(body)
      const requestStartedAtMs = Date.now()
      this.responseTimingObserver?.onRequestStart(requestStartedAtMs)
      const response = await fetch(url, { method: 'POST', headers, body: serializedBody, signal })
      this.responseTimingObserver?.onResponseHeaders({
        requestStartedAtMs,
        responseHeadersAtMs: Date.now(),
        ok: response.ok,
        status: response.status,
      })
      return response
    } catch (error) {
      throw error instanceof UpstreamError ? error : networkError(error)
    }
  }

  async postJson(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    return this.post(this.endpoint(path), this.authHeaders(true), body, signal)
  }

  private async postAnthropicMessage(body: unknown, signal?: AbortSignal): Promise<Response> {
    return this.post(
      joinAnthropicUrl(this.baseUrl, '/v1/messages'),
      this.anthropicHeaders(true),
      body,
      signal,
    )
  }

  /** POST /responses（非流式）：返回完整 Response 对象。 */
  async createResponse(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<UpstreamResponse> {
    const res = await this.postJson('/responses', body, signal)
    if (!res.ok) throw await toUpstreamError(res)
    return (await res.json()) as UpstreamResponse
  }

  /** POST /responses（流式）：返回去除 obfuscation 后的事件流。 */
  async *createResponseStream(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    const res = await this.postJson('/responses', { ...body, stream: true }, signal)
    if (!res.ok) throw await toUpstreamError(res)
    if (!res.body) throw new UpstreamError({ message: '上游未返回流式响应', status: res.status })
    try {
      yield* parseSSEStream(res.body)
    } catch (error) {
      throw error instanceof UpstreamError ? error : networkError(error, 'response')
    }
  }

  /** POST /chat/completions（非流式）：返回完整 JSON（用于标题总结等）。 */
  async createChat(body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const res = await this.postJson('/chat/completions', body, signal)
    if (!res.ok) throw await toUpstreamError(res)
    return res.json()
  }

  /** POST /chat/completions（流式）：返回 ChatChunk 序列。 */
  async *createChatStream(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): AsyncGenerator<ChatStreamEvent> {
    const res = await this.postJson('/chat/completions', { ...body, stream: true }, signal)
    if (!res.ok) throw await toUpstreamError(res)
    if (!res.body) throw new UpstreamError({ message: '上游未返回流式响应', status: res.status })
    try {
      yield* parseChatStream(res.body)
    } catch (error) {
      throw error instanceof UpstreamError ? error : networkError(error, 'response')
    }
  }

  /** POST /v1/messages（非流式）：用于标题生成等短任务。 */
  async createAnthropicMessage(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const res = await this.postAnthropicMessage({ ...body, stream: false }, signal)
    if (!res.ok) throw await toUpstreamError(res)
    return res.json()
  }

  /** POST /v1/messages（流式）：返回 Anthropic 原生 SSE 事件。 */
  async *createAnthropicMessageStream(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    const res = await this.postAnthropicMessage({ ...body, stream: true }, signal)
    if (!res.ok) throw await toUpstreamError(res)
    if (!res.body) throw new UpstreamError({ message: '上游未返回流式响应', status: res.status })
    try {
      yield* parseSSEStream(res.body)
    } catch (error) {
      throw error instanceof UpstreamError ? error : networkError(error, 'response')
    }
  }

  private async postGemini(
    path: `/${string}`,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    const res = await this.post(
      joinGeminiUrl(this.baseUrl, path),
      this.geminiHeaders(true),
      body,
      signal,
    )
    if (!res.ok) throw await toUpstreamError(res)
    return res
  }

  /** POST /v1beta/interactions（非流式）：用于标题生成等短任务。 */
  async createGeminiInteraction(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const res = await this.postGemini('/interactions', { ...body, stream: false }, signal)
    return res.json()
  }

  /** POST /v1beta/interactions（流式）：返回 Interactions 原生 SSE 事件。 */
  createGeminiInteractionStream(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    return this.streamGemini('/interactions', { ...body, stream: true }, signal)
  }

  async generateContent(
    modelId: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const res = await this.postGemini(geminiGenerateContentPath(modelId, false), body, signal)
    return res.json()
  }

  streamGenerateContent(modelId: string, body: Record<string, unknown>, signal?: AbortSignal) {
    return this.streamGemini(geminiGenerateContentPath(modelId, true), body, signal)
  }

  private async *streamGemini(
    path: `/${string}`,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    const res = await this.postGemini(path, body, signal)
    if (!res.body) throw new UpstreamError({ message: '上游未返回流式响应', status: res.status })
    try {
      yield* parseSSEStream(res.body)
    } catch (error) {
      throw error instanceof UpstreamError ? error : networkError(error, 'response')
    }
  }

  /** POST /images/generations（非流式）：返回原始 JSON（含 data[].b64_json）。 */
  async createImage(body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const res = await this.postJson('/images/generations', body, signal)
    if (!res.ok) throw await toUpstreamError(res)
    return this.readImageResponse(res)
  }

  /** POST /images/edits（非流式）：用输入图 + prompt 生成编辑结果。 */
  async editImage(body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const res = await this.postJson('/images/edits', body, signal)
    if (!res.ok) throw await toUpstreamError(res)
    return this.readImageResponse(res)
  }

  /** POST /images/generations（stream=true）：partial_image 与 completed 事件序列。 */
  createImageStream(body: Record<string, unknown>, signal?: AbortSignal) {
    return this.streamImage('/images/generations', body, signal)
  }

  /** POST /images/edits（stream=true）：事件名前缀为 image_edit.*，字段与生成一致。 */
  editImageStream(body: Record<string, unknown>, signal?: AbortSignal) {
    return this.streamImage('/images/edits', body, signal)
  }

  private async *streamImage(
    path: '/images/generations' | '/images/edits',
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    const res = await this.postJson(path, { ...body, stream: true }, signal)
    if (!res.ok) throw await toUpstreamError(res)
    if (!res.body) throw new UpstreamError({ message: '上游未返回流式响应', status: res.status })
    try {
      yield* parseSSEStream(res.body)
    } catch (error) {
      throw error instanceof UpstreamError ? error : networkError(error, 'response')
    }
  }

  private async readImageResponse(res: Response): Promise<unknown> {
    let data: unknown
    try {
      data = await res.json()
    } catch (error) {
      if (error instanceof SyntaxError)
        throw new UpstreamError({
          message: '上游返回了无效的图片响应',
          status: res.status,
          type: 'invalid_response',
        })
      throw networkError(error, 'response')
    }
    const error = (data as { error?: { type?: string; code?: string; message?: string } } | null)
      ?.error
    if (error)
      throw new UpstreamError({
        status: res.status,
        type: error.type,
        code: error.code,
        rawMessage: error.message,
      })
    return data
  }
}

/** 由 providers 表行构造客户端。 */
export function providerClientFromRow(
  row: typeof providers.$inferSelect,
  responseTimingObserver?: UpstreamResponseTimingObserver,
): ProviderClient {
  return new ProviderClient(
    row.baseUrl,
    row.apiKey,
    row.protocol,
    responseTimingObserver,
    row.extraHeaders,
  )
}
