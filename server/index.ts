import { readFileSync } from 'node:fs'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { env } from './env'
import { db } from './db/client'
import { errorLogs } from './db/schema'
import { runMigrations } from './db/migrate'
import { maintenanceRoutes } from './routes/maintenance'
import { authRoutes } from './routes/auth'
import { adminRoutes } from './routes/admin'
import { modelRoutes } from './routes/models'
import { conversationRoutes } from './routes/conversations'
import { folderRoutes } from './routes/folders'
import { emojiDataRoutes } from './routes/emoji-data'
import { modelIconRoutes } from './routes/model-icons'
import { runRoutes } from './routes/runs'
import { messageQueueRoutes } from './routes/message-queues'
import { recoverMessageQueues, startMessageQueueRunner } from './services/message-queue'
import { attachmentRoutes } from './routes/attachments'
import { shareRoutes } from './routes/shares'
import { announcementRoutes } from './routes/announcements'
import { adminAnnouncementImageRoutes, announcementImageRoutes } from './routes/announcement-images'
import { quotaRoutes } from './routes/quota'
import { isVersionedAssetPath, productionWebCacheMiddleware } from './http/web-cache'
import { hostFramePolicyMiddleware } from './http/frame-policy'
import { artifactAssetRoutes } from './routes/artifact-assets'
import { siteProfileRoutes } from './routes/site-profiles'
import { resolveClientIp } from './http/client-ip'
import { renderSharePageHtml, resolvePublicRequestUrl } from './http/share-page'
import { recoverInterruptedRuns } from './runs/manager'
import { sanitizePersistedRunEvents } from './runs/run-event-cleanup'
import { UpstreamError } from './provider/errors'
import { startOrphanAttachmentCleanupScheduler } from './services/attachment-cleanup'
import { logOfficePdfConverterStatus } from './services/office-pdf'
import { getPublicSharePreview } from './services/shares'
import type { AppEnv } from './http/types'

// 启动时执行数据库迁移（migrate-on-boot）+ 恢复中断任务 + 启动后台维护。
runMigrations()
const sanitizedRunEventCount = sanitizePersistedRunEvents()
if (sanitizedRunEventCount > 0) {
  console.log(`已净化 ${sanitizedRunEventCount} 条历史 run_events 推理密文`)
}
await recoverInterruptedRuns()
const stopMessageQueues = startMessageQueueRunner()
await recoverMessageQueues()
const stopAttachmentCleanup = startOrphanAttachmentCleanupScheduler()
void logOfficePdfConverterStatus()

const app = new Hono<AppEnv>()

app.get('/api/health', (c) =>
  c.json({ ok: true, service: 'happychat', env: env.NODE_ENV, ts: Date.now() }),
)

app.route('/api/maintenance', maintenanceRoutes)
app.route('/api/auth', authRoutes)
app.route('/api/admin/announcement-images', adminAnnouncementImageRoutes)
app.route('/api/admin', adminRoutes)
app.route('/api/models', modelRoutes)
app.route('/api/conversations', conversationRoutes)
app.route('/api/folders', folderRoutes)
app.route('/api/emoji-data', emojiDataRoutes)
app.route('/api/model-icons', modelIconRoutes)
app.route('/api/runs', runRoutes)
app.route('/api/message-queues', messageQueueRoutes)
app.route('/api/attachments', attachmentRoutes)
app.route('/api/shares', shareRoutes)
app.route('/api/announcements/images', announcementImageRoutes)
app.route('/api/announcements', announcementRoutes)
app.route('/api/quota', quotaRoutes)
app.route('/api/artifact-assets', artifactAssetRoutes)
app.route('/api/site-profiles', siteProfileRoutes)

// 生产环境：由后端静态托管构建后的前端（单体部署）
const isProd = env.NODE_ENV === 'production'
const productionIndexHtml = isProd ? readFileSync('./dist/web/index.html', 'utf8') : null
if (isProd) {
  app.use('/*', productionWebCacheMiddleware)
  app.use('/*', hostFramePolicyMiddleware)
  app.get('/s/:token', async (c) => {
    const share = await getPublicSharePreview(c.req.param('token'))
    if (!share) return c.html(productionIndexHtml!)
    return c.html(
      renderSharePageHtml(productionIndexHtml!, share, resolvePublicRequestUrl(c.req.raw)),
    )
  })
  app.use('/*', serveStatic({ root: './dist/web' }))
}

app.notFound((c) => {
  if (c.req.path.startsWith('/api')) {
    return c.json({ error: { message: '接口不存在', code: 'not_found' } }, 404)
  }
  // 缺失的旧哈希文件必须返回 404；返回 SPA HTML 会触发模块 MIME 错误。
  if (isVersionedAssetPath(c.req.path)) {
    return c.body(null, 404)
  }
  // SPA 回退：非 /api 路由返回 index.html，交给前端路由
  if (productionIndexHtml) return c.html(productionIndexHtml)
  return c.json({ error: { message: '接口不存在', code: 'not_found' } }, 404)
})

app.onError((err, c) => {
  if (err instanceof UpstreamError) {
    return c.json({ error: { message: err.message, code: err.type ?? 'upstream_error' } }, 502)
  }
  console.error('未处理的服务器错误：', err)
  // 服务端未处理异常落库（scope=server），便于后台错误日志排查。
  try {
    db.insert(errorLogs)
      .values({
        scope: 'server',
        message: err instanceof Error ? err.message : String(err),
        httpStatus: 500,
        detail: { path: c.req.path, method: c.req.method, clientIp: resolveClientIp(c) },
      })
      .run()
  } catch {
    // 落库失败不影响错误响应
  }
  return c.json({ error: { message: '服务器内部错误', code: 'internal_error' } }, 500)
})

const server = serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  console.log(`happychat 后端已启动： http://localhost:${info.port}`)
})
server.once('close', stopAttachmentCleanup)
server.once('close', stopMessageQueues)
