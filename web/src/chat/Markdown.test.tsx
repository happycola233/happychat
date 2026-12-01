import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Markdown } from './Markdown'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Markdown code blocks', () => {
  it('shows the fenced code language in the code block header', () => {
    const html = renderToStaticMarkup(<Markdown text={'```bash\narchive/codex-prototype\n```'} />)

    expect(html).toContain('Bash')
    expect(html).toContain('aria-label="复制代码"')
    expect(html).toContain('archive/codex-prototype')
    expect(html).toContain('hc-code-block')
  })

  it('shows Text for code blocks without a language', () => {
    const html = renderToStaticMarkup(<Markdown text={'```\nplain\n```'} />)

    expect(html).toContain('Text')
  })

  it('keeps the answer code copy button on a sticky rail', () => {
    const html = renderToStaticMarkup(<Markdown text={'```ts\nconst a = 1\n```'} />)

    expect(html).toContain('hc-code-copy-rail-sticky')
    expect(html).toContain('overflow-clip')
    expect(html).not.toContain('overflow-hidden')
  })

  it('folds long finished code to its first lines with an expand button', () => {
    const source = Array.from({ length: 40 }, (_, index) => `const value${index} = ${index}`)
    const html = renderToStaticMarkup(<Markdown text={['```ts', ...source, '```'].join('\n')} />)

    expect(html).toContain('data-fold="head"')
    expect(html).toContain('hc-code-folded')
    expect(html).toContain('展开全部 40 行')
    expect(html).toContain('aria-label="展开代码"')
  })

  it('keeps short code fully visible without fold controls', () => {
    const html = renderToStaticMarkup(<Markdown text={'```ts\nconst a = 1\n```'} />)

    expect(html).not.toContain('data-fold')
    expect(html).not.toContain('展开代码')
  })

  it('follows the newest lines of a long code block that is still streaming', () => {
    const source = Array.from({ length: 20 }, (_, index) => `print(${index})`)
    const html = renderToStaticMarkup(
      <Markdown text={['```python', ...source].join('\n')} animate />,
    )

    expect(html).toContain('data-fold="tail"')
    expect(html).not.toContain('展开全部')
  })

  it('does not fold code inside reasoning', () => {
    const source = Array.from({ length: 40 }, (_, index) => `step ${index}`)
    const html = renderToStaticMarkup(
      <Markdown text={['```text', ...source, '```'].join('\n')} variant="reasoning" />,
    )

    expect(html).not.toContain('data-fold')
  })

  it('keeps reasoning code copy buttons static inside the collapsible track', () => {
    const html = renderToStaticMarkup(
      <Markdown text={'```ts\nconst a = 1\n```'} variant="reasoning" />,
    )

    expect(html).toContain('hc-code-copy-rail')
    expect(html).not.toContain('hc-code-copy-rail-sticky')
  })
})

describe('Markdown tables', () => {
  it('renders tables with the shared table block and copy action', () => {
    const html = renderToStaticMarkup(
      <Markdown text={'| 项目 | 内容 |\n| --- | --- |\n| 主题 | 你想整理的内容 |'} />,
    )

    expect(html).toContain('hc-table-block')
    expect(html).toContain('aria-label="复制表格"')
    expect(html).toContain('opacity-0')
    expect(html).toContain('group-hover/table:opacity-100')
    expect(html).toContain('<th>项目</th>')
    expect(html).toContain('<td>你想整理的内容</td>')
  })

  it('keeps GFM task list checkboxes disabled and non-interactive', () => {
    const html = renderToStaticMarkup(<Markdown text={'- [x] done\n- [ ] todo'} />)

    expect(html).toContain('type="checkbox"')
    expect(html).toContain('disabled=""')
    expect(html).toContain('checked=""')
    expect(html).toContain('done')
    expect(html).toContain('todo')
  })
})

