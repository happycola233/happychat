import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { ContentPart, ModelKind, ModelParams } from '@shared/types/domain'
import type { ContextAttachmentSelection, ContextPolicy } from '@shared/types/context'
import {
  DEFAULT_CONTEXT_POLICY,
  isContextAttachment,
  selectContext,
  withExtraContextAttachments,
} from '@shared/util/contextPolicy'
import { getUserSettings } from '../services/settings'
import { waitForAttachmentPdfConversions } from '../services/attachment-pdf-conversion'
import { renderPromptTemplate } from '@shared/util/promptTemplate'
import { processStepsOf } from '@shared/util/processTrack'
import { isReasoningEffortAllowed, reasoningEffortSelectionError } from '@shared/util/reasoning'
import { normalizeSearchParamsForModelKind } from '@shared/util/searchTools'
import { db } from '../db/client'
import { attachments, conversations, messageQueues, messages, runs, users } from '../db/schema'
import { buildPromptVars } from './promptVars'
import { must } from '../lib/assert'
import { buildChatBody, buildChatMessages } from '../provider/chat'
import { buildAnthropicBody, buildAnthropicMessages } from '../provider/anthropic'
import { buildGeminiBody, buildGeminiInput } from '../provider/gemini'
import { buildGenerateContentBody, buildGeminiContents } from '../provider/gemini-generate-content'
import { buildInput, type ResolvedAttachment } from '../provider/context'
import { buildImageBody, buildImageEditBody, buildResponseBody } from '../provider/params'
import { promptCacheKeyForConversation } from '../provider/promptCache'
import type {
  AnthropicReplayContextV1,
  GeminiReplayContextV1,
  ProviderReplayContext,
  ResponsesReplayContextV1,
} from '../provider/reasoning-replay'
import type { UpstreamOutputItem } from '../provider/upstream-types'
import { buildPath, getConversationMessages, getOwnedConversation } from '../services/conversations'
import { getRunnableModel, type RunnableModel } from '../services/models'
import { freezeRunPricing } from '../services/model-pricing'
import { orderRouteCandidates } from '../services/model-routes'
import {
  activateQuotaCyclesInTransaction,
  prepareQuotaAdmission,
  type QuotaCycleClaim,
} from '../services/quota'
import {
  fileInputMime,
  isImageMime,
  isSupportedFileInputMime,
  requiresNativeDocumentFormat,
} from '@shared/util/fileTypes'
import { readUploadAsDataUrl, uploadFileExists } from '../storage/files'
import type {
  ConvRow,
  ImageOperation,
  ModelRow,
  MsgRow,
  RunRoute,
  RunRoutePlan,
  RunRow,
  RunTask,
} from './types'
import { appendAppProtocols } from './appProtocols'
import { buildRuntimeContext } from './runtimeContext'

export interface AttachmentRef {
  attachmentId: string
  kind: 'image' | 'file'
  filename: string
  detail?: 'auto' | 'low' | 'high'
}

export interface ImageSourceRef {
  attachmentId: string
  detail?: 'auto' | 'low' | 'high'
}

const IMAGE_EDIT_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])

export interface PreparedRun extends RunTask {
  ok: true
  userMessage: MsgRow | null
}
export type PrepareError = { ok: false; status: 400 | 404 | 429; message: string; code: string }
export type PrepareResult = PreparedRun | PrepareError

/** 人工选择只允许引用当前会话里的附件，不能借附件 ID 跨会话或跨账号读取。 */
async function validateContextAttachmentSelection(
  userId: string,
  availableMessages: MsgRow[],
  selection: ContextAttachmentSelection | undefined,
  model: ModelRow,
): Promise<PrepareError | null> {
  if (!selection || selection.include.length + selection.exclude.length === 0) return null
  const availableIds = new Set(
    availableMessages.flatMap((message) =>
      message.content.filter(isContextAttachment).map((part) => part.attachment_id),
    ),
  )
  if ([...selection.include, ...selection.exclude].some((id) => !availableIds.has(id))) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_context_attachment',
      message: '所选附件不在当前聊天中，请重新选择',
    }
  }
  const ids = [...new Set(selection.include)]
  if (ids.length === 0) return null
  const rows = await db
    .select()
    .from(attachments)
    .where(and(eq(attachments.userId, userId), inArray(attachments.id, ids)))
  if (rows.length !== ids.length || rows.some((row) => !uploadFileExists(row.storagePath))) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_context_attachment',
      message: '所选历史附件已无法读取，请取消勾选或重新上传',
    }
  }
  if (rows.some((row) => row.kind === 'image' && !model.capabilities.vision)) {
    return {
      ok: false,
      status: 400,
      code: 'no_vision',
      message: '当前模型不支持图片，请调整附件选择或切换模型',
    }
  }
  if (
    rows.some(
      (row) => row.kind === 'file' && (!model.capabilities.file_input || model.kind === 'image'),
    )
  ) {
    return {
      ok: false,
      status: 400,
      code: 'no_file',
      message: '当前模型不支持文件，请调整附件选择或切换模型',
    }
  }
  if (model.kind === 'image' && rows.some((row) => !IMAGE_EDIT_MIMES.has(row.mime))) {
    return {
      ok: false,
      status: 400,
      code: 'unsupported_image_input',
      message: '图片模型参考图仅支持 PNG、JPEG 或 WebP',
    }
  }
  return null
}

