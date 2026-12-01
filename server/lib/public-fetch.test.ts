import { describe, expect, it } from 'vitest'
import { fetchPublicResource, isPublicAddress } from './public-fetch'

describe('isPublicAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.1',
    '192.168.31.26',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:10.0.0.1',
  ])('rejects the internal address %s', (address) => {
    expect(isPublicAddress(address)).toBe(false)
  })

  it.each(['8.8.8.8', '104.18.1.1', '2606:4700::1111', '198.18.0.5'])(
    'allows the public address %s',
    (address) => {
      expect(isPublicAddress(address)).toBe(true)
    },
  )
})

describe('fetchPublicResource', () => {
  it.each([
    'http://127.0.0.1/',
    'http://[::1]/',
    'https://example.com:8443/',
    'ftp://example.com/',
    'https://user:pass@example.com/',
  ])('refuses %s before connecting', async (url) => {
    await expect(
      fetchPublicResource(new URL(url), { accept: '*/*', maxBytes: 1024 }),
    ).rejects.toThrow()
  })

  it('refuses host names that resolve to the local machine', async () => {
    await expect(
      fetchPublicResource(new URL('http://localhost/'), { accept: '*/*', maxBytes: 1024 }),
    ).rejects.toThrow('拒绝访问非公网地址')
  })
})
