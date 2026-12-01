/** 折叠后露出的代码行数；生成中的代码块超过这个行数后也固定在同样高度。 */
export const CODE_FOLD_VISIBLE_LINES = 16
/** 完整代码块超过这个行数才默认折叠：至少藏起 8 行，折叠才有意义。 */
export const CODE_FOLD_MIN_LINES = 24

/**
 * - `none`：完整显示
 * - `head`：完整代码块露出开头几行，底部渐隐，提供「展开」
 * - `tail`：仍在生成的代码块固定高度、跟随最新几行，顶部渐隐
 *
 * `head` 与 `tail` 高度相同，代码块生成结束时只换显示位置，不会撑开或收缩页面。
 */
export type CodeFoldMode = 'none' | 'head' | 'tail'

export function codeLineCount(source: string): number {
  if (!source) return 0
  let count = 1
  for (let index = source.indexOf('\n'); index !== -1; index = source.indexOf('\n', index + 1)) {
    count += 1
  }
  return count
}

/** 代码块是否有可折叠的长度；生成中按露出行数判定，完成后按默认折叠门槛判定。 */
export function isCodeFoldable(lineCount: number, growing: boolean): boolean {
  return lineCount > (growing ? CODE_FOLD_VISIBLE_LINES : CODE_FOLD_MIN_LINES)
}

export function resolveCodeFold({
  lineCount,
  growing,
  expanded,
}: {
  lineCount: number
  growing: boolean
  expanded: boolean
}): CodeFoldMode {
  if (expanded || !isCodeFoldable(lineCount, growing)) return 'none'
  return growing ? 'tail' : 'head'
}

/** 用户对单个代码块的显示选择；默认不换行、长代码折叠。 */
export interface CodeBlockView {
  wrap: boolean
  expanded: boolean
}

const DEFAULT_CODE_BLOCK_VIEW: CodeBlockView = { wrap: false, expanded: false }
const MAX_REMEMBERED_CODE_BLOCK_VIEWS = 200
const rememberedCodeBlockViews = new Map<string, CodeBlockView>()

/**
 * 流式结束时 Markdown 会从分块渲染切换为整篇渲染，代码块组件随之重挂载。
 * 按语言 + 源码记住用户的选择（与 Artifact 的高度缓存同一思路），切换后保持换行与展开状态。
 */
export function codeBlockViewKey(language: string | null, source: string): string {
  return `${language ?? ''}\u0000${source}`
}

export function rememberedCodeBlockView(key: string): CodeBlockView {
  return rememberedCodeBlockViews.get(key) ?? DEFAULT_CODE_BLOCK_VIEW
}

export function forgetCodeBlockView(key: string): void {
  rememberedCodeBlockViews.delete(key)
}

export function rememberCodeBlockView(key: string, view: CodeBlockView): void {
  rememberedCodeBlockViews.delete(key)
  if (!view.wrap && !view.expanded) return
  rememberedCodeBlockViews.set(key, view)
  // Map 按插入顺序迭代：超出上限时淘汰最早记住的条目。
  if (rememberedCodeBlockViews.size > MAX_REMEMBERED_CODE_BLOCK_VIEWS) {
    const oldestKey = rememberedCodeBlockViews.keys().next().value
    if (oldestKey !== undefined) rememberedCodeBlockViews.delete(oldestKey)
  }
}
