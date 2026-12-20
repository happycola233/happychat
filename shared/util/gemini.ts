import { DEFAULT_REASONING_EFFORT_OPTIONS } from '../constants'
import type {
  GeminiModelKind,
  ModelHardParams,
  ReasoningEffort,
  ReasoningEffortOption,
} from '../types/domain'
import { matchesModel, modelIdLeaf } from './modelId'

/** 由联网开关整体启停的服务端工具。 */
export const GEMINI_WEB_TOOL_TYPES: readonly string[] = ['google_search', 'url_context']
export const GEMINI_CODE_EXECUTION_TOOL_TYPE = 'code_execution'
const DEFAULT_TOOLS = [...GEMINI_WEB_TOOL_TYPES, GEMINI_CODE_EXECUTION_TOOL_TYPE]
export const GENERATE_CONTENT_TOOLS: Record<string, string> = {
  google_search: 'googleSearch',
  url_context: 'urlContext',
  code_execution: 'codeExecution',
}

/**
 * 两种 Gemini API 共用型号档案，协议差异在各自的请求构建器中处理。
 * https://aistudio.google.com/docs/thinking#understanding-thinking-levels（2026-12-20 核对）。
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

const STANDARD_LEVELS = ['low', 'medium', 'high']
const LEVELS_WITH_MINIMAL = ['minimal', ...STANDARD_LEVELS]
const LEVELS_WITH_XHIGH = [...STANDARD_LEVELS, 'xhigh']
const HELIUM_LEVELS = ['minimal', ...LEVELS_WITH_XHIGH]

/** 前缀更长的型号排在前面，避免 gemini-3-flash 抢先匹配 gemini-3-flash-lite 之类的变体。 */
const KNOWN_PROFILES: [
  baseId: string,
  levels: string[],
  defaultLevel: string | null,
  overrides?: Partial<Pick<GeminiModelProfile, 'toolTypes' | 'supportsDocuments'>>,
][] = [
  // 官方 ID 不含代际数字。兼容网关的带版本号别名，不改写实际请求的型号。
  ['gemini-helium', HELIUM_LEVELS, 'high'],
  ['gemini-4-helium', HELIUM_LEVELS, 'high'],
  ['gemini-4-neon', LEVELS_WITH_XHIGH, 'high'],
  ['gemini-4-hydrogen', LEVELS_WITH_XHIGH, 'high'],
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

export function geminiModelProfile(
  modelId: string,
  kind: GeminiModelKind = 'gemini',
): GeminiModelProfile {
  const leaf = modelIdLeaf(modelId)
  const id = ROUTED_MODELS.get(leaf) ?? leaf
  // 仍在网关上提供的早期型号不接受 thinkingConfig。
  if (
    kind === 'gemini_generate_content' &&
    /^gemini-(?:1\.\d|2\.0|2\.5-flash-image)(?:-|$)/.test(id)
  ) {
    return {
      thinkingLevels: [],
      defaultThinkingLevel: null,
      canDisableThinking: true,
      toolTypes: matchesModel(id, 'gemini-2.0-flash') ? ['google_search', 'code_execution'] : [],
      supportsDocuments: !id.includes('image'),
    }
  }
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
  if (!profile.thinkingLevels.length) return []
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

export function createGenerateContentDefaultHardParams(
  modelId: string,
  profile = geminiModelProfile(modelId, 'gemini_generate_content'),
): ModelHardParams {
  const generationConfig: Record<string, unknown> = {}
  if (profile.thinkingLevels.length) generationConfig.thinkingConfig = { includeThoughts: true }
  const id = modelIdLeaf(modelId)
  const imageModel = /^gemini-(?:nano-banana-|.*-image(?:-|$))/.test(id)
  if (imageModel) generationConfig.responseModalities = ['TEXT', 'IMAGE']
  // Helium 和 Gemini 3/4 文本模型可随流返回内置工具的调用和结果，供后续轮次原样回放。
  // https://aistudio.google.com/docs/tool-combination?generate-content=true
  const includeInvocations =
    !imageModel &&
    (matchesModel(id, 'gemini-helium') || /^gemini-[34](?:[.-]|$)/.test(id)) &&
    profile.toolTypes.some((type) => GEMINI_WEB_TOOL_TYPES.includes(type))
  const tools = profile.toolTypes.map((type) => ({ [GENERATE_CONTENT_TOOLS[type]!]: {} }))
  return {
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    ...(tools.length ? { tools } : {}),
    ...(includeInvocations ? { toolConfig: { includeServerSideToolInvocations: true } } : {}),
  }
}

/** 仅老版预算模型使用数值。两个已经自动转发到 3.x 的官方别名沿用目标档位。 */
export function geminiThinkingUsesBudget(modelId: string): boolean {
  const id = modelIdLeaf(modelId)
  return !ROUTED_MODELS.has(id) && /^(?:gemini-2\.5-|gemini-robotics-er-1\.)/.test(id)
}
