import type { UpstreamOutputItem } from './upstream-types'

/**
 * 服务端私有的 Responses 重放信封。该数据含推理密文和容器标识，禁止加入 MessageDTO
 * 或任何面向浏览器、分享快照、日志的公共数据结构。
 */
export interface ResponsesReplayContextV1 {
  version: 1
  source: {
    providerId: string
    providerBaseUrl: string
    upstreamModelId: string
  }
  /** 终态响应回显的有效上下文模式，仅记录备用，首版不主动发送 reasoning.context。 */
  reasoningContext: string | null
  /** 按上游顺序保存推理和内置工具。夹在其中的 message 只占位，正文来自选中的历史。旧记录只有推理。 */
  items: UpstreamOutputItem[]
}

/** Anthropic 必须原样回传完整 assistant content[]，其中可能同时含多种 opaque 字段。 */
export interface AnthropicReplayContextV1 {
  version: 1
  protocol: 'anthropic_messages'
  source: ResponsesReplayContextV1['source']
  content: Record<string, unknown>[]
}

/** Gemini 无状态多轮必须原样回传模型侧 steps（thought 签名、工具调用与结果）。 */
export interface GeminiReplayContextV1 {
  version: 1
  protocol: 'gemini_interactions'
  source: ResponsesReplayContextV1['source']
  steps: Record<string, unknown>[]
}

/** generateContent 原始 parts，签名必须留在各自的 part 上，不能与 Interactions 混用。 */
export interface GenerateContentReplayContextV1 {
  version: 1
  protocol: 'gemini_generate_content'
  source: ResponsesReplayContextV1['source']
  parts: Record<string, unknown>[]
}

export type ProviderReplayContext =
  | ResponsesReplayContextV1
  | AnthropicReplayContextV1
  | GeminiReplayContextV1
  | GenerateContentReplayContextV1
