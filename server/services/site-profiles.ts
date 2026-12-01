import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { eq, inArray } from 'drizzle-orm'
import type { SiteProfileDTO } from '@shared/types/api'
import { db } from '../db/client'
import { siteProfiles } from '../db/schema'
import { env } from '../env'
import { createConcurrencyLimit } from '../lib/concurrency'
import { fetchPublicResource } from '../lib/public-fetch'
import { sha256 } from '../storage/files'
import { decodeHtml, ICON_EXTENSION_BY_MIME, parseSiteHead, sniffImageMime } from './site-metadata'

/**
 * 引用来源网站的名称与图标。上游引用只给网址和网页标题，
 * 这里按主机名抓一次首页，取站点名与图标，缓存在 site_profiles 与 DATA_DIR/site-icons。
 */

const ICONS_DIR = join(env.DATA_DIR, 'site-icons')
const PROFILE_TTL_MS = 30 * 24 * 60 * 60_000
/** 名称与图标都没拿到时，一天后再试。 */
const EMPTY_PROFILE_TTL_MS = 24 * 60 * 60_000
const MAX_HTML_BYTES = 512 * 1024
const MAX_ICON_BYTES = 256 * 1024
const MAX_ICON_ATTEMPTS = 4
export const MAX_SITE_PROFILE_HOSTS = 50
const MAX_WAIT_MS = 4000

const fetchLimit = createConcurrencyLimit(4)
const inFlight = new Map<string, Promise<void>>()

type SiteProfileRow = typeof siteProfiles.$inferSelect

function siteProfileDTO(
  host: string,
  row: SiteProfileRow | undefined,
): Omit<SiteProfileDTO, 'pending'> {
  return {
    host,
    name: row?.name ?? null,
    iconUrl: row?.iconFile ? `/api/site-profiles/icons/${host}?v=${row.fetchedAt.getTime()}` : null,
  }
}

function isFresh(row: SiteProfileRow): boolean {
  const ttl = row.name || row.iconFile ? PROFILE_TTL_MS : EMPTY_PROFILE_TTL_MS
  return Date.now() - row.fetchedAt.getTime() < ttl
}

async function fetchHomepage(host: string) {
  for (const origin of [`https://${host}/`, `https://www.${host}/`]) {
    try {
      return await fetchPublicResource(new URL(origin), {
        accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
        maxBytes: MAX_HTML_BYTES,
        truncate: true,
      })
    } catch {
      // 主域名不提供网站时再试 www；两者都失败就只尝试默认图标。
    }
  }
  return null
}

async function fetchIcon(candidates: URL[]): Promise<{ body: Buffer; mime: string } | null> {
  for (const url of candidates.slice(0, MAX_ICON_ATTEMPTS)) {
    try {
      const { body } = await fetchPublicResource(url, {
        accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5',
        maxBytes: MAX_ICON_BYTES,
      })
      const mime = sniffImageMime(body)
      if (mime) return { body, mime }
    } catch {
      // 换下一个候选。
    }
  }
  return null
}

async function refreshSiteProfile(host: string, previous: SiteProfileRow | undefined) {
  const homepage = await fetchHomepage(host)
  const head = homepage
    ? parseSiteHead(decodeHtml(homepage.body, homepage.contentType), homepage.url)
    : { name: null, icons: [] }
  const fallbackIcon = new URL('/favicon.ico', homepage?.url ?? `https://${host}/`)
  const icon = await fetchIcon([
    ...head.icons.filter((url) => url.href !== fallbackIcon.href),
    fallbackIcon,
  ])

  let iconFile: string | null = null
  if (icon) {
    iconFile = `${sha256(Buffer.from(host)).slice(0, 32)}${ICON_EXTENSION_BY_MIME[icon.mime] ?? ''}`
    mkdirSync(ICONS_DIR, { recursive: true })
    writeFileSync(join(ICONS_DIR, iconFile), icon.body)
  }
  if (previous?.iconFile && previous.iconFile !== iconFile) {
    try {
      unlinkSync(join(ICONS_DIR, previous.iconFile))
    } catch {
      // 旧图标已不存在。
    }
  }

  const row = {
    host,
    name: head.name,
    iconFile,
    iconMime: icon?.mime ?? null,
    fetchedAt: new Date(),
  }
  db.insert(siteProfiles)
    .values(row)
    .onConflictDoUpdate({ target: siteProfiles.host, set: row })
    .run()
}

/** 同一主机并发请求只抓一次；全局最多同时抓 4 个站点。 */
function ensureSiteProfile(host: string, previous: SiteProfileRow | undefined): Promise<void> {
  let task = inFlight.get(host)
  if (!task) {
    task = fetchLimit(() => refreshSiteProfile(host, previous))
      .catch((error: unknown) => {
        console.warn(`获取网站信息失败（${host}）：`, error)
      })
      .finally(() => inFlight.delete(host))
    inFlight.set(host, task)
  }
  return task
}

/**
 * 读取一组主机的展示信息。`allowFetch` 为 false（未登录的分享页访客）时只返回已缓存的结果，
 * 不让公开接口变成任何人都能驱动的抓取器。
 *
 * 一次可能有几十个站点（「来源」列表），慢站点要等十几秒：最多等 MAX_WAIT_MS 就返回，
 * 仍在抓取的主机标记 pending，由前端稍后再取。
 */
export async function getSiteProfiles(
  hosts: string[],
  allowFetch: boolean,
): Promise<SiteProfileDTO[]> {
  const rowsByHost = () =>
    new Map(
      db
        .select()
        .from(siteProfiles)
        .where(inArray(siteProfiles.host, hosts))
        .all()
        .map((row) => [row.host, row]),
    )
  let rows = rowsByHost()
  if (allowFetch) {
    const stale = hosts.filter((host) => {
      const row = rows.get(host)
      return !row || !isFresh(row)
    })
    if (stale.length) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.all(stale.map((host) => ensureSiteProfile(host, rows.get(host)))),
        new Promise((resolve) => (timer = setTimeout(resolve, MAX_WAIT_MS))),
      ])
      clearTimeout(timer)
      rows = rowsByHost()
    }
  }
  return hosts.map((host) => ({
    ...siteProfileDTO(host, rows.get(host)),
    pending: inFlight.has(host),
  }))
}

export function readSiteIcon(host: string): { body: Buffer; mime: string } | null {
  const row = db.select().from(siteProfiles).where(eq(siteProfiles.host, host)).get()
  if (!row?.iconFile || !row.iconMime) return null
  try {
    return { body: readFileSync(join(ICONS_DIR, row.iconFile)), mime: row.iconMime }
  } catch {
    return null
  }
}
