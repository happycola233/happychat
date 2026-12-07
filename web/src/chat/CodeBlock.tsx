import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { clsx } from 'clsx'
import { Check, Code2 } from 'lucide-react'
import { copyToClipboard } from '../lib/clipboard'
import { toast } from '../store/toast'
import {
  CODE_FOLD_VISIBLE_LINES,
  codeBlockViewKey,
  codeLineCount,
  forgetCodeBlockView,
  isCodeFoldable,
  rememberCodeBlockView,
  rememberedCodeBlockView,
  resolveCodeFold,
} from './codeBlockView'
import type { CodeBlockView } from './codeBlockView'
import { ChevronDownIcon, ChevronUpIcon, CopyIcon, TextOverflowIcon, TextWrapIcon } from './icons'
import type { MarkdownVariant } from './Markdown'

const CODE_TOOL_BUTTON_CLASS =
  'rounded-md p-1 text-neutral-500 transition hover:bg-neutral-200 hover:text-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-700 dark:hover:text-white'

const FOLD_STYLE = { '--hc-code-fold-lines': CODE_FOLD_VISIBLE_LINES } as CSSProperties

interface CodeBlockFrameProps {
  /** react-markdown 交给 `pre` 的子节点（已高亮的 `<code>`）。 */
  children?: ReactNode
  variant: MarkdownVariant
  /** 顶栏展示的语言名。 */
  languageLabel: string
  /** 代码围栏上的语言 id，与源码一起区分要记住的显示选择。 */
  languageId: string | null
  source: string
  /** 代码块仍在生成（围栏未闭合）。 */
  growing: boolean
}

/** 横向溢出才需要换行按钮；换行开启后内容不再溢出，按钮依靠 view.wrap 保持显示。 */
function hasHorizontalOverflow(pre: HTMLPreElement): boolean {
  return pre.scrollWidth > pre.clientWidth + 1
}

