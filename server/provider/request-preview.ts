import type { RequestPreviewInput } from '@shared/schemas/request-preview'
import type { RequestPreviewDTO } from '@shared/types/request-preview'
import type { ImageOptions, ProviderProtocol } from '@shared/types/domain'
import { PROMPT_VARIABLES, renderPromptTemplate } from '@shared/util/promptTemplate'
import {
  geminiGenerateContentPath,
  joinAnthropicUrl,
  joinBaseUrl,
  joinGeminiUrl,
} from '@shared/util/url'
import { isGeminiKind, isNativeModelKind } from '@shared/util/providerProtocol'
import { appendAppProtocols } from '../runs/appProtocols'
import { buildAnthropicBody, buildAnthropicMessages } from './anthropic'
import { buildChatBody, buildChatMessages } from './chat'
import { buildGeminiBody, buildGeminiInput } from './gemini'
import { buildGeminiContents, buildGenerateContentBody } from './gemini-generate-content'
import { buildInput, type PathMessage, type ResolvedAttachment } from './context'
import {
  buildImageBody,
  buildImageEditBody,
  buildResponseBody,
  isPlainObject,
  type RequestModelConfig,
} from './params'
import { buildProviderHeaders } from './request-headers'

type PreviewProvider = {
  baseUrl: string
  apiKey: string
  protocol: ProviderProtocol
  extraHeaders: Record<string, string>
}

const USER_PARAMETER_KEYS: Record<string, string> = {
  text: 'verbosity',
  reasoning: 'reasoning_effort',
  output_config: 'reasoning_effort',
  thinking: 'reasoning_effort',
}
const DYNAMIC_FIELDS = new Set([
  'input',
  'contents',
  'messages',
  'prompt',
  'images',
  'prompt_cache_key',
])

