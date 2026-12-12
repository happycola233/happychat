import { DEFAULT_REASONING_EFFORT_OPTIONS } from '../constants'
import type {
  ModelHardParams,
  ModelParams,
  ReasoningEffort,
  ReasoningEffortOption,
} from '../types/domain'

export interface AnthropicCapabilitySupport {
  supported?: boolean
}

export interface AnthropicCatalogCapabilities {
  code_execution?: AnthropicCapabilitySupport
  image_input?: AnthropicCapabilitySupport
  pdf_input?: AnthropicCapabilitySupport
  thinking?: {
    supported?: boolean
    types?: {
      adaptive?: AnthropicCapabilitySupport
      enabled?: AnthropicCapabilitySupport
    }
  }
  effort?: {
    supported?: boolean
    low?: AnthropicCapabilitySupport
    medium?: AnthropicCapabilitySupport
    high?: AnthropicCapabilitySupport
    xhigh?: AnthropicCapabilitySupport
    max?: AnthropicCapabilitySupport
  }
}

export interface AnthropicModelProfile {
  preferredThinkingType: 'adaptive' | 'enabled' | null
  effortValues: string[]
  thinkingDefaultsOn: boolean
  canDisableThinking: boolean
  supportsBetweenTools?: boolean
  defaultEffort?: ReasoningEffort
  rejectsNonDefaultSampling: boolean
}

const ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const STANDARD_EFFORTS = ['low', 'medium', 'high', 'max']
const FULL_EFFORTS = [...ALL_EFFORTS]

function matchesModel(modelId: string, baseId: string): boolean {
  const id = modelId.toLowerCase()
  return id === baseId || id.startsWith(`${baseId}-`)
}

function knownAnthropicProfile(modelId: string): AnthropicModelProfile | null {
  const opus55 = matchesModel(modelId, 'claude-opus-5-5')
  const sonnet55 = matchesModel(modelId, 'claude-sonnet-5-5')
  if (matchesModel(modelId, 'claude-haiku-5-5')) {
    // 默认开启自适应思考；disabled 只在 effort ≤ high 时接受，关闭思考时本站不下发 effort。
    return {
      preferredThinkingType: 'adaptive',
      effortValues: FULL_EFFORTS,
      thinkingDefaultsOn: true,
      canDisableThinking: true,
      defaultEffort: 'medium',
      rejectsNonDefaultSampling: true,
    }
  }
  const generationFiveAlwaysThinking =
    opus55 ||
    sonnet55 ||
    matchesModel(modelId, 'claude-fable-5') ||
    matchesModel(modelId, 'claude-mythos-5')
  const generationFive =
    matchesModel(modelId, 'claude-sonnet-5') ||
    matchesModel(modelId, 'claude-opus-5') ||
    generationFiveAlwaysThinking
  const adaptiveOpus47Or48 =
    matchesModel(modelId, 'claude-opus-4-7') || matchesModel(modelId, 'claude-opus-4-8')
  if (generationFive || adaptiveOpus47Or48) {
    return {
      preferredThinkingType: 'adaptive',
      effortValues: FULL_EFFORTS,
      thinkingDefaultsOn: generationFive,
      canDisableThinking: !generationFiveAlwaysThinking,
      supportsBetweenTools: sonnet55,
      defaultEffort: opus55 ? 'medium' : 'high',
      rejectsNonDefaultSampling: true,
    }
  }

  if (
    matchesModel(modelId, 'claude-opus-4-6') ||
    matchesModel(modelId, 'claude-sonnet-4-6') ||
    matchesModel(modelId, 'claude-mythos-preview')
  ) {
    return {
      preferredThinkingType: 'adaptive',
      effortValues: STANDARD_EFFORTS,
      thinkingDefaultsOn: matchesModel(modelId, 'claude-mythos-preview'),
      canDisableThinking: !matchesModel(modelId, 'claude-mythos-preview'),
      rejectsNonDefaultSampling: matchesModel(modelId, 'claude-mythos-preview'),
    }
  }

  if (matchesModel(modelId, 'claude-opus-4-5')) {
    return {
      preferredThinkingType: 'enabled',
      effortValues: ['low', 'medium', 'high'],
      thinkingDefaultsOn: false,
      canDisableThinking: true,
      rejectsNonDefaultSampling: false,
    }
  }

  if (
    matchesModel(modelId, 'claude-sonnet-4-5') ||
    matchesModel(modelId, 'claude-haiku-4-5') ||
    matchesModel(modelId, 'claude-opus-4-1') ||
    matchesModel(modelId, 'claude-opus-4-0') ||
    matchesModel(modelId, 'claude-sonnet-4-0') ||
    /^claude-(?:opus|sonnet)-4-\d{8}$/i.test(modelId) ||
    /^claude-3-7-sonnet(?:-|$)/i.test(modelId)
  ) {
    return {
      preferredThinkingType: 'enabled',
      effortValues: [],
      thinkingDefaultsOn: false,
      canDisableThinking: true,
      rejectsNonDefaultSampling: false,
    }
  }

  return null
}