export function CodeBlockFrame({
  children,
  variant,
  languageLabel,
  languageId,
  source,
  growing,
}: CodeBlockFrameProps) {
  const blockRef = useRef<HTMLDivElement>(null)
  const preRef = useRef<HTMLPreElement>(null)
  const controlsSlotRef = useRef<HTMLDivElement>(null)
  const collapseAnchorTopRef = useRef<number | null>(null)
  const rememberedKeyRef = useRef<string | null>(null)
  const preId = useId()
  const viewKey = codeBlockViewKey(languageId, source)
  const [view, setView] = useState<CodeBlockView>(() => rememberedCodeBlockView(viewKey))
  const [overflowing, setOverflowing] = useState(false)
  const [copied, setCopied] = useState(false)

  // 思考区代码块位于可折叠的过程轨内，不再叠加一层折叠。
  const foldEnabled = variant === 'message'
  const lineCount = codeLineCount(source)
  const foldable = foldEnabled && isCodeFoldable(lineCount, growing)
  const fold = foldEnabled
    ? resolveCodeFold({ lineCount, growing, expanded: view.expanded })
    : 'none'

  useEffect(() => {
    // 生成中源码每次增量都会换键：移走旧键，只为最新源码保留一条记录。
    const previousKey = rememberedKeyRef.current
    if (previousKey !== null && previousKey !== viewKey) forgetCodeBlockView(previousKey)
    rememberedKeyRef.current = viewKey
    rememberCodeBlockView(viewKey, view)
  }, [view, viewKey])

  // 生成中折叠为固定高度后 ResizeObserver 不再触发，因此每次源码或显示方式变化后都在这里重新测量。
  useLayoutEffect(() => {
    const pre = preRef.current
    if (!pre) return
    setOverflowing(hasHorizontalOverflow(pre))
    if (fold === 'tail') pre.scrollTop = pre.scrollHeight
    else if (fold === 'head') pre.scrollTop = 0
  }, [fold, source, view.wrap])

  useEffect(() => {
    const pre = preRef.current
    if (!pre) return
    const observer = new ResizeObserver(() => setOverflowing(hasHorizontalOverflow(pre)))
    observer.observe(pre)
    return () => observer.disconnect()
  }, [])

  // 在长代码中途点「收起」，代码块大幅缩短，视口会直接落到后面的内容。
  // 若代码块顶部因此跑到原顶栏位置之上，就把它滚回吸顶位置，收起后的预览和按钮仍在原处。
  useLayoutEffect(() => {
    const anchorTop = collapseAnchorTopRef.current
    collapseAnchorTopRef.current = null
    const block = blockRef.current
    if (anchorTop === null || !block) return
    if (block.getBoundingClientRect().top < anchorTop - 1) {
      block.scrollIntoView({ block: 'start', behavior: 'instant' })
    }
  }, [view.expanded])

  const toggleExpanded = () => {
    if (view.expanded) {
      collapseAnchorTopRef.current = controlsSlotRef.current?.getBoundingClientRect().top ?? null
    }
    setView((current) => ({ ...current, expanded: !current.expanded }))
  }
  const toggleWrap = () => setView((current) => ({ ...current, wrap: !current.wrap }))
  const copy = () => {
    void copyToClipboard(preRef.current?.textContent ?? '').then((ok) => {
      if (!ok) {
        toast.error('复制失败')
        return
      }
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }

  const expandLabel = view.expanded ? '收起代码' : '展开代码'
  const wrapLabel = view.wrap ? '取消自动换行' : '自动换行'

  return (
    // overflow-clip 只裁圆角、不建滚动容器，工具按钮的 sticky 才能相对外层滚动区生效。
    <div
      ref={blockRef}
      className={clsx(
        'hc-code-block relative overflow-clip rounded-[1.35rem] bg-neutral-100 text-neutral-950 dark:bg-neutral-800 dark:text-neutral-50',
        variant === 'reasoning' ? 'hc-code-block-compact my-2' : 'my-4',
      )}
    >
      <div className="hc-code-block-header flex items-center gap-1.5 pt-1.5 pr-28 pl-4 text-xs font-medium">
        <Code2 className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{languageLabel}</span>
      </div>
      {/* 工具按钮挂在紧随顶栏的零高度轨道上：顶栏滚出视口后，按钮仍停在代码块可视区顶部。 */}
      <div
        className={clsx('hc-code-copy-rail', variant === 'message' && 'hc-code-copy-rail-sticky')}
      >
        <div
          ref={controlsSlotRef}
          className="hc-code-copy-slot pointer-events-none absolute right-4 bottom-0 flex items-center pt-1.5"
        >
          <div className="pointer-events-auto flex items-center gap-0.5 rounded-md bg-neutral-100 dark:bg-neutral-800">
            {foldable && (
              <button
                type="button"
                onClick={toggleExpanded}
                className={CODE_TOOL_BUTTON_CLASS}
                aria-expanded={view.expanded}
                aria-controls={preId}
                aria-label={expandLabel}
                title={expandLabel}
              >
                {view.expanded ? (
                  <ChevronUpIcon className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDownIcon className="h-3.5 w-3.5" />
                )}
              </button>
            )}
            {(overflowing || view.wrap) && (
              <button
                type="button"
                onClick={toggleWrap}
                className={CODE_TOOL_BUTTON_CLASS}
                aria-label={wrapLabel}
                title={wrapLabel}
              >
                {view.wrap ? (
                  <TextOverflowIcon className="h-3.5 w-3.5" />
                ) : (
                  <TextWrapIcon className="h-3.5 w-3.5" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={copy}
              className={CODE_TOOL_BUTTON_CLASS}
              aria-label="复制代码"
              title="复制代码"
            >
              {copied ? <Check className="h-3.5 w-3.5" /> : <CopyIcon className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
      </div>
      <pre
        ref={preRef}
        // 只有可折叠时才有按钮引用它，短代码不输出多余的 id。
        id={foldable ? preId : undefined}
        data-fold={fold === 'none' ? undefined : fold}
        style={fold === 'none' ? undefined : FOLD_STYLE}
        className={clsx(
          'overflow-x-auto px-4 pt-3 font-mono',
          view.wrap && 'whitespace-pre-wrap [overflow-wrap:anywhere]',
          fold === 'none' ? 'hc-scrollbar' : 'hc-code-folded',
          variant === 'reasoning' ? 'pb-4 text-xs leading-5' : 'pb-5 text-[13px] leading-5',
        )}
      >
        {children}
      </pre>
      {fold === 'head' && (
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={false}
          aria-controls={preId}
          className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-white py-1 pr-3 pl-2 text-xs font-medium text-neutral-600 shadow-sm ring-1 ring-neutral-200 transition hover:text-neutral-950 dark:bg-neutral-700 dark:text-neutral-200 dark:ring-neutral-600 dark:hover:text-white"
        >
          <ChevronDownIcon className="h-4 w-4" />
          展开全部 {lineCount} 行
        </button>
      )}
    </div>
  )
}
