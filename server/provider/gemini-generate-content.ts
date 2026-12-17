import type { ModelParams } from '@shared/types/domain'
import { effectiveCodeExecutionEnabled } from '@shared/util/codeExecution'
import { geminiThinkingUsesBudget } from '@shared/util/gemini'
import { effectiveReasoningEffort } from '@shared/util/reasoning'
import { effectiveWebSearchEnabled } from '@shared/util/searchTools'
import type { PathMessage, ResolvedAttachment } from './context'
import { buildGeminiHistory } from './gemini'
import { isPlainObject, mergeDeep, type RequestModelConfig } from './params'

type Content = { role: 'user' | 'model'; parts: Record<string, unknown>[] }

export function buildGeminiContents(
  messages: PathMessage[],
  attachments?: Map<string, ResolvedAttachment>,
): Content[] {
  return buildGeminiHistory<Content>(messages, attachments, {
    user: (content) => ({
      role: 'user',
      parts: content.map((part) =>
        part.type === 'text'
          ? { text: part.text }
          : { inlineData: { mimeType: part.mime_type, data: part.data } },
      ),
    }),
    model: (text) => ({ role: 'model', parts: [{ text }] }),
    replay({ geminiParts }, imageCount) {
      if (!geminiParts?.length) return
      const replayImages = geminiParts.filter((part) => isPlainObject(part.inlineData))
      if (replayImages.length === imageCount) return [{ role: 'model', parts: geminiParts }]
    },
  })
}

// 预算档位由本站映射。管理员也可以直接添加数值档位，-1 代表动态预算。
const THINKING_BUDGETS: Record<string, number> = {
  none: 0,
  minimal: 512,
  low: 1024,
  medium: 8192,
  high: 24576,
}

export function generateContentThinking(modelId: string, effort: string | null) {
  if (!effort) return {}
  if (/^(?:-1|\d+)$/.test(effort)) return { thinkingBudget: Number(effort) }
  if (effort === 'none' || geminiThinkingUsesBudget(modelId)) {
    return { thinkingBudget: THINKING_BUDGETS[effort] }
  }
  return { thinkingLevel: effort.toUpperCase() }
}

// REST 既接受 camelCase 也接受 proto 字段名。
const WEB_TOOL_KEYS = [
  'googleSearch',
  'google_search',
  'googleSearchRetrieval',
  'google_search_retrieval',
  'urlContext',
  'url_context',
]
// 地图和文件搜索可由管理员单独配置。代码执行自带调用和结果，无需此选项。
const INVOCATION_TOOL_KEYS = [
  ...WEB_TOOL_KEYS,
  'googleMaps',
  'google_maps',
  'fileSearch',
  'file_search',
]

/** 每个 Tool 可同时配置多种能力，按键筛选。 */
function activeTools(configured: unknown, web: boolean, code: boolean) {
  if (!Array.isArray(configured)) return
  const tools = configured.filter(isPlainObject).flatMap((tool) => {
    const active = { ...tool }
    if (!web) for (const key of WEB_TOOL_KEYS) delete active[key]
    if (!code) {
      delete active.codeExecution
      delete active.code_execution
    }
    return Object.keys(active).length ? [active] : []
  })
  return tools.length || !configured.length ? tools : undefined
}

export function buildGenerateContentBody({
  model,
  upstreamModelId,
  contents,
  instructions,
  userParams,
}: {
  model: RequestModelConfig
  upstreamModelId?: string | null
  contents: Content[]
  instructions: string | null
  userParams?: ModelParams | null
}): Record<string, unknown> {
  const defaults = model.defaultParams ?? {}
  const maxOutputTokens = userParams?.max_output_tokens ?? defaults.max_output_tokens
  const temperature = userParams?.temperature ?? defaults.temperature
  const topP = userParams?.top_p ?? defaults.top_p
  const config: Record<string, unknown> = {}
  if (maxOutputTokens !== undefined) config.maxOutputTokens = maxOutputTokens
  if (temperature !== undefined) config.temperature = temperature
  if (topP !== undefined) config.topP = topP

  // 型号与流式选项由 URL 决定。续跑令牌只允许来自本轮上游响应。
  const {
    model: _model,
    stream: _stream,
    continuationToken: _token,
    continuation_token: _snakeToken,
    tools: configuredTools,
    generationConfig,
    generation_config,
    ...other
  } = model.hardParams ?? {}
  const hardConfig = generationConfig ?? generation_config
  if (isPlainObject(hardConfig)) {
    const { thinking_config, max_output_tokens, top_p, ...fields } = hardConfig
    if (max_output_tokens !== undefined) config.maxOutputTokens = max_output_tokens
    if (top_p !== undefined) config.topP = top_p
    if (thinking_config !== undefined) config.thinkingConfig = thinking_config
    Object.assign(config, fields)
  }
  const thinking = isPlainObject(config.thinkingConfig) ? config.thinkingConfig : {}
  // 显式设置预算或档位时不再补另一个字段，Google 拒绝同时指定二者。
  if (!model.capabilities.reasoning) delete config.thinkingConfig
  else if (
    !['thinkingLevel', 'thinkingBudget', 'thinking_level', 'thinking_budget'].some(
      (key) => key in thinking,
    )
  ) {
    const effort = effectiveReasoningEffort(model, userParams)
    if (effort)
      config.thinkingConfig = {
        ...generateContentThinking(upstreamModelId ?? model.modelId, effort),
        ...thinking,
      }
  }
  const body: Record<string, unknown> = { contents }
  if (instructions) body.systemInstruction = { parts: [{ text: instructions }] }
  if (Object.keys(config).length) body.generationConfig = config
  mergeDeep(body, other)
  const hasDocument = contents.some(({ parts }) =>
    parts.some(
      ({ inlineData }) => isPlainObject(inlineData) && inlineData.mimeType === 'application/pdf',
    ),
  )
  const tools = activeTools(
    configuredTools,
    effectiveWebSearchEnabled(model, userParams),
    effectiveCodeExecutionEnabled(model, userParams) && !hasDocument,
  )
  if (tools) body.tools = tools
  // 只剪去没有适用工具的调用记录选项，保留自定义工具设置，不改动模型的原始模板。
  if (!tools?.some((tool) => INVOCATION_TOOL_KEYS.some((key) => key in tool))) {
    for (const field of ['toolConfig', 'tool_config']) {
      const config = body[field]
      if (!isPlainObject(config)) continue
      const {
        includeServerSideToolInvocations: _include,
        include_server_side_tool_invocations: _snakeInclude,
        ...rest
      } = config
      if (Object.keys(rest).length) body[field] = rest
      else delete body[field]
    }
  }
  return body
}
