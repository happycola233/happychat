import { describe, expect, it } from 'vitest'
import { collectMessageSources, readableSourceUrl } from './citationSources'

describe('collectMessageSources', () => {
  it('lists cited pages in text order and the rest of the searched pages after them', () => {
    const sources = collectMessageSources(
      [
        {
          type: 'url_citation',
          url: 'https://b.com/2',
          title: '',
          start_index: 30,
          end_index: 40,
        },
        {
          type: 'url_citation',
          url: 'https://a.com/1',
          title: 'A 页面',
          start_index: 0,
          end_index: 10,
        },
        {
          type: 'url_citation',
          url: 'https://a.com/1',
          title: 'A 页面',
          start_index: 50,
          end_index: 60,
        },
      ],
      [
        { kind: 'reasoning' },
        {
          kind: 'search',
          action: {
            type: 'search',
            sources: [{ url: 'https://b.com/2', title: 'B 页面' }, { url: 'https://www.c.org/3' }],
          },
        },
        { kind: 'search', action: null },
      ],
    )

    expect(sources.cited).toEqual([
      { url: 'https://a.com/1', host: 'a.com', title: 'A 页面' },
      { url: 'https://b.com/2', host: 'b.com', title: 'B 页面' },
    ])
    expect(sources.more).toEqual([{ url: 'https://www.c.org/3', host: 'c.org', title: null }])
  })
})

describe('readableSourceUrl', () => {
  it('shows host and decoded path without the query string', () => {
    expect(
      readableSourceUrl('https://bkso.baidu.com/item/%E4%BC%8A%E5%8D%A1/1?utm_source=openai'),
    ).toBe('bkso.baidu.com/item/伊卡/1')
    expect(readableSourceUrl('https://www.asus.com/')).toBe('asus.com')
  })
})
