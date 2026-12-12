import { useLayoutEffect, useRef } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { clsx } from 'clsx'
import { AlertCircle, ImageOff } from 'lucide-react'
import { textFromContent } from '@shared/util/contentText'
import { answerStopReason } from '@shared/util/runError'
import type { ContentPart } from '@shared/types/domain'
import { AnswerContent, AnswerStopNotice } from '../chat/AnswerContent'
import { isStandaloneAttachment, positionedImagesOf, withCodeImages } from '../chat/answerImages'
import type { MessageCostDisplayDTO, MessageDTO } from '@shared/types/api'
import { getPublicShare, shareAttachmentUrl } from '../api/shares'
import { ImagePreviewTrigger } from '../chat/ImagePreview'
import { FileAttachmentCard } from '../chat/FileAttachmentCard'
import { FileAttachmentIcon } from '../chat/icons'
import { ProcessTrack, type ProcessTrackStatus } from '../chat/ProcessTrack'
import {
  CitationSourcesContext,
  citationSourceMap,
  collectMessageSources,
  type MessageSources,
} from '../chat/citationSources'
import { MessageSourcesButton } from '../chat/MessageSources'
import { liveStepsFromPersisted, persistedReasoningStarted } from '../sse/eventReducer'
import { CopyMessageButton, MessageUsageStats } from '../chat/MessageMeta'
import { MessageTimeLabel } from '../chat/MessageTimeLabel'
import { Spinner } from '../components/ui/Spinner'
import { formatShortDate } from '../lib/format'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { RunInterruptionNotice } from '../chat/RunInterruptionNotice'
import { forceSystemTheme, refreshTheme } from '../lib/theme'
import { resolveSharedDocumentTitle } from './sharedDocumentTitle'

type SharedAttachmentPart = Extract<
  ContentPart,
  { type: 'input_image' | 'input_file' | 'image_result' }
>

const SHARE_HEADER_HEIGHT_CLASS = '[--hc-share-header-height:57px]'
const SHARE_REASONING_STICKY_TOP_CLASS = 'top-[var(--hc-share-header-height)]'
/** 代码块复制按钮吸顶时停在分享页顶栏下方。 */
const SHARE_CODE_STICKY_TOP_CLASS = '[--hc-code-sticky-top:var(--hc-share-header-height)]'

function useShareHeaderHeight(active: boolean) {
  const pageRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLElement>(null)

  useLayoutEffect(() => {
    if (!active) return undefined
    const page = pageRef.current
    const header = headerRef.current
    if (!page || !header) return undefined

    const syncHeaderHeight = () => {
      page.style.setProperty(
        '--hc-share-header-height',
        `${header.getBoundingClientRect().height}px`,
      )
    }

    syncHeaderHeight()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', syncHeaderHeight)
      return () => window.removeEventListener('resize', syncHeaderHeight)
    }

    const observer = new ResizeObserver(syncHeaderHeight)
    observer.observe(header)
    return () => observer.disconnect()
  }, [active])

  return { pageRef, headerRef }
}

function useSystemThemeOnSharePage() {
  useLayoutEffect(() => {
    const releaseThemeOverride = forceSystemTheme()
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const syncSystemTheme = () => refreshTheme()

    mq.addEventListener('change', syncSystemTheme)
    return () => {
      mq.removeEventListener('change', syncSystemTheme)
      releaseThemeOverride()
    }
  }, [])
}

function attachmentParts(content: ContentPart[]): SharedAttachmentPart[] {
  return content.filter(isStandaloneAttachment)
}

/** 属主选择不分享附件时的文字占位卡（快照中 attachment_id 已被剥离为空串）。 */
function ExcludedAttachmentPlaceholder({ part }: { part: SharedAttachmentPart }) {
  const isFile = part.type === 'input_file'
  return (
    <div className="flex items-center gap-2 rounded-xl border border-dashed border-neutral-300 bg-neutral-50/60 px-3 py-2 text-sm text-neutral-400 dark:border-neutral-700 dark:bg-neutral-900/40 dark:text-neutral-500">
      {isFile ? (
        <FileAttachmentIcon className="h-4 w-4 shrink-0 text-[#0285ff]" />
      ) : (
        <ImageOff className="h-4 w-4 shrink-0" />
      )}
      {isFile ? <span className="max-w-[14rem] truncate">{part.filename}</span> : <span>图片</span>}
      <span className="shrink-0 text-xs text-neutral-400/80 dark:text-neutral-600">
        未包含在分享中
      </span>
    </div>
  )
}