/** Models API capabilities 优先；网关缺字段时只对官方已知 ID 使用精确回退。 */
export function anthropicModelProfile(
  modelId: string,
  capabilities?: AnthropicCatalogCapabilities | null,
): AnthropicModelProfile {
  const known = knownAnthropicProfile(modelId) ?? {
    preferredThinkingType: null,
    effortValues: [],
    thinkingDefaultsOn: false,
    canDisableThinking: true,
    rejectsNonDefaultSampling: false,
  }
  const thinkingCapabilities = capabilities?.thinking
  const effortCapabilities = capabilities?.effort

  let preferredThinkingType = known.preferredThinkingType
  if (thinkingCapabilities?.supported === false) {
    preferredThinkingType = null
  } else if (thinkingCapabilities) {
    const adaptiveSupported =
      thinkingCapabilities.types?.adaptive?.supported ?? known.preferredThinkingType === 'adaptive'
    const enabledSupported =
      thinkingCapabilities.types?.enabled?.supported ?? known.preferredThinkingType === 'enabled'
    preferredThinkingType = adaptiveSupported ? 'adaptive' : enabledSupported ? 'enabled' : null
  }

  let effortValues = known.effortValues
  if (effortCapabilities?.supported === false) {
    effortValues = []
  } else if (effortCapabilities) {
    effortValues = ALL_EFFORTS.filter(
      (value) => effortCapabilities[value]?.supported ?? known.effortValues.includes(value),
    )
  }

  return { ...known, preferredThinkingType, effortValues }
}

export function anthropicReasoningEffortOptions(
  profile: AnthropicModelProfile,
): ReasoningEffortOption[] {
  if (!profile.preferredThinkingType) return []
  const options = profile.canDisableThinking ? [DEFAULT_REASONING_EFFORT_OPTIONS[0]!] : []
  if (profile.supportsBetweenTools) {
    // Sonnet 5.5 拒绝 disabled；between_tools 是其最低思考模式，对用户即「关闭」档。
    options.push({ value: 'between_tools', description: '关闭' })
  }
  if (profile.effortValues.length > 0) {
    return [
      ...options,
      ...profile.effortValues.map(
        (value) =>
          DEFAULT_REASONING_EFFORT_OPTIONS.find((option) => option.value === value) ?? {
            value,
            description: value,
          },
      ),
    ].map((option) => ({ ...option }))
  }
  return [...options.map((option) => ({ ...option })), { value: 'enabled', description: '开启' }]
}

export function anthropicDefaultReasoningEffort(
  profile: AnthropicModelProfile,
): ReasoningEffort | null {
  if (!profile.preferredThinkingType) return null
  if (profile.defaultEffort && profile.effortValues.includes(profile.defaultEffort)) {
    return profile.defaultEffort
  }
  if (profile.effortValues.includes('high')) return 'high'
  return profile.effortValues[0] ?? 'enabled'
}

export const ANTHROPIC_WEB_SEARCH_TOOL_TYPE = 'web_search_20260318'
export const ANTHROPIC_WEB_FETCH_TOOL_TYPE = 'web_fetch_20260318'
export const ANTHROPIC_CODE_EXECUTION_TOOL_TYPE = 'code_execution_20260521'