function normalizeReasoningParamsForModel(
  model: ModelRow,
  params?: ModelParams,
): { ok: true; params?: ModelParams } | PrepareError {
  const selectionError = reasoningEffortSelectionError(model, params)
  if (selectionError) {
    return { ok: false, status: 400, message: selectionError, code: 'reasoning_effort_required' }
  }
  if (!params?.reasoning_effort || isReasoningEffortAllowed(model, params.reasoning_effort)) {
    return { ok: true, params }
  }
  // 固定思考等级是跨模型偏好；落到某次请求前必须按当前模型能力裁剪。
  const { reasoning_effort: _unsupportedEffort, ...rest } = params
  return { ok: true, params: rest }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface ReplaySelectionArgs {
  enabled: boolean
  context: ProviderReplayContext | Record<string, unknown> | null
  providerId: string
  providerBaseUrl: string
  upstreamModelId: string
}

/**
 * 读取服务端私有信封时执行严格来源门控：只允许回到完全相同的提供商、Base URL 与上游模型。
 * 历史未知版本、损坏数据或来源变化都只会静默跳过，不能让一条无法重放的 opaque 密文打断正常对话。
 */
function replayContextFromSameSource(args: ReplaySelectionArgs): Record<string, unknown> | null {
  if (!args.enabled || !isRecord(args.context) || args.context.version !== 1) return null
  const source = args.context.source
  if (
    !isRecord(source) ||
    source.providerId !== args.providerId ||
    source.providerBaseUrl !== args.providerBaseUrl ||
    source.upstreamModelId !== args.upstreamModelId
  ) {
    return null
  }
  return args.context
}

export function selectResponsesReplayItems(
  args: ReplaySelectionArgs,
): ResponsesReplayContextV1['items'] | undefined {
  const context = replayContextFromSameSource(args)
  // Responses 的 V1 沿用历史结构，其他协议均有自己的 protocol 标识。
  if (!context || context.protocol !== undefined || !Array.isArray(context.items)) return
  if (
    !context.items.every(
      (item): item is UpstreamOutputItem => isRecord(item) && typeof item.type === 'string',
    )
  )
    return
  return context.items
}

/** Anthropic 原始 content[]。 */
export function selectAnthropicReplayContent(
  args: ReplaySelectionArgs,
): AnthropicReplayContextV1['content'] | undefined {
  const context = replayContextFromSameSource(args)
  if (context?.protocol !== 'anthropic_messages' || !Array.isArray(context.content))
    return undefined
  return context.content.filter(isRecord)
}

/** Gemini Interactions 模型侧原始 steps。 */
export function selectGeminiReplaySteps(
  args: ReplaySelectionArgs,
): GeminiReplayContextV1['steps'] | undefined {
  const context = replayContextFromSameSource(args)
  if (context?.protocol !== 'gemini_interactions' || !Array.isArray(context.steps)) return undefined
  return context.steps.filter(isRecord)
}

export function selectGeminiReplayParts(args: ReplaySelectionArgs) {
  const context = replayContextFromSameSource(args)
  if (context?.protocol !== 'gemini_generate_content' || !Array.isArray(context.parts)) return
  return context.parts.filter(isRecord)
}

/** 读取路径中引用的附件为内联 data URL（请求构建用）。 */
async function resolveAttachments(
  pathMessages: MsgRow[],
): Promise<Map<string, ResolvedAttachment>> {
  const ids = new Set<string>()
  for (const m of pathMessages) {
    for (const p of m.content) {
      if (
        (p.type === 'input_image' || p.type === 'input_file' || p.type === 'image_result') &&
        p.attachment_id
      ) {
        ids.add(p.attachment_id)
      }
    }
  }
  const map = new Map<string, ResolvedAttachment>()
  if (ids.size === 0) return map
  const rows = await db
    .select()
    .from(attachments)
    .where(inArray(attachments.id, [...ids]))
  for (const a of rows) {
    try {
      const mime = a.kind === 'file' ? fileInputMime(a.filename, a.mime) : a.mime
      // 生成的 SVG 不是视觉输入格式，作为上下文回放时跳过，避免上游拒绝整次请求。
      if (!mime || (a.kind === 'image' && !isImageMime(mime))) continue
      map.set(a.id, {
        ...readUploadAsDataUrl(a.storagePath, mime),
        filename: a.filename,
        kind: a.kind,
      })
    } catch {
      // 文件缺失则跳过
    }
  }
  return map
}

/** 在入队前校验当前选择的附件能否映射为 Anthropic / Gemini 的原生图片与文档内容。 */
async function validateNativeDocumentAttachments(
  modelKind: ModelKind,
  pathMessages: MsgRow[],
  newAttachments: AttachmentRef[],
  imageSources: ImageSourceRef[],
): Promise<PrepareError | null> {
  const historicalRefs = pathMessages.flatMap((message) =>
    message.content
      .filter(
        (
          part,
        ): part is Extract<ContentPart, { type: 'input_image' | 'input_file' | 'image_result' }> =>
          part.type === 'input_image' || part.type === 'input_file' || part.type === 'image_result',
      )
      .map((part) => ({
        id: part.attachment_id,
        kind: part.type === 'input_file' ? ('file' as const) : ('image' as const),
      })),
  )
  const newAttachmentIds = new Set(newAttachments.map((attachment) => attachment.attachmentId))
  const refs = [
    ...historicalRefs,
    ...newAttachments.map((attachment) => ({ id: attachment.attachmentId, kind: attachment.kind })),
    ...imageSources
      .filter((source) => !newAttachmentIds.has(source.attachmentId))
      .map((source) => ({ id: source.attachmentId, kind: 'image' as const })),
  ]
  if (refs.length === 0) return null

  const rows = await db
    .select({
      id: attachments.id,
      byteSize: attachments.byteSize,
      mime: attachments.mime,
      filename: attachments.filename,
    })
    .from(attachments)
    .where(inArray(attachments.id, [...new Set(refs.map((ref) => ref.id))]))
  const attachmentById = new Map(rows.map((attachment) => [attachment.id, attachment]))
  for (const ref of refs) {
    const attachment = attachmentById.get(ref.id)
    if (!attachment) continue
    if (ref.kind === 'image') {
      if (!isImageMime(attachment.mime)) {
        return {
          ok: false,
          status: 400,
          message: `图片格式不支持：${attachment.filename}`,
          code: 'unsupported_image_input',
        }
      }
      continue
    }

    const mime = fileInputMime(attachment.filename, attachment.mime)
    if (!isSupportedFileInputMime(mime, modelKind)) {
      return {
        ok: false,
        status: 400,
        message: `当前模型仅支持 PDF 与纯文本文件：${attachment.filename}`,
        code: 'unsupported_file_type',
      }
    }
  }
  return null
}

async function resolveImageUrls(parts: ContentPart[]): Promise<string[]> {
  const ids = parts
    .filter((p): p is Extract<ContentPart, { type: 'input_image' }> => p.type === 'input_image')
    .map((p) => p.attachment_id)
  if (ids.length === 0) return []

  const rows = await db.select().from(attachments).where(inArray(attachments.id, ids))
  const byId = new Map(rows.map((a) => [a.id, a]))
  return ids
    .map((id) => {
      const a = byId.get(id)
      return a ? readUploadAsDataUrl(a.storagePath, a.mime).dataUrl : null
    })
    .filter((url): url is string => Boolean(url))
}

/**
 * 线路只改变请求体的 model 字段与私有上下文回放：显式配置了上游模型 ID 的线路覆盖
 * 构建结果（包括高级 JSON 写入的 model），未配置时保持按模型配置构建的原样。
 */
function withRouteModel(body: Record<string, unknown>, route: RunRoute): Record<string, unknown> {
  return route.route.upstreamModelId ? { ...body, model: route.route.upstreamModelId } : body
}

async function createAssistantAndRun(opts: {
  conversation: ConvRow
  model: ModelRow
  candidates: RunRoute[]
  parentMessageId: string
  userParams?: ModelParams
  contextAttachments?: ContextAttachmentSelection
  clientLocale?: string
  idempotencyKey?: string
  quotaCycleClaims: QuotaCycleClaim[]
  queuedMessageId?: string
  stripImageGenerationTool: boolean
}): Promise<{
  conversation: ConvRow
  assistantMessage: MsgRow
  run: RunRow
  routing: RunRoutePlan
  imageOperation?: ImageOperation
}> {
  const {
    conversation: conv,
    model,
    candidates,
    parentMessageId,
    userParams,
    contextAttachments,
    clientLocale,
    idempotencyKey,
    quotaCycleClaims,
  } = opts
  // Chat 路径不提供应用托管的 Web/X Search，避免把无效开关写入运行记录或恢复到 UI。
  const effectiveUserParams = normalizeSearchParamsForModelKind(model.kind, userParams) ?? undefined
  const requestParams: Record<string, unknown> = { ...(effectiveUserParams ?? {}) }
  const contextPolicy = conv.contextPolicy ?? DEFAULT_CONTEXT_POLICY
  requestParams.contextPolicy = contextPolicy
  if (contextAttachments) requestParams.contextAttachments = contextAttachments
  if (clientLocale) requestParams.clientLocale = clientLocale

  const all = await getConversationMessages(conv.id)
  const path = buildPath(all, parentMessageId)

  let buildBody: (route: RunRoute) => Record<string, unknown>
  let imageOperation: ImageOperation | undefined
  let instructions: string | null = null
  if (model.kind === 'image') {
    const userMsg = path[path.length - 1]
    const prompt = (userMsg?.content ?? [])
      .map((p) => (p.type === 'input_text' ? p.text : ''))
      .join('\n')
      .trim()
    const selected = selectContext(
      path,
      { ...contextPolicy, historyTurns: 0 },
      path.length - 1,
      contextAttachments,
      all,
    )
    const currentContext = withExtraContextAttachments(selected.messages, selected.extraAttachments)
    const imageUrls = await resolveImageUrls(currentContext.at(-1)?.content ?? [])
    imageOperation = imageUrls.length > 0 ? 'edit' : 'generate'
    // 生图请求没有私有上下文，各线路只差 model 字段。
    const imageBody =
      imageOperation === 'edit'
        ? buildImageEditBody(model, prompt, imageUrls, effectiveUserParams)
        : buildImageBody(model, prompt, effectiveUserParams)
    buildBody = (route) => withRouteModel(imageBody, route)
  } else {
    // 先按当前分支选出上下文，再读文件，避免被省略的历史附件仍耗费磁盘 / base64 开销。
    const selected = selectContext(path, contextPolicy, path.length - 1, contextAttachments, all)
    const selectedPath = withExtraContextAttachments(selected.messages, selected.extraAttachments)
    const attMap = await resolveAttachments(selectedPath)
    // 私有上下文只能回到同一供应商、Base URL 与上游模型；切换线路时按目标线路重新门控。
    const pathMessagesFor = (route: RunRoute) =>
      selectedPath.map((m) => {
        const replaySource = {
          enabled: model.replayProviderContext,
          context: m.providerReplayContext,
          providerId: route.provider.id,
          providerBaseUrl: route.provider.baseUrl,
          upstreamModelId: route.upstreamModelId,
        }
        const responsesReplayItems =
          model.kind === 'responses' && m.role === 'assistant'
            ? selectResponsesReplayItems(replaySource)
            : undefined
        const anthropicContent =
          model.kind === 'anthropic' && m.role === 'assistant'
            ? selectAnthropicReplayContent(replaySource)
            : undefined
        const geminiSteps =
          model.kind === 'gemini' && m.role === 'assistant'
            ? selectGeminiReplaySteps(replaySource)
            : undefined
        const geminiParts =
          model.kind === 'gemini_generate_content' && m.role === 'assistant'
            ? selectGeminiReplayParts(replaySource)
            : undefined
        return {
          role: m.role,
          content: m.content,
          processSteps: processStepsOf(m),
          runtimeContext: m.runtimeContext,
          ...(responsesReplayItems ? { responsesReplayItems } : {}),
          ...(anthropicContent ? { anthropicContent } : {}),
          ...(geminiSteps ? { geminiSteps } : {}),
          ...(geminiParts ? { geminiParts } : {}),
        }
      })
    // 始终读取模型当前提示词：管理员更新后，旧会话的下一次请求立即生效。
    // runs.instructions 仅保存本次最终值，不参与后续请求选择。
    instructions = model.defaultSystemPrompt
    // 系统提示词含 {{变量}} 时按当前用户/模型/时间渲染
    if (instructions && instructions.includes('{{')) {
      const [userRow] = await db
        .select({ username: users.username, displayName: users.displayName })
        .from(users)
        .where(eq(users.id, conv.userId))
        .limit(1)
      instructions = renderPromptTemplate(
        instructions,
        buildPromptVars({ user: userRow ?? null, model, now: new Date(), clientLocale }),
      )
    }
    instructions = appendAppProtocols(instructions, { artifacts: model.capabilities.artifacts })
    // 文本会话始终使用稳定路由 key；其他上游参数仅由通用 hardParams 显式提供。
    const promptCacheKey = promptCacheKeyForConversation(conv.id)
    const finalInstructions = instructions
    buildBody = (route) => {
      const pathMessages = pathMessagesFor(route)
      let body: Record<string, unknown>
      if (model.kind === 'chat') {
        body = buildChatBody({
          model,
          messages: buildChatMessages(pathMessages, attMap, finalInstructions),
          userParams: effectiveUserParams,
          stream: true,
          promptCacheKey,
        })
      } else if (model.kind === 'anthropic') {
        body = buildAnthropicBody({
          model,
          upstreamModelId: route.route.upstreamModelId,
          messages: buildAnthropicMessages(pathMessages, attMap),
          instructions: finalInstructions,
          userParams: effectiveUserParams,
          stream: true,
        })
      } else if (model.kind === 'gemini_generate_content') {
        // generateContent 的线路型号由客户端写入 URL，不能再追加到请求体。
        return buildGenerateContentBody({
          model,
          upstreamModelId: route.upstreamModelId,
          contents: buildGeminiContents(pathMessages, attMap),
          instructions: finalInstructions,
          userParams: effectiveUserParams,
        })
      } else if (model.kind === 'gemini') {
        body = buildGeminiBody({
          model,
          input: buildGeminiInput(pathMessages, attMap),
          instructions: finalInstructions,
          userParams: effectiveUserParams,
          stream: true,
        })
      } else {
        body = buildResponseBody({
          model,
          input: buildInput(pathMessages, attMap),
          instructions: finalInstructions,
          userParams: effectiveUserParams,
          stream: true,
          promptCacheKey,
        })
        if (opts.stripImageGenerationTool) body = withoutImageGenerationTool(body)
      }
      return withRouteModel(body, route)
    }
  }

  // 各线路的请求体只在实际尝试时构建一次；首选线路先构建，参数或附件无效时在创建
  // worker 状态前失败。其余线路共用已读入的附件字符串，不重复读盘。
  const bodies = new Map<string, Record<string, unknown>>()
  const bodyFor = (route: RunRoute) => {
    let body = bodies.get(route.route.id)
    if (!body) {
      body = buildBody(route)
      bodies.set(route.route.id, body)
    }
    return body
  }
  bodyFor(candidates[0]!)
  const routing: RunRoutePlan = { candidates, bodyFor }
  const requestAt = new Date()
  const persisted = db.transaction(
    (tx) => {
      activateQuotaCyclesInTransaction(tx, conv.userId, quotaCycleClaims, requestAt)
      const assistantMessage = must(
        tx
          .insert(messages)
          .values({
            conversationId: conv.id,
            parentId: parentMessageId,
            role: 'assistant',
            status: 'streaming',
            modelId: model.id,
            content: [],
          })
          .returning()
          .get(),
      )

      const run = must(
        tx
          .insert(runs)
          .values({
            conversationId: conv.id,
            assistantMessageId: assistantMessage.id,
            userId: conv.userId,
            modelId: model.id,
            state: 'queued',
            requestParams,
            instructions,
            idempotencyKey,
            createdAt: requestAt,
          })
          .returning()
          .get(),
      )

      const updatedConversation = must(
        tx
          .update(conversations)
          .set({ activeLeafId: assistantMessage.id, modelId: model.id, updatedAt: requestAt })
          .where(eq(conversations.id, conv.id))
          .returning()
          .get(),
      )
      if (opts.queuedMessageId) {
        const queue = must(
          tx
            .select()
            .from(messageQueues)
            .where(
              and(
                eq(messageQueues.conversationId, conv.id),
                eq(messageQueues.sendingId, opts.queuedMessageId),
              ),
            )
            .get(),
        )
        // run 与出队必须同一事务提交，重启不能把已经发起的消息再次发送。
        tx.update(messageQueues)
          .set({
            items: queue.items.filter((item) => item.id !== opts.queuedMessageId),
            sendingId: null,
            preparingMessageId: null,
            waitingRunId: run.id,
            parentId: assistantMessage.id,
            revision: queue.revision + 1,
          })
          .where(eq(messageQueues.conversationId, conv.id))
          .run()
      }
      return { assistantMessage, run, updatedConversation }
    },
    { behavior: 'immediate' },
  )

  return {
    conversation: persisted.updatedConversation,
    assistantMessage: persisted.assistantMessage,
    run: persisted.run,
    routing,
    imageOperation,
  }
}

/** 生图额度用尽时移除 Responses 生图工具：文字对话照常进行，只是本轮不能生成图片。 */
function withoutImageGenerationTool(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.tools)) return body
  const tools = body.tools.filter((tool) => !(isRecord(tool) && tool.type === 'image_generation'))
  if (tools.length === body.tools.length) return body
  const { tools: _tools, ...rest } = body
  return tools.length > 0 ? { ...rest, tools } : rest
}

