import { describe, expect, it } from 'vitest'
import {
  CODE_FOLD_MIN_LINES,
  CODE_FOLD_VISIBLE_LINES,
  codeBlockViewKey,
  codeLineCount,
  forgetCodeBlockView,
  rememberCodeBlockView,
  rememberedCodeBlockView,
  resolveCodeFold,
} from './codeBlockView'

const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index}`)

describe('codeLineCount', () => {
  it('counts source lines', () => {
    expect(codeLineCount('')).toBe(0)
    expect(codeLineCount('one')).toBe(1)
    expect(codeLineCount(lines(30).join('\n'))).toBe(30)
  })
})

describe('resolveCodeFold', () => {
  it('folds finished code only past the minimum length', () => {
    expect(
      resolveCodeFold({ lineCount: CODE_FOLD_MIN_LINES, growing: false, expanded: false }),
    ).toBe('none')
    expect(
      resolveCodeFold({ lineCount: CODE_FOLD_MIN_LINES + 1, growing: false, expanded: false }),
    ).toBe('head')
  })

  it('follows the newest lines once growing code exceeds the visible height', () => {
    expect(
      resolveCodeFold({ lineCount: CODE_FOLD_VISIBLE_LINES, growing: true, expanded: false }),
    ).toBe('none')
    expect(
      resolveCodeFold({ lineCount: CODE_FOLD_VISIBLE_LINES + 1, growing: true, expanded: false }),
    ).toBe('tail')
  })

  it('shows everything after the user expands the block', () => {
    expect(resolveCodeFold({ lineCount: 200, growing: true, expanded: true })).toBe('none')
    expect(resolveCodeFold({ lineCount: 200, growing: false, expanded: true })).toBe('none')
  })
})

describe('remembered code block views', () => {
  it('keeps only non-default choices for the same language and source', () => {
    const key = codeBlockViewKey('ts', 'const remembered = 1')

    rememberCodeBlockView(key, { wrap: true, expanded: false })
    expect(rememberedCodeBlockView(key)).toEqual({ wrap: true, expanded: false })
    expect(rememberedCodeBlockView(codeBlockViewKey('js', 'const remembered = 1'))).toEqual({
      wrap: false,
      expanded: false,
    })

    rememberCodeBlockView(key, { wrap: false, expanded: false })
    expect(rememberedCodeBlockView(key)).toEqual({ wrap: false, expanded: false })
  })

  it('forgets a key that a growing block has moved past', () => {
    const key = codeBlockViewKey(null, 'partial')

    rememberCodeBlockView(key, { wrap: false, expanded: true })
    forgetCodeBlockView(key)

    expect(rememberedCodeBlockView(key)).toEqual({ wrap: false, expanded: false })
  })
})
