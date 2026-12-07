import type { CodeExecution } from '@shared/types/domain'
import { normalizeSources } from '@shared/util/searchActivity'
import { safeHttpUrl } from '@shared/util/url'
import { isPlainObject } from './params'
import type { StreamEvent } from './sse-parse'
import type { AnthropicContentBlock, AnthropicUsage } from './anthropic'
import { UpstreamError } from './errors'
import type { ToolStepEffect } from './tool-step-effects'

export type AnthropicStreamEffect =
  | { type: 'text'; index: number; delta: string }
  | { type: 'thinking'; index: number; delta: string }
  /** 引用随 text block 结束一并下发，覆盖该 block 的全部文本（长度为 textLength）。 */
  | { type: 'citation'; index: number; citation: unknown; textLength: number }
  /** 任一工具调用 block 开始（客户端、服务端或 MCP 工具）。 */
  | { type: 'tool_call_start'; index: number }
  | ToolStepEffect

/** 代码执行工具及其 bash / 文件编辑子工具的 server_tool_use 名称。 */
const CODE_TOOL_LANGUAGES: Record<string, string | undefined> = {
  code_execution: 'python',
  bash_code_execution: 'bash',
  text_editor_code_execution: undefined,
}

function stringField(record: Record<string, unknown>, field: string): string {
  const value = record[field]
  return typeof value === 'string' ? value : ''
}

function prefixedLines(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n')
}

/** 把代码执行子工具的参数折算成可读的代码：文件写入与替换以 diff 呈现，其余为命令行。 */
function codeExecutionOf(name: string, input: Record<string, unknown>): CodeExecution {
  if (name === 'code_execution') return { language: 'python', code: stringField(input, 'code') }
  if (name === 'bash_code_execution')
    return { language: 'bash', code: stringField(input, 'command') }
  const command = stringField(input, 'command')
  const path = stringField(input, 'path')
  if (command === 'create') {
    return {
      language: 'diff',
      code: `+++ ${path}\n${prefixedLines(stringField(input, 'file_text'), '+')}`,
    }
  }
  if (command === 'str_replace') {
    return {
      language: 'diff',
      code: [
        `--- ${path}`,
        `+++ ${path}`,
        prefixedLines(stringField(input, 'old_str'), '-'),
        prefixedLines(stringField(input, 'new_str'), '+'),
      ].join('\n'),
    }
  }
  return { code: [command, path].filter(Boolean).join(' ') }
}

/**
 * 代码执行结果的可展示部分：stdout 与 stderr 合并，文件查看给出文件内容。
 * 程序化工具调用的 stdout 以 encrypted_stdout 返回，只有 stderr 与退出码可见。
 */
function codeResultOf(content: unknown): Partial<CodeExecution> {
  if (!isPlainObject(content)) return {}
  if (typeof content.error_code === 'string') {
    const message = stringField(content, 'error_message')
    return { failed: true, error: content.error_code, ...(message ? { output: message } : {}) }
  }
  const output = [content.stdout, content.stderr, content.content]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n')
    .trimEnd()
  return {
    ...(output ? { output } : {}),
    ...(typeof content.return_code === 'number' && content.return_code !== 0
      ? { failed: true }
      : {}),
  }
}

interface BlockState {
  block: AnthropicContentBlock
  partialJson: string
  stopped: boolean
}

function eventIndex(data: Record<string, unknown>): number {
  if (typeof data.index !== 'number') throw new Error('Anthropic content block 事件缺少 index')
  return data.index
}

function objectField(data: Record<string, unknown>, field: string): Record<string, unknown> {
  const value = data[field]
  if (!isPlainObject(value)) throw new Error(`Anthropic 事件缺少 ${field}`)
  return value
}

/** Anthropic 流内 error 没有 HTTP 终态，按官方 error.type 还原等价状态码。 */
function anthropicStreamErrorStatus(type: string): number {
  switch (type) {
    case 'invalid_request_error':
      return 400
    case 'authentication_error':
      return 401
    case 'billing_error':
      return 402
    case 'permission_error':
      return 403
    case 'not_found_error':
      return 404
    case 'conflict_error':
      return 409
    case 'request_too_large':
      return 413
    case 'rate_limit_error':
      return 429
    case 'api_error':
      return 500
    case 'timeout_error':
      return 504
    case 'overloaded_error':
      return 529
    default:
      return 500
  }
}

