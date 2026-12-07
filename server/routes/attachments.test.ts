import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AttachmentDTO, UserSettingsDTO } from '@shared/types/api'
import type { AppEnv } from '../http/types'

// 路由层只验证偏好开关、后台替换与落盘一致性；真实 LibreOffice 转换由 office-pdf.test.ts 覆盖。
vi.mock('../services/office-pdf', async (importOriginal) => {
  const original = await importOriginal<typeof import('../services/office-pdf')>()
  return {
    ...original,
    convertOfficeToPdf: vi.fn(async (upload: { filename: string }) => ({
      buffer: Buffer.from('%PDF-1.7 synthetic'),
      filename: upload.filename.replace(/\.[^.]+$/, '.pdf'),
      mime: 'application/pdf',
    })),
  }
})

let directory: string
let app: Hono<AppEnv>
let client: typeof import('../db/client')
let schema: typeof import('../db/schema')
let cookie: string
let png: Buffer

beforeAll(async () => {
  const root = resolve('.tmp')
  mkdirSync(root, { recursive: true })
  directory = mkdtempSync(join(root, 'attachment-compression-test-'))
  vi.stubEnv('NODE_ENV', 'test')
  vi.stubEnv('DATA_DIR', directory)
  vi.stubEnv('DATABASE_URL', join(directory, 'test.db'))
  vi.stubEnv('SESSION_SECRET', 'attachment-compression-test-only')
  vi.resetModules()
  client = await import('../db/client')
  schema = await import('../db/schema')
  const { runMigrations } = await import('../db/migrate')
  runMigrations()
  client.db
    .insert(schema.users)
    .values({ id: 'uploader', username: 'uploader', passwordHash: 'unused' })
    .run()
  const { createSession } = await import('../auth/session')
  const login = new Hono().get('/', async (c) => {
    await createSession(c, 'uploader')
    return c.body(null, 204)
  })
  cookie = (await login.request('/')).headers.get('set-cookie')!.split(';')[0]!
  const { attachmentRoutes } = await import('./attachments')
  const { authRoutes } = await import('./auth')
  app = new Hono<AppEnv>()
    .route('/api/attachments', attachmentRoutes)
    .route('/api/auth', authRoutes)
  png = await sharp({ create: { width: 240, height: 160, channels: 3, background: '#458fe2' } })
    .png({ compressionLevel: 0 })
    .toBuffer()
})

afterAll(() => {
  client?.sqlite.close()
  vi.unstubAllEnvs()
  if (directory) rmSync(directory, { recursive: true, force: true })
})

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

function attachmentRow(id: string) {
  return client.db.select().from(schema.attachments).where(eq(schema.attachments.id, id)).get()!
}

async function upload(buffer: Buffer, filename: string, mime: string) {
  const form = new FormData()
  form.append('file', new File([new Uint8Array(buffer)], filename, { type: mime }))
  const response = await app.request('/api/attachments', {
    method: 'POST',
    body: form,
    headers: { Cookie: cookie },
  })
  expect(response.status).toBe(200)
  return ((await response.json()) as { attachment: AttachmentDTO }).attachment
}

