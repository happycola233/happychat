import { describe, expect, it } from 'vitest'
import { decodeHtml, normalizeSiteHost, parseSiteHead, sniffImageMime } from './site-metadata'

const page = new URL('https://nvidianews.nvidia.com/news/')

describe('parseSiteHead', () => {
  it('prefers og:site_name and orders icons by closeness to 64px', () => {
    const head = parseSiteHead(
      `<!doctype html><html><head>
        <title>Home | Something Else</title>
        <meta property="og:site_name" content="NVIDIA Newsroom">
        <link rel="icon" href="/favicon-16.png" sizes="16x16">
        <link rel="apple-touch-icon" href="/apple.png">
        <link rel="icon" href="icon-64.png" sizes="64x64">
        <link rel="mask-icon" href="/mask.svg">
      </head><body><title>正文标题不算</title></body></html>`,
      page,
    )

    expect(head.name).toBe('NVIDIA Newsroom')
    expect(head.icons.map((url) => url.href)).toEqual([
      'https://nvidianews.nvidia.com/news/icon-64.png',
      'https://nvidianews.nvidia.com/apple.png',
      'https://nvidianews.nvidia.com/favicon-16.png',
    ])
  })

  it.each([
    ['百度百科_全球领先的中文百科全书', '百度百科'],
    ['GitHub · Build and ship software', 'GitHub'],
    ['BBC - Home', 'BBC'],
    ['米折网', '米折网'],
    ['澎湃新闻-专注时政与思想-ThePaper.cn', '澎湃新闻'],
    ['财经首页_东方财富网', '东方财富网'],
    ['首页 | 联合早报', '联合早报'],
    ['Home - Example Corp', 'Example Corp'],
    ['GPT-5 发布会', 'GPT-5 发布会'],
  ])('takes the first segment of the homepage title %s', (title, expected) => {
    expect(parseSiteHead(`<title>${title}</title>`, page).name).toBe(expected)
  })

  it('rejects overly long names', () => {
    expect(parseSiteHead(`<title>${'很长的标题'.repeat(10)}</title>`, page).name).toBeNull()
  })
})

describe('decodeHtml', () => {
  it('honors the charset declared in the page', () => {
    const gbk = Buffer.from([0xb0, 0xd9, 0xb6, 0xc8]) // 「百度」的 GBK 编码
    const body = Buffer.concat([Buffer.from('<meta charset="gbk"><title>'), gbk])

    expect(decodeHtml(body, 'text/html')).toContain('百度')
  })
})

describe('sniffImageMime', () => {
  it.each([
    [Buffer.from('89504e470d0a1a0a', 'hex'), 'image/png'],
    [Buffer.from('ffd8ffe0', 'hex'), 'image/jpeg'],
    [Buffer.from('GIF87a'), 'image/gif'],
    [Buffer.from('GIF89a'), 'image/gif'],
    [Buffer.from('RIFF0000WEBPVP8 '), 'image/webp'],
    [Buffer.from([0, 0, 1, 0, 1]), 'image/x-icon'],
    [Buffer.from('<?xml version="1.0"?><svg/>'), 'image/svg+xml'],
    [Buffer.from('89504e470d', 'hex'), null],
    [Buffer.from('<!doctype html><title>404</title>'), null],
  ])('detects the MIME of %j as %s', (buffer, mime) => {
    expect(sniffImageMime(buffer)).toBe(mime)
  })
})

describe('normalizeSiteHost', () => {
  it('accepts plain host names and strips www', () => {
    expect(normalizeSiteHost('WWW.Asus.com')).toBe('asus.com')
    expect(normalizeSiteHost('例子.测试')).toBe('xn--fsqu00a.xn--0zwm56d')
  })

  it.each(['localhost', 'a.com:8080', 'a.com/path', 'user@a.com', '[::1]', ''])(
    'rejects %s',
    (host) => {
      expect(normalizeSiteHost(host)).toBeNull()
    },
  )
})
