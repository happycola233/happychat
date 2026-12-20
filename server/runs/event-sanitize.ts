import {
  collectProviderOpaqueStrings,
  redactProviderOpaqueContent,
} from '../provider/opaque-content'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// 容器文件没有本站下载地址。引用在 annotation、content_part 和 message 中会重复出现。
function isContainerCitation(value: unknown): boolean {
  return isRecord(value) && value.type === 'container_file_citation'
}

function sanitizeContentPart(part: unknown): unknown {
  if (!isRecord(part) || !Array.isArray(part.annotations)) return part
  if (!part.annotations.some(isContainerCitation)) return part
  return { ...part, annotations: part.annotations.filter((a) => !isContainerCitation(a)) }
}

/**
 * 移除只能留在服务端的上游大字段。
 *
 * 该函数不会原地修改上游事件：引擎仍可用原始对象完成最终校准、图片落盘和
 * reasoning replay context 提取；持久化与 SSE 则只接触返回的安全副本。
 */
function sanitizeOutputItem(item: unknown): unknown {
  if (!isRecord(item)) return item

  if (item.type === 'image_generation_call' && typeof item.result === 'string') {
    return { ...item, result: null, result_omitted: true }
  }

  if (item.type === 'code_interpreter_call') {
    // 代码和日志已进入过程轨，图片通过附件下发。终态不再携带容器标识和原始 outputs。
    return { type: item.type, id: item.id, status: item.status }
  }
  if (item.type === 'web_search_call' && 'results' in item) {
    // 过程轨只消费 action，原始检索结果留给服务端重放。
    const { results: _results, ...visible } = item
    return visible
  }
  if (item.type === 'message' && Array.isArray(item.content)) {
    const original = item.content
    const content = original.map(sanitizeContentPart)
    if (content.some((part, index) => part !== original[index])) return { ...item, content }
  }

  if (item.type === 'reasoning' && typeof item.encrypted_content === 'string') {
    return {
      ...item,
      encrypted_content: null,
      encrypted_content_omitted: true,
    }
  }

  return item
}

function sanitizeResponse(response: unknown, sensitiveValues: readonly string[]): unknown {
  if (!isRecord(response)) return response
  let changed = false
  const tools = Array.isArray(response.tools)
    ? response.tools.map((tool) => {
        if (!isRecord(tool) || tool.type !== 'code_interpreter') return tool
        changed = true
        return { type: tool.type }
      })
    : response.tools
  const output = Array.isArray(response.output)
    ? response.output.map((item) => {
        const sanitized = sanitizeOutputItem(item)
        if (sanitized !== item) changed = true
        return sanitized
      })
    : response.output

  let error = response.error
  if (isRecord(error) && typeof error.message === 'string') {
    const message = redactProviderOpaqueContent(error.message, sensitiveValues)
    if (message !== error.message) {
      error = { ...error, message }
      changed = true
    }
  }

  return changed ? { ...response, output, error, ...(tools ? { tools } : {}) } : response
}

/**
 * 净化即将写入 run_events / 下发 SSE 的事件数据。
 * reasoning 密文无条件剥离，避免管理员通过模型硬参数请求密文时扩大泄漏面。
 */
export function sanitizeEventData(
  type: string,
  data: Record<string, unknown>,
  sensitiveValues: readonly string[] = [],
): Record<string, unknown> {
  // 终态或 item 自己可能首次带回新密文，把它也加入同一事件错误文案的脱敏集合。
  const eventSensitiveValues = [
    ...new Set([...sensitiveValues, ...collectProviderOpaqueStrings(data)]),
  ]

  if (type === 'response.output_item.added' || type === 'response.output_item.done') {
    const item = sanitizeOutputItem(data.item)
    return item === data.item ? data : { ...data, item }
  }
  if (type === 'response.output_text.annotation.added' && isContainerCitation(data.annotation)) {
    return { ...data, annotation: null }
  }
  if (type === 'response.content_part.added' || type === 'response.content_part.done') {
    const part = sanitizeContentPart(data.part)
    return part === data.part ? data : { ...data, part }
  }

  if (
    type === 'response.created' ||
    type === 'response.in_progress' ||
    type === 'response.completed' ||
    type === 'response.incomplete' ||
    type === 'response.failed'
  ) {
    const response = sanitizeResponse(data.response, eventSensitiveValues)
    const message =
      typeof data.message === 'string'
        ? redactProviderOpaqueContent(data.message, eventSensitiveValues)
        : data.message
    if (response === data.response && message === data.message) return data
    return { ...data, response, ...(message !== undefined ? { message } : {}) }
  }

  // 同时覆盖上游 error 与本地合成 run.error，确保最终错误帧也经过同一出口。
  if (typeof data.message === 'string') {
    const message = redactProviderOpaqueContent(data.message, eventSensitiveValues)
    return message === data.message ? data : { ...data, message }
  }

  return data
}
