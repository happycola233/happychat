import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { clsx } from 'clsx'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import { useSiteProfile } from '../hooks/useSiteProfile'
import {
  readableSourceUrl,
  siteDisplayName,
  useCitationSources,
  type CitationSource,
} from './citationSources'
import { SiteIcon } from './SiteIcon'

// 鼠标划过正文时不应频繁弹出：短暂停留才显示，离开后留出移入卡片的时间。
const SHOW_DELAY_MS = 200
const HIDE_DELAY_MS = 150
const VIEWPORT_MARGIN = 8
/**
 * 新出现的胶囊最多等这么久再显示：服务端已缓存的网站信息通常几十毫秒就到，
 * 等它一下，胶囊直接以网站名称与图标出现，而不是先显示主机名再突然变化。
 */
const PROFILE_WAIT_MS = 600
const CARD_GAP = 6

function placeCard(chip: HTMLElement, card: HTMLElement) {
  const anchor = chip.getBoundingClientRect()
  const { width, height } = card.getBoundingClientRect()
  const left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(anchor.left, window.innerWidth - width - VIEWPORT_MARGIN),
  )
  const spaceBelow = window.innerHeight - anchor.bottom - CARD_GAP - VIEWPORT_MARGIN
  const spaceAbove = anchor.top - CARD_GAP - VIEWPORT_MARGIN
  const top =
    spaceBelow >= height || spaceBelow >= spaceAbove
      ? anchor.bottom + CARD_GAP
      : anchor.top - CARD_GAP - height
  card.style.left = `${left}px`
  card.style.top = `${Math.max(VIEWPORT_MARGIN, top)}px`
}

function CitationCardBody({
  sources,
  page,
  onPage,
}: {
  sources: CitationSource[]
  page: number
  onPage: (page: number) => void
}) {
  const source = sources[page]!
  const { data: profile } = useSiteProfile(source.host)
  const location = readableSourceUrl(source.url)
  const pagerButton =
    'rounded-full p-1 text-neutral-500 transition hover:bg-neutral-100 hover:text-neutral-900 disabled:pointer-events-none disabled:opacity-30 dark:text-neutral-400 dark:hover:bg-neutral-700 dark:hover:text-neutral-100'
  return (
    <>
      {sources.length > 1 && (
        <span className="flex items-center justify-between px-1 pb-1">
          <span className="flex items-center gap-0.5">
            <button
              type="button"
              className={pagerButton}
              aria-label="上一个来源"
              disabled={page === 0}
              onClick={() => onPage(page - 1)}
            >
              <ArrowLeft className="h-4 w-4" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              className={pagerButton}
              aria-label="下一个来源"
              disabled={page === sources.length - 1}
              onClick={() => onPage(page + 1)}
            >
              <ArrowRight className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </span>
          <span className="pr-1 text-xs text-neutral-400 tabular-nums dark:text-neutral-500">
            {page + 1}/{sources.length}
          </span>
        </span>
      )}
      <a
        href={source.url}
        target="_blank"
        rel="noreferrer"
        className="block rounded-xl px-2 py-1.5 transition-colors hover:bg-neutral-100/70 dark:hover:bg-neutral-700/50"
      >
        <span className="flex items-center gap-1.5 text-xs text-neutral-500 dark:text-neutral-400">
          <SiteIcon host={source.host} profile={profile} className="h-4 w-4" />
          <span className="truncate">{siteDisplayName(source.host, profile)}</span>
        </span>
        {source.title ? (
          <>
            <span className="mt-1 line-clamp-2 text-sm leading-snug font-medium text-neutral-900 dark:text-neutral-50">
              {source.title}
            </span>
            <span className="mt-1 block truncate text-xs text-neutral-400 dark:text-neutral-500">
              {location}
            </span>
          </>
        ) : (
          <span className="mt-1 line-clamp-2 text-[13px] leading-snug break-all text-neutral-700 dark:text-neutral-300">
            {location}
          </span>
        )}
      </a>
    </>
  )
}

/**
 * 正文里的引用胶囊：显示第一个来源的网站图标与名称，多个来源时附「+N」。
 * 桌面端悬停或键盘聚焦弹出来源卡片，触屏点按先展开卡片；点击胶囊本身打开第一个来源。
 */
