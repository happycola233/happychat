import type { MessageDTO } from '@shared/types/api'
import type { ContextAttachmentSelection, ContextPolicy } from '@shared/types/context'
import { isDocumentFileMime } from '@shared/util/codeExecution'
import { selectContext } from '@shared/util/contextPolicy'
import type { UploadDraftItem } from './uploadDraft'

/**
 * 下一次发送是否会带上文档：输入框里待发送的文件，加上按上下文规则仍会回传的历史文件。
 * 与服务端口径一致，只有真正进入请求的文件才计入，被规则裁掉的旧文件不影响代码执行。
 */
export function nextRequestHasDocument(input: {
  draftUploads: readonly UploadDraftItem[]
  path: readonly MessageDTO[]
  allMessages: readonly MessageDTO[]
  policy: ContextPolicy | null
  selection?: ContextAttachmentSelection
}): boolean {
  if (input.draftUploads.some((item) => item.kind === 'file' && isDocumentFileMime(item.mime))) {
    return true
  }
  if (!input.policy || input.path.length === 0) return false
  const context = selectContext(input.path, input.policy, -1, input.selection, input.allMessages)
  return [
    ...context.messages.flatMap((message) => message.content),
    ...context.extraAttachments,
  ].some((part) => part.type === 'input_file' && isDocumentFileMime(part.mime))
}
