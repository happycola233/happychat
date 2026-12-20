import type { AssistantPhase, ModelKind, ModelParams } from '@shared/types/domain'
import { effectiveReasoningEffort, type ReasoningModelConfig } from '@shared/util/reasoning'
import { codeInterpreterLogs } from '../provider/code-interpreter'
import { isPlainObject } from '../provider/params'
import type { ResponsesReplayContextV1 } from '../provider/reasoning-replay'
import type { UpstreamOutputItem, UpstreamResponse } from '../provider/upstream-types'

const MAX_RESPONSES_REPLAY_BYTES = 256 * 1024

interface CaptureModel extends ReasoningModelConfig {
  kind: ModelKind
  modelId: string
  replayProviderContext: boolean
}

interface CaptureProvider {
  id: string
  baseUrl: string
}

interface BuildResponsesReplayContextOptions {
  runId: string
  terminalState: 'completed' | 'incomplete' | 'failed' | 'canceled'
  model: CaptureModel
  provider: CaptureProvider
  requestParams?: ModelParams | null
  response?: UpstreamResponse
  streamedTools?: ReadonlyMap<string, UpstreamOutputItem>
  observedOutputItemIds?: ReadonlySet<string>
  messagePhaseByItemId?: ReadonlyMap<string, AssistantPhase>
  warn?: (message: string) => void
}

/** 只接收已结束的服务端工具。客户端函数调用需要配套结果，不能作为单个历史 item 发送。 */
export function replayableResponseTool(
  item: unknown,
  streamed?: UpstreamOutputItem,
): UpstreamOutputItem | undefined {
  if (!isPlainObject(item)) return
  const { id, type } = item
  const status = item.status ?? streamed?.status
  if (typeof id !== 'string' || !id || (status !== 'completed' && status !== 'failed')) return
  if (type === 'web_search_call') {
    const action = item.action ?? streamed?.action
    if (!isPlainObject(action)) return
    const results = item.results ?? streamed?.results
    return { id, type, status, action, ...(Array.isArray(results) ? { results } : {}) }
  }
  if (type !== 'code_interpreter_call') return
  const containerId = item.container_id ?? streamed?.container_id
  if (typeof containerId !== 'string' || !containerId) return
  // 图片已按附件保留策略单独发送，不能从工具结果再次带入被排除的图片或外部链接。
  const logs = codeInterpreterLogs(item.outputs).map((logs) => ({ type: 'logs', logs }))
  return {
    id,
    type,
    status,
    container_id: containerId,
    code: (typeof item.code === 'string' && item.code) || streamed?.code || null,
    outputs: logs.length ? logs : (streamed?.outputs ?? (Array.isArray(item.outputs) ? [] : null)),
  }
}

/** 部分网关把终态压成一条消息。这时按首次观测顺序还原工具和进度说明，不猜造工具 ID。 */
function orderedReplayOutput(options: BuildResponsesReplayContextOptions): UpstreamOutputItem[] {
  const output = options.response?.output ?? []
  const { streamedTools, observedOutputItemIds } = options
  if (!streamedTools?.size || !observedOutputItemIds) return output
  const terminal = new Map(output.map((item) => [item.id, item]))
  if ([...streamedTools.keys()].every((id) => terminal.has(id))) return output
  const ids = new Set([...observedOutputItemIds, ...streamedTools.keys()])
  return [...ids].flatMap((id) => {
    const item = terminal.get(id) ?? streamedTools.get(id)
    if (item) return [item]
    return options.messagePhaseByItemId?.get(id) === 'commentary'
      ? [{ type: 'message', id, phase: 'commentary' as const }]
      : []
  })
}

/** 工具记录与思考档位无关。只有 reasoning item 仍要求该轮启用了思考。 */
export function buildResponsesReplayContext(
  options: BuildResponsesReplayContextOptions,
): ResponsesReplayContextV1 | null {
  if (options.terminalState !== 'completed' && options.terminalState !== 'incomplete') return null
  if (options.model.kind !== 'responses' || !options.model.replayProviderContext) return null

  const effort = effectiveReasoningEffort(options.model, options.requestParams)
  const items: UpstreamOutputItem[] = []
  for (const item of orderedReplayOutput(options)) {
    if (item.type === 'reasoning') {
      if (effort && effort !== 'none') items.push(item)
    } else if (item.type === 'message') {
      // 不复制可见文字和引用。重建 input 时用当前分支的消息填入原位。
      const phase = item.phase ?? (item.id ? options.messagePhaseByItemId?.get(item.id) : undefined)
      items.push({ type: 'message', phase })
    } else {
      const tool = replayableResponseTool(
        item,
        item.id ? options.streamedTools?.get(item.id) : undefined,
      )
      if (tool) items.push(tool)
    }
  }
  // 末尾的回答由 buildInput 直接追加。纯文本轮次无须保存私有数据。
  while (items.at(-1)?.type === 'message') items.pop()
  if (items.length === 0) return null

  let serializedItems: string
  try {
    serializedItems = JSON.stringify(items)
  } catch {
    options.warn?.(`run ${options.runId} 的 Responses 私有上下文无法序列化，已放弃保存`)
    return null
  }

  if (Buffer.byteLength(serializedItems, 'utf8') > MAX_RESPONSES_REPLAY_BYTES) {
    options.warn?.(`run ${options.runId} 的 Responses 私有上下文超过 256KB，已放弃保存`)
    return null
  }

  const echoedContext = options.response?.reasoning?.context
  return {
    version: 1,
    source: {
      providerId: options.provider.id,
      providerBaseUrl: options.provider.baseUrl,
      upstreamModelId: options.model.modelId,
    },
    reasoningContext: typeof echoedContext === 'string' ? echoedContext : null,
    items,
  }
}
