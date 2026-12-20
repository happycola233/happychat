import { describe, expect, it } from 'vitest'
import { createAnthropicDefaultHardParams } from '@shared/util/anthropic'
import { createGeminiDefaultHardParams } from '@shared/util/gemini'
import {
  migrateDefaultParamsFromAnthropic,
  migrateDefaultParamsToAnthropic,
  migrateHardParamsFromAnthropic,
  migrateHardParamsFromGemini,
  migrateHardParamsToAnthropic,
  migrateHardParamsToGemini,
  modelKindForProviderProtocol,
} from './modelProtocolMigration'

describe('modelProtocolMigration', () => {
  it('同 Anthropic 协议切换 Provider 时保持 kind，不触发模板迁移', () => {
    expect(modelKindForProviderProtocol('anthropic', 'anthropic')).toBe('anthropic')
    expect(modelKindForProviderProtocol('responses', 'anthropic')).toBe('anthropic')
    expect(modelKindForProviderProtocol('anthropic', 'openai')).toBe('responses')
    expect(modelKindForProviderProtocol('chat', 'openai')).toBe('chat')
  })

  it('迁移时保留已有 versioned web search 模板且不插入旧默认模板', () => {
    const existingSearchTool = {
      type: 'web_search_20260318',
      name: 'web_search',
      max_uses: 2,
      allowed_domains: ['docs.anthropic.com'],
    }
    const customTool = {
      name: 'lookup_local_data',
      description: 'local',
      input_schema: { type: 'object' },
    }
    const migrated = JSON.parse(
      migrateHardParamsToAnthropic(
        JSON.stringify({
          max_output_tokens: 2048,
          tools: [
            existingSearchTool,
            customTool,
            { type: 'x_search' },
            { type: 'code_interpreter' },
          ],
          custom_gateway_field: true,
        }),
        createAnthropicDefaultHardParams('claude-sonnet-5'),
      ),
    ) as Record<string, unknown>

    expect(migrated).not.toHaveProperty('max_output_tokens')
    expect(migrated).toMatchObject({
      custom_gateway_field: true,
      tools: [existingSearchTool, customTool],
    })
    expect(migrated).not.toHaveProperty('max_tokens')
    expect(JSON.stringify(migrated)).not.toContain('web_search_20250305')
  })

  it('迁移到 Anthropic 时保留管理员自定义 thinking 模板', () => {
    const thinking = {
      type: 'vendor_managed',
      budget_tokens: 4096,
      display: 'omitted',
      gateway_option: true,
    }
    const migrated = JSON.parse(
      migrateHardParamsToAnthropic(
        JSON.stringify({ thinking }),
        createAnthropicDefaultHardParams('vendor-claude-alias'),
      ),
    ) as Record<string, unknown>

    expect(migrated.thinking).toEqual(thinking)
  })

  it('从 Anthropic 切换到 Chat 时保留明确配置的 max_tokens，不擅自改名', () => {
    const migrated = JSON.parse(
      migrateHardParamsFromAnthropic(
        JSON.stringify({ max_tokens: 4096, custom_gateway_field: true }),
        'chat',
      ),
    ) as Record<string, unknown>

    expect(migrated).toMatchObject({
      max_tokens: 4096,
      custom_gateway_field: true,
    })
    expect(migrated).not.toHaveProperty('max_completion_tokens')
  })

  it('离开 Anthropic 时移除本次切换自动填入的 max_output_tokens', () => {
    const entered = migrateDefaultParamsToAnthropic({ temperature: 0.6 }, 16_000)

    expect(entered).toEqual({
      params: { temperature: 0.6, max_output_tokens: 16_000 },
      autoFilledMaxOutputTokens: true,
    })
    expect(
      migrateDefaultParamsFromAnthropic(entered.params, entered.autoFilledMaxOutputTokens),
    ).toEqual({ temperature: 0.6 })
  })

  it('保留用户原有或主动修改过的 max_output_tokens', () => {
    const existing = migrateDefaultParamsToAnthropic({ max_output_tokens: 4096 }, 16_000)
    const edited = { ...existing.params, max_output_tokens: 8192 }

    expect(existing.autoFilledMaxOutputTokens).toBe(false)
    expect(migrateDefaultParamsFromAnthropic(existing.params, false)).toEqual({
      max_output_tokens: 4096,
    })
    expect(migrateDefaultParamsFromAnthropic(edited, false)).toEqual({ max_output_tokens: 8192 })
  })

  it('Gemini 默认使用 Interactions，同协议保留 generateContent，离开时回到 Responses', () => {
    expect(modelKindForProviderProtocol('gemini_generate_content', 'gemini')).toBe(
      'gemini_generate_content',
    )
    expect(modelKindForProviderProtocol('gemini_generate_content', 'openai')).toBe('responses')
    expect(modelKindForProviderProtocol('responses', 'gemini')).toBe('gemini')
    expect(modelKindForProviderProtocol('anthropic', 'gemini')).toBe('gemini')
    expect(modelKindForProviderProtocol('gemini', 'openai')).toBe('responses')
  })

  it('迁移到 Gemini 时移除其他协议的专属字段与服务端工具，补齐默认工具并保留自定义项', () => {
    const custom = { type: 'function', name: 'lookup' }
    const migrated = JSON.parse(
      migrateHardParamsToGemini(
        JSON.stringify({
          thinking: { type: 'adaptive' },
          cache_control: { type: 'ephemeral' },
          max_tokens: 4096,
          reasoning: { summary: 'auto' },
          store: false,
          custom_field: 1,
          tools: [
            { type: 'web_search_20260318', name: 'web_search' },
            { type: 'code_execution_20260521', name: 'code_execution' },
            { type: 'web_search' },
            { type: 'code_interpreter' },
            { type: 'url_context' },
            custom,
          ],
        }),
        createGeminiDefaultHardParams(),
      ),
    )
    expect(migrated).toEqual({
      generation_config: { thinking_summaries: 'auto' },
      custom_field: 1,
      tools: [
        { type: 'google_search' },
        { type: 'code_execution' },
        { type: 'url_context' },
        custom,
      ],
    })
  })

  it('离开 Gemini 时移除 generation_config 与 Gemini 工具', () => {
    const custom = { type: 'function', name: 'lookup' }
    expect(
      JSON.parse(
        migrateHardParamsFromGemini(
          JSON.stringify({
            generation_config: { thinking_summaries: 'auto' },
            tools: [{ type: 'google_search' }, { type: 'code_execution' }, custom],
          }),
        ),
      ),
    ).toEqual({ tools: [custom] })
    expect(migrateHardParamsFromGemini(JSON.stringify({ tools: [{ type: 'url_context' }] }))).toBe(
      '',
    )
  })
})