/**
 * 单个 Messages HTTP 流的确定性聚合器。它按官方 index 保存 block 边界，同时只把可展示的
 * 文本、推理摘要、引用和服务端工具进展作为 effect 交给浏览器事件层。
 */
export class AnthropicStreamAccumulator {
  private readonly blocks = new Map<number, BlockState>()
  private sawMessageStop = false

  messageId: string | null = null
  containerId: string | null = null
  stopReason: string | null = null
  usage: AnthropicUsage = {}

  accept(event: StreamEvent): AnthropicStreamEffect[] {
    const effects: AnthropicStreamEffect[] = []
    switch (event.type) {
      case 'message_start': {
        const message = objectField(event.data, 'message')
        if (typeof message.id === 'string') this.messageId = message.id
        if (isPlainObject(message.container) && typeof message.container.id === 'string') {
          this.containerId = message.container.id
        }
        if (isPlainObject(message.usage)) this.mergeUsage(message.usage)
        break
      }
      case 'content_block_start': {
        const index = eventIndex(event.data)
        const contentBlock = objectField(event.data, 'content_block')
        const block = structuredClone(contentBlock)
        this.blocks.set(index, {
          block,
          partialJson: '',
          stopped: false,
        })
        if (typeof block.type === 'string' && block.type.endsWith('tool_use')) {
          effects.push({ type: 'tool_call_start', index })
        }
        effects.push(...this.serverToolStartEffects(block))
        break
      }
      case 'content_block_delta': {
        const index = eventIndex(event.data)
        const state = this.blocks.get(index)
        if (!state) throw new Error(`Anthropic content_block_delta 引用了未知 index ${index}`)
        const delta = objectField(event.data, 'delta')
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          state.block.text = `${typeof state.block.text === 'string' ? state.block.text : ''}${delta.text}`
          effects.push({ type: 'text', index, delta: delta.text })
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          state.block.thinking = `${typeof state.block.thinking === 'string' ? state.block.thinking : ''}${delta.thinking}`
          effects.push({ type: 'thinking', index, delta: delta.thinking })
        } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
          state.block.signature = delta.signature
        } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          state.partialJson += delta.partial_json
        } else if (delta.type === 'citations_delta' && 'citation' in delta) {
          const citations = Array.isArray(state.block.citations) ? state.block.citations : []
          citations.push(structuredClone(delta.citation))
          state.block.citations = citations
        }
        break
      }
      case 'content_block_stop': {
        const index = eventIndex(event.data)
        const state = this.blocks.get(index)
        if (!state) throw new Error(`Anthropic content_block_stop 引用了未知 index ${index}`)
        state.stopped = true
        if (state.partialJson) state.block.input = JSON.parse(state.partialJson)
        effects.push(...this.serverToolInputEffects(state.block))
        if (state.block.type === 'text' && Array.isArray(state.block.citations)) {
          const textLength = typeof state.block.text === 'string' ? state.block.text.length : 0
          for (const citation of state.block.citations) {
            effects.push({ type: 'citation', index, citation, textLength })
          }
        }
        break
      }
      case 'message_delta': {
        const delta = objectField(event.data, 'delta')
        if (typeof delta.stop_reason === 'string') this.stopReason = delta.stop_reason
        if (isPlainObject(delta.container) && typeof delta.container.id === 'string') {
          this.containerId = delta.container.id
        }
        if (isPlainObject(event.data.usage)) this.mergeUsage(event.data.usage)
        break
      }
      case 'message_stop':
        this.sawMessageStop = true
        break
      case 'error': {
        const error = objectField(event.data, 'error')
        const type = typeof error.type === 'string' ? error.type : 'stream_error'
        const rawMessage =
          typeof error.message === 'string' ? error.message : 'Anthropic 流式响应失败'
        const status = anthropicStreamErrorStatus(type)
        throw new UpstreamError({
          status,
          type,
          rawMessage,
        })
      }
      // ping 与未来新增事件不影响当前聚合；未知 content block 本体仍已完整保存在 start 数据中。
      default:
        break
    }
    return effects
  }

  finish(): AnthropicContentBlock[] {
    const hasOpenBlock = [...this.blocks.values()].some((state) => !state.stopped)
    if (hasOpenBlock)
      throw new UpstreamError({
        message: 'Anthropic 流在 content_block_stop 前结束',
        status: 200,
        type: 'incomplete_stream',
      })
    // 部分兼容网关会在完整 message_delta 后直接关闭 SSE，不发送规范中的 message_stop。
    // 只有 stop_reason 与全部 block 终止标记同时齐全时才接受，避免把真实截断误判为成功。
    if (!this.sawMessageStop && !this.stopReason) {
      throw new UpstreamError({
        message: 'Anthropic 流在 message_stop 前结束',
        status: 200,
        type: 'incomplete_stream',
      })
    }
    return [...this.blocks.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, state]) => state.block)
  }

  /** 服务端工具调用或结果 block 开始；结果 block 在 start 中即完整给出。 */
  private serverToolStartEffects(block: AnthropicContentBlock): ToolStepEffect[] {
    if (block.type === 'server_tool_use' && typeof block.id === 'string') {
      const name = typeof block.name === 'string' ? block.name : ''
      if (name === 'web_search') {
        return [{ type: 'search_start', id: block.id, action: { type: 'search' } }]
      }
      if (name === 'web_fetch') {
        return [{ type: 'search_start', id: block.id, action: { type: 'open_page' } }]
      }
      if (name in CODE_TOOL_LANGUAGES) {
        const language = CODE_TOOL_LANGUAGES[name]
        return [
          {
            type: 'code_start',
            id: block.id,
            execution: { ...(language ? { language } : {}), code: '' },
          },
        ]
      }
      return []
    }
    if (typeof block.tool_use_id !== 'string') return []
    const id = block.tool_use_id
    const content = isPlainObject(block.content) ? block.content : null
    const errorCode = typeof content?.error_code === 'string' ? content.error_code : undefined
    switch (block.type) {
      case 'web_search_tool_result': {
        const sources = normalizeSources(block.content)
        return [
          {
            type: 'search_done',
            id,
            patch: {
              ...(errorCode ? { error: errorCode } : {}),
              ...(sources.length ? { sources } : {}),
            },
            // 动态过滤可能在发起实际搜索前失败，此时没有对应的调用 block。
            fallback: { type: 'search' },
          },
        ]
      }
      case 'web_fetch_tool_result': {
        const url = content ? safeHttpUrl(stringField(content, 'url')) : null
        const document = isPlainObject(content?.content) ? content.content : null
        const title = document ? stringField(document, 'title').trim() : ''
        return [
          {
            type: 'search_done',
            id,
            patch: {
              ...(errorCode ? { error: errorCode } : {}),
              ...(url ? { url, sources: [title ? { url, title } : { url }] } : {}),
            },
            fallback: { type: 'open_page' },
          },
        ]
      }
      case 'code_execution_tool_result':
      case 'bash_code_execution_tool_result':
      case 'text_editor_code_execution_tool_result':
        return [{ type: 'code_done', id, patch: codeResultOf(block.content) }]
      default:
        return []
    }
  }

  /** 直接调用的参数随 input_json_delta 到达，程序化调用的参数在 start 中已完整给出。 */
  private serverToolInputEffects(block: AnthropicContentBlock): ToolStepEffect[] {
    if (block.type !== 'server_tool_use' || typeof block.id !== 'string') return []
    if (!isPlainObject(block.input)) return []
    const name = typeof block.name === 'string' ? block.name : ''
    if (name === 'web_search') {
      const query = stringField(block.input, 'query').trim()
      return [
        {
          type: 'search_update',
          id: block.id,
          action: { type: 'search', ...(query ? { queries: [query] } : {}) },
        },
      ]
    }
    if (name === 'web_fetch') {
      const url = safeHttpUrl(stringField(block.input, 'url'))
      return [
        {
          type: 'search_update',
          id: block.id,
          action: { type: 'open_page', ...(url ? { url } : {}) },
        },
      ]
    }
    if (name in CODE_TOOL_LANGUAGES) {
      return [{ type: 'code_update', id: block.id, execution: codeExecutionOf(name, block.input) }]
    }
    return []
  }

  private mergeUsage(usage: Record<string, unknown>): void {
    const mergedOutputDetails = {
      ...(this.usage.output_tokens_details ?? {}),
      ...(isPlainObject(usage.output_tokens_details) ? usage.output_tokens_details : {}),
    }
    this.usage = {
      ...this.usage,
      ...usage,
      ...(Object.keys(mergedOutputDetails).length
        ? { output_tokens_details: mergedOutputDetails }
        : {}),
    } as AnthropicUsage
  }
}