describe('Markdown headings and inline HTML', () => {
  it('renders all six heading levels as headings', () => {
    const html = renderToStaticMarkup(
      <Markdown text={'# 一级\n\n## 二级\n\n### 三级\n\n#### 四级\n\n##### 五级\n\n###### 六级'} />,
    )

    expect(html).toContain('<h1>一级</h1>')
    expect(html).toContain('<h2>二级</h2>')
    expect(html).toContain('<h3>三级</h3>')
    expect(html).toContain('<h4>四级</h4>')
    expect(html).toContain('<h5>五级</h5>')
    expect(html).toContain('<h6>六级</h6>')
  })

  it('allows the supported safe inline HTML subset', () => {
    const html = renderToStaticMarkup(
      <Markdown
        text={
          '第一行<br>\n第二行\n\n<strong>粗体</strong> <em>斜体</em> <u>下划线</u>\n\nH<sub>2</sub>O x<sup>2</sup> <mark>高亮</mark> <kbd>Ctrl</kbd>'
        }
      />,
    )

    expect(html).toContain('第一行<br/>')
    expect(html).toContain('<strong>粗体</strong>')
    expect(html).toContain('<em>斜体</em>')
    expect(html).toContain('<u>下划线</u>')
    expect(html).toContain('H<sub>2</sub>O')
    expect(html).toContain('x<sup>2</sup>')
    expect(html).toContain('<mark>高亮</mark>')
    expect(html).toContain('<kbd>Ctrl</kbd>')
  })

  it('keeps only safe span styles', () => {
    const html = renderToStaticMarkup(
      <Markdown
        text={
          '<span style="color: #409eff; font-size: 20px; background-image: url(javascript:alert(1)); position: fixed;">蓝色文字</span>'
        }
      />,
    )

    expect(html).toContain('<span style="color:#409eff;font-size:20px">蓝色文字</span>')
    expect(html).not.toContain('background-image')
    expect(html).not.toContain('position')
    expect(html).not.toContain('javascript:')
  })

  it('turns double equals marker syntax into mark elements', () => {
    const html = renderToStaticMarkup(<Markdown text={'这是 ==高亮文字=='} />)

    expect(html).toContain('<mark>高亮文字</mark>')
  })
})

describe('Markdown CJK-friendly emphasis', () => {
  it.each([
    ['粗体', '**文字。**文字', '<strong>文字。</strong>文字'],
    ['斜体', '*文字。*文字', '<em>文字。</em>文字'],
    ['日文', '**テスト。**続き', '<strong>テスト。</strong>続き'],
    ['韩文', '**테스트(완료)**다음', '<strong>테스트(완료)</strong>다음'],
    ['GFM 删除线', '~~文字。~~文字', '<del>文字。</del>文字'],
  ])('renders adjacent %s delimiters around CJK punctuation', (_label, text, expected) => {
    const html = renderToStaticMarkup(<Markdown text={text} />)

    expect(html).toContain(expected)
  })

  it('keeps single tildes in ranges as plain text', () => {
    const html = renderToStaticMarkup(<Markdown text={'今天 15~20℃，明天 18~25℃。'} />)

    expect(html).not.toContain('<del>')
    expect(html).toContain('今天 15~20℃，明天 18~25℃。')
  })

  it('supports CJK punctuation next to both opening and closing delimiters', () => {
    const html = renderToStaticMarkup(<Markdown text={'前文**（重点。）**后文'} />)

    expect(html).toContain('前文<strong>（重点。）</strong>后文')
  })

  it('handles common CJK closing punctuation before an adjacent sentence', () => {
    const punctuationMarks = [
      '。',
      '，',
      '、',
      '！',
      '？',
      '；',
      '：',
      '）',
      '》',
      '】',
      '”',
      '’',
      '…',
      '—',
    ]

    for (const punctuation of punctuationMarks) {
      const html = renderToStaticMarkup(<Markdown text={`**文字${punctuation}**后文`} />)

      expect(html, `punctuation: ${punctuation}`).toContain(
        `<strong>文字${punctuation}</strong>后文`,
      )
    }
  })

  it('keeps nested Markdown inside CJK-friendly strong emphasis', () => {
    const html = renderToStaticMarkup(
      <Markdown text={'**请看[文档](https://example.com)。**继续'} />,
    )

    expect(html).toContain('<strong>请看<a href="https://example.com"')
    expect(html).toContain('>文档</a>。</strong>继续')
  })

  it('also applies while streaming without leaking delimiter markers', () => {
    const html = renderToStaticMarkup(<Markdown text={'**文字。**文字'} animate />)

    expect(html).toContain('<strong><span class="hc-stream-seg">文字。</span></strong>')
    expect(html).not.toContain('**')
  })

  it('keeps emphasis stable when text arrives after a completed CJK delimiter', () => {
    const incomplete = renderToStaticMarkup(<Markdown text={'**文字'} animate />)
    const justClosed = renderToStaticMarkup(<Markdown text={'**文字。**'} animate />)
    const continued = renderToStaticMarkup(<Markdown text={'**文字。**后'} animate />)

    expect(incomplete).not.toContain('<strong>')
    expect(justClosed).toContain('<strong>')
    expect(continued).toContain('<strong>')
    expect(continued).not.toContain('**')
  })

  it('does not relax the original CommonMark rules for non-CJK text', () => {
    const html = renderToStaticMarkup(<Markdown text={'**English.**word'} />)

    expect(html).toContain('**English.**word')
    expect(html).not.toContain('<strong>')
  })

  it('keeps delimiter-like text inside code literal', () => {
    const html = renderToStaticMarkup(
      <Markdown text={'`**文字。**文字`\n\n```md\n**文字。**文字\n```'} />,
    )

    expect(html).toContain('<code>**文字。**文字</code>')
    expect(html).toContain('**文字。**文字')
    expect(html).not.toContain('<strong>')
  })

  it('keeps escaped delimiters literal', () => {
    const html = renderToStaticMarkup(<Markdown text={'\\*\\*文字。\\*\\*文字'} />)

    expect(html).toContain('**文字。**文字')
    expect(html).not.toContain('<strong>')
  })
})