/** 分享页不能用私有附件接口，所有附件链接都走带 token 的公开路由。 */
function SharedAttachmentParts({
  content,
  token,
  align = 'start',
}: {
  content: ContentPart[]
  token: string
  align?: 'start' | 'end'
}) {
  const parts = attachmentParts(content)
  if (parts.length === 0) return null

  return (
    <div className={clsx('flex max-w-[85%] flex-wrap gap-2', align === 'end' && 'justify-end')}>
      {parts.map((p, i) => {
        if (!p.attachment_id) {
          return <ExcludedAttachmentPlaceholder key={`excluded-${p.type}-${i}`} part={p} />
        }
        const url = shareAttachmentUrl(token, p.attachment_id)
        if (p.type === 'input_file') {
          return (
            <FileAttachmentCard
              key={`${p.type}-${p.attachment_id}-${i}`}
              filename={p.filename}
              mime={p.mime ?? null}
              byteSize={p.byte_size ?? null}
              href={url}
              data-testid="shared-file-attachment"
            />
          )
        }

        return (
          <ImagePreviewTrigger
            key={`${p.type}-${p.attachment_id}-${i}`}
            src={url}
            alt={p.type === 'image_result' ? '模型生成的图片' : '用户上传的图片'}
            caption={p.type === 'image_result' ? p.revised_prompt : undefined}
            title={p.type === 'image_result' ? p.revised_prompt : undefined}
            className={clsx(
              'overflow-hidden rounded-xl',
              p.type === 'image_result'
                ? 'max-w-full'
                : 'border border-neutral-200 dark:border-neutral-700',
            )}
            imageClassName={clsx(
              'block rounded-xl',
              p.type === 'image_result'
                ? 'max-h-[32rem] max-w-full'
                : 'max-h-44 max-w-[12rem] object-cover',
            )}
          />
        )
      })}
    </div>
  )
}

function SharedMessageMeta({
  m,
  text,
  align,
  showCost,
  costDisplay,
  sources,
}: {
  m: MessageDTO
  text: string
  align: 'start' | 'end'
  showCost: boolean
  costDisplay: MessageCostDisplayDTO
  sources?: MessageSources
}) {
  const modelLabel = m.role === 'assistant' ? (m.modelLabel ?? null) : null
  return (
    <div className={clsx('space-y-1.5', align === 'end' && 'text-right')}>
      <div
        className={clsx(
          'flex flex-wrap items-center gap-1.5 text-neutral-400',
          align === 'end' ? 'justify-end' : 'justify-start',
        )}
      >
        <CopyMessageButton text={text} markdown={m.role === 'assistant'} />
        {sources && <MessageSourcesButton sources={sources} />}
        {modelLabel && <span className="ml-1 text-xs text-neutral-400">{modelLabel}</span>}
        <div className="inline-flex shrink-0 items-center gap-1.5">
          {modelLabel && <span className="text-xs text-neutral-300 dark:text-neutral-600">·</span>}
          <MessageTimeLabel timestamp={m.createdAt} format="datetime" />
        </div>
      </div>
      {m.role === 'assistant' && m.usage && (
        <MessageUsageStats
          usage={m.usage}
          durationMs={m.generationDurationMs}
          costUsd={showCost ? m.costUsd : null}
          costDisplay={costDisplay}
        />
      )}
    </div>
  )
}

function processStatus(m: MessageDTO, text: string): ProcessTrackStatus {
  const stopped =
    m.status === 'interrupted' && m.errorMessage === '已停止生成' && text.trim().length === 0
  return stopped ? 'stopped' : 'completed'
}

