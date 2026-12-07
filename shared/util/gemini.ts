import { DEFAULT_REASONING_EFFORT_OPTIONS } from '../constants'
import type { ModelHardParams, ReasoningEffort, ReasoningEffortOption } from '../types/domain'

/**
 * Gemini Interactions API 的型号档案：thinking_level 可选档位与默认档位。
 * 数据来自官方「Controlling thinking」表（2026-12 核对）；表中没有的型号按通用三档处理。
 */
export interface GeminiModelProfile {
  thinkingLevels: string[]
  /** 上游省略 thinking_level 时的档位；null 表示默认不思考。 */
  defaultThinkingLevel: string | null
  /** 只有默认不思考的型号才能关闭思考；其余型号省略参数也会按默认档位思考。 */
  canDisableThinking: boolean
}

const FULL_LEVELS = ['low', 'medium', 'high', 'xhigh']
const STANDARD_LEVELS = ['low', 'medium', 'high']
const LEVELS_WITH_MINIMAL = ['minimal', 'low', 'medium', 'high']

/** 前缀更长的型号排在前面，避免 gemini-3-flash 抢先匹配 gemini-3-flash-lite 之类的变体。 */
const KNOWN_PROFILES: [baseId: string, levels: string[], defaultLevel: string | null][] = [
  ['gemini-4-neon', FULL_LEVELS, 'high'],
  ['gemini-4-hydrogen', FULL_LEVELS, 'high'],
  ['gemini-4-carbon', STANDARD_LEVELS, 'medium'],
  ['gemini-4-argon', STANDARD_LEVELS, 'medium'],
  ['gemini-3.8-flash', STANDARD_LEVELS, 'medium'],
  ['gemini-3.6-flash', LEVELS_WITH_MINIMAL, 'medium'],
  ['gemini-3.5-flash-lite', LEVELS_WITH_MINIMAL, 'minimal'],
  ['gemini-3.1-flash-lite', LEVELS_WITH_MINIMAL, 'minimal'],
  ['gemini-3.1-pro', STANDARD_LEVELS, 'high'],
  ['gemini-3-flash', LEVELS_WITH_MINIMAL, 'high'],
  ['gemini-3-pro', ['low', 'high'], 'high'],
  ['gemini-2.5-flash-lite', STANDARD_LEVELS, null],
]

function normalizedModelId(modelId: string): string {
  return modelId
    .trim()
    .toLowerCase()
    .replace(/^models\//, '')
}

function matchesModel(modelId: string, baseId: string): boolean {
  return modelId === baseId || modelId.startsWith(`${baseId}-`)
}

export function geminiModelProfile(modelId: string): GeminiModelProfile {
  const id = normalizedModelId(modelId)
  const known = KNOWN_PROFILES.find(([baseId]) => matchesModel(id, baseId))
  if (!known) {
    return {
      thinkingLevels: STANDARD_LEVELS,
      defaultThinkingLevel: 'high',
      canDisableThinking: false,
    }
  }
  const [, thinkingLevels, defaultThinkingLevel] = known
  return { thinkingLevels, defaultThinkingLevel, canDisableThinking: defaultThinkingLevel === null }
}

export function geminiReasoningEffortOptions(profile: GeminiModelProfile): ReasoningEffortOption[] {
  const descriptionOf = (value: string) =>
    value === 'minimal'
      ? '极低'
      : (DEFAULT_REASONING_EFFORT_OPTIONS.find((option) => option.value === value)?.description ??
        value)
  return [...(profile.canDisableThinking ? ['none'] : []), ...profile.thinkingLevels].map(
    (value) => ({ value, description: descriptionOf(value) }),
  )
}

export function geminiDefaultReasoningEffort(profile: GeminiModelProfile): ReasoningEffort {
  return profile.defaultThinkingLevel ?? 'none'
}

/** 由联网开关整体启停的服务端工具。 */
export const GEMINI_WEB_TOOL_TYPES: readonly string[] = ['google_search', 'url_context']

/** 由代码执行开关启停的服务端工具；其余工具按高级 JSON 原样下发。 */
export const GEMINI_CODE_EXECUTION_TOOL_TYPE = 'code_execution'

/**
 * Gemini Interactions 的可见高级 JSON 模板。思考摘要默认开启，三种服务端工具默认全部配备：
 * google_search 与 url_context 随联网开关下发，code_execution 随代码执行开关下发。
 */
export function createGeminiDefaultHardParams(): ModelHardParams {
  return {
    generation_config: { thinking_summaries: 'auto' },
    tools: [
      { type: 'google_search' },
      { type: 'url_context' },
      { type: GEMINI_CODE_EXECUTION_TOOL_TYPE },
    ],
  }
}

export function geminiDefaultHardParamsText(): string {
  return JSON.stringify(createGeminiDefaultHardParams(), null, 2)
}