describe('chat attachment compression preference', () => {
  it('没有偏好的旧账号默认压缩，落盘/DTO/下载内容/哈希一致，读取不再转码', async () => {
    const settings = await app.request('/api/auth/settings', { headers: { Cookie: cookie } })
    const initialSettings = (await settings.json()) as { settings: UserSettingsDTO }
    expect(initialSettings.settings.preferences.compressUploadedImages).toBe(true)
    const attachment = await upload(png, 'photo.PNG', 'application/octet-stream')
    expect(attachment).toMatchObject({ filename: 'photo.webp', mime: 'image/webp', kind: 'image' })
    expect(attachment.byteSize).toBeLessThan(png.length)
    const row = client.db
      .select()
      .from(schema.attachments)
      .where(eq(schema.attachments.id, attachment.id))
      .get()!
    const stored = readFileSync(row.storagePath)
    expect(row.storagePath).toMatch(/\.webp$/)
    expect(row.byteSize).toBe(stored.length)
    expect(attachment.byteSize).toBe(stored.length)
    expect(row.sha256).toBe(createHash('sha256').update(stored).digest('hex'))
    expect(await sharp(stored).metadata()).toMatchObject({ width: 240, height: 160 })
    for (let index = 0; index < 2; index++) {
      const download = await app.request(`/api/attachments/${attachment.id}`, {
        headers: { Cookie: cookie },
      })
      expect(download.headers.get('content-type')).toBe('image/webp')
      expect(Buffer.from(await download.arrayBuffer())).toEqual(stored)
    }
  })

  it('关闭压缩时按实际格式保存原图，再打开后恢复压缩', async () => {
    for (const enabled of [false, true]) {
      const update = await app.request('/api/auth/settings', {
        method: 'PUT',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferences: { compressUploadedImages: enabled } }),
      })
      expect(update.status).toBe(200)
      const settings = await app.request('/api/auth/settings', { headers: { Cookie: cookie } })
      const persistedSettings = (await settings.json()) as { settings: UserSettingsDTO }
      expect(persistedSettings.settings.preferences.compressUploadedImages).toBe(enabled)
      const attachment = await upload(png, 'original.jpg', 'image/jpeg')
      expect(attachment.mime).toBe(enabled ? 'image/webp' : 'image/png')
      if (!enabled) {
        expect(attachment).toMatchObject({ filename: 'original.png', byteSize: png.length })
        const row = client.db
          .select()
          .from(schema.attachments)
          .where(eq(schema.attachments.id, attachment.id))
          .get()!
        expect(row).toMatchObject({ filename: 'original.png', mime: 'image/png' })
        expect(row.storagePath).toMatch(/\.png$/)
        expect(readFileSync(row.storagePath)).toEqual(png)
        const download = await app.request(`/api/attachments/${attachment.id}`, {
          headers: { Cookie: cookie },
        })
        expect(download.headers.get('content-type')).toBe('image/png')
        expect(Buffer.from(await download.arrayBuffer())).toEqual(png)
      }
    }
  })

  it('Word / PowerPoint 先保存原文件并立即返回，后台转为 PDF 后替换记录与落盘内容', async () => {
    const { convertOfficeToPdf } = await import('../services/office-pdf')
    const { waitForAttachmentPdfConversions } =
      await import('../services/attachment-pdf-conversion')
    const docx = Buffer.from('synthetic docx bytes')
    const uploaded = await upload(docx, '周报.docx', 'application/octet-stream')
    expect(uploaded).toMatchObject({ kind: 'file', mime: DOCX_MIME, filename: '周报.docx' })
    expect(uploaded.byteSize).toBe(docx.length)

    await waitForAttachmentPdfConversions([uploaded.id])
    const row = attachmentRow(uploaded.id)
    const stored = readFileSync(row.storagePath)
    expect(row).toMatchObject({ filename: '周报.pdf', mime: 'application/pdf' })
    expect(row.storagePath).toMatch(/\.pdf$/)
    expect(stored.toString()).toBe('%PDF-1.7 synthetic')
    expect(row.byteSize).toBe(stored.length)
    expect(row.sha256).toBe(createHash('sha256').update(stored).digest('hex'))
    expect(existsSync(row.storagePath.replace(/\.pdf$/, '.docx'))).toBe(false)
    const download = await app.request(`/api/attachments/${uploaded.id}`, {
      headers: { Cookie: cookie },
    })
    expect(download.headers.get('content-type')).toBe('application/pdf')

    const slides = await upload(Buffer.from('synthetic ppt bytes'), 'deck.ppt', '')
    await waitForAttachmentPdfConversions([slides.id])
    expect(attachmentRow(slides.id)).toMatchObject({
      mime: 'application/pdf',
      filename: 'deck.pdf',
    })

    vi.mocked(convertOfficeToPdf).mockClear()
    const sheet = await upload(Buffer.from('synthetic xlsx bytes'), 'data.xlsx', '')
    expect(sheet.filename).toBe('data.xlsx')

    const update = await app.request('/api/auth/settings', {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferences: { convertOfficeToPdf: false } }),
    })
    expect(update.status).toBe(200)
    const original = await upload(docx, '周报.docx', '')
    expect(original).toMatchObject({
      mime: DOCX_MIME,
      filename: '周报.docx',
      byteSize: docx.length,
    })
    expect(convertOfficeToPdf).not.toHaveBeenCalled()

    await app.request('/api/auth/settings', {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferences: { convertOfficeToPdf: true } }),
    })
  })

  it('转换失败时保留原文件；转换期间附件被删除时丢弃生成的 PDF', async () => {
    const { convertOfficeToPdf } = await import('../services/office-pdf')
    const { waitForAttachmentPdfConversions } =
      await import('../services/attachment-pdf-conversion')
    const docx = Buffer.from('synthetic docx bytes')
    vi.mocked(convertOfficeToPdf).mockResolvedValueOnce(null)
    const failed = await upload(docx, '失败.docx', '')
    await waitForAttachmentPdfConversions([failed.id])
    const failedRow = attachmentRow(failed.id)
    expect(failedRow).toMatchObject({ mime: DOCX_MIME, filename: '失败.docx' })
    expect(readFileSync(failedRow.storagePath)).toEqual(docx)

    let finishConversion!: () => void
    vi.mocked(convertOfficeToPdf).mockImplementationOnce(
      (source) =>
        new Promise((resolve) => {
          finishConversion = () =>
            resolve({
              buffer: Buffer.from('%PDF-1.7 synthetic'),
              filename: source.filename.replace(/\.[^.]+$/, '.pdf'),
              mime: 'application/pdf',
            })
        }),
    )
    const removed = await upload(docx, '删除.docx', '')
    const removedRow = attachmentRow(removed.id)
    client.db.delete(schema.attachments).where(eq(schema.attachments.id, removed.id)).run()
    finishConversion()
    await waitForAttachmentPdfConversions([removed.id])
    expect(existsSync(removedRow.storagePath.replace(/\.docx$/, '.pdf'))).toBe(false)
  })

  it('普通文件继续原样上传', async () => {
    const bytes = Buffer.from('Synthetic test document')
    const attachment = await upload(bytes, 'notes.txt', 'text/plain')
    expect(attachment).toMatchObject({
      kind: 'file',
      mime: 'text/plain',
      filename: 'notes.txt',
      byteSize: bytes.length,
    })
  })
})
