import type { ModelCapabilities, ModelKind, ModelParams } from '../types/domain'
import { isGeminiKind, isNativeModelKind } from './providerProtocol'

/** 代码执行开关计算所需的模型片段。 */
export interface CodeExecutionModelConfig {
  kind?: ModelKind
  capabilities: Pick<ModelCapabilities, 'code_execution'>
  defaultParams?: ModelParams | null
  defaultCodeExecution?: boolean | null
}

/** 服务端代码执行沙箱只接入 Anthropic Messages 与 Gemini 原生协议。 */
export function modelKindSupportsCodeExecution(kind: ModelKind | undefined): boolean {
  return isNativeModelKind(kind)
}

/** 计算一次请求最终是否启用代码执行，前后端与会话恢复共用同一口径。 */
export function effectiveCodeExecutionEnabled(
  model: CodeExecutionModelConfig | null | undefined,
  requestParams?: ModelParams | null,
): boolean {
  if (!model || !modelKindSupportsCodeExecution(model.kind) || !model.capabilities.code_execution) {
    return false
  }
  return (
    requestParams?.code_execution ??
    model.defaultParams?.code_execution ??
    model.defaultCodeExecution ??
    false
  )
}

/**
 * Gemini 的代码执行不接受文档内容（上游返回 400「mime type is not supported for code
 * execution」），请求带有文档时只能暂停代码执行；Anthropic 沙箱与文档可以同时使用。
 */
export function codeExecutionConflictsWithDocuments(kind: ModelKind | undefined): boolean {
  return isGeminiKind(kind)
}

/** 纯文本文件以文本内容发送；PDF 及先转成 PDF 的 Office 文件都以文档内容发送。 */
export function isDocumentFileMime(mime: string | null | undefined): boolean {
  return !(mime?.startsWith('text/') && mime !== 'text/rtf')
}
