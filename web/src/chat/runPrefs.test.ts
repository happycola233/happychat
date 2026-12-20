import { describe, expect, it } from 'vitest'
import type { ModelDTO } from '@shared/types/api'
import { getConversationRunPrefs } from './runPrefs'

const baseModel: ModelDTO = {
  id: 'model-1',
  modelId: 'gpt-test',
  displayName: 'GPT Test',
  description: null,
  tags: [],
  icon: null,
  groupId: null,
  kind: 'responses',
  capabilities: {
    reasoning: true,
    vision: false,
    file_input: false,
    image_generation: false,
    web_search: true,
    x_search: false,
    code_execution: false,
    artifacts: false,
  },
  allowedEfforts: [
    { value: 'none', description: '关闭' },
    { value: 'low', description: '低' },
    { value: 'medium', description: '中' },
    { value: 'high', description: '高' },
  ],
  defaultEffort: 'medium',
  defaultWebSearch: true,
  defaultXSearch: false,
  defaultCodeExecution: false,
  defaultParams: null,
}

describe('getConversationRunPrefs', () => {
  it('keeps explicit web search and reasoning choices for optimistic conversation cache', () => {
    expect(
      getConversationRunPrefs(baseModel, { web_search: false, reasoning_effort: 'high' }),
    ).toEqual({
      web_search: false,
      reasoning_effort: 'high',
    })
  })

  it('fills omitted params from model defaults like the server conversation detail endpoint', () => {
    expect(getConversationRunPrefs(baseModel, {})).toEqual({
      web_search: true,
      reasoning_effort: 'medium',
    })
  })

  it('does not carry text-model params onto image runs', () => {
    expect(
      getConversationRunPrefs(
        {
          ...baseModel,
          kind: 'image',
          capabilities: { ...baseModel.capabilities, reasoning: false, web_search: false },
          allowedEfforts: [],
          defaultEffort: null,
          defaultWebSearch: false,
          defaultXSearch: false,
        },
        { image: { size: 'auto', quality: 'auto' } },
      ),
    ).toBeNull()
  })

  it('does not restore stale Web/X Search params for Chat Completions models', () => {
    expect(
      getConversationRunPrefs(
        {
          ...baseModel,
          kind: 'chat',
          capabilities: { ...baseModel.capabilities, web_search: true, x_search: true },
          defaultWebSearch: true,
          defaultXSearch: true,
        },
        { web_search: true, x_search: true, reasoning_effort: 'high' },
      ),
    ).toEqual({ reasoning_effort: 'high' })
  })

  it.each(['responses', 'anthropic', 'gemini', 'gemini_generate_content'] as const)(
    'restores code execution for %s when enabled',
    (kind) => {
      const model: ModelDTO = {
        ...baseModel,
        kind,
        capabilities: { ...baseModel.capabilities, code_execution: true },
        defaultCodeExecution: true,
      }
      expect(getConversationRunPrefs(model, {})).toMatchObject({ code_execution: true })
      expect(getConversationRunPrefs(model, { code_execution: false })).toMatchObject({
        code_execution: false,
      })
      expect(
        getConversationRunPrefs(
          { ...model, kind: 'chat' },
          { code_execution: true, reasoning_effort: 'high' },
        ),
      ).not.toHaveProperty('code_execution')
    },
  )
})