/** 使用真实发送链路的构建器；动态上下文用明确占位符替代，绝不读取用户聊天或发起上游请求。 */
export function buildRequestPreview(
  provider: PreviewProvider,
  input: RequestPreviewInput,
): RequestPreviewDTO {
  const draft = input.model
  const model: RequestModelConfig = {
    ...draft,
    defaultParams: draft.defaultParams ?? null,
    hardParams: draft.hardParams ?? null,
    defaultEffort: draft.defaultEffort ?? null,
  }
  const variables = Object.fromEntries(
    PROMPT_VARIABLES.map(({ name, description }) => [name, `⟪${description}⟫`]),
  )
  variables.model_name = draft.displayName
  variables.model_id = draft.modelId
  const instructions = appendAppProtocols(
    draft.defaultSystemPrompt ? renderPromptTemplate(draft.defaultSystemPrompt, variables) : null,
    { artifacts: draft.capabilities.artifacts },
  )
  const messages: PathMessage[] = input.includeHistory
    ? [
        {
          role: 'user',
          content: [{ type: 'input_text', text: '⟪按上下文保留规则选中的历史用户消息⟫' }],
        },
        { role: 'assistant', content: [{ type: 'output_text', text: '⟪历史助手回复⟫' }] },
      ]
    : []
  const current: PathMessage = {
    role: 'user',
    runtimeContext:
      '<runtime_context>\ndatetime: ⟪消息发送时间⟫\ntimezone: ⟪用户时区⟫\n</runtime_context>',
    content: [{ type: 'input_text', text: '⟪本次用户消息⟫' }],
  }
  const attachments = new Map<string, ResolvedAttachment>()
  if (input.includeImage) {
    current.content.push({ type: 'input_image', attachment_id: 'preview-image' })
    attachments.set('preview-image', {
      dataUrl: 'data:image/png;base64,⟪图片内容⟫',
      filename: 'reference.png',
      mime: 'image/png',
      kind: 'image',
    })
  }
  if (input.includeFile && model.kind !== 'image') {
    current.content.push({
      type: 'input_file',
      attachment_id: 'preview-file',
      filename: 'document.pdf',
    })
    attachments.set('preview-file', {
      dataUrl: 'data:application/pdf;base64,⟪文件内容⟫',
      filename: 'document.pdf',
      mime: 'application/pdf',
      kind: 'file',
    })
  }
  messages.push(current)
  const shared = { model, userParams: input.userParams, stream: true }
  const promptCacheKey = 'happychat:conversation:⟪会话 ID⟫'
  let path: `/${string}`
  let body: Record<string, unknown>
  if (model.kind === 'image') {
    path = input.includeImage ? '/images/edits' : '/images/generations'
    const prompt = '⟪本次用户消息中的图片描述⟫'
    body = input.includeImage
      ? buildImageEditBody(model, prompt, ['data:image/png;base64,⟪参考图内容⟫'], input.userParams)
      : buildImageBody(model, prompt, input.userParams)
  } else if (model.kind === 'anthropic') {
    path = '/v1/messages'
    body = buildAnthropicBody({
      ...shared,
      upstreamModelId: input.route.upstreamModelId,
      instructions,
      messages: buildAnthropicMessages(messages, attachments),
    })
  } else if (model.kind === 'gemini_generate_content') {
    path = geminiGenerateContentPath(input.route.upstreamModelId ?? model.modelId, true)
    body = buildGenerateContentBody({
      ...shared,
      upstreamModelId: input.route.upstreamModelId,
      instructions,
      contents: buildGeminiContents(messages, attachments),
    })
  } else if (model.kind === 'gemini') {
    path = '/interactions'
    body = buildGeminiBody({
      ...shared,
      instructions,
      input: buildGeminiInput(messages, attachments),
    })
  } else if (model.kind === 'chat') {
    path = '/chat/completions'
    body = buildChatBody({
      ...shared,
      messages: buildChatMessages(messages, attachments, instructions),
      promptCacheKey,
    })
  } else {
    path = '/responses'
    body = buildResponseBody({
      ...shared,
      input: buildInput(messages, attachments),
      instructions,
      promptCacheKey,
    })
  }
  // 与实际发送一致：线路显式指定的上游模型 ID 覆盖 model 字段（包括高级 JSON 写入的值）。
  if (model.kind !== 'gemini_generate_content') {
    if (input.route.upstreamModelId) body.model = input.route.upstreamModelId
    if (model.kind !== 'image') body.stream = true
  }
  const parameters = Object.keys(body).map((name) => {
    const hardValue = model.hardParams?.[name]
    const userKey =
      model.kind === 'anthropic' && name === 'max_tokens'
        ? 'max_output_tokens'
        : (USER_PARAMETER_KEYS[name] ?? name)
    // Images API 字段与 ImageOptions 同名；stream 由过程预览张数派生。
    const imageKey =
      model.kind === 'image'
        ? ((name === 'stream' ? 'partial_images' : name) as keyof ImageOptions)
        : null
    const userValue = imageKey
      ? input.userParams?.image?.[imageKey]
      : input.userParams?.[userKey as keyof typeof input.userParams]
    const defaultValue = imageKey
      ? model.defaultParams?.image?.[imageKey]
      : model.defaultParams?.[userKey as keyof NonNullable<typeof model.defaultParams>]
    if (name === 'stream' && model.kind !== 'image')
      return {
        name,
        source: '传输设置',
        description: '文本响应使用 SSE 流式传输，发送前固定为 true。',
      }
    if (name === 'stream' && hardValue === undefined)
      return {
        name,
        source: '过程预览',
        description: '过程预览张数大于 0 时以 SSE 流式接收预览图；GIF、SVG 与多张时不流式。',
      }
    if (name === 'tools' && (model.kind === 'responses' || isNativeModelKind(model.kind)))
      return {
        name,
        source: '工具开关 · 高级 JSON',
        description: isNativeModelKind(model.kind)
          ? '联网和代码执行按当前开关启用，其他工具按高级 JSON 发送。'
          : '联网、X 搜索和代码执行分别按当前开关启用，工具参数可在高级 JSON 中调整。',
      }
    if (name === 'include' && model.kind === 'responses')
      return {
        name,
        source: '工具开关 · 私有上下文 · 高级 JSON',
        description: '按需请求搜索来源、代码执行结果和加密推理内容，与高级 JSON 中的选项合并去重。',
      }
    if (
      model.kind === 'gemini_generate_content' &&
      (name === 'toolConfig' || name === 'tool_config')
    )
      return {
        name,
        source: '工具开关 · 高级 JSON',
        description: '内置工具可返回每次调用与结果。未启用相应工具时省略调用记录选项。',
      }
    if (name === 'generationConfig')
      return {
        name,
        source: '模型默认 · 用户参数 · 高级 JSON',
        description: '包含思考设置、采样参数和输出上限。高级 JSON 中的同名字段优先。',
      }
    if (hardValue !== undefined)
      return {
        name,
        source: '高级 JSON',
        description:
          name === 'thinking' || name === 'generation_config'
            ? '按能力、思考开关与协议规则合并后得到此值。'
            : '高级 JSON 优先于用户参数与模型默认。',
      }
    if (DYNAMIC_FIELDS.has(name))
      return {
        name,
        source: '动态上下文',
        description: '实际发送时填入当前会话选中的消息、附件或会话标识。',
      }
    if (
      name === 'instructions' ||
      name === 'system' ||
      name === 'system_instruction' ||
      name === 'systemInstruction'
    )
      return {
        name,
        source: '系统提示词 · 运行环境',
        description: '渲染模型提示词变量，并附加固定的运行环境说明。',
      }
    if (userValue !== undefined)
      return {
        name,
        source: '用户参数',
        description: name.startsWith('max_')
          ? '采用本次参数；启用 OpenAI 思考时会保证最低输出预算。'
          : '采用本次模拟的用户选择。',
      }
    if (
      defaultValue !== undefined ||
      ['reasoning', 'reasoning_effort', 'thinking', 'output_config'].includes(name)
    )
      return {
        name,
        source: '模型默认 · 协议规则',
        description: '采用模型默认值，并应用当前能力与协议映射。',
      }
    return {
      name,
      source: '应用默认',
      description:
        name === 'model'
          ? '提供商接收的上游模型 ID。'
          : name === 'store'
            ? '默认不在上游保存响应，本地管理上下文。'
            : model.kind === 'image'
              ? '用户与模型默认都未指定时使用本站内置默认，并按模型能力与输出格式收敛。'
              : '应用构建请求时设置的默认值。',
    }
  })
  const notes = [
    '预览按当前未保存的配置构建，不发送请求，也不产生费用。',
    '⟪…⟫ 表示发送时填入的内容；实际历史长度、附件、用户参数以当次会话为准。',
    '自动重试属于传输设置，不会添加到上游请求体；可在系统设置中调整。',
  ]
  // 同样展示被协议规则省略的已配置参数，避免管理员只看到缺失却不知道原因。
  const configuredParams = { ...model.defaultParams, ...input.userParams }
  const config =
    model.kind === 'gemini_generate_content' ? body.generationConfig : body.generation_config
  const samplingConfig = isGeminiKind(model.kind) && isPlainObject(config) ? config : body
  for (const name of ['temperature', 'top_p'] as const) {
    const field = model.kind === 'gemini_generate_content' && name === 'top_p' ? 'topP' : name
    if (configuredParams[name] !== undefined && samplingConfig[field] === undefined) {
      parameters.push({
        name,
        source: '本次不发送',
        description:
          model.kind === 'anthropic'
            ? '当前 Anthropic 型号或思考模式不接受此采样参数。高级 JSON 中的显式值仍可覆盖此规则。'
            : '当前图片请求不使用文本采样参数。',
      })
    }
  }
  if (configuredParams.verbosity !== undefined && model.kind !== 'responses') {
    parameters.push({
      name: 'verbosity',
      source: '本次不发送',
      description: '此默认参数仅映射到 Responses 的 text.verbosity。',
    })
  }
  if (model.kind === 'image') {
    notes.push(
      'Images API 只发送本次用户消息中的文字与所选参考图，不携带历史对话文字或默认系统提示词。',
    )
  }
  if (model.kind === 'chat') {
    notes.push('默认系统提示词与固定运行环境说明作为 messages 中的 system 消息发送。')
  }
  if (
    model.replayProviderContext &&
    input.includeHistory &&
    (model.kind === 'responses' || isNativeModelKind(model.kind))
  )
    notes.push(
      '已开启私有上下文回传。供应商、地址、接口与上游模型一致时，推理、工具调用与结果等私有记录会随历史一起发送。预览不含这些私有内容。',
    )
  if (model.kind === 'anthropic')
    notes.push(
      'Anthropic 的 thinking、采样参数与联网工具会按该型号和开关调整；这里展示调整后的结果。',
    )
  if (model.kind === 'gemini')
    notes.push(
      'Gemini 的思考档位和采样参数位于 generation_config 中。联网开关控制 Google 搜索和网址读取。代码执行可单独开启，请求包含 PDF 时自动暂停。',
    )
  if (model.kind === 'gemini_generate_content')
    notes.push(
      '模型 ID 和流式选项位于请求网址中。联网开关控制 Google 搜索和网址读取，代码执行在请求包含 PDF 时自动暂停。',
    )
  return {
    method: 'POST',
    url:
      model.kind === 'anthropic'
        ? joinAnthropicUrl(provider.baseUrl, '/v1/messages')
        : isGeminiKind(model.kind)
          ? joinGeminiUrl(provider.baseUrl, path)
          : joinBaseUrl(provider.baseUrl, path),
    headers: buildProviderHeaders(provider.protocol, provider.apiKey, provider.extraHeaders, true),
    body,
    parameters,
    notes,
  }
}
