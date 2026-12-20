import type { CodeExecution } from '@shared/types/domain'
import { detectRasterImageFormat } from '../lib/image-format'
import { isPlainObject } from './params'
import type { StreamEvent } from './sse-parse'

interface CodeInterpreterItem {
  code?: unknown
  status?: unknown
  outputs?: unknown
}

/** 重放时保留原始换行，只有展示时才去掉末尾空白、拼接多段日志。 */
export function codeInterpreterLogs(outputs: unknown): string[] {
  if (!Array.isArray(outputs)) return []
  return outputs
    .filter(isPlainObject)
    .flatMap((part) => (part.type === 'logs' && typeof part.logs === 'string' ? [part.logs] : []))
}

/** added、done 和终态可重复上报同一调用。快照替换增量，缺失的字段保留已收到的结果。 */
export function codeInterpreterExecution(
  item: CodeInterpreterItem,
  previous?: CodeExecution,
): CodeExecution {
  const logs = codeInterpreterLogs(item.outputs)
    .map((text) => text.trimEnd())
    .join('\n')
  const output = logs || previous?.output
  const failed = item.status === 'failed' || item.status === 'incomplete'
  return {
    language: 'python',
    code: (typeof item.code === 'string' && item.code) || previous?.code || '',
    ...(output ? { output } : {}),
    ...(failed || previous?.failed ? { failed: true } : {}),
  }
}

/** 只接收本次响应自带的图片，不请求上游文件或访问模型返回的外部地址。 */
export function codeInterpreterImages(item: CodeInterpreterItem): string[] {
  if (!Array.isArray(item.outputs)) return []
  return item.outputs.filter(isPlainObject).flatMap((part) => {
    if (part.type !== 'image' || typeof part.url !== 'string') return []
    const prefix = /^data:image\/(?:png|jpe?g|webp|gif);base64,/i.exec(part.url)
    if (!prefix) return []
    const encoded = part.url.slice(prefix[0].length)
    // 前 24 个 base64 字符足以识别位图签名，避免为终态重复上报的图片解码整份数据。
    const header = Buffer.from(encoded.slice(0, 24), 'base64')
    return detectRasterImageFormat(header) ? [encoded] : []
  })
}

/** 代码定稿时 Python 可能尚未开始执行。只有 output_item.done 同时带回状态和结果。 */
export function codeInterpreterEvent({ type, data }: StreamEvent) {
  const item = isPlainObject(data.item) ? data.item : undefined
  switch (type) {
    case 'response.output_item.added':
    case 'response.output_item.done':
      if (item?.type !== 'code_interpreter_call') return null
      break
    case 'response.code_interpreter_call.in_progress':
    case 'response.code_interpreter_call_code.delta':
    case 'response.code_interpreter_call_code.done':
      break
    default:
      return null
  }
  const id = item?.id ?? data.item_id
  return {
    itemId: typeof id === 'string' ? id : undefined,
    snapshot: item ?? { code: data.code },
    delta: typeof data.delta === 'string' ? data.delta : undefined,
    done: type === 'response.output_item.done' || item?.status === 'completed',
  }
}
