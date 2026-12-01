import { useId, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { useAnchoredPopoverPosition } from '../hooks/useAnchoredPopoverPosition'
import { useSiteProfile } from '../hooks/useSiteProfile'
import {
  readableSourceUrl,
  siteDisplayName,
  type CitationSource,
  type MessageSources,
} from './citationSources'
import { SiteIcon } from './SiteIcon'

const PANEL_WIDTH = 336
const STACKED_ICON_COUNT = 3

function StackedSiteIcon({ source }: { source: CitationSource }) {
  const { data: profile } = useSiteProfile(source.host)
  return (
    <SiteIcon
      host={source.host}
      profile={profile}
      className="h-4 w-4 ring-2 ring-white dark:ring-black"
    />
  )
}

function SourceRow({ source }: { source: CitationSource }) {
  const { data: profile } = useSiteProfile(source.host)
  const location = readableSourceUrl(source.url)
  return (
    <li>
      <a
        href={source.url}
        target="_blank"
        rel="noreferrer"
        className="block rounded-xl px-2.5 py-1.5 transition-colors hover:bg-neutral-100/80 dark:hover:bg-neutral-800"
      >
        <span className="flex items-center gap-1.5 text-xs text-neutral-500 dark:text-neutral-400">
          <SiteIcon host={source.host} profile={profile} className="h-3.5 w-3.5" />
          <span className="truncate">{siteDisplayName(source.host, profile)}</span>
        </span>
        {source.title ? (
          <>
            <span className="mt-0.5 line-clamp-2 text-[13px] leading-snug font-medium text-neutral-900 dark:text-neutral-50">
              {source.title}
            </span>
            <span className="mt-0.5 block truncate text-[11px] text-neutral-400 dark:text-neutral-500">
              {location}
            </span>
          </>
        ) : (
          // 检索结果只有网址时直接显示地址，长路径换行而不是撑出面板。
          <span className="mt-0.5 line-clamp-2 text-xs leading-snug break-all text-neutral-700 dark:text-neutral-300">
            {location}
          </span>
        )}
      </a>
    </li>
  )
}

function SourceSection({ title, sources }: { title: string | null; sources: CitationSource[] }) {
  if (!sources.length) return null
  return (
    <section>
      {title && (
        <h4 className="px-2.5 pt-2 pb-1 text-xs font-medium text-neutral-400 dark:text-neutral-500">
          {title}
        </h4>
      )}
      <ul>
        {sources.map((source) => (
          <SourceRow key={source.url} source={source} />
        ))}
      </ul>
    </section>
  )
}

/**
 * 回答操作栏里的「来源」：叠放前几个网站图标，点开列出去重后的全部来源，
 * 引用到的网页在前，检索读到但没有引用的网页归入「更多」。
 */
export function MessageSourcesButton({ sources }: { sources: MessageSources }) {
  const id = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const position = useAnchoredPopoverPosition(open, triggerRef, panelRef, PANEL_WIDTH, 'start')
  const all = [...sources.cited, ...sources.more]
  if (!all.length) return null
  const bothSections = sources.cited.length > 0 && sources.more.length > 0

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="message-sources"
        className="inline-flex h-8 items-center gap-1.5 rounded-full px-2 text-xs text-neutral-500 transition hover:bg-neutral-100 hover:text-neutral-800 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
      >
        <span className="flex -space-x-1.5" aria-hidden="true">
          {all.slice(0, STACKED_ICON_COUNT).map((source) => (
            <StackedSiteIcon key={source.url} source={source} />
          ))}
        </span>
        来源
      </button>
      <div
        id={id}
        ref={panelRef}
        popover="auto"
        role="dialog"
        aria-labelledby={`${id}-title`}
        onToggle={(event) => setOpen(event.newState === 'open')}
        style={{ ...position, visibility: open && position ? 'visible' : 'hidden' }}
        className="fixed inset-auto m-0 flex flex-col overflow-hidden rounded-2xl border-0 bg-white p-0 text-left font-normal text-neutral-700 shadow-lg ring-1 ring-black/10 dark:bg-neutral-900 dark:text-neutral-200 dark:ring-white/10"
      >
        <div className="flex shrink-0 items-center gap-2 px-4 pt-3 pb-1">
          <h3
            id={`${id}-title`}
            className="text-sm font-medium text-neutral-900 dark:text-neutral-100"
          >
            来源
          </h3>
          <span className="text-xs text-neutral-400 tabular-nums dark:text-neutral-500">
            {all.length}
          </span>
          <button
            type="button"
            popoverTarget={id}
            popoverTargetAction="hide"
            aria-label="关闭来源"
            className="-mr-1.5 ml-auto inline-flex size-7 items-center justify-center rounded-md text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        </div>
        {open && (
          <div className="hc-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-2">
            <SourceSection title={bothSections ? '引用' : null} sources={sources.cited} />
            <SourceSection title={bothSections ? '更多' : null} sources={sources.more} />
          </div>
        )}
      </div>
    </>
  )
}