export interface PrepareArgs {
  userId: string
  conversationId?: string
  contextPolicy?: ContextPolicy
  contextAttachments?: ContextAttachmentSelection
  modelId: string
  text: string
  params?: ModelParams
  clientLocale?: string
  clientTimezone?: string
  idempotencyKey?: string
  parentId?: string | null
  attachments?: AttachmentRef[]
  imageSources?: ImageSourceRef[]
  /** 仅服务端队列调度使用，不接受公共请求传入。 */
  queuedMessageId?: string
}

/**
 * 额度校验放在任何写库之前：拦下的请求不留占位消息、不建 run，
 * 与「请求体构建失败也不留 queued run」的既有约定一致。
 */
async function prepareQuotaOrError(
  userId: string,
  modelDbId: string,
): Promise<
  { ok: true; cycleClaims: QuotaCycleClaim[]; imageGenerationBlocked: boolean } | PrepareError
> {
  const admission = await prepareQuotaAdmission(userId, modelDbId)
  if (admission.check.ok)
    return {
      ok: true,
      cycleClaims: admission.cycleClaims,
      imageGenerationBlocked: admission.imageGenerationBlocked,
    }
  return {
    ok: false,
    status: 429,
    message: admission.check.message,
    code: 'quota_exceeded',
  }
}

