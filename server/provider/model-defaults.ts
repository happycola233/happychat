import { openAIModelBaseId, openAITextModelDefaults } from '@shared/util/openai'
import type {
  ModelCapabilities,
  ModelHardParams,
  ModelKind,
  ModelParams,
  ReasoningEffort,
  ReasoningEffortOption,
} from '@shared/types/domain'
import type { AnthropicCatalogCapabilities } from '@shared/util/anthropic'
import type { NativeModelKind } from '@shared/util/providerProtocol'
import { nativeModelDefaults } from '@shared/util/nativeModelDefaults'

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

/** 原生接口按所选类型预填。OpenAI 兼容供应商按型号推断对话或生图类型。 */
export function inferModelDefaults(
  modelId: string,
  api: 'openai' | NativeModelKind = 'openai',
  anthropicCapabilities?: AnthropicCatalogCapabilities | null,
  anthropicMaxTokens?: number,
): InferredModelDefaults {
  if (api !== 'openai') {
    return nativeModelDefaults(modelId, api, anthropicCapabilities, anthropicMaxTokens)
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
