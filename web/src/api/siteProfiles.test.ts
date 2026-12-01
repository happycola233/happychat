import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SiteProfileDTO } from '@shared/types/api'

const apiGet = vi.fn()
vi.mock('./client', () => ({ apiGet: (path: string) => apiGet(path) }))

function memoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() {
      return values.size
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  }
}

function profile(host: string, overrides: Partial<SiteProfileDTO> = {}): SiteProfileDTO {
  return { host, name: host.toUpperCase(), iconUrl: null, pending: false, ...overrides }
}

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  vi.stubGlobal('localStorage', memoryStorage())
  apiGet.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('site profile loading', () => {
  it('merges hosts requested in the same frame into one request', async () => {
    apiGet.mockResolvedValue({ profiles: [profile('a.com'), profile('b.org')] })
    const { loadSiteProfile } = await import('./siteProfiles')

    const loads = Promise.all([loadSiteProfile('a.com'), loadSiteProfile('b.org')])
    await vi.runAllTimersAsync()

    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(apiGet).toHaveBeenCalledWith('/site-profiles?host=a.com&host=b.org')
    expect((await loads).map((item) => item.name)).toEqual(['A.COM', 'B.ORG'])
  })

  it('remembers finished profiles in the browser and clears them on request', async () => {
    apiGet.mockResolvedValue({
      profiles: [profile('a.com'), profile('slow.net', { name: null, pending: true })],
    })
    const { clearStoredSiteProfiles, loadSiteProfile, readStoredSiteProfile } =
      await import('./siteProfiles')

    const loads = Promise.all([loadSiteProfile('a.com'), loadSiteProfile('slow.net')])
    await vi.runAllTimersAsync()
    await loads

    expect(readStoredSiteProfile('a.com')?.profile.name).toBe('A.COM')
    expect(readStoredSiteProfile('slow.net')).toBeUndefined()

    clearStoredSiteProfiles()
    expect(readStoredSiteProfile('a.com')).toBeUndefined()
    expect(localStorage.getItem('happychat-site-profiles')).toBeNull()
  })
})