/**
 * 冻结用户计价与各线路成本价（共用一份汇率），再按优先级、权重与熔断状态排出
 * 本次请求的候选线路顺序；之后改价或调整线路只影响新请求。
 */
async function scheduleRoutes({ model, routes }: RunnableModel): Promise<RunRoute[]> {
  const pricing = await freezeRunPricing(
    model,
    routes.map((target) => ({ id: target.route.id, costPricing: target.route.costPricing })),
  )
  model.pricing = pricing.billing
  return orderRouteCandidates(routes).map((target) => ({
    ...target,
    costPricing: pricing.costByRoute.get(target.route.id) ?? null,
  }))
}

export async function prepareRun(args: PrepareArgs): Promise<PrepareResult> {
  const runnable = await getRunnableModel(args.modelId, args.userId)
  if (!runnable)
    return { ok: false, status: 400, message: '所选模型不可用', code: 'model_unavailable' }
  const { model } = runnable
  const quotaAdmission = await prepareQuotaOrError(args.userId, model.id)
  if (!quotaAdmission.ok) return quotaAdmission
  const candidates = await scheduleRoutes(runnable)
  if (model.kind === 'image' && !args.text.trim()) {
    return {
      ok: false,
      status: 400,
      message: '请输入图片生成或编辑提示词',
      code: 'prompt_required',
    }
  }
  const reasoningParams = normalizeReasoningParamsForModel(model, args.params)
  if (!reasoningParams.ok) return reasoningParams

  const refs = args.attachments ?? []
  const sourceRefs = args.imageSources ?? []
  // 刚上传的 Word / PowerPoint 可能仍在后台转 PDF：等它落盘后再读取附件，
  // 之后的格式校验、消息里的文件元数据与请求体都以最终保存的格式为准。
  await waitForAttachmentPdfConversions(refs.map((ref) => ref.attachmentId))
  const validatedAttachmentById = new Map<string, typeof attachments.$inferSelect>()
  const allImageRefIds = [
    ...refs.filter((r) => r.kind === 'image').map((r) => r.attachmentId),
    ...sourceRefs.map((r) => r.attachmentId),
  ]
  const idsToValidate = [...new Set([...refs.map((r) => r.attachmentId), ...allImageRefIds])]
  if (idsToValidate.length > 0) {
    const rows = await db.select().from(attachments).where(inArray(attachments.id, idsToValidate))
    rows.forEach((attachment) => validatedAttachmentById.set(attachment.id, attachment))
    const owned = new Set(rows.filter((a) => a.userId === args.userId).map((a) => a.id))
    if (idsToValidate.some((id) => !owned.has(id))) {
      return { ok: false, status: 400, message: '附件无效或无权访问', code: 'invalid_attachment' }
    }
    const kindById = new Map(rows.map((a) => [a.id, a.kind]))
    if (refs.some((r) => kindById.get(r.attachmentId) !== r.kind)) {
      return { ok: false, status: 400, message: '附件类型不匹配', code: 'invalid_attachment' }
    }
    if (allImageRefIds.length > 0 && !model.capabilities.vision) {
      return { ok: false, status: 400, message: '该模型不支持图片输入', code: 'no_vision' }
    }
    if (model.kind === 'image') {
      const imageRefIds = new Set(allImageRefIds)
      const unsupportedImage = rows.find(
        (a) => imageRefIds.has(a.id) && !IMAGE_EDIT_MIMES.has(a.mime),
      )
      if (unsupportedImage) {
        return {
          ok: false,
          status: 400,
          message: '图片模型参考图仅支持 PNG、JPEG 或 WebP',
          code: 'unsupported_image_input',
        }
      }
    }
    if (sourceRefs.some((r) => kindById.get(r.attachmentId) !== 'image')) {
      return { ok: false, status: 400, message: '图片编辑源无效', code: 'invalid_image_source' }
    }
    if (refs.some((r) => r.kind === 'file') && !model.capabilities.file_input) {
      return { ok: false, status: 400, message: '该模型不支持文件输入', code: 'no_file' }
    }
  }

  let conv = args.conversationId
    ? await getOwnedConversation(args.userId, args.conversationId)
    : null
  if (args.conversationId && !conv) {
    return { ok: false, status: 404, message: '会话不存在', code: 'not_found' }
  }
  const parentId = args.parentId !== undefined ? args.parentId : (conv?.activeLeafId ?? null)
  const contextPolicy = conv
    ? (conv.contextPolicy ?? DEFAULT_CONTEXT_POLICY)
    : (args.contextPolicy ?? (await getUserSettings(args.userId)).preferences.contextPolicy)
  const availableMessages = conv ? await getConversationMessages(conv.id) : []
  const selectionError = await validateContextAttachmentSelection(
    args.userId,
    availableMessages,
    args.contextAttachments,
    model,
  )
  if (selectionError) return selectionError
  if (requiresNativeDocumentFormat(model.kind)) {
    const parentPath = parentId ? buildPath(availableMessages, parentId) : []
    const selected = selectContext(
      parentPath,
      contextPolicy,
      -1,
      args.contextAttachments,
      availableMessages,
    )
    const extraRefs = selected.extraAttachments.map((part) => ({
      attachmentId: part.attachment_id,
      kind: part.type === 'input_file' ? ('file' as const) : ('image' as const),
      filename: part.type === 'input_file' ? part.filename : '',
    }))
    const attachmentValidationError = await validateNativeDocumentAttachments(
      model.kind,
      selected.messages,
      [...refs, ...extraRefs],
      sourceRefs,
    )
    if (attachmentValidationError) return attachmentValidationError
  }

  const userContent: ContentPart[] = []
  if (args.text.trim()) userContent.push({ type: 'input_text', text: args.text })
  // 显式编辑源排在最前：Images API 把 images[0] 当作主图，其余上传图片作为参考。
  const sourceIds = new Set(sourceRefs.map((r) => r.attachmentId))
  for (const r of sourceRefs) {
    userContent.push({
      type: 'input_image',
      attachment_id: r.attachmentId,
      detail: r.detail ?? 'auto',
    })
  }
  for (const r of refs) {
    if (r.kind === 'image') {
      if (sourceIds.has(r.attachmentId)) continue
      userContent.push({
        type: 'input_image',
        attachment_id: r.attachmentId,
        detail: r.detail ?? 'auto',
      })
    } else {
      // 展示元数据只信任附件表；客户端 filename 仍只用于请求校验前的引用描述。
      const attachment = must(validatedAttachmentById.get(r.attachmentId), '已验证的文件附件不存在')
      userContent.push({
        type: 'input_file',
        attachment_id: r.attachmentId,
        filename: attachment.filename,
        mime: attachment.mime,
        byte_size: attachment.byteSize,
      })
    }
  }
  if (userContent.length === 0) userContent.push({ type: 'input_text', text: args.text })

  type PersistedUserTurn = { ok: true; conversation: ConvRow; userMessage: MsgRow } | PrepareError

  const persistedTurn = db.transaction(
    (tx): PersistedUserTurn => {
      // 初次能力校验后，24 小时清理任务可能已经回收了过期草稿附件。
      // 在同一个 IMMEDIATE 事务里做最终复核、写消息和绑定，彻底关闭 TOCTOU 窗口。
      if (idsToValidate.length > 0) {
        const currentAttachmentRows = tx
          .select({ id: attachments.id, storagePath: attachments.storagePath })
          .from(attachments)
          .where(and(eq(attachments.userId, args.userId), inArray(attachments.id, idsToValidate)))
          .all()
        if (
          currentAttachmentRows.length !== idsToValidate.length ||
          currentAttachmentRows.some((attachment) => !uploadFileExists(attachment.storagePath))
        ) {
          return {
            ok: false,
            status: 400,
            message: '附件已过期、无效或无权访问，请重新上传',
            code: 'invalid_attachment',
          }
        }
      }

      let transactionConversation = conv
      if (transactionConversation) {
        transactionConversation =
          tx
            .select()
            .from(conversations)
            .where(
              and(
                eq(conversations.id, transactionConversation.id),
                eq(conversations.userId, args.userId),
              ),
            )
            .get() ?? null
        if (!transactionConversation) {
          return {
            ok: false,
            status: 404,
            message: '会话不存在',
            code: 'not_found',
          }
        }
      } else {
        transactionConversation = must(
          tx
            .insert(conversations)
            .values({
              userId: args.userId,
              modelId: model.id,
              contextPolicy,
              // 标题留空，待首条助手回复完成后异步总结（见 services/title.ts）
              title: null,
            })
            .returning()
            .get(),
        )
      }

      const userMessage = must(
        tx
          .insert(messages)
          .values({
            conversationId: transactionConversation.id,
            parentId,
            role: 'user',
            status: 'complete',
            content: userContent,
            runtimeContext: buildRuntimeContext(new Date(), args.clientTimezone),
          })
          .returning()
          .get(),
      )

      if (args.queuedMessageId) {
        tx.update(messageQueues)
          .set({ preparingMessageId: userMessage.id })
          .where(eq(messageQueues.conversationId, transactionConversation.id))
          .run()
      }

      const refIds = [...new Set(refs.map((ref) => ref.attachmentId))]
      if (refIds.length > 0) {
        // 编辑重发允许复用已绑定附件，沿用原行为把归属移动到新的用户消息。
        tx.update(attachments)
          .set({ messageId: userMessage.id })
          .where(and(eq(attachments.userId, args.userId), inArray(attachments.id, refIds)))
          .run()
      }

      const refIdSet = new Set(refIds)
      const unboundImageSourceIds = [
        ...new Set(
          sourceRefs
            .map((source) => source.attachmentId)
            .filter((attachmentId) => !refIdSet.has(attachmentId)),
        ),
      ]
      if (unboundImageSourceIds.length > 0) {
        // 已有生成图继续保留原消息归属；仅认领尚未绑定、但本轮消息确实引用的图片源。
        tx.update(attachments)
          .set({ messageId: userMessage.id })
          .where(
            and(
              eq(attachments.userId, args.userId),
              inArray(attachments.id, unboundImageSourceIds),
              isNull(attachments.messageId),
            ),
          )
          .run()
      }

      return { ok: true, conversation: transactionConversation, userMessage }
    },
    // 与孤立附件清理使用相同锁级别：谁先取得写锁，谁的结果先成为事实。
    { behavior: 'immediate' },
  )
  if (!persistedTurn.ok) return persistedTurn

  conv = persistedTurn.conversation
  const { userMessage } = persistedTurn

  const { conversation, assistantMessage, run, routing, imageOperation } =
    await createAssistantAndRun({
      conversation: conv,
      model,
      candidates,
      parentMessageId: userMessage.id,
      userParams: reasoningParams.params,
      contextAttachments: args.contextAttachments,
      clientLocale: args.clientLocale,
      idempotencyKey: args.idempotencyKey,
      quotaCycleClaims: quotaAdmission.cycleClaims,
      queuedMessageId: args.queuedMessageId,
      stripImageGenerationTool: quotaAdmission.imageGenerationBlocked,
    })

  return {
    ok: true,
    conversation,
    userMessage,
    assistantMessage,
    run,
    model,
    routing,
    imageOperation,
  }
}

