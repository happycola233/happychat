import { codeLineCount } from './codeBlockView'

/** 思考链内代码段折叠时露出的行数与触发折叠的最小视觉行数（至少藏起 4 行才折叠）。 */
export const CODE_EXEC_CODE_VISIBLE_LINES = 10
export const CODE_EXEC_CODE_FOLD_MIN_LINES = 14

/** 思考链内终端输出折叠时露出的行数与触发折叠的最小视觉行数。 */
export const CODE_EXEC_OUTPUT_VISIBLE_LINES = 6
export const CODE_EXEC_OUTPUT_FOLD_MIN_LINES = 9

/** 思考链窄列内等宽字体的典型单行折行宽度（半角列数），用于首帧与服务端静态渲染判定长单行输出。 */
export const CODE_EXEC_WRAP_COLUMNS = 76

export interface CodeExecView {
  wrap: boolean
  codeExpanded: boolean
  outputExpanded: boolean
}

export const DEFAULT_CODE_EXEC_VIEW: CodeExecView = {
  wrap: true,
  codeExpanded: false,
  outputExpanded: false,
}

export interface CodeExecFoldState {
  foldable: boolean
  folded: boolean
  visibleLines: number
  toggleLabel: string
}

const MAX_REMEMBERED_VIEWS = 200
const rememberedViews = new Map<string, CodeExecView>()

function displayColumnsOfLine(line: string): number {
  let width = 0
  for (let index = 0; index < line.length; index++) {
    const code = line.charCodeAt(index)
    width += code === 9 || code > 0x7f ? 2 : 1
  }
  return width
}

/**
 * 估算文本在当前折行策略下占用的视觉行数。
 * 单行超长 JSON（如 `print(r[:1500])`）不含换行符，开启折行后会铺成二十余行，必须按视觉行数触发限高。
 */
export function estimateVisualLineCount(
  text: string,
  wrap: boolean,
  columnsPerLine = CODE_EXEC_WRAP_COLUMNS,
): number {
  if (!text) return 0
  if (!wrap) return codeLineCount(text)
  let total = 0
  let start = 0
  while (start <= text.length) {
    const nextNewline = text.indexOf('\n', start)
    const end = nextNewline === -1 ? text.length : nextNewline
    const width = displayColumnsOfLine(text.slice(start, end))
    total += Math.max(1, Math.ceil(width / columnsPerLine))
    if (nextNewline === -1) break
    start = nextNewline + 1
  }
  return total
}

export function resolveCodeSectionFold({
  code,
  wrap,
  expanded,
}: {
  code: string
  wrap: boolean
  expanded: boolean
}): CodeExecFoldState {
  const logicalLines = codeLineCount(code)
  const visualLines = estimateVisualLineCount(code, wrap)
  const foldable = visualLines > CODE_EXEC_CODE_FOLD_MIN_LINES
  return {
    foldable,
    folded: foldable && !expanded,
    visibleLines: CODE_EXEC_CODE_VISIBLE_LINES,
    toggleLabel: expanded
      ? '收起代码'
      : logicalLines > CODE_EXEC_CODE_FOLD_MIN_LINES
        ? `展开全部 ${logicalLines} 行`
        : '展开完整代码',
  }
}

export function resolveOutputSectionFold({
  output,
  expanded,
}: {
  output: string
  expanded: boolean
}): CodeExecFoldState {
  const logicalLines = codeLineCount(output)
  const visualLines = estimateVisualLineCount(output, true)
  const foldable = visualLines > CODE_EXEC_OUTPUT_FOLD_MIN_LINES
  return {
    foldable,
    folded: foldable && !expanded,
    visibleLines: CODE_EXEC_OUTPUT_VISIBLE_LINES,
    toggleLabel: expanded
      ? '收起输出'
      : logicalLines > CODE_EXEC_OUTPUT_FOLD_MIN_LINES
        ? `展开全部 ${logicalLines} 行`
        : '展开完整输出',
  }
}

export function codeExecViewKey(
  language: string | undefined,
  code: string,
  output: string | undefined,
): string {
  return `${language ?? ''}\u0000${code}\u0000${output ?? ''}`
}

export function rememberedCodeExecView(key: string): CodeExecView {
  return rememberedViews.get(key) ?? DEFAULT_CODE_EXEC_VIEW
}

export function forgetCodeExecView(key: string): void {
  rememberedViews.delete(key)
}

export function rememberCodeExecView(key: string, view: CodeExecView): void {
  rememberedViews.delete(key)
  const isDefault =
    view.wrap === DEFAULT_CODE_EXEC_VIEW.wrap &&
    view.codeExpanded === DEFAULT_CODE_EXEC_VIEW.codeExpanded &&
    view.outputExpanded === DEFAULT_CODE_EXEC_VIEW.outputExpanded
  if (isDefault) return
  rememberedViews.set(key, view)
  if (rememberedViews.size > MAX_REMEMBERED_VIEWS) {
    const oldestKey = rememberedViews.keys().next().value
    if (oldestKey !== undefined) rememberedViews.delete(oldestKey)
  }
}
