/**
 * 服务端私有的历史推理重放信封。该数据含上游 opaque 密文，禁止加入 MessageDTO
 * 或任何面向浏览器、分享快照、日志的公共数据结构。
 */
export interface ReasoningReplayContextV1 {
  version: 1
  source: {
    providerId: string
    providerBaseUrl: string
    upstreamModelId: string
  }
  /** 终态响应回显的有效上下文模式，仅记录备用，首版不主动发送 reasoning.context。 */
  reasoningContext: string | null
  /** 终态 response.output 中 type === 'reasoning' 的 item 原样数组。 */
  items: unknown[]
}

/** Anthropic 必须原样回传完整 assistant content[]，其中可能同时含多种 opaque 字段。 */
export interface AnthropicReplayContextV1 {
  version: 1
  protocol: 'anthropic_messages'
  source: ReasoningReplayContextV1['source']
  content: Record<string, unknown>[]
}

/** Gemini 无状态多轮必须原样回传模型侧 steps（thought 签名、工具调用与结果）。 */
export interface GeminiReplayContextV1 {
  version: 1
  protocol: 'gemini_interactions'
  source: ReasoningReplayContextV1['source']
  steps: Record<string, unknown>[]
}

/** generateContent 原始 parts，签名必须留在各自的 part 上，不能与 Interactions 混用。 */
export interface GenerateContentReplayContextV1 {
  version: 1
  protocol: 'gemini_generate_content'
  source: ReasoningReplayContextV1['source']
  parts: Record<string, unknown>[]
}

export type ProviderReplayContext =
  | ReasoningReplayContextV1
  | AnthropicReplayContextV1
  | GeminiReplayContextV1
  | GenerateContentReplayContextV1