/** Haiku 4.5 接受新版沙箱工具，但不能在代码中调用其他工具。 */
export function supportsProgrammaticCalls(modelId: string): boolean {
  return !matchesModel(modelId, 'claude-haiku-4-5')
}

/** 优先使用目录报告的完整上限；缺字段的网关按型号取普通 Messages 上限，不启用 Batch beta。 */
export function anthropicDefaultMaxOutputTokens(
  modelId: string,
  reportedMaxTokens?: number,
): number {
  if (
    typeof reportedMaxTokens === 'number' &&
    Number.isInteger(reportedMaxTokens) &&
    reportedMaxTokens > 0
  ) {
    return reportedMaxTokens
  }
  if (
    matchesModel(modelId, 'claude-opus-4-1') ||
    matchesModel(modelId, 'claude-opus-4-0') ||
    /^claude-opus-4-\d{8}$/i.test(modelId)
  )
    return 32_000
  if (
    [
      'claude-opus-4-5',
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      'claude-sonnet-4-0',
      'claude-3-7-sonnet',
    ].some((id) => matchesModel(modelId, id)) ||
    /^claude-sonnet-4-\d{8}$/i.test(modelId)
  )
    return 64_000
  // 4.6+ 的已知型号当前均为 128k；未知兼容型号采用同一可见预设，管理员可按网关调整。
  return 128_000
}

export function hasAnthropicMaxOutputTokens(params: ModelParams | null | undefined): boolean {
  const value = params?.max_output_tokens
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

export function hasAnthropicThinkingBudgetConflict(maxTokens: unknown, thinking: unknown): boolean {
  if (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens)) return false
  if (typeof thinking !== 'object' || thinking === null || Array.isArray(thinking)) return false
  const config = thinking as Record<string, unknown>
  return (
    config.type === 'enabled' &&
    typeof config.budget_tokens === 'number' &&
    config.budget_tokens >= maxTokens
  )
}

/**
 * Anthropic Messages 的可见高级 JSON 模板。
 *
 * `thinking` 与 `tools` 是受界面开关管理的参数模板：仅在对应开关开启时进入请求。
 * 默认配备联网搜索、网页抓取与代码执行沙箱：搜索与抓取只在代码中调用（程序化工具调用），
 * 由模型在沙箱里批量检索、过滤后再读入上下文；关闭代码执行时构建器会把它们改回直接调用。
 * 必填的 `max_tokens` 由默认参数栏中的 `max_output_tokens` 显式映射，不在这里重复配置。
 */
export function createAnthropicDefaultHardParams(
  modelId = 'claude-sonnet-5',
  capabilities?: AnthropicCatalogCapabilities | null,
  reportedMaxTokens?: number,
): ModelHardParams {
  const profile = anthropicModelProfile(modelId, capabilities)
  const maxTokens = anthropicDefaultMaxOutputTokens(modelId, reportedMaxTokens)
  const hardParams: ModelHardParams = {
    cache_control: {
      type: 'ephemeral',
    },
  }
  if (profile.preferredThinkingType === 'adaptive') {
    hardParams.thinking = { type: 'adaptive', display: 'summarized' }
  } else if (profile.preferredThinkingType === 'enabled' && maxTokens > 1024) {
    hardParams.thinking = {
      type: 'enabled',
      budget_tokens: Math.min(8192, maxTokens - 1),
      display: 'summarized',
    }
  }
  const webCaller =
    supportsProgrammaticCalls(modelId) && capabilities?.code_execution?.supported !== false
      ? ANTHROPIC_CODE_EXECUTION_TOOL_TYPE
      : 'direct'
  hardParams.tools = [
    {
      type: ANTHROPIC_WEB_SEARCH_TOOL_TYPE,
      name: 'web_search',
      allowed_callers: [webCaller],
    },
    {
      type: ANTHROPIC_WEB_FETCH_TOOL_TYPE,
      name: 'web_fetch',
      allowed_callers: [webCaller],
      citations: { enabled: true },
    },
    { type: ANTHROPIC_CODE_EXECUTION_TOOL_TYPE, name: 'code_execution' },
  ]
  return hardParams
}

export function anthropicDefaultHardParamsText(modelId: string): string {
  return JSON.stringify(createAnthropicDefaultHardParams(modelId), null, 2)
}
