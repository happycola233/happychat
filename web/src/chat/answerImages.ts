import type { ContentPart, PositionedImage } from '@shared/types/domain'
import type { LiveProcessStep } from '../sse/eventReducer'
import { attachmentUrl } from '../api/attachments'
import { shareAttachmentUrl } from '../api/shares'

export function isStandaloneImage(
  part: ContentPart,
): part is Extract<ContentPart, { type: 'image_result' }> {
  return part.type === 'image_result' && !part.placement
}

export function isStandaloneAttachment(
  part: ContentPart,
): part is Extract<ContentPart, { attachment_id: string }> {
  return part.type === 'input_file' || part.type === 'input_image' || isStandaloneImage(part)
}

export function positionedImagesOf(content: ContentPart[]): PositionedImage[] {
  return content.flatMap((part) =>
    part.type === 'image_result' && part.placement
      ? [{ attachmentId: part.attachment_id, placement: part.placement }]
      : [],
  )
}

export function resultImageUrl(id: string, shareToken?: string) {
  return shareToken ? shareAttachmentUrl(shareToken, id) : attachmentUrl(id)
}

/** 只给带中间图的执行器补上预览地址，分享页始终使用分享令牌访问。 */
export function withCodeImages(
  steps: LiveProcessStep[],
  images: PositionedImage[],
  shareToken?: string,
): LiveProcessStep[] {
  const byCode = new Map<number, string[]>()
  for (const { placement, attachmentId } of images) {
    if (placement.kind !== 'code') continue
    const urls = byCode.get(placement.codeIndex) ?? []
    urls.push(resultImageUrl(attachmentId, shareToken))
    byCode.set(placement.codeIndex, urls)
  }
  if (!byCode.size) return steps
  let index = 0
  return steps.map((step) => {
    if (step.kind !== 'code') return step
    const imageUrls = byCode.get(index++)
    return imageUrls ? { ...step, imageUrls } : step
  })
}