export const CitationChip = memo(function CitationChip({ urlList }: { urlList: string }) {
  const sources = useCitationSources(urlList)
  const first = sources[0]
  const { data: profile, isPending: profilePending } = useSiteProfile(first?.host ?? null)
  const [waitedForProfile, setWaitedForProfile] = useState(false)
  const cardId = useId()
  const chipRef = useRef<HTMLAnchorElement>(null)
  const cardRef = useRef<HTMLSpanElement>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pointerTypeRef = useRef('')
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState(0)

  const reposition = useCallback(() => {
    if (chipRef.current && cardRef.current) placeCard(chipRef.current, cardRef.current)
  }, [])
  const cancelTimer = () => clearTimeout(timerRef.current)
  const show = () => {
    cancelTimer()
    const card = cardRef.current
    if (card && !card.matches(':popover-open')) card.showPopover()
  }
  const scheduleShow = () => {
    cancelTimer()
    timerRef.current = setTimeout(show, SHOW_DELAY_MS)
  }
  const scheduleHide = () => {
    cancelTimer()
    timerRef.current = setTimeout(() => {
      if (!chipRef.current?.matches(':focus-visible')) cardRef.current?.hidePopover()
    }, HIDE_DELAY_MS)
  }

  useEffect(() => () => clearTimeout(timerRef.current), [])
  useEffect(() => {
    if (!profilePending) return
    const timer = setTimeout(() => setWaitedForProfile(true), PROFILE_WAIT_MS)
    return () => clearTimeout(timer)
  }, [profilePending])
  useLayoutEffect(() => {
    if (!open) return
    reposition()
    window.addEventListener('scroll', reposition, true)
    window.addEventListener('resize', reposition)
    return () => {
      window.removeEventListener('scroll', reposition, true)
      window.removeEventListener('resize', reposition)
    }
  }, [open, page, reposition])

  const siteName = first ? siteDisplayName(first.host, profile) : ''
  // 超时后先显示主机名，之后换成网站名称时淡入，首次出现的名称不重复播放。
  const [initialSiteName] = useState(siteName)
  const label = useMemo(
    () =>
      sources.length > 1 ? `来源：${siteName} 等 ${sources.length} 个网页` : `来源：${siteName}`,
    [siteName, sources.length],
  )

  if (!first) return null

  return (
    <>
      <a
        ref={chipRef}
        href={first.url}
        target="_blank"
        rel="noreferrer"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={cardId}
        className={clsx(
          // 行高保持常规值，截断容器才不会裁掉 y、p 等字母的下伸部分。
          // align-middle 按西文 x-height 居中，比中文字形中心低约 0.11em，上移 0.16em（胶囊字号为正文的 0.7）对齐。
          'hc-citation-chip relative -top-[0.16em] mr-[0.1em] ml-[0.55em] inline-flex max-w-[14em] items-center gap-[0.3em] rounded-full bg-neutral-100 py-[0.1em] pr-[0.65em] pl-[0.25em] align-middle text-[0.7em] leading-[1.45] font-normal whitespace-nowrap text-neutral-500 no-underline transition-[color,background-color,opacity] duration-200 hover:bg-neutral-200 hover:text-neutral-800 motion-reduce:transition-none dark:bg-neutral-800 dark:text-neutral-400 dark:hover:bg-neutral-700 dark:hover:text-neutral-100',
          profilePending && !waitedForProfile && 'opacity-0',
        )}
        onPointerDown={(event) => {
          pointerTypeRef.current = event.pointerType
        }}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') scheduleShow()
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') scheduleHide()
        }}
        onFocus={(event) => {
          if (event.currentTarget.matches(':focus-visible')) show()
        }}
        onBlur={scheduleHide}
        onClick={(event) => {
          // 触屏没有悬停：第一次点按先展开卡片，卡片里再选择要打开的网页。
          if (pointerTypeRef.current && pointerTypeRef.current !== 'mouse' && !open) {
            event.preventDefault()
            show()
          }
          pointerTypeRef.current = ''
        }}
      >
        <SiteIcon host={first.host} profile={profile} className="h-[1.3em] w-[1.3em]" />
        <span
          key={siteName}
          className={clsx(
            'min-w-0 truncate',
            siteName !== initialSiteName && 'hc-citation-label-in',
          )}
        >
          {siteName}
        </span>
        {sources.length > 1 && (
          <span className="shrink-0 text-neutral-400 tabular-nums dark:text-neutral-500">
            +{sources.length - 1}
          </span>
        )}
      </a>
      {/* 原生浮层负责 Esc、外点关闭与顶层绘制，不会被聊天滚动区或代码块裁切。
          胶囊位于段落内，浮层用 span 保持合法的 HTML 嵌套。 */}
      <span
        ref={cardRef}
        id={cardId}
        popover="auto"
        role="dialog"
        aria-label="引用来源"
        onToggle={(event) => {
          const nextOpen = event.newState === 'open'
          setOpen(nextOpen)
          if (!nextOpen) cancelTimer()
        }}
        onPointerEnter={cancelTimer}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') scheduleHide()
        }}
        className="fixed inset-auto m-0 w-[min(18.5rem,calc(100vw-1rem))] rounded-2xl border border-neutral-200 bg-white p-1.5 text-left text-base font-normal shadow-lg dark:border-neutral-700 dark:bg-neutral-800"
      >
        {open && <CitationCardBody sources={sources} page={page} onPage={setPage} />}
      </span>
    </>
  )
})
