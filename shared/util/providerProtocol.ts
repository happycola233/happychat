import type { ModelKind, ProviderProtocol } from '../types/domain'

/** Anthropic 与 Gemini 各自只有一种原生引擎；OpenAI Provider 仍可混用 Responses/chat/Images。 */
export function providerProtocolSupportsModelKind(
  protocol: ProviderProtocol,
  kind: ModelKind,
): boolean {
  if (protocol === 'anthropic') return kind === 'anthropic'
  if (protocol === 'gemini') return kind === 'gemini'
  return kind !== 'anthropic' && kind !== 'gemini'
}

/** 已保存模型的类型所对应的供应商协议（供应商列表尚未加载时用于推断）。 */
export function providerProtocolOfModelKind(kind: ModelKind): ProviderProtocol {
  return kind === 'anthropic' || kind === 'gemini' ? kind : 'openai'
}

/** 供应商协议在界面上的名称。 */
export const PROVIDER_PROTOCOL_LABELS: Record<ProviderProtocol, string> = {
  openai: 'OpenAI 兼容',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
}
