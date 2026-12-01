import { describe, expect, it } from 'vitest'
import type { UrlCitation } from '../types/domain'
import {
  citationHostLabel,
  isCitationLinkLabel,
  stripInlineCitations,
  trimPendingCitation,
  withCitationLinks,
} from './citations'

function citation(url: string, start: number, end: number, title = ''): UrlCitation {
  return { type: 'url_citation', url, title, start_index: start, end_index: end }
}

describe('citation host labels', () => {
  it('uses the lowercase host without www', () => {
    expect(citationHostLabel('https://www.Asus.com/ca-en/')).toBe('asus.com')
    expect(citationHostLabel('not a url')).toBeNull()
  })

  it('recognizes links whose text is the host of their URL', () => {
    expect(isCitationLinkLabel('nvidianews.nvidia.com', 'https://nvidianews.nvidia.com/a')).toBe(
      true,
    )
    expect(isCitationLinkLabel('asus.com', 'https://www.asus.com/x')).toBe(true)
    expect(isCitationLinkLabel('官方公告', 'https://nvidianews.nvidia.com/a')).toBe(false)
  })
})

describe('withCitationLinks', () => {
  it('leaves inline OpenAI citations untouched', () => {
    const text = '他已复职。 ([nvidianews.nvidia.com](https://nvidianews.nvidia.com/news/a))'
    const annotations = [citation('https://nvidianews.nvidia.com/news/a', 6, text.length)]

    expect(withCitationLinks(text, annotations)).toBe(text)
  })

  it('adds one grouped link run after a cited span', () => {
    const text = '听证会定在周三。后续还有安排。'
    const end = '听证会定在周三。'.length
    const annotations = [
      citation('https://banking.senate.gov/hearings', 0, end),
      citation('https://www.reuters.com/world/', 0, end),
      citation('https://banking.senate.gov/hearings', 0, end),
    ]

    expect(withCitationLinks(text, annotations)).toBe(
      '听证会定在周三。([banking.senate.gov](<https://banking.senate.gov/hearings>)) ([reuters.com](<https://www.reuters.com/world/>))后续还有安排。',
    )
  })

  it('keeps the citation on the cited line when the span ends with a line break', () => {
    const cited = '1. 三个委员会联合传唤。\n'
    const text = `${cited}2. 导火索。`

    expect(withCitationLinks(text, [citation('https://a.com/x', 0, cited.length)])).toBe(
      '1. 三个委员会联合传唤。([a.com](<https://a.com/x>))\n2. 导火索。',
    )
  })

  it('replaces leaked ChatGPT cite tokens with their citation or removes them', () => {
    const covered = '\uE200cite\uE202turn12view5\uE202turn9view2\uE201'
    const orphan = '\uE200cite\uE202turn3search5\uE201'
    const text = `已锁定。${covered}\n\n另一段。${orphan}`
    const start = '已锁定。'.length
    const annotations = [citation('https://example.com/item', start, start + covered.length)]

    expect(withCitationLinks(text, annotations)).toBe(
      '已锁定。([example.com](<https://example.com/item>))\n\n另一段。',
    )
  })

  it('ignores unsafe citation URLs', () => {
    expect(withCitationLinks('内容', [citation('javascript:alert(1)', 0, 2)])).toBe('内容')
  })
})

describe('trimPendingCitation', () => {
  it.each([
    ['结论。 ([nvid', '结论。'],
    ['结论。 ([nvidianews.nvidia.com](https://nvidianews.nv', '结论。'],
    ['结论。 ([nvidianews.nvidia.com](https://x.com/a)', '结论。'],
  ])('hides an unfinished citation at the end of %s', (text, expected) => {
    expect(trimPendingCitation(text)).toBe(expected)
  })

  it('keeps finished citations and ordinary parentheses', () => {
    const done = '结论。 ([x.com](https://x.com/a))'
    expect(trimPendingCitation(done)).toBe(done)
    expect(trimPendingCitation('范围 (1, 2)')).toBe('范围 (1, 2)')
  })
})

describe('stripInlineCitations', () => {
  it('removes host-labelled citations and leaked tokens but keeps ordinary links', () => {
    expect(
      stripInlineCitations(
        '他已复职。 ([nvidianews.nvidia.com](https://nvidianews.nvidia.com/a?utm_source=openai))详见 ([官网](https://a.com))。\uE200cite\uE202turn1search0\uE201',
      ),
    ).toBe('他已复职。详见 ([官网](https://a.com))。')
  })
})
