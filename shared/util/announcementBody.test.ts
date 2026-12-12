import { describe, expect, it } from 'vitest'
import { announcementImageMarkup, announcementImageUrl } from '../schemas/announcement-image'
import { announcementPreview } from './announcementBody'

const image = announcementImageMarkup({
  src: announcementImageUrl('01994a8e-3d09-7777-8aaa-0123456789ab'),
  alt: '更新示意图',
  width: 736,
  height: 414,
  crop: { x: 10, y: 10, width: 80, height: 80 },
})

describe('通知中心公告摘要', () => {
  it('跳过编辑器插入的图片，保留正文、链接文字和型号中的连字符', () => {
    const body = `${image}\n\n## 🚀 示例-6.1 上线\n\n${image}\n\n查看[更新说明](/news)。`
    expect(announcementPreview(body)).toBe('🚀 示例-6.1 上线 查看更新说明。')
  })

  it('纯图片公告不生成摘要，包括外链和引用式图片', () => {
    const body = `${image}\n\n![外链](https://example.com/a(b).png)\n\n![示意图][pic]\n\n[pic]: /chart.png`
    expect(announcementPreview(body)).toBe('')
  })

  it('保留行内图片两侧的文字，忽略注释和代码块', () => {
    const body =
      '更新<img alt="a > b" src="/banner.png" />**已生效**\n\n<!-- 备注 -->\n\n```html\n<img src="/example.png">\n```'
    expect(announcementPreview(body)).toBe('更新 已生效')
  })
})
