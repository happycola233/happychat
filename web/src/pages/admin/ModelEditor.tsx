import { useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { PROMPT_VARIABLES } from '@shared/util/promptTemplate'
import {
  ANTHROPIC_CODE_EXECUTION_TOOL_TYPE,
  ANTHROPIC_WEB_SEARCH_TOOL_TYPE,
  anthropicDefaultMaxOutputTokens,
  hasAnthropicThinkingBudgetConflict,
  anthropicModelProfile,
} from '@shared/util/anthropic'
import { geminiModelProfile } from '@shared/util/gemini'
import { nativeModelDefaults } from '@shared/util/nativeModelDefaults'
import { gptModelProfile, openAITextModelDefaults } from '@shared/util/openai'
import {
  isGeminiKind,
  isNativeModelKind,
  providerProtocolOfModelKind,
  type NativeModelKind,
} from '@shared/util/providerProtocol'
import type { AdminModelDTO } from '@shared/types/api'
import type {
  GeminiModelKind,
  ModelCapabilities,
  ModelIcon,
  ModelKind,
  ModelParams,
  ModelPricing,
  ReasoningEffortOption,
} from '@shared/types/domain'
import { modelKindSupportsCodeExecution } from '@shared/util/codeExecution'
import { guessModelIconSlug } from '@shared/util/modelIconGuess'
import { normalizeModelCapabilitiesForKind } from '@shared/util/modelCapabilities'
import * as adminApi from '../../api/admin'
import { IconPicker } from '../../components/IconPicker'
import { DEFAULT_MODEL_ICON_TONE_CLASS, ModelIconMark } from '../../components/ModelIcon'
import { Button } from '../../components/ui/Button'
import { Modal } from '../../components/ui/Modal'
import { Select } from '../../components/ui/Select'
import { Toggle } from '../../components/ui/Toggle'
import { toast } from '../../store/toast'
import { askConfirm } from '../../store/confirm'
import { inputClass } from '../../components/ui/controlStyles'
import { SegmentedControl } from '../../components/ui/SegmentedControl'
import { ReasoningEffortEditor } from './ReasoningEffortEditor'
import {
  createManualModelReasoningEffortDrafts,
  createReasoningEffortDraft,
  validateReasoningEffortDrafts,
} from './reasoningEffortDrafts'
import { Field, SmallField } from './FormField'
import { ChatOutputTokenFields } from './ChatOutputTokenFields'
import {
  migrateDefaultParamsFromAnthropic,
  migrateDefaultParamsToAnthropic,
  migrateHardParamsFromAnthropic,
  migrateHardParamsFromGemini,
  migrateHardParamsToAnthropic,
  migrateHardParamsToGemini,
  modelKindForProviderProtocol,
} from './modelProtocolMigration'
import { TagsInput } from './TagsInput'
import { createModelTagDraft } from './modelTagDrafts'
import { ModelEditorNavigation } from './ModelEditorNavigation'
import { RequestPreview } from './RequestPreview'
import { ModelUsageNoticeEditor } from './ModelUsageNoticeEditor'
import { ModelPricingEditor } from './ModelPricingEditor'
import { GeminiApiPicker } from './GeminiApiPicker'
import { ModelRoutesEditor } from './ModelRoutesEditor'
import { ImageDefaultParamsEditor } from './ImageDefaultParamsEditor'
import {
  describeModelRoutes,
  newRouteDraft,
  routeDraftFromDTO,
  routeDraftsToInput,
  routesProtocol,
  type RouteDraft,
} from './modelRoutes'
import { normalizeModelPricing } from '@shared/util/cost'
import { modelTagsSchema, pricingSchema } from '@shared/schemas/model-config'
import { DEFAULT_MODEL_USAGE_NOTICE, modelUsageNoticeSchema } from '@shared/schemas/user-notices'

const fieldClass = inputClass

/** 紧凑输入：参数/定价这类短数值多列排布用，避免一屏全是大输入框。 */
const compactFieldClass = `${inputClass} tabular-nums`

export type ModelEditorSection =
  | 'general'
  | 'routes'
  | 'capabilities'
  | 'prompt'
  | 'pricing'
  | 'advanced'
  | 'preview'

const GEMINI_MODEL_EXAMPLE = { modelId: 'gemini-helium', displayName: 'Gemini Helium' }
const MODEL_INPUT_EXAMPLES: Record<ModelKind, { modelId: string; displayName: string }> = {
  responses: { modelId: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra' },
  chat: { modelId: 'deepseek-v4-pro', displayName: 'DeepSeek-V4-Pro' },
  anthropic: { modelId: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5' },
  gemini: GEMINI_MODEL_EXAMPLE,
  gemini_generate_content: GEMINI_MODEL_EXAMPLE,
  image: { modelId: 'gpt-image-2.6-flare', displayName: 'GPT Image 2.6 Flare' },
}

/** 网格里只放上游模型能力；Artifacts 是站内渲染能力，在下方单独说明。 */
type EditableCapability = Exclude<keyof ModelCapabilities, 'image_generation' | 'artifacts'>

const CAP_LABELS: Record<EditableCapability, string> = {
  vision: '图片输入（视觉）',
  file_input: '文件输入',
  web_search: '联网搜索',
  x_search: 'X 搜索（xAI）',
  code_execution: '代码执行',
  reasoning: '思考（reasoning）',
}

const EDITABLE_CAP_KEYS: EditableCapability[] = [
  'vision',
  'file_input',
  'web_search',
  'x_search',
  'code_execution',
  'reasoning',
]

/** 未匹配型号预设时，上游能力由管理员确认，站内 Artifacts 默认开启。 */
const NEW_MODEL_CAPS: ModelCapabilities = {
  vision: false,
  file_input: false,
  web_search: false,
  x_search: false,
  code_execution: false,
  image_generation: false,
  reasoning: false,
  artifacts: true,
}

function numOrUndef(v: string): number | undefined {
  if (v.trim() === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

/** 表单分区：小标题 + 可选说明 + 内容，用分隔线区隔，让长表单有层次。 */
function FormSection({
  title,
  hint,
  children,
  hidden = false,
}: {
  title: string
  hint?: string
  children: ReactNode
  hidden?: boolean
}) {
  return (
    <section hidden={hidden} className="space-y-3 pb-5 last:pb-0">
      <div>
        <h4 className="text-sm font-semibold text-neutral-800 dark:text-neutral-100">{title}</h4>
        {hint && <p className="mt-0.5 text-xs leading-5 text-neutral-400">{hint}</p>}
      </div>
      {children}
    </section>
  )
}

/** 一行「标签 + 开关」控件。 */
function ToggleRow({
  label,
  description,
  checked,
  onChange,
  disabled,
}: {
  label: string
  description?: ReactNode
  checked: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div>
        <div className="text-sm font-medium text-neutral-700 dark:text-neutral-300">{label}</div>
        {description && <p className="mt-1 text-xs leading-5 text-neutral-400">{description}</p>}
      </div>
      <Toggle ariaLabel={label} checked={checked} onChange={onChange} disabled={disabled} />
    </div>
  )
}

interface ModelEditorProps {
  model: AdminModelDTO | null
  onClose: () => void
  initialSection?: ModelEditorSection
  models?: AdminModelDTO[]
  modelSearch?: string
  onModelSearch?: (search: string) => void
  onSelectModel?: (model: AdminModelDTO, section: ModelEditorSection) => void
}

/** model 为 null 时进入「新建」模式。 */
export function ModelEditor(props: ModelEditorProps) {
  // 列表位置属于本次弹窗；模型切换只重建表单，关闭弹窗后再清除位置。
  const navigationScrollTopRef = useRef<number | null>(null)
  return (
    <ModelEditorForm
      key={props.model?.id ?? 'new'}
      {...props}
      navigationScrollTopRef={navigationScrollTopRef}
    />
  )
}

function ModelEditorForm({
  model,
  onClose,
  initialSection = 'general',
  models = [],
  modelSearch = '',
  onModelSearch,
  onSelectModel,
  navigationScrollTopRef,
}: ModelEditorProps & {
  navigationScrollTopRef: RefObject<number | null>
}) {
  const qc = useQueryClient()
  const isCreate = model === null
  const [section, setSection] = useState<ModelEditorSection>(initialSection)
  const [switchTarget, setSwitchTarget] = useState<AdminModelDTO | null>(null)

  const { data: providers } = useQuery({
    queryKey: ['admin', 'providers'],
    queryFn: adminApi.listProviders,
  })

  // 分组下拉在新建和编辑时都要用（编辑时也允许直接改归属）。
  const { data: modelGroups } = useQuery({
    queryKey: ['admin', 'model-groups'],
    queryFn: adminApi.listAdminModelGroups,
  })

  // 新建模型先给一条待选择供应商的线路，保存前必须选好。
  const [routeDrafts, setRouteDrafts] = useState<RouteDraft[]>(() =>
    model ? model.routes.map(routeDraftFromDTO) : [newRouteDraft('')],
  )
  const [modelId, setModelId] = useState(model?.modelId ?? '')
  const [displayName, setDisplayName] = useState(model?.displayName ?? '')
  const [description, setDescription] = useState(model?.description ?? '')
  const [tagDrafts, setTagDrafts] = useState(() => (model?.tags ?? []).map(createModelTagDraft))
  const [icon, setIcon] = useState<ModelIcon | null>(model?.icon ?? null)
  const [groupId, setGroupId] = useState(model?.groupId ?? '')
  const [usageNotice, setUsageNotice] = useState(model?.usageNotice ?? DEFAULT_MODEL_USAGE_NOTICE)
  // 未显式设置图标时，用户端会按模型 ID 自动识别品牌图标；这里把结果预告给管理员。
  const hasModelIdentity = Boolean(displayName.trim() || modelId.trim())
  const autoIconSlug = guessModelIconSlug(modelId, displayName)
  const [kind, setKind] = useState(model?.kind ?? 'responses')
  const [caps, setCaps] = useState<ModelCapabilities>(model?.capabilities ?? NEW_MODEL_CAPS)
  const [systemPrompt, setSystemPrompt] = useState(model?.defaultSystemPrompt ?? '')
  const [reasoningEffortDrafts, setReasoningEffortDrafts] = useState(() =>
    model
      ? model.allowedEfforts.map((option) => createReasoningEffortDraft(option))
      : createManualModelReasoningEffortDrafts(),
  )
  // 绑定稳定的表单行 id，编辑上游 value 的过程中默认项不会意外丢失或指向别行。
  const [defaultEffortDraftId, setDefaultEffortDraftId] = useState<string | null>(() => {
    if (!model?.defaultEffort) return null
    return (
      reasoningEffortDrafts.find((draft) => draft.value === model.defaultEffort)?.draftId ?? null
    )
  })
  const [defaultWebSearch, setDefaultWebSearch] = useState(model?.defaultWebSearch ?? false)
  const [defaultXSearch, setDefaultXSearch] = useState(model?.defaultXSearch ?? false)
  // 新建时默认值跟随线路协议，已保存或手动选择的值优先。
  const [codeExecutionDefaultOverride, setCodeExecutionDefaultOverride] = useState(
    model?.defaultCodeExecution,
  )
  const defaultCodeExecution = codeExecutionDefaultOverride ?? isNativeModelKind(kind)
  const [replayProviderContext, setReplayProviderContext] = useState(
    model?.replayProviderContext ?? false,
  )
  const [params, setParams] = useState<ModelParams>(model?.defaultParams ?? {})
  const [pricing, setPricing] = useState<ModelPricing>(() =>
    normalizeModelPricing(model?.pricing, model?.kind ?? 'responses'),
  )
  const initialHardParamsText = model?.hardParams ? JSON.stringify(model.hardParams, null, 2) : ''
  const [hardParamsText, setHardParamsText] = useState(initialHardParamsText)
  const hardParamsEditedRef = useRef(false)
  const draftSnapshot = JSON.stringify({
    routeDrafts,
    modelId,
    displayName,
    description,
    usageNotice,
    tagDrafts,
    icon,
    groupId,
    kind,
    caps,
    systemPrompt,
    reasoningEffortDrafts,
    defaultEffortDraftId,
    defaultWebSearch,
    defaultXSearch,
    defaultCodeExecution,
    replayProviderContext,
    params,
    pricing,
    hardParamsText,
  })
  const initialSnapshot = useRef(draftSnapshot)
  const dirty = draftSnapshot !== initialSnapshot.current
  const requestClose = async () => {
    if (
      !dirty ||
      (await askConfirm({
        title: '放弃未保存的修改？',
        description: '本次修改尚未保存。',
        confirmLabel: '放弃修改',
      }))
    )
      onClose()
  }
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const autoFilledAnthropicMaxOutputTokensRef = useRef(false)
  // 编辑已有模型时，失焦前保留原 ID，以便区分自动模板和自定义内容。
  const lastAppliedNativeModelIdRef = useRef(
    model && isNativeModelKind(model.kind) ? model.modelId.trim() : '',
  )
  // 模型协议由线路的供应商决定；供应商列表加载前按已保存模型的类型推断。
  const routeProtocol = routesProtocol(routeDrafts, providers ?? [])
  const selectedProviderProtocol =
    routeProtocol.protocol ??
    (model && !providers ? providerProtocolOfModelKind(model.kind) : undefined)
  const modelInputExample = selectedProviderProtocol ? MODEL_INPUT_EXAMPLES[kind] : null
  const activeAnthropicProfile =
    kind === 'anthropic'
      ? anthropicModelProfile(modelId.trim() || MODEL_INPUT_EXAMPLES.anthropic.modelId)
      : null
  const activeGptProfile =
    kind === 'responses' || kind === 'chat' ? gptModelProfile(modelId) : undefined
  /** 始终思考的型号不能关闭思考能力。 */
  const reasoningLocked =
    kind === 'anthropic'
      ? !activeAnthropicProfile?.canDisableThinking
      : isGeminiKind(kind)
        ? !geminiModelProfile(modelId.trim() || MODEL_INPUT_EXAMPLES.gemini.modelId, kind)
            .canDisableThinking
        : activeGptProfile && !activeGptProfile.efforts.includes('none')

  const applyEfforts = (options: ReasoningEffortOption[], defaultValue: string | null) => {
    const drafts = options.map((option) => createReasoningEffortDraft(option))
    setReasoningEffortDrafts(drafts)
    setDefaultEffortDraftId(drafts.find((draft) => draft.value === defaultValue)?.draftId ?? null)
  }

  const resetManualEfforts = () => {
    setReasoningEffortDrafts(createManualModelReasoningEffortDrafts())
    setDefaultEffortDraftId(null)
  }

  // 新建时可能先填 ID 再选线路。随 ID 和类型同步更新，快捷键保存也能取得当前预设。
  const changeGptPreset = (nextId: string, nextKind: ModelKind) => {
    if (isNativeModelKind(nextKind)) return
    const nextProfile = nextKind === 'image' ? undefined : gptModelProfile(nextId)
    if (!activeGptProfile && !nextProfile) return
    if (activeGptProfile === nextProfile && kind === nextKind) return

    // 编辑已保存模型时不重新套用预设。主动切出 Responses 时仅清除原封未动的摘要模板。
    if (!isCreate) {
      if (kind === 'responses' && nextKind !== kind && !hardParamsEditedRef.current) {
        const { hardParams } = openAITextModelDefaults(modelId, 'responses')
        if (hardParamsText === JSON.stringify(hardParams, null, 2)) setHardParamsText('')
      }
      return
    }

    const preset =
      nextProfile && nextKind !== 'image' ? openAITextModelDefaults(nextId, nextKind) : null
    if (activeGptProfile !== nextProfile) {
      setCaps((current) => ({
        ...(preset?.capabilities ?? NEW_MODEL_CAPS),
        artifacts: current.artifacts,
      }))
      if (preset) applyEfforts(preset.allowedEfforts, preset.defaultEffort)
      else resetManualEfforts()
    } else if (preset?.kind === 'responses') {
      setCaps((current) => ({
        ...current,
        web_search: true,
        code_execution: preset.capabilities.code_execution,
      }))
    }
    if (isNativeModelKind(kind)) setReplayProviderContext(false)
    // 只管理自动填入的摘要模板。管理员改过或主动清空的 JSON 保持原样。
    if (!hardParamsEditedRef.current) {
      setHardParamsText(
        preset?.kind === 'responses' ? JSON.stringify(preset.hardParams, null, 2) : '',
      )
    }
  }

  const applyNativePreset = (
    nextKind: NativeModelKind,
    targetId: string,
    switchingProtocol: boolean,
  ) => {
    const nextId = targetId.trim() || MODEL_INPUT_EXAMPLES[nextKind].modelId
    const previousId = lastAppliedNativeModelIdRef.current
    if (!switchingProtocol && previousId === nextId) return
    lastAppliedNativeModelIdRef.current = nextId
    const preset = nativeModelDefaults(nextId, nextKind)
    applyEfforts(preset.allowedEfforts, preset.defaultEffort)
    setCaps((current) => ({ ...preset.capabilities, artifacts: current.artifacts }))
    setReplayProviderContext(preset.replayProviderContext)
    if (preset.kind === 'anthropic') {
      const migration = migrateDefaultParamsToAnthropic(
        autoFilledAnthropicMaxOutputTokensRef.current
          ? { ...params, max_output_tokens: undefined }
          : params,
        preset.defaultParams.max_output_tokens,
      )
      autoFilledAnthropicMaxOutputTokensRef.current = migration.autoFilledMaxOutputTokens
      setParams(migration.params)
    }
    if (switchingProtocol) {
      setHardParamsText((current) =>
        nextKind === 'anthropic'
          ? migrateHardParamsToAnthropic(current, preset.hardParams)
          : migrateHardParamsToGemini(current, preset.hardParams),
      )
    } else if (!hardParamsEditedRef.current) {
      // 只有上一型号的出厂模板随 ID 一起更新，保留管理员修改或主动清空的 JSON。
      const previous = nativeModelDefaults(previousId, nextKind)
      if (hardParamsText.trim() === JSON.stringify(previous.hardParams, null, 2)) {
        setHardParamsText(JSON.stringify(preset.hardParams, null, 2))
      }
    }
  }

  // 两种 Gemini 接口复用能力、档位和线路。编辑过程中分别保留 JSON 草稿，来回比较时不覆盖手工修改。
  const alternateGeminiTemplate = useRef<string | null>(null)
  const changeGeminiApi = (nextKind: GeminiModelKind) => {
    if (!isGeminiKind(kind) || nextKind === kind) return
    const targetId = modelId.trim() || MODEL_INPUT_EXAMPLES[nextKind].modelId
    const currentPreset = nativeModelDefaults(targetId, kind)
    const preset = nativeModelDefaults(targetId, nextKind)
    const alternate = alternateGeminiTemplate.current
    // 两种接口的自定义字段和工具格式也不通用。未编辑的模板随型号重新生成。
    alternateGeminiTemplate.current =
      hardParamsEditedRef.current ||
      hardParamsText.trim() !== JSON.stringify(currentPreset.hardParams, null, 2)
        ? hardParamsText
        : null
    setHardParamsText(alternate ?? JSON.stringify(preset.hardParams, null, 2))
    hardParamsEditedRef.current = alternate !== null
    if (currentPreset.capabilities.reasoning !== preset.capabilities.reasoning) {
      setCaps((current) => ({ ...preset.capabilities, artifacts: current.artifacts }))
      applyEfforts(preset.allowedEfforts, preset.defaultEffort)
    }
    setKind(nextKind)
  }

  const changeKind = (nextKind: ModelKind) => {
    if (kind === 'anthropic' && nextKind !== 'anthropic') {
      const removeAutoFilledMaxOutputTokens = autoFilledAnthropicMaxOutputTokensRef.current
      autoFilledAnthropicMaxOutputTokensRef.current = false
      setParams((current) =>
        migrateDefaultParamsFromAnthropic(current, removeAutoFilledMaxOutputTokens),
      )
      setHardParamsText((current) => migrateHardParamsFromAnthropic(current, nextKind))
      resetManualEfforts()
    }
    if (isGeminiKind(kind) && !isGeminiKind(nextKind)) {
      alternateGeminiTemplate.current = null
      setHardParamsText(migrateHardParamsFromGemini)
      resetManualEfforts()
    }
    if (nextKind === 'chat') {
      setCaps((current) => ({ ...current, web_search: false, x_search: false }))
      setDefaultWebSearch(false)
      setDefaultXSearch(false)
    }
    setKind(nextKind)
    if (isNativeModelKind(nextKind)) applyNativePreset(nextKind, modelId, true)
    else changeGptPreset(modelId, nextKind)
  }

  // 线路决定协议：首条线路换成另一种协议的供应商时，沿用原有的跨协议参数迁移。
  const changeRoutes = (nextRoutes: RouteDraft[]) => {
    setRouteDrafts(nextRoutes)
    const nextProtocol = routesProtocol(nextRoutes, providers ?? []).protocol
    if (!nextProtocol || nextProtocol === routeProtocol.protocol) return
    const nextKind = modelKindForProviderProtocol(kind, nextProtocol)
    if (nextKind !== kind) changeKind(nextKind)
  }

  const cleanedPricing = (): ModelPricing | null => {
    const parsed = pricingSchema.safeParse(normalizeModelPricing(pricing, kind))
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '请检查定价设置')
    return parsed.data
  }

  const parseHardParams = (text = hardParamsText): Record<string, unknown> | null => {
    const t = text.trim()
    if (!t || t === '{}') return null
    let parsed: unknown
    try {
      parsed = JSON.parse(t)
    } catch {
      throw new Error('请求体硬参数不是合法 JSON')
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('请求体硬参数需为 JSON 对象')
    }
    return parsed as Record<string, unknown>
  }

  const save = useMutation({
    mutationFn: async (nextModel: AdminModelDTO | undefined) => {
      const parsedTags = modelTagsSchema.safeParse(tagDrafts)
      if (!parsedTags.success) throw new Error(parsedTags.error.issues[0]!.message)
      const reasoningEffortError = validateReasoningEffortDrafts(reasoningEffortDrafts)
      if (reasoningEffortError) throw new Error(reasoningEffortError)
      const defaultEffort = defaultEffortDraftId
        ? reasoningEffortDrafts
            .find((draft) => draft.draftId === defaultEffortDraftId)
            ?.value.trim()
        : null
      if (defaultEffortDraftId && !defaultEffort) throw new Error('请选择有效的默认思考等级')
      const hardParams = parseHardParams()
      if (routeProtocol.mixed) throw new Error('所有线路必须使用同一种协议的供应商')
      const routes = routeDraftsToInput(routeDrafts)
      if (!routes.ok) throw new Error(routes.message)
      if (
        kind === 'anthropic' &&
        (!Number.isInteger(params.max_output_tokens) || (params.max_output_tokens ?? 0) <= 0)
      ) {
        throw new Error('Anthropic Messages API 必须配置正整数 max_output_tokens')
      }
      if (
        kind === 'anthropic' &&
        hasAnthropicThinkingBudgetConflict(
          hardParams?.max_tokens ?? params.max_output_tokens,
          hardParams?.thinking,
        )
      ) {
        throw new Error('Anthropic thinking.budget_tokens 必须小于最终 max_tokens')
      }

      const capabilities = normalizeModelCapabilitiesForKind(kind, {
        ...caps,
        image_generation: kind === 'image',
      })
      const shared = {
        displayName,
        description: description.trim() || null,
        usageNotice: modelUsageNoticeSchema.parse(usageNotice),
        // 共享 schema 统一校验、去首尾空白，并移除只用于编辑和排序的 draftId。
        tags: parsedTags.data,
        icon,
        groupId: groupId || null,
        kind,
        capabilities,
        defaultSystemPrompt: systemPrompt.trim() ? systemPrompt : null,
        // 能力开关只控制运行时是否使用推理；暂时关闭时保留管理员配置，避免静默丢数据。
        allowedEfforts: reasoningEffortDrafts.map((draft) => ({
          value: draft.value.trim(),
          description: draft.description.trim(),
        })),
        defaultEffort: defaultEffort || null,
        replayProviderContext,
        defaultWebSearch: capabilities.web_search ? defaultWebSearch : false,
        defaultXSearch: capabilities.x_search ? defaultXSearch : false,
        defaultCodeExecution: capabilities.code_execution ? defaultCodeExecution : false,
        defaultParams: params,
        pricing: cleanedPricing(),
        hardParams,
      }
      if (isCreate) {
        await adminApi.createModel({
          routes: routes.routes,
          modelId: modelId.trim(),
          // 全局上下架只有模型列表一个入口；新建模型默认直接启用。
          enabled: true,
          sort: 0,
          ...shared,
        })
      } else {
        // 不回传 enabled，避免打开已久的配置表单覆盖列表中的最新开关状态。
        await adminApi.updateModel(model.id, {
          routes: routes.routes,
          modelId: modelId.trim(),
          ...shared,
        })
      }
      return nextModel
    },
    onSuccess: (nextModel) => {
      toast.success(isCreate ? '已添加模型' : '已保存')
      qc.invalidateQueries({ queryKey: ['admin', 'models'] })
      if (isCreate || groupId !== (model?.groupId ?? '')) {
        qc.invalidateQueries({ queryKey: ['admin', 'model-groups'] })
      }
      qc.invalidateQueries({ queryKey: ['admin', 'providers'] })
      qc.invalidateQueries({ queryKey: ['admin', 'route-health'] })
      qc.invalidateQueries({ queryKey: ['models'] })
      initialSnapshot.current = draftSnapshot
      if (nextModel) onSelectModel?.(nextModel, section)
      else if (isCreate || !onSelectModel) onClose()
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : '保存失败'),
  })

  const toggleCap = (k: keyof ModelCapabilities) => {
    const enabled = !caps[k]
    if (k === 'reasoning' && !enabled && reasoningLocked) return
    setCaps((current) => ({ ...current, [k]: enabled }))
  }

  /** 把 {{变量}} 插入系统提示词光标处（无焦点时追加到末尾）。 */
  const insertVariable = (name: string) => {
    const token = `{{${name}}}`
    const el = promptRef.current
    const start = el?.selectionStart ?? systemPrompt.length
    const end = el?.selectionEnd ?? systemPrompt.length
    setSystemPrompt(systemPrompt.slice(0, start) + token + systemPrompt.slice(end))
    // 恢复焦点并把光标移到插入内容之后。
    requestAnimationFrame(() => {
      if (!el) return
      el.focus()
      const caret = start + token.length
      el.setSelectionRange(caret, caret)
    })
  }

  const effortValidationError = validateReasoningEffortDrafts(reasoningEffortDrafts)
  const hasValidDefault =
    !defaultEffortDraftId ||
    reasoningEffortDrafts.some(
      (draft) => draft.draftId === defaultEffortDraftId && Boolean(draft.value.trim()),
    )
  const missingIdentity = !modelId.trim() || !displayName.trim()
  const missingProvider = routeDrafts.some((route) => !route.providerId)
  const routeError = missingProvider
    ? '请在「线路」中为每条线路选择供应商。'
    : routeProtocol.mixed
      ? '所有线路必须使用同一种协议的供应商。'
      : null
  const usageNoticeValid = modelUsageNoticeSchema.safeParse(usageNotice).success
  const tagValidation = modelTagsSchema.safeParse(tagDrafts)
  const canSave =
    !missingIdentity &&
    !routeError &&
    !effortValidationError &&
    hasValidDefault &&
    usageNoticeValid &&
    tagValidation.success
  const validationMessage = missingIdentity
    ? '请在基本信息中填写模型 ID 和显示名称。'
    : routeError
      ? routeError
      : !usageNoticeValid
        ? '请在基本信息中填写使用提示正文。'
        : !tagValidation.success
          ? tagValidation.error.issues[0]!.message
          : effortValidationError ||
            (!hasValidDefault ? '请在能力参数中重新选择默认思考等级。' : null)
  const switchModel = (next: AdminModelDTO) => {
    if (next.id === model?.id || save.isPending) return
    if (dirty) setSwitchTarget(next)
    else onSelectModel?.(next, section)
  }

  return (
    <>
      <Modal
        open
        animate={!onSelectModel}
        onClose={() => void requestClose()}
        dismissible={!save.isPending}
        title={isCreate ? '添加模型' : `配置模型 · ${model.modelId}`}
        size="workspace"
        height="workspace"
        sidebar={
          model && onSelectModel && onModelSearch ? (
            <ModelEditorNavigation
              models={models}
              currentId={model.id}
              search={modelSearch}
              onSearch={onModelSearch}
              onSelect={switchModel}
              disabled={save.isPending}
              scrollTopRef={navigationScrollTopRef}
              groups={modelGroups}
            />
          ) : undefined
        }
        navigation={
          <div className="space-y-2">
            {model && onSelectModel && (
              <div className="md:hidden">
                <Select
                  aria-label="切换配置模型"
                  className="w-full"
                  value={model.id}
                  disabled={save.isPending}
                  options={models.map((item) => ({
                    value: item.id,
                    label: `${item.displayName} · ${describeModelRoutes(item)}`,
                  }))}
                  onChange={(event) => {
                    const next = models.find((item) => item.id === event.target.value)
                    if (next) switchModel(next)
                  }}
                />
              </div>
            )}
            <SegmentedControl
              label="模型配置分区"
              value={section}
              onChange={setSection}
              options={[
                { value: 'general', label: '基本信息' },
                { value: 'routes', label: `线路 · ${routeDrafts.length}` },
                { value: 'capabilities', label: '能力参数' },
                { value: 'prompt', label: '提示词' },
                { value: 'pricing', label: '用户计价' },
                { value: 'advanced', label: '高级' },
                { value: 'preview', label: '请求预览' },
              ]}
            />
          </div>
        }
        footer={
          <>
            <span className="mr-auto hidden self-center text-xs text-neutral-400 sm:block">
              {dirty ? '有未保存的修改' : 'Ctrl / ⌘ + Enter 保存'}
            </span>
            <Button
              variant="secondary"
              disabled={save.isPending}
              onClick={() => void requestClose()}
            >
              {dirty ? '取消' : '关闭'}
            </Button>
            <Button
              onClick={() => save.mutate(undefined)}
              loading={save.isPending}
              disabled={!canSave || (!dirty && !isCreate)}
            >
              {isCreate ? '添加' : '保存'}
            </Button>
          </>
        }
      >
        <fieldset
          className="min-w-0"
          disabled={save.isPending}
          onKeyDown={(event) => {
            if (
              (event.ctrlKey || event.metaKey) &&
              event.key === 'Enter' &&
              canSave &&
              !save.isPending
            ) {
              event.preventDefault()
              save.mutate(undefined)
            }
          }}
        >
          {validationMessage && (
            <button
              type="button"
              onClick={() =>
                setSection(
                  missingIdentity || !usageNoticeValid || !tagValidation.success
                    ? 'general'
                    : routeError
                      ? 'routes'
                      : 'capabilities',
                )
              }
              className="mb-4 w-full rounded-lg bg-amber-50 p-3 text-left text-xs text-amber-800 dark:bg-amber-500/10 dark:text-amber-300"
            >
              {validationMessage}
            </button>
          )}
          {/* ============ 基本信息 ============ */}
          <FormSection title="基本信息" hidden={section !== 'general'}>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="模型 ID">
                <input
                  className={fieldClass}
                  value={modelId}
                  onChange={(e) => {
                    const nextId = e.target.value
                    setModelId(nextId)
                    if (isNativeModelKind(kind)) {
                      // 新建时立即套用，焦点还在 ID 上用快捷键保存也能拿到正确预设。
                      if (isCreate) applyNativePreset(kind, nextId, false)
                    } else changeGptPreset(nextId, kind)
                  }}
                  onBlur={() => {
                    if (!isCreate && isNativeModelKind(kind)) {
                      applyNativePreset(kind, modelId, false)
                    }
                  }}
                  placeholder={modelInputExample?.modelId ?? MODEL_INPUT_EXAMPLES.responses.modelId}
                />
              </Field>
              <Field label="外显名称">
                <input
                  className={fieldClass}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={
                    modelInputExample?.displayName ?? MODEL_INPUT_EXAMPLES.responses.displayName
                  }
                />
              </Field>
            </div>

            {selectedProviderProtocol === 'openai' && (
              <Field label="类型">
                <Select
                  size="md"
                  className="w-full"
                  value={kind}
                  onChange={(e) => changeKind(e.target.value as ModelKind)}
                  options={[
                    { value: 'responses', label: '对话模型（Responses API）' },
                    { value: 'chat', label: '对话模型（chat/completions）' },
                    { value: 'image', label: '生图模型（Images API）' },
                  ]}
                />
              </Field>
            )}

            {selectedProviderProtocol === 'anthropic' && (
              <div className="rounded-xl border border-neutral-200 bg-neutral-50 px-3.5 py-3 dark:border-neutral-700 dark:bg-neutral-800/60">
                <p className="text-sm font-medium text-neutral-700 dark:text-neutral-200">
                  Anthropic Messages API
                </p>
                <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                  模型类型由线路供应商的协议自动确定，请求发送至{' '}
                  <code className="font-mono">/v1/messages</code>。
                </p>
              </div>
            )}

            {selectedProviderProtocol === 'gemini' && isGeminiKind(kind) && (
              <div className="space-y-2">
                <GeminiApiPicker value={kind} onChange={changeGeminiApi} />
                <p className="text-xs leading-5 text-neutral-500 dark:text-neutral-400">
                  {kind === 'gemini'
                    ? '对话与标题使用 Interactions API。'
                    : '对话使用 streamGenerateContent，标题使用 generateContent。'}
                  可在「高级」中查看和调整当前接口的请求参数。
                </p>
              </div>
            )}

            {!selectedProviderProtocol && (
              <button
                type="button"
                onClick={() => setSection('routes')}
                className="w-full rounded-xl border border-dashed border-neutral-300 px-3.5 py-3 text-left text-xs text-neutral-500 transition hover:border-sky-400 hover:text-sky-600 dark:border-neutral-700 dark:text-neutral-400 dark:hover:text-sky-400"
              >
                在「线路」中选择供应商后，即可设置模型类型。
              </button>
            )}

            <Field label="模型描述（可选）">
              <textarea
                className={`${fieldClass} min-h-[72px] resize-y leading-6`}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={500}
                placeholder="用户在模型选择器中点击 ⓘ 可查看，例如：适合复杂推理与长文写作"
              />
            </Field>

            <TagsInput tags={tagDrafts} onChange={setTagDrafts} />

            <IconPicker
              value={icon}
              onChange={setIcon}
              emptyState={{
                preview: hasModelIdentity ? (
                  <ModelIconMark
                    icon={null}
                    modelId={modelId}
                    displayName={displayName}
                    size="md"
                    className={DEFAULT_MODEL_ICON_TONE_CLASS}
                  />
                ) : undefined,
                title: !hasModelIdentity
                  ? '尚未生成图标预览'
                  : autoIconSlug
                    ? '自动识别品牌图标'
                    : '名称首字母',
                description: !hasModelIdentity
                  ? '填写模型 ID 或外显名称后自动识别，也可以直接手动选择'
                  : autoIconSlug
                    ? `未显式设置 · ${autoIconSlug}`
                    : '未识别到品牌，当前使用模型名称首字母',
              }}
              initialOption={{
                preview: hasModelIdentity ? (
                  <ModelIconMark
                    icon={{ type: 'initial' }}
                    modelId={modelId}
                    displayName={displayName}
                    size="md"
                  />
                ) : null,
                available: hasModelIdentity,
                showDefaultShortcut: Boolean(autoIconSlug),
              }}
            />

            <Field label="所属分组（可选）">
              <Select
                size="md"
                className="w-full"
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
                options={[
                  { value: '', label: '未分组' },
                  ...(modelGroups ?? []).map((group) => ({ value: group.id, label: group.name })),
                ]}
              />
            </Field>
          </FormSection>

          <FormSection title="使用提示" hidden={section !== 'general'}>
            <ModelUsageNoticeEditor
              value={usageNotice}
              onChange={setUsageNotice}
              modelName={displayName}
            />
          </FormSection>

          {/* ============ 线路 ============ */}
          <FormSection title="线路" hidden={section !== 'routes'}>
            <ModelRoutesEditor
              kind={kind}
              canonicalModelId={modelId.trim()}
              routes={routeDrafts}
              onChange={changeRoutes}
              providers={providers ?? []}
              billingPricing={pricing}
            />
          </FormSection>

          {/* ============ 能力 ============ */}
          <FormSection title="能力" hidden={section !== 'capabilities'}>
            <p className="text-xs font-medium text-neutral-400">模型能力</p>
            {/* 两列开关，缩短长表单。 */}
            <div className="grid grid-cols-1 gap-x-8 gap-y-2.5 sm:grid-cols-2">
              {EDITABLE_CAP_KEYS.filter(
                (key) =>
                  !(kind === 'chat' && (key === 'web_search' || key === 'x_search')) &&
                  !(isNativeModelKind(kind) && key === 'x_search') &&
                  !(key === 'code_execution' && !modelKindSupportsCodeExecution(kind)),
              ).map((key) => (
                <label key={key} className="flex items-center justify-between gap-3 text-sm">
                  <span className="text-neutral-600 dark:text-neutral-300">{CAP_LABELS[key]}</span>
                  <Toggle
                    checked={caps[key]}
                    onChange={() => toggleCap(key)}
                    disabled={key === 'reasoning' && caps.reasoning && reasoningLocked}
                  />
                </label>
              ))}
            </div>

            {caps.reasoning && (
              <ReasoningEffortEditor
                drafts={reasoningEffortDrafts}
                defaultDraftId={defaultEffortDraftId}
                onDraftsChange={setReasoningEffortDrafts}
                onDefaultDraftIdChange={setDefaultEffortDraftId}
              />
            )}

            {(isNativeModelKind(kind) ||
              (kind === 'responses' &&
                (caps.reasoning || caps.code_execution || caps.web_search))) && (
              <div className="border-t border-neutral-100 pt-3 dark:border-neutral-800">
                <ToggleRow
                  label="回传提供商私有上下文"
                  description={
                    kind === 'gemini_generate_content' ? (
                      '开启后，服务端会保留模型返回的原始 parts，供后续对话沿用思考签名和工具结果。签名不会发送到浏览器或分享快照。切换接口后仅携带可见内容。'
                    ) : kind === 'gemini' ? (
                      '开启后，服务端会私密保存并原样回传模型生成的全部 steps（含思考签名、搜索与代码执行记录）；这些内容不会发送到浏览器或分享快照。关闭后多轮对话只回传可见文字，思考与工具上下文不再延续。'
                    ) : kind === 'anthropic' ? (
                      <>
                        开启后，服务端会私密保存并原样回传完整 assistant blocks（含 thinking
                        签名、redacted_thinking、搜索密文与引用索引）；这些字段不会发送到浏览器或分享快照。联网搜索也依赖这些上下文，而不只是在思考开启时使用。
                        <br />
                        开启该选项有助于保持多轮思考与搜索连续并提高缓存命中；关闭后普通对话仍可继续，但后续可能丢失旧搜索上下文、重复搜索。
                      </>
                    ) : (
                      '开启后保存加密推理、搜索记录、沙箱代码和运行日志。使用同一供应商、接口地址和上游模型时，后续对话可参考这些记录，也可能复用仍在运行的沙箱。回传历史会增加输入用量。'
                    )
                  }
                  checked={replayProviderContext}
                  onChange={setReplayProviderContext}
                />
              </div>
            )}

            {kind !== 'chat' && caps.web_search && (
              <ToggleRow
                label="默认开启联网搜索"
                checked={defaultWebSearch}
                onChange={setDefaultWebSearch}
              />
            )}

            {modelKindSupportsCodeExecution(kind) && caps.code_execution && (
              <ToggleRow
                label="默认开启代码执行"
                description={
                  kind === 'responses'
                    ? '模型可在上游沙箱中运行 Python，完成计算、分析数据和绘图。用户可在输入区随时开关。沙箱可能产生额外费用。'
                    : isGeminiKind(kind)
                      ? '模型可在上游沙箱中运行 Python 完成计算与数据处理，用户可在输入区随时开关。对话上下文包含 PDF 时，该次请求不启用代码执行，以保证文件可被读取。'
                      : '模型可在上游沙箱中运行代码、读写文件，并在代码里批量调用联网搜索与网页抓取。用户可在输入区随时开关。'
                }
                checked={defaultCodeExecution}
                onChange={setCodeExecutionDefaultOverride}
              />
            )}

            {kind !== 'chat' && !isNativeModelKind(kind) && caps.x_search && (
              <ToggleRow
                label="默认开启 X 搜索"
                description="xAI Grok 专有的 X（原 Twitter）站内检索工具，与联网搜索相互独立、可同时开启。"
                checked={defaultXSearch}
                onChange={setDefaultXSearch}
              />
            )}

            {kind !== 'image' && (
              <div className="border-t border-neutral-100 pt-3 dark:border-neutral-800">
                <p className="mb-2 text-xs font-medium text-neutral-400">站内能力</p>
                <ToggleRow
                  label="Artifacts"
                  description="这是本站的渲染能力，不是上游模型参数：开启后，本站会在系统提示词末尾附加 Artifacts 协议（数百 token，可命中缓存），模型就能在回答中输出由本站隔离渲染的图表、几何图形、波形和交互演示。不会向上游发送额外的参数或工具；附加的内容可在「请求预览」中查看。"
                  checked={caps.artifacts}
                  onChange={(value) => setCaps((current) => ({ ...current, artifacts: value }))}
                />
              </div>
            )}
          </FormSection>

          {/* ============ 默认系统提示词 ============ */}
          <FormSection
            title="默认系统提示词"
            hidden={section !== 'prompt'}
            hint="可选，作为该模型的默认 system 指令；支持下方变量。"
          >
            <textarea
              ref={promptRef}
              className={`${fieldClass} min-h-[320px] resize-y leading-6 sm:min-h-[380px]`}
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder="例如：你是 {{model_name}}，当前用户是 {{current_user}}，今天是 {{current_date}}……"
            />
            <div className="rounded-xl bg-neutral-50 p-3 dark:bg-neutral-800/50">
              <div className="mb-2 text-xs text-neutral-500">
                可用变量（点击插入到光标处，请求时按当前用户、模型或时间自动替换）：
              </div>
              <div className="grid grid-cols-1 gap-y-0.5">
                {PROMPT_VARIABLES.map((v) => (
                  <button
                    key={v.name}
                    type="button"
                    onClick={() => insertVariable(v.name)}
                    className="grid grid-cols-[9rem_1fr] items-baseline gap-x-3 rounded-md px-1.5 py-1 text-left transition hover:bg-neutral-100 dark:hover:bg-neutral-800"
                  >
                    <code className="justify-self-start rounded bg-neutral-200/70 px-1 font-mono text-[11px] text-neutral-700 dark:bg-neutral-700/60 dark:text-neutral-200">
                      {`{{${v.name}}}`}
                    </code>
                    <span
                      className={`text-xs leading-5 ${v.cacheVolatile ? 'text-amber-600 dark:text-amber-400' : 'text-neutral-500 dark:text-neutral-400'}`}
                    >
                      {v.description}
                      {v.cacheVolatile ? '；动态值会降低缓存命中率' : ''}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          </FormSection>

          {/* ============ 生图模型默认参数 ============ */}
          {kind === 'image' && (
            <FormSection
              title="默认参数"
              hidden={section !== 'capabilities'}
              hint="用户在模型菜单中未调整的项使用这里的值，留空沿用本站内置默认；用户仍可自行修改。需要强制固定的值请写在高级 JSON。可选项按模型 ID 识别的能力显示。"
            >
              <ImageDefaultParamsEditor
                modelId={modelId}
                value={params.image ?? {}}
                onChange={(image) =>
                  setParams(({ image: _previous, ...rest }) =>
                    Object.keys(image).length ? { ...rest, image } : rest,
                  )
                }
              />
            </FormSection>
          )}

          {/* ============ 文本模型默认参数 ============ */}
          {kind !== 'image' && (
            <FormSection
              title="默认参数"
              hidden={section !== 'capabilities'}
              hint={
                kind === 'anthropic'
                  ? '输出上限包含思考与正文，默认使用模型支持的最大值。可按需调低；实际用量以生成结果为准。'
                  : '用户未覆盖时使用；留空表示交给上游默认。输出上限包含思考与正文，开启思考不会额外设置上限。'
              }
            >
              <div className="grid grid-cols-2 items-end gap-x-3 gap-y-2.5 lg:grid-cols-4">
                <SmallField label="temperature">
                  <input
                    className={compactFieldClass}
                    type="number"
                    step="0.1"
                    value={params.temperature ?? ''}
                    onChange={(e) =>
                      setParams((p) => ({ ...p, temperature: numOrUndef(e.target.value) }))
                    }
                    placeholder="默认"
                  />
                </SmallField>
                <SmallField label="top_p">
                  <input
                    className={compactFieldClass}
                    type="number"
                    step="0.05"
                    value={params.top_p ?? ''}
                    onChange={(e) =>
                      setParams((p) => ({ ...p, top_p: numOrUndef(e.target.value) }))
                    }
                    placeholder="默认"
                  />
                </SmallField>
                {kind === 'responses' && (
                  <SmallField label="verbosity">
                    <Select
                      className="w-full"
                      value={params.verbosity ?? ''}
                      onChange={(e) =>
                        setParams((p) => ({
                          ...p,
                          verbosity: (e.target.value || undefined) as ModelParams['verbosity'],
                        }))
                      }
                      options={[
                        { value: '', label: '默认' },
                        { value: 'low', label: 'low' },
                        { value: 'medium', label: 'medium' },
                        { value: 'high', label: 'high' },
                      ]}
                    />
                  </SmallField>
                )}
                {kind === 'chat' ? (
                  <ChatOutputTokenFields params={params} onChange={setParams} />
                ) : (
                  <SmallField
                    label={
                      kind === 'anthropic' ? (
                        <span className="whitespace-nowrap">
                          max_output_tokens{' '}
                          <span className="text-rose-500 dark:text-rose-400" aria-hidden="true">
                            *
                          </span>
                          <span className="sr-only">（必填）</span>
                        </span>
                      ) : (
                        'max_output_tokens'
                      )
                    }
                  >
                    <input
                      className={compactFieldClass}
                      type="number"
                      min={1}
                      step={1}
                      required={kind === 'anthropic'}
                      value={params.max_output_tokens ?? ''}
                      onChange={(e) => {
                        autoFilledAnthropicMaxOutputTokensRef.current = false
                        setParams((p) => ({ ...p, max_output_tokens: numOrUndef(e.target.value) }))
                      }}
                      placeholder={
                        kind === 'anthropic'
                          ? String(anthropicDefaultMaxOutputTokens(modelId))
                          : '默认'
                      }
                    />
                  </SmallField>
                )}
              </div>
            </FormSection>
          )}

          {/* ============ 用户计价 ============ */}
          <FormSection
            title="用户计价"
            hidden={section !== 'pricing'}
            hint="用户看到的金额与额度扣减都按此价格计算；各供应商的真实成本在「线路」中单独设置，未设置时与此相同。修改只影响新请求，历史费用保持不变。"
          >
            <ModelPricingEditor
              kind={kind}
              pricing={normalizeModelPricing(pricing, kind)}
              onChange={setPricing}
              imageSources={models.filter((item) => item.kind === 'image' && item.id !== model?.id)}
            />
          </FormSection>

          {/* ============ 高级 ============ */}
          <FormSection title="高级" hidden={section !== 'advanced'}>
            <Field label="请求体硬参数（JSON）">
              <textarea
                className={`${fieldClass} min-h-[320px] resize-y font-mono text-xs leading-5 sm:min-h-[380px]`}
                value={hardParamsText}
                onChange={(e) => {
                  hardParamsEditedRef.current = true
                  setHardParamsText(e.target.value)
                }}
                placeholder={
                  kind === 'anthropic'
                    ? '例如 {"thinking":{"type":"adaptive"}}'
                    : kind === 'gemini'
                      ? '例如 {"generation_config":{"thinking_summaries":"auto"}}'
                      : kind === 'gemini_generate_content'
                        ? '例如 {"generationConfig":{"thinkingConfig":{"includeThoughts":true}}}'
                        : '例如 {"reasoning":{"summary":"auto"}}'
                }
                spellCheck={false}
              />
            </Field>
            <p className="text-xs leading-5 text-neutral-500 dark:text-neutral-400">
              这里填写的参数会覆盖用户选择和模型默认值。留空则不额外指定参数。可在「请求预览」中查看合并结果。
            </p>
            {kind === 'anthropic' && (
              <div className="space-y-1 text-xs leading-5 text-neutral-400">
                <p>
                  必填的 <code className="font-mono">max_tokens</code> 由上方{' '}
                  <code className="font-mono">max_output_tokens</code>{' '}
                  生成；只有需要管理员硬覆盖时才在这里显式填写{' '}
                  <code className="font-mono">max_tokens</code>。
                </p>
                <p>
                  顶层 <code className="font-mono">cache_control: ephemeral</code>{' '}
                  启用官方自动提示缓存，默认有效期 5
                  分钟；多轮对话会按同一设置在上一轮提问处保留缓存，联网较多的长对话也能命中。首次写入产生缓存写入费用，命中后可降低延迟与输入成本。
                </p>
                <p>
                  <code className="font-mono">thinking.type</code> 的默认模板会按模型 ID
                  自动选择：支持时优先使用 <code className="font-mono">adaptive</code>
                  ，仅支持手动扩展思考的型号使用{' '}
                  <code className="font-mono">enabled + budget_tokens</code>。
                </p>
                <p>
                  <code className="font-mono">thinking.display: summarized</code> 是公开 API
                  最详细的可见推理摘要，摘要生成本身不额外计费，并且只在思考开启时下发。
                </p>
              </div>
            )}
            {kind === 'anthropic' ? (
              <p className="text-xs leading-5 text-neutral-400">
                <code className="font-mono">tools</code> 中的原生联网模板必须显式包含官方带版本的
                type（默认 <code className="font-mono">{ANTHROPIC_WEB_SEARCH_TOOL_TYPE}</code>）与{' '}
                <code className="font-mono">name: web_search</code>
                。联网开关决定是否保留联网搜索与网页抓取（
                <code className="font-mono">web_fetch_*</code>）模板，代码执行开关决定是否保留{' '}
                <code className="font-mono">code_execution_*</code>{' '}
                沙箱；删除模板后，即使打开开关也不会暗中补回。日期后缀是官方固定的工具协议版本，不是失效日期；默认不设置{' '}
                <code className="font-mono">max_uses</code>
                ，不限制单次请求中的搜索次数。支持在代码里调用工具的型号默认使用{' '}
                <code className="font-mono">
                  allowed_callers: ["{ANTHROPIC_CODE_EXECUTION_TOOL_TYPE}"]
                </code>
                ，模型可以在沙箱内批量检索并筛选网页。关闭代码执行或使用 Haiku 4.5
                时，模型会直接调用搜索与网页抓取。Haiku 4.5 仍可单独运行代码。
              </p>
            ) : kind === 'gemini_generate_content' ? (
              <div className="space-y-1 text-xs leading-5 text-neutral-500 dark:text-neutral-400">
                <p>
                  在 <code>generationConfig.thinkingConfig</code> 中开启{' '}
                  <code>includeThoughts</code> 可实时查看模型返回的思考摘要。思考档位使用{' '}
                  <code>thinkingLevel</code>，预算型模型使用 <code>thinkingBudget</code>
                  。手动指定其中一项会覆盖所选档位。
                </p>
                <p>
                  联网开关控制 <code>googleSearch</code> 和 <code>urlContext</code>
                  ，代码执行开关控制 <code>codeExecution</code>。携带 PDF
                  时暂停代码执行。删除工具模板后，打开开关也不会添加该工具。
                </p>
                <p>
                  将 <code className="break-all">toolConfig.includeServerSideToolInvocations</code>{' '}
                  设为 <code>true</code>{' '}
                  可逐次查看搜索和网页读取进度。开启「回传提供商私有上下文」后，后续对话还能沿用这些工具记录。
                </p>
              </div>
            ) : kind === 'gemini' ? (
              <div className="space-y-1 text-xs leading-5 text-neutral-400">
                <p>
                  思考档位映射为 <code className="font-mono">generation_config.thinking_level</code>
                  ；<code className="font-mono">thinking_summaries: auto</code>{' '}
                  让思考过程以摘要形式显示。
                </p>
                <p>
                  <code className="font-mono">tools</code> 中的{' '}
                  <code className="font-mono">google_search</code> 与{' '}
                  <code className="font-mono">url_context</code> 随联网开关整体保留或移除；
                  <code className="font-mono">code_execution</code>{' '}
                  随代码执行开关保留或移除，对话上下文包含 PDF
                  时该次请求不下发代码执行。删除模板后，即使打开开关也不会暗中补回；其他工具始终原样下发。
                </p>
              </div>
            ) : kind === 'chat' ? (
              <p className="text-xs leading-5 text-neutral-400">
                Chat Completions 不提供联网搜索、X 搜索或代码执行开关。
              </p>
            ) : (
              <p className="text-xs leading-5 text-neutral-400">
                <code className="font-mono">tools</code> 里的{' '}
                <code className="font-mono">web_search</code> /{' '}
                <code className="font-mono">x_search</code> /{' '}
                <code className="font-mono">code_interpreter</code>{' '}
                只在相应工具开启时生效。代码执行默认使用自动容器。可在这里调整工具参数，例如{' '}
                <code className="break-all font-mono">
                  {'{"tools":[{"type":"web_search","enable_image_search":false}]}'}
                </code>
                。其他工具可直接追加。
              </p>
            )}
          </FormSection>
          {section === 'preview' && (
            <RequestPreview
              routes={routeDrafts
                .filter((route) => route.providerId)
                .map((route, index) => ({
                  providerId: route.providerId,
                  upstreamModelId: route.upstreamModelId.trim() || null,
                  label: `线路 ${index + 1} · ${
                    providers?.find((provider) => provider.id === route.providerId)?.name ??
                    '供应商'
                  }`,
                }))}
              draft={{
                modelId: modelId.trim(),
                displayName,
                kind,
                capabilities: normalizeModelCapabilitiesForKind(kind, {
                  ...caps,
                  image_generation: kind === 'image',
                }),
                defaultSystemPrompt: systemPrompt.trim() ? systemPrompt : null,
                defaultParams: params,
                hardParamsText,
                allowedEfforts: reasoningEffortDrafts.map((item) => ({
                  value: item.value.trim(),
                  description: item.description.trim(),
                })),
                defaultEffort:
                  reasoningEffortDrafts
                    .find((item) => item.draftId === defaultEffortDraftId)
                    ?.value.trim() || null,
                replayProviderContext,
                defaultWebSearch,
                defaultXSearch,
                defaultCodeExecution,
              }}
            />
          )}
        </fieldset>
      </Modal>
      {switchTarget && (
        <Modal
          open
          title="切换前保存修改？"
          onClose={() => setSwitchTarget(null)}
          dismissible={!save.isPending}
          footer={
            <div className="flex w-full flex-wrap justify-end gap-2">
              <Button
                variant="ghost"
                disabled={save.isPending}
                onClick={() => setSwitchTarget(null)}
              >
                继续编辑
              </Button>
              <Button
                variant="secondary"
                disabled={save.isPending}
                onClick={() => onSelectModel?.(switchTarget, section)}
              >
                放弃并切换
              </Button>
              <Button
                disabled={!canSave}
                loading={save.isPending}
                onClick={() => save.mutate(switchTarget)}
              >
                保存并切换
              </Button>
            </div>
          }
        >
          <p className="text-sm text-neutral-600 dark:text-neutral-300">
            「{displayName}」有未保存的修改。下一模型为「{switchTarget.displayName}」。
          </p>
          {validationMessage && (
            <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">{validationMessage}</p>
          )}
        </Modal>
      )}
    </>
  )
}
