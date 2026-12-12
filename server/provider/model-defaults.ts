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
import type { AnthropicCatalogCapabilities } from '@shared/util/anthropic'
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

/** 仅在新建时按供应商协议和模型 ID 推断配置，不覆盖已保存的模型。 */
export function inferModelDefaults(
  modelId: string,
  protocol: ProviderProtocol = 'openai',
  anthropicCapabilities?: AnthropicCatalogCapabilities | null,
  anthropicMaxTokens?: number,
): InferredModelDefaults {
  if (protocol === 'anthropic' || protocol === 'gemini') {
    return nativeModelDefaults(modelId, protocol, anthropicCapabilities, anthropicMaxTokens)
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