export interface RegenerateArgs {
  contextAttachments?: ContextAttachmentSelection
  userId: string
  assistantMessageId: string
  modelId?: string
  params?: ModelParams
  clientLocale?: string
  idempotencyKey?: string
}

export async function prepareRegenerate(args: RegenerateArgs): Promise<PrepareResult> {
  const [oldAssistant] = await db
    .select()
    .from(messages)
    .where(eq(messages.id, args.assistantMessageId))
    .limit(1)
  if (!oldAssistant || oldAssistant.role !== 'assistant' || !oldAssistant.parentId) {
    return { ok: false, status: 404, message: '消息不存在', code: 'not_found' }
  }
  const conv = await getOwnedConversation(args.userId, oldAssistant.conversationId)
  if (!conv) return { ok: false, status: 404, message: '会话不存在', code: 'not_found' }

  const modelDbId = args.modelId ?? oldAssistant.modelId
  if (!modelDbId) return { ok: false, status: 400, message: '缺少模型', code: 'model_unavailable' }
  const runnable = await getRunnableModel(modelDbId, args.userId)
  if (!runnable)
    return { ok: false, status: 400, message: '所选模型不可用', code: 'model_unavailable' }
  const { model } = runnable
  const quotaAdmission = await prepareQuotaOrError(args.userId, model.id)
  if (!quotaAdmission.ok) return quotaAdmission
  const candidates = await scheduleRoutes(runnable)
  const reasoningParams = normalizeReasoningParamsForModel(model, args.params)
  if (!reasoningParams.ok) return reasoningParams

  const allMessages = await getConversationMessages(conv.id)
  const selectionError = await validateContextAttachmentSelection(
    args.userId,
    allMessages,
    args.contextAttachments,
    model,
  )
  if (selectionError) return selectionError
  if (requiresNativeDocumentFormat(model.kind)) {
    const parentPath = buildPath(allMessages, oldAssistant.parentId)
    const selected = selectContext(
      parentPath,
      conv.contextPolicy ?? DEFAULT_CONTEXT_POLICY,
      parentPath.length - 1,
      args.contextAttachments,
      allMessages,
    )
    const selectedPath = withExtraContextAttachments(selected.messages, selected.extraAttachments)
    const attachmentValidationError = await validateNativeDocumentAttachments(
      model.kind,
      selectedPath,
      [],
      [],
    )
    if (attachmentValidationError) return attachmentValidationError
  }

  const { conversation, assistantMessage, run, routing, imageOperation } =
    await createAssistantAndRun({
      conversation: conv,
      model,
      candidates,
      parentMessageId: oldAssistant.parentId,
      userParams: reasoningParams.params,
      contextAttachments: args.contextAttachments,
      clientLocale: args.clientLocale,
      idempotencyKey: args.idempotencyKey,
      quotaCycleClaims: quotaAdmission.cycleClaims,
      stripImageGenerationTool: quotaAdmission.imageGenerationBlocked,
    })

  return {
    ok: true,
    conversation,
    userMessage: null,
    assistantMessage,
    run,
    model,
    routing,
    imageOperation,
  }
}
