import { describe, expect, it } from 'vitest'
import type { AttachmentDTO, MessageDTO } from '@shared/types/api'
import type { ContentPart } from '@shared/types/domain'
import { DEFAULT_CONTEXT_POLICY } from '@shared/util/contextPolicy'
import { nextRequestHasDocument } from './codeExecutionAvailability'
import { uploadDraftFromAttachment } from './uploadDraft'

const attachment = (mime: string, kind: AttachmentDTO['kind'] = 'file'): AttachmentDTO => ({
  id: `att-${mime}`,
  kind,
  mime,
  filename: 'file',
  byteSize: 1,
})

let seq = 0
const message = (role: MessageDTO['role'], content: ContentPart[]): MessageDTO =>
  ({ id: `m${++seq}`, role, content, createdAt: seq }) as MessageDTO

const fileTurn = (mime: string): MessageDTO[] => [
  message('user', [{ type: 'input_file', attachment_id: `f${seq}`, filename: 'a', mime }]),
  message('assistant', [{ type: 'output_text', text: '好的' }]),
]

const check = (input: Partial<Parameters<typeof nextRequestHasDocument>[0]>) =>
  nextRequestHasDocument({
    draftUploads: [],
    path: [],
    allMessages: [],
    policy: DEFAULT_CONTEXT_POLICY,
    ...input,
  })

describe('nextRequestHasDocument', () => {
  it('输入框里的 PDF 与 Office 文件计入，纯文本文件和图片不计入', () => {
    expect(
      check({ draftUploads: [uploadDraftFromAttachment(attachment('application/pdf'))] }),
    ).toBe(true)
    expect(
      check({
        draftUploads: [
          uploadDraftFromAttachment(
            attachment('application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
          ),
        ],
      }),
    ).toBe(true)
    expect(
      check({
        draftUploads: [
          uploadDraftFromAttachment(attachment('text/markdown')),
          uploadDraftFromAttachment(attachment('image/png', 'image')),
        ],
      }),
    ).toBe(false)
  })

  it('历史中仍会随请求发送的文档计入，被上下文规则裁掉的不计入', () => {
    const path = [...fileTurn('application/pdf'), ...fileTurn('text/plain')]
    expect(check({ path, allMessages: path })).toBe(true)
    expect(
      check({
        path,
        allMessages: path,
        policy: { ...DEFAULT_CONTEXT_POLICY, uploads: { mode: 'rounds', limit: 1 } },
      }),
    ).toBe(false)
    expect(check({ path, allMessages: path, policy: null })).toBe(false)
  })
})
