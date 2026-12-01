import { useQuery } from '@tanstack/react-query'
import type { SiteProfileDTO } from '@shared/types/api'
import { loadSiteProfile, readStoredSiteProfile } from '../api/siteProfiles'

/** 服务端还在获取网站信息时，隔一会儿再取一次。 */
const PENDING_REFETCH_MS = 3000
/** 浏览器缓存里的网站信息超过一天后在后台更新一次。 */
const PROFILE_STALE_MS = 24 * 60 * 60_000

/** 先用浏览器缓存立即渲染，过期后再后台更新。 */
export function useSiteProfile(host: string | null) {
  return useQuery<SiteProfileDTO>({
    queryKey: ['site-profile', host],
    queryFn: () => loadSiteProfile(host!),
    enabled: host !== null,
    initialData: () => (host ? readStoredSiteProfile(host)?.profile : undefined),
    initialDataUpdatedAt: () => (host ? readStoredSiteProfile(host)?.savedAt : undefined),
    staleTime: PROFILE_STALE_MS,
    gcTime: 60 * 60_000,
    retry: false,
    refetchInterval: (query) => (query.state.data?.pending ? PENDING_REFETCH_MS : false),
  })
}
