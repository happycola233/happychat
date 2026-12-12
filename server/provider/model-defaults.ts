import { DEFAULT_REASONING_EFFORT_OPTIONS } from '@shared/constants'
import type {
  ModelCapabilities,
  ModelHardParams,
  ModelKind,
  ModelParams,
  ProviderProtocol,
  ReasoningEffort,
  ReasoningEffortOption,
} from '@shared/types/domain'
import {
  createGeminiDefaultHardParams,
  geminiDefaultReasoningEffort,
  geminiModelProfile,
  geminiReasoningEffortOptions,
} from '@shared/util/gemini'
import {
  anthropicDefaultReasoningEffort,
  anthropicDefaultMaxOutputTokens,
  anthropicModelProfile,
  anthropicReasoningEffortOptions,
  createAnthropicDefaultHardParams,
  type AnthropicCatalogCapabilities,
} from '@shared/util/anthropic'

export interface InferredModelDefaults {
  kind: ModelKind
  capabilities: ModelCapabilities
  defaultParams: ModelParams
  allowedEfforts: ReasoningEffortOption[]
  defaultEffort: ReasoningEffort | null
  hardParams: ModelHardParams
  defaultWebSearch: boolean
  defaultXSearch: boolean
  defaultCodeExecution: boolean
  replayProviderContext: boolean
}

const MODELS_SUPPORTING_MAX_EFFORT = new Set(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])

/**
 * 同步模型时为「新模型」推断合理默认配置（管理员后续可修改）。
 * 启发式：含 image → 图片模型；含 gpt-5 → 视为多模态思考模型。
 */
export function inferModelDefaults(
  modelId: string,
  protocol: ProviderProtocol = 'openai',
  anthropicCapabilities?: AnthropicCatalogCapabilities | null,
  anthropicMaxTokens?: number,
): InferredModelDefaults {
  const id = modelId.toLowerCase()

  if (protocol === 'anthropic') {
    const profile = anthropicModelProfile(modelId, anthropicCapabilities)
    const allowedEfforts = anthropicReasoningEffortOptions(profile)
    const defaultEffort = anthropicDefaultReasoningEffort(profile)
    const codeExecution = anthropicCapabilities?.code_execution?.supported ?? true
    return {
      kind: 'anthropic',
      capabilities: {
        vision: anthropicCapabilities?.image_input?.supported ?? true,
        file_input: anthropicCapabilities?.pdf_input?.supported ?? true,
        web_search: true,
        x_search: false,
        code_execution: codeExecution,
        image_generation: false,
        reasoning: profile.preferredThinkingType !== null,
        artifacts: true,
      },
      allowedEfforts,
      defaultEffort,
      defaultParams: {
        max_output_tokens: anthropicDefaultMaxOutputTokens(modelId, anthropicMaxTokens),
      },
      hardParams: createAnthropicDefaultHardParams(
        modelId,
        anthropicCapabilities,
        anthropicMaxTokens,
      ),
      defaultWebSearch: false,
      defaultXSearch: false,
      defaultCodeExecution: codeExecution,
      // thinking 签名、redacted_thinking 与搜索密文必须原样回传才能继续多轮上下文。
      replayProviderContext: true,
    }
  }

  if (protocol === 'gemini') {
    const profile = geminiModelProfile(modelId)
    return {
      kind: 'gemini',
      capabilities: {
        vision: true,
        file_input: true,
        web_search: true,
        x_search: false,
        code_execution: true,
        image_generation: false,
        reasoning: true,
        artifacts: true,
      },
      allowedEfforts: geminiReasoningEffortOptions(profile),
      defaultEffort: geminiDefaultReasoningEffort(profile),
      // 输出上限沿用上游默认（单段 64K），不在默认参数中暗设。
      defaultParams: {},
      hardParams: createGeminiDefaultHardParams(),
      defaultWebSearch: false,
      defaultXSearch: false,
      defaultCodeExecution: true,
      // 思考签名与工具调用 steps 必须原样回传，无状态多轮才能延续上下文。
      replayProviderContext: true,
    }
  }

  if (id.includes('image')) {
    return {
      kind: 'image',
      capabilities: {
        vision: true,
        file_input: false,
        web_search: false,
        x_search: false,
        code_execution: false,
        image_generation: true,
        reasoning: false,
        artifacts: false,
      },
      allowedEfforts: [],
      defaultEffort: null,
      defaultParams: {},
      hardParams: {},
      defaultWebSearch: false,
      defaultXSearch: false,
      defaultCodeExecution: false,
      replayProviderContext: false,
    }
  }

  const reasoning = id.includes('gpt-5') || id.startsWith('o')
  // x_search 是 xAI Grok 独有的服务端工具，只给 grok 系模型预置该能力。
  const xSearch = id.includes('grok')
  // 仅为上游明确列出的三款 GPT-5.6 模型预置 max；未知变体仍可由管理员手动配置。
  const supportsMaxEffort = MODELS_SUPPORTING_MAX_EFFORT.has(id)
  const allowedEfforts = DEFAULT_REASONING_EFFORT_OPTIONS.filter(
    (option) => supportsMaxEffort || option.value !== 'max',
  ).map((option) => ({ ...option }))
  return {
    kind: 'responses',
    capabilities: {
      vision: true,
      file_input: true,
      web_search: true,
      x_search: xSearch,
      code_execution: false,
      image_generation: false,
      reasoning,
      artifacts: true,
    },
    allowedEfforts: reasoning ? allowedEfforts : [],
    // GPT-5.5/5.6 默认 medium；其余思考模型给一个保守默认，管理员可调。
    defaultEffort: reasoning ? (id.includes('5.5') || supportsMaxEffort ? 'medium' : 'low') : null,
    defaultParams: {},
    // 管理员硬参数：思考模型固定 summary='auto' 以展示官方思考摘要
    hardParams: reasoning ? { reasoning: { summary: 'auto' } } : {},
    defaultWebSearch: false,
    defaultXSearch: false,
    defaultCodeExecution: false,
    replayProviderContext: false,
  }
}
