import {
  anthropicDefaultMaxOutputTokens,
  anthropicDefaultReasoningEffort,
  anthropicModelProfile,
  anthropicReasoningEffortOptions,
  anthropicToolSupport,
  createAnthropicDefaultHardParams,
  type AnthropicCatalogCapabilities,
} from './anthropic'
import {
  createGeminiDefaultHardParams,
  createGenerateContentDefaultHardParams,
  GEMINI_CODE_EXECUTION_TOOL_TYPE,
  GEMINI_WEB_TOOL_TYPES,
  geminiDefaultReasoningEffort,
  geminiModelProfile,
  geminiReasoningEffortOptions,
} from './gemini'
import type { NativeModelKind } from './providerProtocol'

/** 目录同步、配置导入和手动添加共用。私有上下文包含多轮必需的思考签名和工具结果。 */
export function nativeModelDefaults(
  modelId: string,
  kind: NativeModelKind,
  capabilities?: AnthropicCatalogCapabilities | null,
  maxTokens?: number,
) {
  const common = {
    defaultWebSearch: false,
    defaultXSearch: false,
    replayProviderContext: true,
  }
  const commonCapabilities = { x_search: false, image_generation: false, artifacts: true }
  if (kind === 'anthropic') {
    const profile = anthropicModelProfile(modelId, capabilities)
    const { webSearch, codeExecution } = anthropicToolSupport(capabilities)
    return {
      ...common,
      kind,
      capabilities: {
        ...commonCapabilities,
        vision: capabilities?.image_input?.supported ?? true,
        file_input: capabilities?.pdf_input?.supported ?? true,
        web_search: webSearch,
        code_execution: codeExecution,
        reasoning: profile.preferredThinkingType !== null,
      },
      allowedEfforts: anthropicReasoningEffortOptions(profile),
      defaultEffort: anthropicDefaultReasoningEffort(profile),
      defaultParams: { max_output_tokens: anthropicDefaultMaxOutputTokens(modelId, maxTokens) },
      hardParams: createAnthropicDefaultHardParams(modelId, capabilities, maxTokens),
      defaultCodeExecution: codeExecution,
    }
  }

  const profile = geminiModelProfile(modelId, kind)
  const reasoning = profile.thinkingLevels.length > 0
  const codeExecution = profile.toolTypes.includes(GEMINI_CODE_EXECUTION_TOOL_TYPE)
  return {
    ...common,
    kind,
    capabilities: {
      ...commonCapabilities,
      vision: true,
      file_input: profile.supportsDocuments,
      web_search: profile.toolTypes.some((type) => GEMINI_WEB_TOOL_TYPES.includes(type)),
      code_execution: codeExecution,
      reasoning,
    },
    allowedEfforts: geminiReasoningEffortOptions(profile),
    defaultEffort: reasoning ? geminiDefaultReasoningEffort(profile) : null,
    // 输出上限沿用上游默认，不在默认参数中暗设。
    defaultParams: {},
    hardParams:
      kind === 'gemini_generate_content'
        ? createGenerateContentDefaultHardParams(modelId, profile)
        : createGeminiDefaultHardParams(profile.toolTypes),
    defaultCodeExecution: codeExecution,
  }
}
