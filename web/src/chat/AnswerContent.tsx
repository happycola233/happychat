import type { ReactNode } from 'react'
import { ShieldAlert } from 'lucide-react'
import type { PositionedImage, UrlCitation } from '@shared/types/domain'
import { trimPendingCitation, withCitationLinks } from '@shared/util/citations'
import { Markdown } from './Markdown'
import { ResultImage } from './ResultImage'
import { resultImageUrl } from './answerImages'

interface Props {
  text: string
  annotations: readonly UrlCitation[]
  images: PositionedImage[]
  streaming?: boolean
  shareToken?: string
}

/** 图片位置与引用区间都基于原始正文，必须先分段再插入 Markdown 引用。 */
export function AnswerContent({ text, annotations, images, streaming, shareToken }: Props) {
  const parts: ReactNode[] = []
  let start = 0
  function appendText(end: number, last = false) {
    if (end <= start) return
    const chunk = text.slice(start, end)
    const local =
      start === 0 && end === text.length
        ? annotations
        : annotations
            .filter((a) => a.end_index > start && a.end_index <= end)
            .map((a) => ({
              ...a,
              start_index: Math.max(0, a.start_index - start),
              end_index: a.end_index - start,
            }))
    const markdown = withCitationLinks(
      last && streaming ? trimPendingCitation(chunk) : chunk,
      local,
    )
    parts.push(<Markdown key={start} text={markdown} animate={streaming} />)
    start = end
  }
  for (const { attachmentId, placement } of images) {
    if (placement.kind !== 'inline') continue
    appendText(placement.textOffset)
    parts.push(<ResultImage key={attachmentId} src={resultImageUrl(attachmentId, shareToken)} />)
  }
  appendText(text.length, true)
  for (const { attachmentId, placement } of images) {
    if (placement.kind !== 'preview') continue
    parts.push(
      <div key={attachmentId}>
        <div className="text-xs text-neutral-500 dark:text-neutral-400">生成中止前的预览</div>
        <ResultImage src={resultImageUrl(attachmentId, shareToken)} />
      </div>,
    )
  }
  return <>{parts}</>
}

export function AnswerStopNotice({
  reason,
  hasAnswer,
}: {
  reason: 'refusal' | 'content_filter'
  hasAnswer: boolean
}) {
  const message =
    reason === 'refusal'
      ? hasAnswer
        ? '模型拒绝继续生成，回答已提前结束。'
        : '模型拒绝了本次请求。'
      : hasAnswer
        ? '由于触发了模型的安全策略，回答已提前结束。'
        : '由于触发了模型的安全策略，未能生成回答。'
  return (
    <div
      role="status"
      className="mt-3 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-[13px] leading-5 text-amber-900 dark:bg-amber-400/10 dark:text-amber-200"
    >
      <ShieldAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
      {message}
    </div>
  )
}
