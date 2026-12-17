import type { GeminiModelKind, ModelKind, ProviderProtocol } from '../types/domain'

export function isGeminiKind(kind: ModelKind | undefined): kind is GeminiModelKind {
  return kind === 'gemini' || kind === 'gemini_generate_content'
}

export type NativeModelKind = 'anthropic' | GeminiModelKind

export function isNativeModelKind(kind: ModelKind | undefined): kind is NativeModelKind {
  return kind === 'anthropic' || isGeminiKind(kind)
}

export function providerProtocolSupportsModelKind(
  protocol: ProviderProtocol,
  kind: ModelKind,
): boolean {
  return providerProtocolOfModelKind(kind) === protocol
}

/** 已保存模型的类型所对应的供应商协议（供应商列表尚未加载时用于推断）。 */
export function providerProtocolOfModelKind(kind: ModelKind): ProviderProtocol {
  if (isGeminiKind(kind)) return 'gemini'
  return kind === 'anthropic' ? 'anthropic' : 'openai'
}

/** 供应商协议在界面上的名称。 */
export const PROVIDER_PROTOCOL_LABELS: Record<ProviderProtocol, string> = {
  openai: 'OpenAI 兼容',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
}
