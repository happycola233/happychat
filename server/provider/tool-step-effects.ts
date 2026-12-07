import type { CodeExecution, SearchAction } from '@shared/types/domain'

/**
 * 原生协议流聚合器交给引擎的服务端工具进展：搜索与读取网页共用检索行，代码执行单独成行。
 * id 是上游的调用标识；同一调用可多次 update，done 之后不再变化。
 */
export type ToolStepEffect =
  | { type: 'search_start'; id: string; action: SearchAction }
  | { type: 'search_update'; id: string; action: SearchAction }
  /** fallback 用于结果先于调用到达（调用未成功发起）时补建检索行。 */
  | { type: 'search_done'; id: string; patch: Partial<SearchAction>; fallback: SearchAction }
  | { type: 'code_start'; id: string; execution: CodeExecution }
  | { type: 'code_update'; id: string; execution: CodeExecution }
  | { type: 'code_done'; id: string; patch: Partial<CodeExecution> }

const TOOL_STEP_EFFECT_TYPES = new Set<string>([
  'search_start',
  'search_update',
  'search_done',
  'code_start',
  'code_update',
  'code_done',
])

export function isToolStepEffect(effect: { type: string }): effect is ToolStepEffect {
  return TOOL_STEP_EFFECT_TYPES.has(effect.type)
}
