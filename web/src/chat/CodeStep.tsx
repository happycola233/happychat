import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { clsx } from 'clsx'
import { AlertCircle, Check } from 'lucide-react'
import type { CodeExecution } from '@shared/types/domain'
import { copyToClipboard } from '../lib/clipboard'
import type { LiveCodeStep } from '../sse/eventReducer'
import { toast } from '../store/toast'
import {
  CODE_EXEC_CODE_VISIBLE_LINES,
  CODE_EXEC_OUTPUT_VISIBLE_LINES,
  codeExecViewKey,
  forgetCodeExecView,
  rememberCodeExecView,
  rememberedCodeExecView,
  resolveCodeSectionFold,
  resolveOutputSectionFold,
} from './codeExecView'
import type { CodeExecView } from './codeExecView'
import { formatCodeLanguageLabel, highlightCodeNodes } from './codeHighlight'
import {
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  TerminalIcon,
  TextOverflowIcon,
  TextWrapIcon,
} from './icons'

/**
 * 过程轨中的一次服务端代码执行：
 * 代码与终端输出收纳在同一个轻量执行单元内，默认自动折行并对超长代码/输出限高渐隐，
 * 避免双卡片、重复顶栏和横向原生滚动条打断思考链阅读节奏。
 */

const EXEC_TOOL_BUTTON_CLASS =
  'inline-flex h-6 w-6 items-center justify-center rounded-md text-neutral-400 transition hover:bg-black/[0.055] hover:text-neutral-800 focus-visible:ring-2 focus-visible:ring-neutral-400 focus-visible:outline-none dark:text-neutral-500 dark:hover:bg-white/[0.08] dark:hover:text-neutral-100'

const EXEC_FOLD_BUTTON_CLASS =
  'flex w-full items-center justify-center gap-1 py-1.5 text-[11.5px] leading-4 font-medium text-neutral-500 transition-colors hover:bg-black/[0.028] hover:text-neutral-800 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-neutral-400 focus-visible:outline-none dark:text-neutral-400 dark:hover:bg-white/[0.035] dark:hover:text-neutral-100'

const CODE_FOLD_STYLE = {
  '--hc-exec-fold-lines': CODE_EXEC_CODE_VISIBLE_LINES,
} as CSSProperties

const OUTPUT_FOLD_STYLE = {
  '--hc-exec-fold-lines': CODE_EXEC_OUTPUT_VISIBLE_LINES,
} as CSSProperties

function stepTitleOf(language: string | undefined, running: boolean): string {
  const normalized = language?.trim().toLowerCase()
  if (normalized === 'diff') return running ? '正在修改文件' : '文件变更'
  if (!normalized) return running ? '正在运行代码' : '运行代码'
  const label = formatCodeLanguageLabel(normalized, '代码')
  return running ? `正在运行 ${label}` : `运行 ${label}`
}

function formatFailure(execution: Pick<CodeExecution, 'failed' | 'error'>): string | null {
  if (execution.error && execution.error !== 'error') {
    return `运行失败（${execution.error}）`
  }
  return execution.failed || execution.error ? '运行失败' : null
}

export function CodeStepIcon() {
  return <TerminalIcon className="h-4 w-4 shrink-0" />
}

