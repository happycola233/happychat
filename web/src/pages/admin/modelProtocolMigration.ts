import type {
  ModelHardParams,
  ModelKind,
  ModelParams,
  ProviderProtocol,
} from '@shared/types/domain'
import { GENERATE_CONTENT_TOOLS } from '@shared/util/gemini'
import { providerProtocolSupportsModelKind } from '@shared/util/providerProtocol'

function parseHardParams(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (!trimmed || trimmed === '{}') return {}
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function isToolWithType(tool: unknown, types: Set<string>): boolean {
  return (
    typeof tool === 'object' &&
    tool !== null &&
    !Array.isArray(tool) &&
    typeof (tool as { type?: unknown }).type === 'string' &&
    types.has((tool as { type: string }).type)
  )
}

function toolTypeOf(tool: unknown): string | null {
  if (typeof tool !== 'object' || tool === null || Array.isArray(tool)) return null
  const type = (tool as { type?: unknown }).type
  return typeof type === 'string' ? type : null
}

function isAnthropicWebSearchTool(tool: unknown): boolean {
  return toolTypeOf(tool)?.startsWith('web_search_') ?? false
}

/** Anthropic 带版本日期的服务端工具（联网搜索、网页抓取、代码执行），只对该协议有效。 */
function isAnthropicServerTool(tool: unknown): boolean {
  const type = toolTypeOf(tool)
  return (
    type !== null &&
    ['web_search_', 'web_fetch_', 'code_execution_'].some((prefix) => type.startsWith(prefix))
  )
}

const OPENAI_TOOL_TYPES = new Set(['web_search', 'x_search', 'code_interpreter'])
const GEMINI_TOOL_TYPES = new Set(Object.keys(GENERATE_CONTENT_TOOLS))
const GENERATE_TOOL_KEYS = new Set([...GEMINI_TOOL_TYPES, ...Object.values(GENERATE_CONTENT_TOOLS)])

function geminiToolKey(tool: unknown): string | undefined {
  if (typeof tool !== 'object' || !tool) return
  return toolTypeOf(tool) ?? Object.keys(tool).find((key) => GENERATE_TOOL_KEYS.has(key))
}
/** OpenAI Responses 与 Anthropic 专属的顶层字段，跨到其他原生协议时移除。 */
const OPENAI_ONLY_KEYS = ['reasoning', 'include', 'prompt_cache_key', 'max_output_tokens', 'store']
const ANTHROPIC_ONLY_KEYS = ['cache_control', 'thinking', 'output_config']

/** 跨到 Anthropic 时只迁移已知协议字段；自定义字段与工具保持可见、原样保留。 */
export function migrateHardParamsToAnthropic(text: string, preset: ModelHardParams): string {
  const current = parseHardParams(text)
  if (!current) return text
  const migrated = { ...current }
  for (const key of OPENAI_ONLY_KEYS) delete migrated[key]
  const retainedTools = Array.isArray(migrated.tools)
    ? migrated.tools.filter((tool) => !isToolWithType(tool, OPENAI_TOOL_TYPES))
    : []
  delete migrated.tools
  const presetTools = retainedTools.some(isAnthropicWebSearchTool)
    ? []
    : ((preset.tools as unknown[]) ?? [])
  return JSON.stringify(
    {
      ...preset,
      ...migrated,
      tools: [...presetTools, ...retainedTools],
    },
    null,
    2,
  )
}

export function migrateHardParamsFromAnthropic(text: string, nextKind: ModelKind): string {
  const current = parseHardParams(text)
  if (!current) return text
  const migrated = { ...current }
  for (const key of ANTHROPIC_ONLY_KEYS) delete migrated[key]
  // Chat 同样支持显式 max_tokens，切换协议时不能擅自改成另一个字段。
  if (nextKind !== 'chat') delete migrated.max_tokens
  if (Array.isArray(migrated.tools)) {
    const remainingTools = migrated.tools.filter((tool) => !isAnthropicServerTool(tool))
    if (remainingTools.length > 0) migrated.tools = remainingTools
    else delete migrated.tools
  }
  return Object.keys(migrated).length ? JSON.stringify(migrated, null, 2) : ''
}

/** 跨到 Gemini 时移除其他协议的已知字段与服务端工具，补齐当前型号的默认工具。 */
export function migrateHardParamsToGemini(text: string, preset: ModelHardParams): string {
  const current = parseHardParams(text)
  if (!current) return text
  const migrated = { ...current }
  for (const key of [...OPENAI_ONLY_KEYS, ...ANTHROPIC_ONLY_KEYS, 'max_tokens']) {
    delete migrated[key]
  }
  const retainedTools = Array.isArray(migrated.tools)
    ? migrated.tools.filter(
        (tool) => !isToolWithType(tool, OPENAI_TOOL_TYPES) && !isAnthropicServerTool(tool),
      )
    : []
  delete migrated.tools
  const presetTools = ((preset.tools as unknown[]) ?? []).filter(
    (tool) => !retainedTools.some((retained) => geminiToolKey(retained) === geminiToolKey(tool)),
  )
  const tools = [...presetTools, ...retainedTools]
  return JSON.stringify({ ...preset, ...migrated, ...(tools.length ? { tools } : {}) }, null, 2)
}

export function migrateHardParamsFromGemini(text: string): string {
  const current = parseHardParams(text)
  if (!current) return text
  const migrated = { ...current }
  for (const key of [
    'generation_config',
    'generationConfig',
    'safetySettings',
    'toolConfig',
    'tool_config',
    'cachedContent',
    'systemInstruction',
    'system_instruction',
    'contents',
    'input',
  ])
    delete migrated[key]
  if (Array.isArray(migrated.tools)) {
    const remainingTools = migrated.tools.filter(
      (tool) => !GENERATE_TOOL_KEYS.has(geminiToolKey(tool) ?? ''),
    )
    if (remainingTools.length > 0) migrated.tools = remainingTools
    else delete migrated.tools
  }
  return Object.keys(migrated).length ? JSON.stringify(migrated, null, 2) : ''
}

export function migrateDefaultParamsToAnthropic(
  params: ModelParams,
  defaultMaxOutputTokens: number,
): { params: ModelParams; autoFilledMaxOutputTokens: boolean } {
  if (params.max_output_tokens !== undefined) {
    return { params, autoFilledMaxOutputTokens: false }
  }
  return {
    params: { ...params, max_output_tokens: defaultMaxOutputTokens },
    autoFilledMaxOutputTokens: true,
  }
}

/** 离开 Anthropic 时只移除本次切换自动填入、且用户未编辑过的输出上限。 */
export function migrateDefaultParamsFromAnthropic(
  params: ModelParams,
  removeAutoFilledMaxOutputTokens: boolean,
): ModelParams {
  if (!removeAutoFilledMaxOutputTokens) return params
  const migrated = { ...params }
  delete migrated.max_output_tokens
  return migrated
}

/** Provider 协议决定可用引擎；同协议切换保持当前 kind，从而不触发请求模板迁移。 */
export function modelKindForProviderProtocol(
  currentKind: ModelKind,
  protocol: ProviderProtocol,
): ModelKind {
  if (providerProtocolSupportsModelKind(protocol, currentKind)) return currentKind
  return protocol === 'openai' ? 'responses' : protocol
}
