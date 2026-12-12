import { openAIModelBaseId, openAITextModelDefaults } from '@shared/util/openai'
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

/** 仅在新建时按供应商协议和模型 ID 推断配置，不覆盖已保存的模型。 */
export function inferModelDefaults(
  modelId: string,
  protocol: ProviderProtocol = 'openai',
  anthropicCapabilities?: AnthropicCatalogCapabilities | null,
  anthropicMaxTokens?: number,
): InferredModelDefaults {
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

  if (openAIModelBaseId(modelId).includes('image')) {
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

  return openAITextModelDefaults(modelId, 'responses')
}
