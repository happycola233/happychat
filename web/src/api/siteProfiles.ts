import type { SiteProfileDTO } from '@shared/types/api'
import { apiGet } from './client'

/** 与服务端 MAX_SITE_PROFILE_HOSTS 一致。 */
const MAX_HOSTS_PER_REQUEST = 50
/** 同一帧渲染出的引用胶囊合并成一次请求。 */
const BATCH_DELAY_MS = 16

interface PendingRequest {
  resolve: (profile: SiteProfileDTO) => void
  reject: (error: unknown) => void
}

const pendingByHost = new Map<string, PendingRequest[]>()
let flushTimer: ReturnType<typeof setTimeout> | null = null

// ---------- 浏览器缓存：刷新或重新打开页面时，引用胶囊直接以网站名称与图标出现 ----------

const STORAGE_KEY = 'happychat-site-profiles'
const MAX_STORED_PROFILES = 300

export interface StoredSiteProfile {
  profile: SiteProfileDTO
  savedAt: number
}

let storedProfiles: Record<string, StoredSiteProfile> | null = null

function loadStoredProfiles(): Record<string, StoredSiteProfile> {
  if (storedProfiles) return storedProfiles
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')
    storedProfiles =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, StoredSiteProfile>) : {}
  } catch {
    storedProfiles = {}
  }
  return storedProfiles
}

function saveStoredProfiles(profiles: SiteProfileDTO[]) {
  const stored = loadStoredProfiles()
  const now = Date.now()
  for (const profile of profiles) {
    // 服务端仍在获取的结果还不完整，不写入缓存。
    if (!profile.pending) stored[profile.host] = { profile, savedAt: now }
  }
  const hosts = Object.keys(stored)
  if (hosts.length > MAX_STORED_PROFILES) {
    hosts
      .sort((a, b) => stored[a]!.savedAt - stored[b]!.savedAt)
      .slice(0, hosts.length - MAX_STORED_PROFILES)
      .forEach((host) => delete stored[host])
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stored))
  } catch {
    // 存储不可用或已满时只保留内存中的结果。
  }
}

export function readStoredSiteProfile(host: string): StoredSiteProfile | undefined {
  return loadStoredProfiles()[host]
}

/** 退出登录或删除账号时清除：主机名列表会透露聊过的话题。 */
export function clearStoredSiteProfiles() {
  storedProfiles = {}
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 存储不可用时无需处理。
  }
}

// ---------- 批量请求 ----------

async function requestProfiles(hosts: string[]) {
  const waiting = hosts.map((host) => [host, pendingByHost.get(host) ?? []] as const)
  hosts.forEach((host) => pendingByHost.delete(host))
  try {
    const query = hosts.map((host) => `host=${encodeURIComponent(host)}`).join('&')
    const { profiles } = await apiGet<{ profiles: SiteProfileDTO[] }>(`/site-profiles?${query}`)
    saveStoredProfiles(profiles)
    const byHost = new Map(profiles.map((profile) => [profile.host, profile]))
    for (const [host, requests] of waiting) {
      const profile = byHost.get(host) ?? { host, name: null, iconUrl: null, pending: false }
      requests.forEach((request) => request.resolve(profile))
    }
  } catch (error) {
    for (const [, requests] of waiting) requests.forEach((request) => request.reject(error))
  }
}

function flush() {
  flushTimer = null
  const hosts = [...pendingByHost.keys()]
  for (let start = 0; start < hosts.length; start += MAX_HOSTS_PER_REQUEST) {
    void requestProfiles(hosts.slice(start, start + MAX_HOSTS_PER_REQUEST))
  }
}

/** 按主机名读取网站名称与图标；短时间内的多次调用合并为一个请求。 */
export function loadSiteProfile(host: string): Promise<SiteProfileDTO> {
  return new Promise((resolve, reject) => {
    const requests = pendingByHost.get(host) ?? []
    requests.push({ resolve, reject })
    pendingByHost.set(host, requests)
    flushTimer ??= setTimeout(flush, BATCH_DELAY_MS)
  })
}
