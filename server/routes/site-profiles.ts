import { Hono } from 'hono'
import { getAuthUser } from '../auth/session'
import { attachmentSecurityHeaders } from '../http/attachment-headers'
import type { AppEnv } from '../http/types'
import { normalizeSiteHost } from '../services/site-metadata'
import { getSiteProfiles, MAX_SITE_PROFILE_HOSTS, readSiteIcon } from '../services/site-profiles'

/**
 * 引用来源网站的名称与图标。公开分享页也展示引用，因此无需登录即可读取；
 * 只有登录用户的请求会触发抓取，访客只能读到已缓存的结果。
 */
export const siteProfileRoutes = new Hono<AppEnv>()

siteProfileRoutes.get('/', async (c) => {
  const hosts = [...new Set((c.req.queries('host') ?? []).map(normalizeSiteHost))]
  if (!hosts.length || hosts.length > MAX_SITE_PROFILE_HOSTS || hosts.includes(null)) {
    return c.json({ error: { message: '网站地址不合法', code: 'invalid_host' } }, 400)
  }
  const user = await getAuthUser(c)
  const profiles = await getSiteProfiles(
    hosts as string[],
    Boolean(user && !user.mustChangePassword),
  )
  c.header('Cache-Control', 'no-store')
  return c.json({ profiles })
})

siteProfileRoutes.get('/icons/:host', (c) => {
  const host = normalizeSiteHost(c.req.param('host'))
  const icon = host ? readSiteIcon(host) : null
  if (!icon) return c.json({ error: { message: '图标不存在', code: 'not_found' } }, 404)
  for (const [name, value] of Object.entries(attachmentSecurityHeaders(icon.mime))) {
    c.header(name, value)
  }
  c.header('Content-Type', icon.mime)
  // 地址带抓取时间版本号，图标更新后地址随之变化。
  c.header('Cache-Control', 'public, max-age=604800, immutable')
  return c.body(new Uint8Array(icon.body))
})