export function SharedMessage({
  m,
  token,
  showCost,
  costDisplay,
}: {
  m: MessageDTO
  token: string
  showCost: boolean
  costDisplay: MessageCostDisplayDTO
}) {
  const text = textFromContent(m.content)

  if (m.role === 'user') {
    return (
      <div className="flex flex-col items-end gap-1.5">
        <SharedAttachmentParts content={m.content} token={token} align="end" />
        {text && (
          <div className="max-w-[85%] rounded-2xl bg-neutral-100 px-4 py-2.5 text-[15px] leading-7 whitespace-pre-wrap [overflow-wrap:anywhere] text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100">
            {text}
          </div>
        )}
        <SharedMessageMeta
          m={m}
          text={text}
          align="end"
          showCost={showCost}
          costDisplay={costDisplay}
        />
      </div>
    )
  }

  const images = positionedImagesOf(m.content)
  const steps = withCodeImages(liveStepsFromPersisted(m.processSteps), images, token)
  const stopReason =
    m.status === 'error'
      ? answerStopReason(m.errorDetail?.errorType, m.errorDetail?.errorCode)
      : null
  const sources = collectMessageSources(m.annotations ?? [], steps)
  const reasoningStarted = persistedReasoningStarted(m)
  // 有思考耗时必然已开始思考；耗时未知时也要保留「已思考若干秒」。
  const showProcessTrack = steps.length > 0 || reasoningStarted

  return (
    <CitationSourcesContext.Provider value={citationSourceMap(sources)}>
      <div className="space-y-2">
        {showProcessTrack && (
          <ProcessTrack
            steps={steps}
            status={processStatus(m, text)}
            startedAt={null}
            durationMs={m.reasoningDurationMs}
            reasoningStarted={reasoningStarted}
            answerStarted
            autoExpand={false}
            stickyTopClassName={SHARE_REASONING_STICKY_TOP_CLASS}
          />
        )}
        {m.status === 'interrupted' && m.errorMessage && m.errorMessage !== '已停止生成' && (
          <RunInterruptionNotice
            message={m.errorMessage}
            hasAnswer={
              Boolean(text.trim()) || m.content.some((part) => part.type === 'image_result')
            }
          />
        )}
        <AnswerContent
          text={text}
          annotations={m.annotations ?? []}
          images={images}
          shareToken={token}
        />
        <SharedAttachmentParts content={m.content} token={token} />
        {m.status === 'error' && !stopReason && m.errorMessage && (
          <div className="flex items-start gap-2 rounded-xl bg-red-50 px-3 py-2.5 text-sm text-red-600 dark:bg-red-950/30 dark:text-red-400">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{m.errorMessage}</span>
          </div>
        )}
        {stopReason && (
          <AnswerStopNotice
            reason={stopReason}
            hasAnswer={
              Boolean(text.trim()) || m.content.some((part) => part.type === 'image_result')
            }
          />
        )}
        <SharedMessageMeta
          m={m}
          text={text}
          align="start"
          showCost={showCost}
          costDisplay={costDisplay}
          sources={sources}
        />
      </div>
    </CitationSourcesContext.Provider>
  )
}

export default function SharedChatPage() {
  useSystemThemeOnSharePage()

  const { token } = useParams()
  const {
    data: share,
    isLoading,
    isError,
  } = useQuery({
    queryKey: ['public-share', token],
    queryFn: () => getPublicShare(token!),
    enabled: !!token,
    retry: false,
  })
  useDocumentTitle(resolveSharedDocumentTitle(share?.title, isError))
  const { pageRef, headerRef } = useShareHeaderHeight(Boolean(share))

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center bg-white dark:bg-black">
        <Spinner className="h-6 w-6 text-neutral-400" />
      </div>
    )
  }

  if (isError || !share) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-white px-4 text-center dark:bg-black">
        <h1 className="text-xl font-semibold text-neutral-800 dark:text-neutral-100">
          分享不存在或已失效
        </h1>
        <Link to="/" className="text-sm text-sky-600 hover:underline dark:text-sky-400">
          前往 HappyChat
        </Link>
      </div>
    )
  }

  return (
    <div
      ref={pageRef}
      className={clsx(
        'min-h-full bg-white dark:bg-black',
        SHARE_HEADER_HEIGHT_CLASS,
        SHARE_CODE_STICKY_TOP_CLASS,
      )}
    >
      <header
        ref={headerRef}
        className="sticky top-0 z-30 min-h-[var(--hc-share-header-height)] border-b border-neutral-200 bg-white/90 px-4 py-3 backdrop-blur dark:border-neutral-800 dark:bg-black/90"
      >
        <div className="mx-auto flex max-w-3xl items-center gap-3">
          {share.owner.avatarUrl ? (
            <img src={share.owner.avatarUrl} alt="" className="h-8 w-8 rounded-full object-cover" />
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-semibold text-neutral-900 dark:text-neutral-100">
              {share.title ?? '分享的对话'}
            </div>
            <div className="truncate text-xs text-neutral-400">
              {share.owner.name ? `来自 ${share.owner.name} · ` : ''}
              分享于 {formatShortDate(share.updatedAt)} · {share.messages.length} 条消息
            </div>
          </div>
          <Link
            to="/"
            className="shrink-0 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-sky-400 dark:bg-sky-500 dark:hover:bg-sky-400"
          >
            HappyChat
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-3xl space-y-6 px-4 py-6">
        {share.messages.map((m) => (
          <SharedMessage
            key={m.id}
            m={m}
            token={token!}
            showCost={share.showCost}
            costDisplay={share.messageCostDisplay}
          />
        ))}
      </main>

      <footer className="border-t border-neutral-200 py-6 text-center text-xs text-neutral-400 dark:border-neutral-800">
        本页为只读分享 · 由 HappyChat 生成
      </footer>
    </div>
  )
}
