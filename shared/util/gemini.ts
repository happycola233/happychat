import { DEFAULT_REASONING_EFFORT_OPTIONS } from '../constants'
import type { ModelHardParams, ReasoningEffort, ReasoningEffortOption } from '../types/domain'
import { matchesModel, modelIdLeaf } from './modelId'

/** 由联网开关整体启停的服务端工具。 */
export const GEMINI_WEB_TOOL_TYPES: readonly string[] = ['google_search', 'url_context']
export const GEMINI_CODE_EXECUTION_TOOL_TYPE = 'code_execution'
const DEFAULT_TOOLS = [...GEMINI_WEB_TOOL_TYPES, GEMINI_CODE_EXECUTION_TOOL_TYPE]

/**
 * Gemini Interactions API 的型号档案：thinking_level 可选档位与默认档位。
 * https://aistudio.google.com/docs/thinking#controlling-thinking（2026-12-12 核对）。
 * 专用型号按各自的模型页配置工具和文档输入。
 */
export interface GeminiModelProfile {
  thinkingLevels: string[]
  /** 上游省略 thinking_level 时的档位；null 表示默认不思考。 */
  defaultThinkingLevel: string | null
  /** 只有默认不思考的型号才能关闭思考；其余型号省略参数也会按默认档位思考。 */
  canDisableThinking: boolean
  toolTypes: readonly string[]
  supportsDocuments: boolean
}

const FULL_LEVELS = ['low', 'medium', 'high', 'xhigh']
const STANDARD_LEVELS = ['low', 'medium', 'high']
const LEVELS_WITH_MINIMAL = ['minimal', 'low', 'medium', 'high']

/** 前缀更长的型号排在前面，避免 gemini-3-flash 抢先匹配 gemini-3-flash-lite 之类的变体。 */
const KNOWN_PROFILES: [
  baseId: string,
  levels: string[],
  defaultLevel: string | null,
  overrides?: Partial<Pick<GeminiModelProfile, 'toolTypes' | 'supportsDocuments'>>,
][] = [
  ['gemini-4-neon', FULL_LEVELS, 'high'],
  ['gemini-4-hydrogen', FULL_LEVELS, 'high'],
  ['gemini-4-carbon', STANDARD_LEVELS, 'medium'],
  ['gemini-4-argon', STANDARD_LEVELS, 'medium'],
  ['gemini-3.8-flash', STANDARD_LEVELS, 'medium'],
  ['gemini-3.6-flash', LEVELS_WITH_MINIMAL, 'medium'],
  ['gemini-3.5-flash-lite', LEVELS_WITH_MINIMAL, 'minimal'],
  ['gemini-3.1-flash-lite-image', ['minimal', 'high'], 'minimal', { toolTypes: [] }],
  ['gemini-3.1-flash-lite', LEVELS_WITH_MINIMAL, 'minimal'],
  ['gemini-3.1-pro', STANDARD_LEVELS, 'high'],
  ['gemini-3-flash', LEVELS_WITH_MINIMAL, 'high'],
  ['gemini-3-pro', ['low', 'high'], 'high'],
  ['gemini-2.5-flash-lite', STANDARD_LEVELS, null],
  [
    'gemini-nano-banana-3',
    ['minimal', 'medium', 'high'],
    'medium',
    {
      toolTypes: ['google_search'],
      supportsDocuments: false,
    },
  ],
  ['gemini-robotics-er-2-preview', LEVELS_WITH_MINIMAL, 'high', { supportsDocuments: false }],
]

// 2026-12-01 起 Google 自动转发这两个旧端点。仅精确匹配，避免覆盖仍独立提供的 Flash-Lite。
const ROUTED_MODELS = new Map([
  ['gemini-2.5-pro', 'gemini-3.8-flash'],
  ['gemini-2.5-flash', 'gemini-3.5-flash-lite'],
])

export function geminiModelProfile(modelId: string): GeminiModelProfile {
  const leaf = modelIdLeaf(modelId)
  const id = ROUTED_MODELS.get(leaf) ?? leaf
  const [, thinkingLevels, defaultThinkingLevel, overrides] = KNOWN_PROFILES.find(([baseId]) =>
    matchesModel(id, baseId),
  ) ?? [id, STANDARD_LEVELS, 'high']
  return {
    thinkingLevels,
    defaultThinkingLevel,
    canDisableThinking: defaultThinkingLevel === null,
    toolTypes: DEFAULT_TOOLS,
    supportsDocuments: true,
    ...overrides,
  }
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

/** 可见模板只列出该型号支持的工具。联网和代码执行开关决定最终下发哪些工具。 */
export function createGeminiDefaultHardParams(
  toolTypes: readonly string[] = DEFAULT_TOOLS,
): ModelHardParams {
  return {
    generation_config: { thinking_summaries: 'auto' },
    ...(toolTypes.length ? { tools: toolTypes.map((type) => ({ type })) } : {}),
  }
}
