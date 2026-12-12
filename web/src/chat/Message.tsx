import { useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { MessageCostDisplayDTO, MessageDTO } from '@shared/types/api'
import type { UrlCitation } from '@shared/types/domain'
import { AnswerContent, AnswerStopNotice } from './AnswerContent'
import { GoogleSearchSuggestions } from './GoogleSearchSuggestions'
import { isStandaloneImage, positionedImagesOf, withCodeImages } from './answerImages'
import { incompleteRunMessage } from '@shared/util/incompleteRun'
import { answerStopReason } from '@shared/util/runError'
import {
  liveStepsFromPersisted,
  persistedReasoningStarted,
  type LiveMessage,
} from '../sse/eventReducer'
import { useModels } from '../hooks/useModels'
import { useSettings } from '../store/settings'
import { PendingReplyIndicator, UserMessageBody } from './MessageContent'
import { textFromContent } from './contentText'
import { ProcessTrack, type ProcessTrackStatus } from './ProcessTrack'
import { AttachmentParts } from './Attachments'
import { CopyMessageButton, MessageIconButton, MessageUsageStats } from './MessageMeta'
import { MessageTimeLabel } from './MessageTimeLabel'
import type { ImageEditSource } from './imageSource'
import { ProgressiveImageStage } from './ProgressiveImageStage'
import { RetryStatus } from './RetryStatus'
import { RunErrorNotice } from './RunErrorNotice'
import { RunInterruptionNotice } from './RunInterruptionNotice'
import { attachmentDraftsFromContent } from './attachmentDraft'
import { MessageEditForm, type MessageEditSubmit } from './MessageEditForm'
import type { AttachmentInputSupport } from './attachmentInput'
import { BranchConversationIcon, EditIcon, RetryMessageIcon } from './icons'
import { CitationSourcesContext, citationSourceMap, collectMessageSources } from './citationSources'
import { MessageSourcesButton } from './MessageSources'

export interface BranchInfo {
  index: number
  total: number
  siblings: MessageDTO[]
  onSelect: (messageId: string) => void
}

interface Props {
  message: MessageDTO
  live?: LiveMessage
  branch?: BranchInfo
  busy?: boolean
  onEdit?: (input: MessageEditSubmit) => Promise<boolean>
  editAttachmentSupport?: AttachmentInputSupport
  onRegenerate?: () => void
  onCreateBranch?: () => void
  creatingBranch?: boolean
  onUseImageSource?: (source: ImageEditSource) => void
  /** 打开当前对话的上下文优化；新对话尚未创建时不提供。 */
  onOpenContextSettings?: () => void
  costDisplay?: MessageCostDisplayDTO
}

function BranchSwitch({ branch }: { branch: BranchInfo }) {
  const go = (delta: number) => {
    const next = branch.index + delta
    const target = branch.siblings[next]
    if (target) branch.onSelect(target.id)
  }
  return (
    <div className="flex items-center text-xs text-neutral-400">
      <button
        onClick={() => go(-1)}
        disabled={branch.index <= 0}
        className="rounded p-0.5 disabled:opacity-30"
        aria-label="上一个分支"
      >
        <ChevronLeft className="h-3.5 w-3.5" />
      </button>
      <span className="tabular-nums">
        {branch.index + 1} / {branch.total}
      </span>
      <button
        onClick={() => go(1)}
        disabled={branch.index >= branch.total - 1}
        className="rounded p-0.5 disabled:opacity-30"
        aria-label="下一个分支"
      >
        <ChevronRight className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

const NO_ANNOTATIONS: readonly UrlCitation[] = []

export function Message({
  message,
  live,
  branch,
  busy,
  onEdit,
  editAttachmentSupport,
  onRegenerate,
  onCreateBranch,
  creatingBranch,
  onUseImageSource,
  onOpenContextSettings,
  costDisplay,
}: Props) {
  const [editing, setEditing] = useState(false)
  const [lastImageLive, setLastImageLive] = useState<LiveMessage | null>(null)
  useEffect(() => {
    if (live) setLastImageLive(live.imageStatus || live.imageGenerations.length ? live : null)
  }, [live])
  const showMessageTime = useSettings((s) => s.preferences.showMessageTime)
  const messageTimeFormat = useSettings((s) => s.preferences.messageTimeFormat)
  const showModelLabel = useSettings((s) => s.preferences.showModelLabel)
  const showUsageStats = useSettings((s) => s.preferences.showUsageStats)
  const defaultExpandReasoning = useSettings((s) => s.preferences.defaultExpandReasoning)
  const models = useModels().data
  const modelName =
    message.modelLabel ?? models?.find((m) => m.id === message.modelId)?.displayName ?? null
  const images = useMemo(
    () => (live ? (live.positionedImages ?? []) : positionedImagesOf(message.content)),
    [live, message.content],
  )
  const steps = useMemo(
    () =>
      withCodeImages(live?.processSteps ?? liveStepsFromPersisted(message.processSteps), images),
    [live?.processSteps, message.processSteps, images],
  )
  const annotations: readonly UrlCitation[] = live
    ? live.annotations
    : (message.annotations ?? NO_ANNOTATIONS)
  const sources = useMemo(() => collectMessageSources(annotations, steps), [annotations, steps])
  const sourceMap = useMemo(() => citationSourceMap(sources), [sources])

  if (message.role === 'user') {
    const text = textFromContent(message.content)
    if (editing && onEdit) {
      return (
        <MessageEditForm
          initialText={text}
          initialAttachments={attachmentDraftsFromContent(message.content)}
          {...editAttachmentSupport}
          onCancel={() => setEditing(false)}
          onSubmit={onEdit}
        />
      )
    }
    return (
      <div className="group flex flex-col items-end gap-1.5">
        <UserMessageBody content={message.content} />
        <div className="flex items-center gap-1.5">
          <div className="flex items-center gap-1">
            {branch && branch.total > 1 && <BranchSwitch branch={branch} />}
            <CopyMessageButton text={text} />
            {onEdit && (
              <MessageIconButton
                title="编辑"
                disabled={busy}
                onClick={() => {
                  setEditing(true)
                }}
              >
                <EditIcon className="h-[18px] w-[18px]" />
              </MessageIconButton>
            )}
          </div>
          {showMessageTime && (
            <MessageTimeLabel timestamp={message.createdAt} format={messageTimeFormat} />
          )}
        </div>
      </div>
    )
  }

  // assistant
  // 只有正在推流时隐藏操作区。失败、以及没有 live 的卡住 streaming 仍要露出
  // 分支切换和重试，否则重新生成失败后用户无法回到并未被覆盖的上一轮回复。
  const liveStreaming = live?.status === 'streaming'
  const streaming = live ? liveStreaming : message.status === 'streaming'
  const text = live ? live.text : textFromContent(message.content)
  const error =
    live?.error ?? (message.status === 'error' ? (message.errorMessage ?? '生成失败') : null)
  const errorDetail = live?.error ? live.errorDetail : message.errorDetail
  const stopReason = error
    ? answerStopReason(errorDetail?.errorType, errorDetail?.errorCode ?? live?.errorCode)
    : null
  const interruption = live
    ? live.status === 'incomplete'
      ? incompleteRunMessage(live.incompleteReason)
      : null
    : message.status === 'interrupted' && message.errorMessage !== '已停止生成'
      ? message.errorMessage
      : null
  const hasAnswer =
    Boolean(text.trim()) ||
    images.some((image) => image.placement.kind === 'inline') ||
    (live
      ? live.imageGenerations.some((image) => image.attachmentId || image.previewAttachmentId)
      : message.content.some((part) => part.type === 'image_result'))
  const liveStopped = Boolean(live?.status === 'canceled' && !text)
  const persistedStopped = Boolean(
    !live && message.status === 'interrupted' && message.errorMessage === '已停止生成' && !text,
  )
  const processStatus: ProcessTrackStatus =
    liveStopped || persistedStopped
      ? 'stopped'
      : live?.retry
        ? 'paused'
        : streaming && !live?.answerStarted && !text && live?.upstreamStartedAt
          ? 'working'
          : 'completed'
  // 无法可靠计时的回复耗时为 null，仍要保留「已思考若干秒」，不能据耗时判断是否思考过。
  const reasoningStarted = live
    ? live.reasoningEnabled && live.upstreamStartedAt !== null
    : persistedReasoningStarted(message)
  const reasoningDurationMs = live ? live.reasoningDurationMs : message.reasoningDurationMs
  const showProcessTrack =
    steps.length > 0 || reasoningDurationMs !== null || (reasoningStarted && !live?.retry)
  // 流结束后保留原图片舞台，用入库附件补齐最终帧；避免卸载打断 partial → final 的淡入。
  const imageLive = live
    ? live.imageStatus || live.imageGenerations.length
      ? live
      : null
    : lastImageLive
  const hasLiveImage = Boolean(imageLive)
  const showPendingIndicator =
    streaming && !hasAnswer && !showProcessTrack && !hasLiveImage && !steps.length && !live?.retry

  return (
    <CitationSourcesContext.Provider value={sourceMap}>
      <div className="group space-y-2" data-testid="assistant-message">
        {liveStreaming && live?.retry && (
          <RetryStatus key={`${live.retry.phase}:${live.retry.nextRetryAt}`} retry={live.retry} />
        )}
        {showProcessTrack && (
          <ProcessTrack
            steps={steps}
            status={processStatus}
            startedAt={live?.upstreamStartedAt ?? null}
            durationMs={reasoningDurationMs}
            reasoningStarted={reasoningStarted}
            answerStarted={live?.answerStarted ?? true}
            autoExpand={defaultExpandReasoning}
          />
        )}
        {interruption && <RunInterruptionNotice message={interruption} hasAnswer={hasAnswer} />}
        {imageLive && (
          <ProgressiveImageStage
            live={
              !live && message.status !== 'streaming'
                ? {
                    ...imageLive,
                    status: message.status === 'complete' ? 'completed' : 'interrupted',
                  }
                : imageLive
            }
            completedImages={!live ? message.content.filter(isStandaloneImage) : undefined}
            onUseImageSource={onUseImageSource}
          />
        )}
        {showPendingIndicator ? (
          <PendingReplyIndicator />
        ) : (
          <AnswerContent
            text={text}
            annotations={annotations}
            images={
              hasLiveImage ? images.filter((image) => image.placement.kind !== 'preview') : images
            }
            streaming={streaming}
          />
        )}
        {!hasLiveImage && message.content.some(isStandaloneImage) && (
          <AttachmentParts
            content={message.content}
            onUseImageSource={onUseImageSource}
            generationDurationMs={message.generationDurationMs}
          />
        )}
        {hasAnswer && <GoogleSearchSuggestions steps={steps} />}
        {error && !stopReason ? (
          <RunErrorNotice
            message={error}
            detail={errorDetail}
            onOpenContextSettings={onOpenContextSettings}
          />
        ) : null}
        {stopReason && <AnswerStopNotice reason={stopReason} hasAnswer={hasAnswer} />}
        {!liveStreaming && (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5 text-neutral-400">
              {branch && branch.total > 1 && <BranchSwitch branch={branch} />}
              <CopyMessageButton text={text} markdown />
              {onRegenerate && (
                <MessageIconButton title="重新生成" disabled={busy} onClick={onRegenerate}>
                  <RetryMessageIcon className="h-[18px] w-[18px]" />
                </MessageIconButton>
              )}
              {onCreateBranch && (
                <MessageIconButton
                  title="创建新的分支对话"
                  disabled={busy || creatingBranch}
                  ariaBusy={creatingBranch}
                  testId="create-conversation-branch"
                  onClick={onCreateBranch}
                >
                  <BranchConversationIcon className="h-[18px] w-[18px]" />
                </MessageIconButton>
              )}
              <MessageSourcesButton sources={sources} />
              {showModelLabel && modelName && (
                <span className="ml-1 text-xs text-neutral-400">{modelName}</span>
              )}
              {showMessageTime && (
                <div className="inline-flex shrink-0 items-center gap-1.5">
                  {showModelLabel && modelName && (
                    <span className="text-xs text-neutral-300 dark:text-neutral-600">·</span>
                  )}
                  <MessageTimeLabel timestamp={message.createdAt} format={messageTimeFormat} />
                </div>
              )}
            </div>
            {showUsageStats && message.usage && (
              <MessageUsageStats
                usage={message.usage}
                durationMs={message.generationDurationMs}
                costUsd={message.costUsd}
                costBreakdown={message.costBreakdown}
                costDisplay={costDisplay}
              />
            )}
          </div>
        )}
      </div>
    </CitationSourcesContext.Provider>
  )
}