export function CodeStepContent({ step }: { step: LiveCodeStep }) {
  const { execution } = step
  const failure = formatFailure(execution)

  const cardRef = useRef<HTMLDivElement>(null)
  const outputSectionRef = useRef<HTMLDivElement>(null)
  const collapseTargetRef = useRef<{ element: HTMLElement; anchorTop: number } | null>(null)
  const rememberedKeyRef = useRef<string | null>(null)
  const baseId = useId()

  const viewKey = codeExecViewKey(execution.language, execution.code, execution.output)
  const [view, setView] = useState<CodeExecView>(() => rememberedCodeExecView(viewKey))
  const [copiedTarget, setCopiedTarget] = useState<'code' | 'output' | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    const previousKey = rememberedKeyRef.current
    if (previousKey !== null && previousKey !== viewKey) forgetCodeExecView(previousKey)
    rememberedKeyRef.current = viewKey
    rememberCodeExecView(viewKey, view)
  }, [view, viewKey])

  // 收起很长的代码或输出后，若所在区块顶部已滚出可视区上方，则将视口拉回该区块起点。
  useLayoutEffect(() => {
    const pending = collapseTargetRef.current
    collapseTargetRef.current = null
    if (!pending) return
    if (pending.element.getBoundingClientRect().top < Math.max(56, pending.anchorTop) - 1) {
      pending.element.scrollIntoView({ block: 'start', behavior: 'instant' })
    }
  }, [view.codeExpanded, view.outputExpanded])

  const highlightedCode = useMemo(
    () => highlightCodeNodes(execution.code, execution.language),
    [execution.code, execution.language],
  )

  // 代码随调用参数稍后到达。Responses 也允许源码为空，此时仍展示已返回的日志。
  if (!execution.code && !execution.output) {
    if (step.status === 'running') {
      return (
        <span className="hc-search-skeleton" role="status" aria-label="正在运行代码">
          <span className="sr-only">正在运行代码</span>
        </span>
      )
    }
    return (
      <span
        className={clsx(
          'block text-[13px] leading-6',
          failure ? 'text-red-500 dark:text-red-400' : 'text-neutral-500 dark:text-neutral-400',
        )}
      >
        {failure ?? '运行代码'}
      </span>
    )
  }

  const stepTitle = stepTitleOf(execution.language, step.status === 'running')
  const wrapLabel = view.wrap ? '取消自动换行' : '自动换行'
  const codeFold = resolveCodeSectionFold({
    code: execution.code,
    wrap: view.wrap,
    expanded: view.codeExpanded,
  })
  const outputText = execution.output ?? ''
  const hasOutput = outputText.length > 0
  const outputFold = resolveOutputSectionFold({
    output: outputText,
    expanded: view.outputExpanded,
  })
  const codePreId = `${baseId}-code`
  const outputPreId = `${baseId}-output`

  const copyText = (text: string, target: 'code' | 'output') => {
    void copyToClipboard(text).then((ok) => {
      if (!ok) {
        toast.error('复制失败')
        return
      }
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      setCopiedTarget(target)
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopiedTarget(null)
      }, 1500)
    })
  }

  const toggleWrap = () => setView((current) => ({ ...current, wrap: !current.wrap }))

  const toggleCodeExpanded = () => {
    if (view.codeExpanded && cardRef.current) {
      collapseTargetRef.current = {
        element: cardRef.current,
        anchorTop: cardRef.current.getBoundingClientRect().top,
      }
    }
    setView((current) => ({ ...current, codeExpanded: !current.codeExpanded }))
  }

  const toggleOutputExpanded = () => {
    if (view.outputExpanded && outputSectionRef.current) {
      collapseTargetRef.current = {
        element: outputSectionRef.current,
        anchorTop: outputSectionRef.current.getBoundingClientRect().top,
      }
    }
    setView((current) => ({ ...current, outputExpanded: !current.outputExpanded }))
  }

  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-2 text-[13px] leading-6 text-neutral-500 dark:text-neutral-400">
        <span className={clsx('truncate', step.status === 'running' && 'hc-reasoning-shimmer')}>
          {stepTitle}
        </span>
      </div>

      <div
        ref={cardRef}
        className="hc-code-block hc-code-exec group/exec relative mt-1 overflow-hidden rounded-xl"
      >
        {execution.code && (
          <div className="relative">
            <div className="absolute top-1.5 right-2 z-10 flex items-center gap-0.5 rounded-md bg-[#f8f8f9]/90 p-0.5 backdrop-blur-xs transition-opacity duration-150 group-focus-within/exec:opacity-100 group-hover/exec:opacity-100 dark:bg-[#111214]/90 [@media(hover:hover)]:opacity-65">
              <button
                type="button"
                onClick={toggleWrap}
                aria-label={wrapLabel}
                aria-pressed={view.wrap}
                title={wrapLabel}
                className={EXEC_TOOL_BUTTON_CLASS}
              >
                {view.wrap ? (
                  <TextOverflowIcon className="h-3.5 w-3.5" />
                ) : (
                  <TextWrapIcon className="h-3.5 w-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => copyText(execution.code, 'code')}
                aria-label="复制代码"
                title="复制代码"
                className={EXEC_TOOL_BUTTON_CLASS}
              >
                {copiedTarget === 'code' ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <CopyIcon className="h-3.5 w-3.5" />
                )}
              </button>
            </div>

            <pre
              id={codeFold.foldable ? codePreId : undefined}
              style={codeFold.folded ? CODE_FOLD_STYLE : undefined}
              className={clsx(
                'pt-2.5 pr-16 pl-3 font-mono text-xs leading-5',
                codeFold.foldable ? 'pb-1.5' : 'pb-2.5',
                view.wrap
                  ? 'whitespace-pre-wrap [overflow-wrap:anywhere]'
                  : 'hc-scrollbar overflow-x-auto whitespace-pre',
                codeFold.folded && 'hc-code-exec-folded',
              )}
            >
              <code className="hljs">{highlightedCode}</code>
            </pre>
          </div>
        )}

        {codeFold.foldable && (
          <button
            type="button"
            onClick={toggleCodeExpanded}
            aria-expanded={view.codeExpanded}
            aria-controls={codePreId}
            className={EXEC_FOLD_BUTTON_CLASS}
          >
            {view.codeExpanded ? (
              <ChevronUpIcon className="h-3.5 w-3.5" />
            ) : (
              <ChevronDownIcon className="h-3.5 w-3.5" />
            )}
            <span>{codeFold.toggleLabel}</span>
          </button>
        )}

        {hasOutput && (
          <div
            ref={outputSectionRef}
            className={clsx(
              'hc-code-exec-output group/output',
              failure && 'hc-code-exec-output-error',
            )}
          >
            <div className="flex h-6 items-center justify-between gap-2 px-3 pt-1">
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] leading-4">
                <span className="shrink-0 font-medium text-neutral-500 dark:text-neutral-400">
                  输出
                </span>
                {failure && (
                  <>
                    <span aria-hidden="true" className="text-neutral-300 dark:text-neutral-600">
                      ·
                    </span>
                    <span className="truncate font-medium text-red-600 dark:text-red-400">
                      {failure}
                    </span>
                  </>
                )}
              </div>
              <button
                type="button"
                onClick={() => copyText(outputText, 'output')}
                aria-label="复制输出"
                title="复制输出"
                className={clsx(
                  EXEC_TOOL_BUTTON_CLASS,
                  'h-5 w-5 transition-opacity duration-150 group-focus-within/output:opacity-100 group-hover/output:opacity-100 [@media(hover:hover)]:opacity-60',
                )}
              >
                {copiedTarget === 'output' ? (
                  <Check className="h-3 w-3" />
                ) : (
                  <CopyIcon className="h-3 w-3" />
                )}
              </button>
            </div>
            <pre
              id={outputFold.foldable ? outputPreId : undefined}
              style={outputFold.folded ? OUTPUT_FOLD_STYLE : undefined}
              className={clsx(
                'px-3 pt-0.5 font-mono text-xs leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]',
                outputFold.foldable ? 'pb-1.5' : 'pb-2.5',
                failure
                  ? 'text-red-700/90 dark:text-red-300/90'
                  : 'text-neutral-600 dark:text-neutral-300',
                outputFold.folded && 'hc-code-exec-folded',
              )}
            >
              {outputText}
            </pre>
            {outputFold.foldable && (
              <button
                type="button"
                onClick={toggleOutputExpanded}
                aria-expanded={view.outputExpanded}
                aria-controls={outputPreId}
                className={EXEC_FOLD_BUTTON_CLASS}
              >
                {view.outputExpanded ? (
                  <ChevronUpIcon className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDownIcon className="h-3.5 w-3.5" />
                )}
                <span>{outputFold.toggleLabel}</span>
              </button>
            )}
          </div>
        )}

        {!hasOutput && failure && (
          <div className="hc-code-exec-output hc-code-exec-output-error flex items-center gap-1.5 px-3 py-1.5 text-xs leading-5 text-red-600 dark:text-red-400">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{failure}</span>
          </div>
        )}
      </div>
    </div>
  )
}