describe('Markdown GitHub Alerts', () => {
  it('renders all supported GitHub alert types without leaking marker lines', () => {
    const html = renderToStaticMarkup(
      <Markdown
        text={[
          '> [!NOTE]',
          '> 这是一条普通说明。',
          '',
          '> [!TIP]',
          '> 这是一条技巧提示。',
          '',
          '> [!IMPORTANT]',
          '> 这是一条重要信息。',
          '',
          '> [!WARNING]',
          '> 这是一条警告信息。',
          '',
          '> [!CAUTION]',
          '> 这是一条危险提示。',
        ].join('\n')}
      />,
    )

    for (const [type, title] of [
      ['note', 'Note'],
      ['tip', 'Tip'],
      ['important', 'Important'],
      ['warning', 'Warning'],
      ['caution', 'Caution'],
    ] as const) {
      expect(html).toContain(`hc-md-alert-${type}`)
      expect(html).toContain(`data-alert-type="${type}"`)
      expect(html).toContain(`>${title}</span>`)
    }
    expect(html.match(/hc-md-alert-icon/g)).toHaveLength(5)
    expect(html).not.toContain('[!NOTE]')
    expect(html).not.toContain('[!TIP]')
    expect(html).not.toContain('[!IMPORTANT]')
    expect(html).not.toContain('[!WARNING]')
    expect(html).not.toContain('[!CAUTION]')
    expect(html).toContain('这是一条危险提示。')
  })

  it('keeps rich markdown content inside alerts', () => {
    const html = renderToStaticMarkup(
      <Markdown
        text={[
          '> [!TIP]',
          '> **重点** [链接](https://example.com) 和 \\( a+b \\)',
          '>',
          '> - 父项',
          '>   - 子项',
          '>',
          '> ```ts',
          '> const ok = true',
          '> ```',
        ].join('\n')}
      />,
    )

    expect(html).toContain('hc-md-alert-tip')
    expect(html).toContain('<strong>重点</strong>')
    expect(html).toContain('href="https://example.com"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('<ul>')
    expect(html).toContain('子项')
    expect(html).toContain('katex')
    expect(html).toContain('hc-code-block')
    expect(html).toContain('TypeScript')
  })

  it('keeps unknown, non-leading, and same-line markers as ordinary blockquotes', () => {
    const unknown = renderToStaticMarkup(<Markdown text={'> [!FOO]\n> 普通引用'} />)
    const nonLeading = renderToStaticMarkup(<Markdown text={'> 普通引用\n> [!NOTE]\n> 仍然普通'} />)
    const sameLine = renderToStaticMarkup(<Markdown text={'> [!NOTE] 这不是 alert'} />)

    expect(unknown).not.toContain('hc-md-alert')
    expect(unknown).toContain('[!FOO]')
    expect(nonLeading).not.toContain('hc-md-alert')
    expect(nonLeading).toContain('[!NOTE]')
    expect(sameLine).not.toContain('hc-md-alert')
    expect(sameLine).toContain('[!NOTE] 这不是 alert')
  })

  it('recognizes alerts while streaming and keeps the title out of fade segments', () => {
    const html = renderToStaticMarkup(<Markdown text={'> [!tip]\n> 你好 world'} animate />)

    expect(html).toContain('hc-md-alert-tip')
    expect(html).toContain('<span>Tip</span>')
    expect(html).not.toContain('[!tip]')
    expect(html).not.toContain('<span class="hc-stream-seg">Tip</span>')
    expect(html).toContain('<span class="hc-stream-seg">你好 world</span>')
  })
})

describe('Markdown footnotes', () => {
  it('keeps footnote anchors on the current page and preserves generated metadata', () => {
    const html = renderToStaticMarkup(<Markdown text={'正文[^time]\n\n[^time]: 脚注内容。'} />)

    expect(html).toContain('class="footnotes"')
    expect(html).toContain('data-footnote-ref')
    expect(html).toContain('aria-describedby="footnote-label"')
    expect(html).toContain('data-footnote-backref')
    expect(html).toContain('aria-label="返回正文 1"')
    expect(html).toContain('↩')
    expect(html).toContain('text-neutral-400')
    expect(html).toMatch(/href="#[^"]*fn-time"/)
    expect(html).toMatch(/id="[^"]*fnref-time"/)
    expect(html).not.toMatch(/href="#[^"]*" target="_blank"/)
  })

  it('still opens ordinary markdown links in a new tab', () => {
    const html = renderToStaticMarkup(<Markdown text={'[OpenAI](https://openai.com)'} />)

    expect(html).toContain('href="https://openai.com"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noreferrer"')
  })
})

describe('Markdown images', () => {
  it.each([
    ['static', false],
    ['streaming', true],
  ])('renders standard image syntax in %s mode', (_mode, animate) => {
    const html = renderToStaticMarkup(
      <Markdown text={'![说明](https://example.com/demo.png "图片标题")'} animate={animate} />,
    )

    expect(html).toContain('<img src="https://example.com/demo.png" alt="说明" title="图片标题"/>')
  })
})

describe('Markdown math', () => {
  it('renders LaTeX display delimiters through KaTeX', () => {
    const html = renderToStaticMarkup(<Markdown text={'\\[ x=\\frac{1}{2} \\]'} />)

    expect(html).toContain('katex-display')
    expect(html).toContain('aria-hidden="true"')
    expect(html).not.toContain('[ x=\\frac')
  })

  it('renders LaTeX inline delimiters through KaTeX', () => {
    const html = renderToStaticMarkup(<Markdown text={'这是 \\( a+b \\) 公式'} />)

    expect(html).toContain('katex')
    expect(html).not.toContain('\\( a+b \\)')
  })

  it('renders display math inside one continuous blockquote', () => {
    const text = [
      '幂级数里不要写成“规定 \\(0^0=1\\)”，更严谨应该写成：',
      '',
      '> 在幂级数  ',
      '> \\[',
      '> \\sum_{n=0}^{\\infty}a_n(x-x_0)^n',
      '> \\]',
      '> 中，**第 \\(n=0\\) 项按常数项 \\(a_0\\) 处理**，即 \\((x-x_0)^0\\) 视为 \\(1\\)。  ',
      '> 因此当 \\(x=x_0\\) 时，',
      '> \\[',
      '> \\sum_{n=0}^{\\infty}a_n(x-x_0)^n=a_0.',
      '> \\]',
      '> 但这不等于说一般情况下 \\(0^0=1\\)。',
    ].join('\n')
    const html = renderToStaticMarkup(<Markdown text={text} />)

    expect(html.match(/<blockquote>/g)).toHaveLength(1)
    expect(html.match(/katex-display/g)?.length).toBeGreaterThanOrEqual(2)
    expect(html).toContain('<strong>第 ')
    expect(html).not.toContain('&gt;')
  })

  it('keeps dollar amounts as text instead of parsing them as math', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const text =
      '报价约 **$64,928**，24h 跌约 **2.52%**，高低约 **$66,754 / $64,796**，市值约 **$1.30T**。'
    const html = renderToStaticMarkup(<Markdown text={text} />)

    expect(html).not.toContain('katex')
    expect(html).toContain('$64,928')
    expect(html).toContain('2.52%')
    expect(html).toContain('$66,754 / $64,796')
    expect(html).toContain('$1.30T')
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('Markdown 流式渐入', () => {
  it('animate 时把同一次到达的正文整段包进 hc-stream-seg', () => {
    const html = renderToStaticMarkup(<Markdown text={'你好 world'} animate />)

    expect(html).toContain('<p><span class="hc-stream-seg">你好 world</span></p>')
  })

  it('默认（非流式）不包裹，正文保持连续文本', () => {
    const html = renderToStaticMarkup(<Markdown text={'你好世界'} />)

    expect(html).not.toContain('hc-stream-seg')
    expect(html).toContain('你好世界')
  })

  it('animate 时跳过代码块，只对普通文字渐入', () => {
    const html = renderToStaticMarkup(<Markdown text={'看 `code` 这里'} animate />)

    // 行内代码原样保留，内部不拆分。
    expect(html).toContain(
      '<span class="hc-stream-seg">看 </span><code>code</code><span class="hc-stream-seg"> 这里</span>',
    )
  })

  it('流式分块渲染与整篇渲染的结构一致', () => {
    const text = [
      '# 标题',
      '第一段 **粗体** 与 `code`，以及 $$x^2$$。',
      '- 列表一\n\n- 列表二\n  - 嵌套',
      '| 列 | 值 |\n| --- | --- |\n| a | 1 |',
      '```ts\nconst a = 1\n\nconst b = 2\n```',
      '$$\nE = mc^2\n$$',
      '> [!note]\n> 提示内容',
      '1. 有序\n2. 列表',
      '末段\n===',
    ].join('\n\n')
    const unwrapFade = (html: string) =>
      html.replace(/<span class="hc-stream-seg">([^<]*)<\/span>/g, '$1').replace(/>\s+</g, '><')

    const streaming = renderToStaticMarkup(<Markdown text={text} animate />)
    const settled = renderToStaticMarkup(<Markdown text={text} />)

    expect(streaming).toContain('hc-stream-seg')
    expect(unwrapFade(streaming)).toBe(unwrapFade(settled))
  })

  it('流式文本含脚注定义时整篇渲染，引用照常解析', () => {
    const html = renderToStaticMarkup(
      <Markdown text={'正文[^a]\n\n下一段\n\n[^a]: 脚注内容。'} animate />,
    )

    expect(html).toContain('data-footnote-ref')
    expect(html).toContain('脚注内容。')
    expect(html).not.toContain('hc-stream-seg')
  })
})

// 公告正文复用同一渲染器（作者为管理员，但仍须保证不执行不可信 HTML）。
describe('Markdown 安全性', () => {
  it('过滤原始 HTML 中的脚本与图片事件处理器', () => {
    const html = renderToStaticMarkup(
      <Markdown
        text={
          '<script>alert(1)</script>\n\n<img src="https://example.com/raw.png" alt="说明" onerror="alert(2)">\n\n正文照常'
        }
      />,
    )

    // 图片是受支持的安全标签，但原始 HTML 仍不能带入脚本或事件处理器。
    expect(html).not.toContain('<script>')
    expect(html).toContain('<img src="https://example.com/raw.png" alt="说明"/>')
    expect(html).not.toContain('onerror')
    expect(html).toContain('正文照常')
  })

  it('过滤 raw HTML 的危险属性与非白名单标签', () => {
    const html = renderToStaticMarkup(
      <Markdown
        text={
          '<span onclick="alert(1)" style="color: red; font-size: 99px; width: 999px;">安全文字</span><iframe src="https://example.com"></iframe>'
        }
      />,
    )

    expect(html).toContain('<span style="color:red">安全文字</span>')
    expect(html).not.toContain('onclick')
    expect(html).not.toContain('font-size')
    expect(html).not.toContain('width')
    expect(html).not.toContain('<iframe')
  })

  it('中和 javascript: 链接与图片协议', () => {
    const html = renderToStaticMarkup(
      <Markdown text={'[点我](javascript:alert(1))\n\n![危险图片](javascript:alert(2))'} />,
    )

    expect(html).not.toContain('javascript:')
    expect(html).toContain('点我')
    expect(html).toContain('alt="危险图片"')
  })
})

describe('Markdown preview', () => {
  it('保留中文粗体、列表和代码，不挂载链接、图片、复制按钮或 Mermaid 图表', () => {
    const html = renderToStaticMarkup(
      <Markdown
        variant="preview"
        text={[
          '**重点。**后续',
          '',
          '- 第一项',
          '- 第二项',
          '',
          '[参考](https://example.test)',
          '',
          '![插图](https://example.test/image.png)',
          '',
          '```mermaid',
          'flowchart TD',
          'A-->B',
          '```',
        ].join('\n')}
      />,
    )
    expect(html).toContain('<strong>重点。</strong>')
    expect(html).toContain('<ul>')
    expect(html).toContain('<li>第一项</li>')
    expect(html).toContain('<pre>')
    expect(html).toContain('[图片：插图]')
    expect(html).not.toMatch(/<(?:button|a|img)\b/)
    expect(html).not.toContain('正在渲染图表')
  })
})

describe('Markdown Mermaid', () => {
  it('uses the Mermaid renderer for completed mermaid fences', () => {
    const html = renderToStaticMarkup(<Markdown text={'```mermaid\nflowchart TD\nA-->B\n```'} />)

    expect(html).toContain('Mermaid')
    expect(html).toContain('正在渲染图表')
    expect(html).not.toContain('hc-code-block')
  })

  it('keeps mermaid fences as code blocks while streaming', () => {
    const html = renderToStaticMarkup(
      <Markdown text={'```mermaid\nflowchart TD\nA-->B\n```'} animate />,
    )

    expect(html).toContain('hc-code-block')
    expect(html).toContain('Mermaid')
    expect(html).toContain('flowchart TD')
  })
})

describe('Markdown artifacts', () => {
  const artifact = '```artifact\n<title>正弦曲线</title>\n<div id="board"></div>\n```'

  it('renders answer artifact fences as sandboxed cards', () => {
    const html = renderToStaticMarkup(<Markdown text={`图像：\n\n${artifact}`} />)

    expect(html).toContain('data-testid="artifact-block"')
    expect(html).toContain('正弦曲线')
    expect(html).not.toContain('hc-artifact-stream')
  })

  it('renders svg fences as artifacts too', () => {
    const html = renderToStaticMarkup(
      <Markdown text={'```svg\n<svg viewBox="0 0 10 10"><title>杠杆</title></svg>\n```'} />,
    )

    expect(html).toContain('data-testid="artifact-block"')
    expect(html).toContain('杠杆')
  })

  it('waits for the closing fence while streaming, then runs before the answer ends', () => {
    const open = renderToStaticMarkup(
      <Markdown text={'图像：\n\n```artifact\n<title>正弦曲线</title>\n<div>'} animate />,
    )
    const closed = renderToStaticMarkup(<Markdown text={`图像：\n\n${artifact}`} animate />)

    expect(open).toContain('hc-artifact-stream')
    expect(open).toContain('2 行')
    expect(closed).toContain('data-testid="artifact-block"')
    expect(closed).not.toContain('hc-artifact-stream')
    expect(closed).toContain('aria-label="查看代码"')
  })

  it('waits for the whole answer when definitions force whole-document streaming', () => {
    const html = renderToStaticMarkup(
      <Markdown text={`结论[^1]\n\n${artifact}\n\n[^1]: 来源`} animate />,
    )

    expect(html).toContain('hc-artifact-stream')
    expect(html).toContain('data-testid="artifact-glyph"')
  })

  it('keeps artifact fences as highlighted code in reasoning and as a label in previews', () => {
    const reasoning = renderToStaticMarkup(<Markdown text={artifact} variant="reasoning" />)
    expect(reasoning).not.toContain('data-testid="artifact-block"')
    expect(reasoning).toContain('HTML')
    expect(reasoning).toContain('hljs')

    const preview = renderToStaticMarkup(<Markdown text={artifact} variant="preview" />)
    expect(preview).toContain('[Artifact：正弦曲线]')
    expect(preview).not.toContain('&lt;div')
  })
})

describe('Markdown web citations', () => {
  const render = (element: ReactElement) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>{element}</QueryClientProvider>,
    )

  it('merges adjacent citations into one chip and drops the parentheses', () => {
    const html = render(
      <Markdown
        text={
          '结论。 ([a.com](https://a.com/x)) ([www.b.org](https://www.b.org/y))后文 ([官网](https://c.com))'
        }
      />,
    )

    expect(html).toContain('aria-label="来源：a.com 等 2 个网页"')
    expect(html).toContain('结论。<a')
    expect(html).toContain('后文 (<a href="https://c.com"')
  })

  it('leaves code untouched', () => {
    const html = render(<Markdown text={'`([a.com](https://a.com))`'} />)

    expect(html).not.toContain('来源：')
  })

  it('does not trust citation markup written as raw HTML', () => {
    const html = render(
      <Markdown text={'<cite data-citation-urls="javascript:alert(1)">伪造</cite>'} />,
    )

    expect(html).not.toContain('来源：')
    expect(html).not.toContain('javascript:')
  })

  it('drops citations from previews', () => {
    const html = render(<Markdown text={'结论。 ([a.com](https://a.com/x))'} variant="preview" />)

    expect(html).toContain('结论。')
    expect(html).not.toContain('a.com')
  })
})
