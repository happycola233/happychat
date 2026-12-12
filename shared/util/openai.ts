import { defaultReasoningEffortDescription } from '../constants'
import type { ModelCapabilities, ModelHardParams } from '../types/domain'

interface GptModelProfile {
  efforts: readonly string[]
  defaultEffort: string
}

const ALWAYS_THINKING = {
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  defaultEffort: 'medium',
}
const OPTIONAL_THINKING = {
  efforts: ['none', ...ALWAYS_THINKING.efforts],
  defaultEffort: 'medium',
}
const DEFAULT_OFF = { efforts: ['none', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'none' }
const PRO_EFFORTS = ['medium', 'high', 'xhigh']

// 2026-12-12 核对 OpenAI 模型目录与 Reasoning 指南。同代不同型号对 none 的支持不同。
// https://developers.openai.com/api/docs/guides/reasoning#reasoning-effort
const GPT_PROFILES = new Map<string, GptModelProfile>([
  ['gpt-6.3-astra', ALWAYS_THINKING],
  ['gpt-6.2-astra', ALWAYS_THINKING],
  ['gpt-6.2-sol', ALWAYS_THINKING],
  ['gpt-6.1-sol', ALWAYS_THINKING],
  ['gpt-6.1-terra', OPTIONAL_THINKING],
  ['gpt-6-astra', ALWAYS_THINKING],
  ['gpt-6-sol', OPTIONAL_THINKING],
  ['gpt-6-luna', OPTIONAL_THINKING],
  // 官方无后缀别名 gpt-5.6 指向 Sol。
  ['gpt-5.6', OPTIONAL_THINKING],
  ['gpt-5.6-sol', OPTIONAL_THINKING],
  ['gpt-5.6-terra', OPTIONAL_THINKING],
  ['gpt-5.6-luna', OPTIONAL_THINKING],
  ['gpt-5.5', { efforts: DEFAULT_OFF.efforts, defaultEffort: 'medium' }],
  ['gpt-5.5-pro', { efforts: PRO_EFFORTS, defaultEffort: 'high' }],
  ['gpt-5.4', DEFAULT_OFF],
  ['gpt-5.4-mini', DEFAULT_OFF],
  ['gpt-5.4-nano', DEFAULT_OFF],
  ['gpt-5.4-pro', { efforts: PRO_EFFORTS, defaultEffort: 'medium' }],
  ['gpt-5.3-codex', { efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' }],
  ['gpt-5.2', DEFAULT_OFF],
  ['gpt-5.2-pro', { efforts: PRO_EFFORTS, defaultEffort: 'medium' }],
  ['gpt-5.1', { efforts: ['none', 'low', 'medium', 'high'], defaultEffort: 'none' }],
])

/** 仅为匹配预设去掉网关路径和日期快照，保留其他后缀，避免未知变体继承 max。 */
export function openAIModelBaseId(modelId: string): string {
  return modelId
    .slice(modelId.lastIndexOf('/') + 1)
    .trim()
    .toLowerCase()
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
}

export function gptModelProfile(modelId: string): GptModelProfile | undefined {
  return GPT_PROFILES.get(openAIModelBaseId(modelId))
}

/** 目录同步、配置导入与手动添加共用。兼容网关的通用推断只用于导入，手动添加仅套用已知型号。 */
export function openAITextModelDefaults(modelId: string, kind: 'responses' | 'chat') {
  const baseId = openAIModelBaseId(modelId)
  const profile = GPT_PROFILES.get(baseId)
  const reasoning = !!profile || baseId.includes('gpt-5') || /^o\d/.test(baseId)
  const capabilities: ModelCapabilities = {
    vision: true,
    file_input: true,
    web_search: kind === 'responses',
    x_search: kind === 'responses' && baseId.includes('grok'),
    code_execution: false,
    image_generation: false,
    reasoning,
    artifacts: true,
  }
  const efforts = profile?.efforts ?? (reasoning ? DEFAULT_OFF.efforts : [])
  const hardParams: ModelHardParams =
    reasoning && kind === 'responses' ? { reasoning: { summary: 'auto' } } : {}
  return {
    kind,
    capabilities,
    allowedEfforts: efforts.map((value) => ({
      value,
      description: defaultReasoningEffortDescription(value),
    })),
    defaultEffort: profile?.defaultEffort ?? (reasoning ? 'low' : null),
    defaultParams: {},
    hardParams,
    defaultWebSearch: false,
    defaultXSearch: false,
    defaultCodeExecution: false,
    replayProviderContext: false,
  }
}
