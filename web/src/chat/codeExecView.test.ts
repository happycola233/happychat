import { describe, expect, it } from 'vitest'
import {
  CODE_EXEC_CODE_FOLD_MIN_LINES,
  CODE_EXEC_OUTPUT_FOLD_MIN_LINES,
  DEFAULT_CODE_EXEC_VIEW,
  codeExecViewKey,
  estimateVisualLineCount,
  forgetCodeExecView,
  rememberCodeExecView,
  rememberedCodeExecView,
  resolveCodeSectionFold,
  resolveOutputSectionFold,
} from './codeExecView'

const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index}`)

describe('estimateVisualLineCount', () => {
  it('区分自动折行与单行不折行模式下的视觉行数', () => {
    const longSingleLineJson = JSON.stringify({
      type: 'web_fetch_result',
      content: 'x'.repeat(1500),
    })

    expect(estimateVisualLineCount('', true)).toBe(0)
    expect(estimateVisualLineCount(longSingleLineJson, false)).toBe(1)
    expect(estimateVisualLineCount(longSingleLineJson, true)).toBeGreaterThan(18)
  })

  it('按双列宽估算中日韩文本折行行数', () => {
    const cjkLine = '到处逛逛看看有什么新内容'.repeat(6) // 72 个汉字 ≈ 144 半角列
    expect(estimateVisualLineCount(cjkLine, true, 76)).toBe(2)
  })
})

describe('resolveOutputSectionFold', () => {
  it('短输出完整展示，多行长输出提示展开全部行数', () => {
    expect(
      resolveOutputSectionFold({
        output: lines(CODE_EXEC_OUTPUT_FOLD_MIN_LINES).join('\n'),
        expanded: false,
      }),
    ).toMatchObject({ foldable: false, folded: false })

    expect(
      resolveOutputSectionFold({
        output: lines(30).join('\n'),
        expanded: false,
      }),
    ).toMatchObject({
      foldable: true,
      folded: true,
      toggleLabel: '展开全部 30 行',
    })

    expect(
      resolveOutputSectionFold({
        output: lines(30).join('\n'),
        expanded: true,
      }),
    ).toMatchObject({
      foldable: true,
      folded: false,
      toggleLabel: '收起输出',
    })
  })

  it('单行超长 JSON 输出触发限高折叠时显示「展开完整输出」而非「1 行」', () => {
    const singleLineDump = `[{"type":"web_fetch_result","content":"${'a'.repeat(1200)}"}]`

    expect(resolveOutputSectionFold({ output: singleLineDump, expanded: false })).toMatchObject({
      foldable: true,
      folded: true,
      toggleLabel: '展开完整输出',
    })
  })
})

describe('resolveCodeSectionFold', () => {
  it('长多行代码与折行下的超长单行代码按各自语义给出展开文案', () => {
    expect(
      resolveCodeSectionFold({
        code: lines(CODE_EXEC_CODE_FOLD_MIN_LINES).join('\n'),
        wrap: true,
        expanded: false,
      }),
    ).toMatchObject({ foldable: false, folded: false })

    expect(
      resolveCodeSectionFold({
        code: lines(20).join('\n'),
        wrap: true,
        expanded: false,
      }),
    ).toMatchObject({
      foldable: true,
      folded: true,
      toggleLabel: '展开全部 20 行',
    })

    const singleLongCommand = `python3 -c "${'print(1); '.repeat(140)}"`
    expect(
      resolveCodeSectionFold({ code: singleLongCommand, wrap: true, expanded: false }),
    ).toMatchObject({
      foldable: true,
      folded: true,
      toggleLabel: '展开完整代码',
    })
    expect(
      resolveCodeSectionFold({ code: singleLongCommand, wrap: false, expanded: false }),
    ).toMatchObject({
      foldable: false,
      folded: false,
    })
  })
})

describe('remembered code execution views', () => {
  it('默认折行且不展开，仅持久化非默认交互状态', () => {
    const key = codeExecViewKey('python', 'print(1)', '1')
    expect(rememberedCodeExecView(key)).toEqual(DEFAULT_CODE_EXEC_VIEW)

    rememberCodeExecView(key, { wrap: false, codeExpanded: false, outputExpanded: true })
    expect(rememberedCodeExecView(key)).toEqual({
      wrap: false,
      codeExpanded: false,
      outputExpanded: true,
    })

    rememberCodeExecView(key, DEFAULT_CODE_EXEC_VIEW)
    expect(rememberedCodeExecView(key)).toEqual(DEFAULT_CODE_EXEC_VIEW)

    rememberCodeExecView(key, { wrap: true, codeExpanded: true, outputExpanded: false })
    forgetCodeExecView(key)
    expect(rememberedCodeExecView(key)).toEqual(DEFAULT_CODE_EXEC_VIEW)
  })
})
