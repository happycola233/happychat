// 集中管理的领域类型，前后端共享。JSON 字段类型也在此定义，供 Drizzle schema 复用。

export type UserRole = 'admin' | 'user'
export type Role = 'user' | 'assistant' | 'system'

/** 模型定价、费用统计及金额额度使用的币种。 */
export type CostCurrency = 'USD' | 'CNY'

/** 管理端费用统计口径：upstream=按线路成本价结算的上游真实成本，billed=按用户计价的计费金额。 */
export type CostBasis = 'upstream' | 'billed'

/** 上游原生协议；决定鉴权头、版本路径与模型目录的解析方式。 */
export type ProviderProtocol = 'openai' | 'anthropic' | 'gemini'

// ========================= 站内公告 =========================

/** 公告级别：决定配色与默认触达强度（info 蓝 / success 绿 / warning 琥珀 / critical 红）。 */
export type AnnouncementLevel = 'info' | 'success' | 'warning' | 'critical'

/**
 * 触达渠道（决定用户如何看到公告）：
 * - silent：仅进铃铛通知中心
 * - banner：聊天区顶部可关闭横幅
 * - modal：自动弹窗并持续展示，直到用户确认
 */
export type AnnouncementChannel = 'silent' | 'banner' | 'modal'

/** 受众：全体登录用户 / 指定用户。指定名单由 announcement_user_targets 保存。 */
export type AnnouncementAudience = 'all' | 'selected'

/** 发布状态：草稿（永不对用户可见）/ 已发布（按生效窗口计算可见性）。 */
export type AnnouncementStatus = 'draft' | 'published'

/**
 * 读取时按 status + 生效窗口派生的运行态（仅用于管理端展示，不落库）：
 * - draft：草稿
 * - scheduled：已发布但 publishAt 未到（定时待发）
 * - active：已发布且处于生效窗口内
 * - expired：已发布但已过 expiresAt
 */
export type AnnouncementPhase = 'draft' | 'scheduled' | 'active' | 'expired'

/**
 * 模型能力标记（管理员配置；前端据此显示/禁用对应控件）。
 *
 * `x_search` 是 xAI Grok 独有的 X（原 Twitter）站内检索工具，与 `web_search` 相互独立，
 * 可同时开启；旧记录没有该字段，读取时按 false 处理。
 * `code_execution` 是 Anthropic / Gemini 原生协议的服务端代码执行沙箱，由聊天输入区开关启停。
 */
export interface ModelCapabilities {
  vision: boolean
  file_input: boolean
  web_search: boolean
  x_search: boolean
  code_execution: boolean
  image_generation: boolean
  reasoning: boolean
  /** 站内渲染能力（非上游参数）：系统提示词附加 Artifacts 协议，模型可在回答中输出由站内沙箱渲染的 Artifact。 */
  artifacts: boolean
}

/** 用户可见的模型标签；color=null 时按标签文字稳定自动配色。 */
export interface ModelTag {
  label: string
  /** 自定义主题色（#RRGGBB）；null=自动配色。 */
  color: string | null
}

/** models.tags JSON 的兼容存储形态；旧记录是字符串，新记录统一写对象。 */
export type StoredModelTag = string | ModelTag

/**
 * 模型 / 模型分组都能使用的图形资源。三种来源收敛到同一个 JSON 结构：
 * - lobe：自托管的 @lobehub/icons-static-svg 内置库，slug 即文件名（不含 .svg）。
 *   单色图标内部是 fill="currentColor"，前端用 CSS mask 渲染以随主题变色。
 * - custom：管理员上传的自定义图标（model_icons.id）。
 * - emoji：单个字素簇，与聊天文件夹的 Emoji 图标同一套输入规则。
 */
export type ModelIconAsset =
  | { type: 'lobe'; slug: string }
  | { type: 'custom'; id: string }
  | { type: 'emoji'; char: string }

/**
 * 模型图标比模型分组多一个显式的首字母模式。
 *
 * `null` 仍表示自动模式：先按模型 ID / 外显名识别品牌，认不出时才回退首字母；
 * `{type:'initial'}` 则表示管理员明确关闭自动品牌识别，始终使用名称首字母。
 */
export type ModelIcon = ModelIconAsset | { type: 'initial' }

/** models.icon JSON 列的存储形态。 */
export type StoredModelIcon = ModelIcon | null

/**
 * 模型分组图标额外支持显式无图标模式。
 *
 * `null` 保留为默认文件夹图形，以兼容所有既有分组；`{type:'none'}` 才表示标题行
 * 完全不渲染图标，也不保留空白图标槽。模型专用的首字母模式没有分组语义。
 */
export type ModelGroupIcon = ModelIconAsset | { type: 'none' }

/** model_groups.icon JSON 列的存储形态。 */
export type StoredModelGroupIcon = ModelGroupIcon | null

/**
 * 原样发送给上游的 reasoning.effort 值。
 *
 * 不再使用封闭联合类型：不同模型、OpenAI 兼容上游以及未来模型可能提供不同档位，
 * 真正可用的值由每个模型自己的 allowedEfforts 配置门控。
 */
export type ReasoningEffort = string

/** 一个可选推理档位：value 发给上游，description 只负责用户界面展示。 */
export interface ReasoningEffortOption {
  value: ReasoningEffort
  description: string
}

/** allowed_efforts JSON 的兼容存储形态；旧记录是字符串，新记录统一写对象。 */
export type StoredReasoningEffortOption = ReasoningEffort | ReasoningEffortOption

export type ImageQuality = 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type ImageOutputFormat = 'png' | 'jpeg' | 'webp' | 'gif' | 'svg'
export type ImageBackground = 'auto' | 'opaque' | 'transparent'
export type ImageModeration = 'low' | 'auto'
export type ImageComplexity = 'low' | 'medium' | 'high'

/** 生成一张图片时的请求参数、上游回显与用时，随 image_result 持久化，刷新后仍可查看。 */
export interface ImageGenerationDetails {
  /** generate=根据文字生成；edit=基于输入图片修改或参考生成。上游未告知时缺省。 */
  operation?: 'generate' | 'edit'
  /** 发送给上游的输入图片数（要修改的图 + 参考图）。 */
  inputImageCount?: number
  /** 实际发送的生图参数（已合并用户选择、模型默认与高级 JSON）。 */
  request: ImageOptions
  /** 上游回显的实际值：请求为自动时由此得知模型选定的尺寸、画质等。 */
  result: Pick<ImageOptions, 'size' | 'quality' | 'background' | 'output_format'>
  /** 本张图从开始生成到保存的耗时；无法计时为 null。 */
  durationMs: number | null
}

/**
 * Images API 参数（字段名与上游一致）。用户选择与管理员默认共用此形态，缺省键表示沿用下一层；
 * 生效值与模型支持范围由 shared/util/imageOptions.ts resolveImageOptions 统一解析。
 */
export interface ImageOptions {
  /** 'auto' 或 WIDTHxHEIGHT；GIF 时表示每帧尺寸。 */
  size?: string
  quality?: ImageQuality
  output_format?: ImageOutputFormat
  /** 0–100，仅 JPEG / WebP。 */
  output_compression?: number
  background?: ImageBackground
  moderation?: ImageModeration
  /** 0–3：流式过程预览张数，0 为不流式。 */
  partial_images?: number
  n?: number
  complexity?: ImageComplexity
  frame_count?: number
  frame_duration_ms?: number
}

/** 用户可调 + 模型默认参数 */
export interface ModelParams {
  temperature?: number
  top_p?: number
  verbosity?: 'low' | 'medium' | 'high'
  max_output_tokens?: number
  /** Chat Completions 的两个独立上游字段，由管理员按供应商文档选择。 */
  max_completion_tokens?: number
  max_tokens?: number
  reasoning_effort?: ReasoningEffort
  web_search?: boolean
  x_search?: boolean
  code_execution?: boolean
  image?: ImageOptions
}

/** 管理员硬参数：强制合并进上游请求，不暴露给普通用户（如 reasoning.summary='auto'、store=false、include） */
export type ModelHardParams = Record<string, unknown>

/** 按每 100 万 Token 报价；币种由所在价目表指定。 */
export interface TokenPricing {
  /** 既未写入缓存、也未从缓存读取的普通输入 token 单价。 */
  input?: number
  /** 写入提示词缓存的输入 token 单价。未配置时新请求按 0 计费。 */
  cacheWriteInput?: number
  /** 从提示词缓存读取的输入 token 单价。未配置时成本估算回退到普通输入价。 */
  cachedInput?: number
  output?: number
}

export interface ContextPricingTier extends TokenPricing {
  /** 严格超过此输入量才进入该档，整次调用按该档单价结算。 */
  aboveInputTokens: number
}

export interface PricingTable extends TokenPricing {
  /** 仅供旧价格快照回算；新配置使用 imageGeneration。 */
  image?: number
  imageGeneration?: ImageGenerationPricing
  contextTiers?: ContextPricingTier[]
}

export interface PricingPeriod {
  id: string
  label: string
  /** ISO 星期：周一=1，周日=7；跨午夜时按开始日期归属。 */
  weekdays: number[]
  start: string
  end: string
  /** 独立价目表，不与基础价格叠加。 */
  pricing: PricingTable
}

export interface PricingSchedule extends PricingTable {
  currency?: CostCurrency
  timezone?: string
  periods?: PricingPeriod[]
  /** 所列本地日期使用基础价，可用于节假日。 */
  excludedDates?: string[]
}

export interface ExchangeRateSnapshot {
  usdToCny: number
  fetchedAt: number
}

export interface ModelPricing extends PricingSchedule {
  /** 引用同供应商的纯生图模型定价；请求开始时解析并冻结实际价格。 */
  imagePricingModelId?: string
  /** 以下字段只写请求快照，管理端不能提交。 */
  imagePricingSnapshot?: PricingSchedule
  exchangeRate?: ExchangeRateSnapshot
}

export type ImageGenerationPricing =
  | {
      mode: 'tokens'
      textInput?: number
      imageInput?: number
      imageOutput?: number
      cachedTextInput?: number
      cachedImageInput?: number
    }
  | {
      mode: 'per_image'
      price?: number
      tiers?: { size?: string; quality?: string; price: number }[]
    }
  | {
      /** 同一次请求只收取一次生图费用，与生成张数、工具调用数无关。 */
      mode: 'per_request'
      price?: number
    }

/** 每次生图的独立用量；null 表示上游未报告，不能当作免费。 */
export interface ImageGenerationUsage {
  startedAt?: number
  model: string | null
  imageCount: number
  size: string | null
  quality: string | null
  textInputTokens: number | null
  imageInputTokens: number | null
  imageOutputTokens: number | null
  cachedTextInputTokens: number
  cachedImageInputTokens: number
}

export interface RequestCostBreakdown {
  chatUsd: number
  imageUsd: number
  totalUsd: number
  totalCny?: number | null
  exchangeRate?: ExchangeRateSnapshot
  charges?: RequestCostCharge[]
  imageCount: number
  imageStatus: 'complete' | 'missing_usage' | 'missing_pricing'
}

export interface RequestCostCharge {
  kind: 'chat' | 'image'
  currency: CostCurrency
  amount: number
  period: string
  aboveInputTokens?: number
  inputTokens?: number
  unitPrices?: TokenPricing
  startedAt: number
}

/** 单次上游调用的用量；重试/续跑必须分别选取上下文档位。 */
export interface BillingUsage {
  inputTokens: number
  cacheWriteTokens: number
  cachedTokens: number
  outputTokens: number
  startedAt: number
}

/** 已有的 gemini 保持 Interactions 语义，同一 Gemini 供应商可按模型另选 generateContent。 */
export type GeminiModelKind = 'gemini' | 'gemini_generate_content'
export type ModelKind = 'responses' | 'chat' | 'anthropic' | GeminiModelKind | 'image'

/**
 * 模型在用户端的开放范围。
 * - all：对所有已登录用户开放；
 * - selected：仅对 model_user_access 中明确授权的用户开放。
 *
 * 该范围与 models.enabled 相互独立：enabled 是全局总开关，accessMode 是用户范围。
 */
export type ModelAccessMode = 'all' | 'selected'

// ========================= 用户限额（配额）=========================

/**
 * 限额计量口径（金额均为用户计价口径，按规则币种累计）。
 * - requests：成功请求次数（上游失败不计费，也不消耗用户额度）
 * - cost：全部消费（文字 + 生图）
 * - chat_cost：文字消费；用尽只停用非生图模型
 * - image_cost：生图消费；用尽只停用生图（纯生图模型不可用，对话模型去掉生图工具）
 * - images：生成图片张数；用尽效果同 image_cost
 */
export type QuotaMetric = 'requests' | 'cost' | 'chat_cost' | 'image_cost' | 'images'

/**
 * 用量的两个侧面：文字对话与生图。优先级接管按侧面分别计算——高优先级规则只接管它计量的那一侧，
 * 例如「文字消费」豁免只放行文字，生图仍受低优先级规则约束。
 * 消费金额与请求次数同时覆盖两侧；文字消费只覆盖文字；生图消费与生图张数只覆盖生图。
 */
export type QuotaSide = 'chat' | 'image'

/**
 * 规则适用范围。
 *
 * `mode` 决定多个目标是共享一个额度池还是各自独立：
 * - each：所选的每个模型/分组各有一份独立额度（「每个模型 $5/天」）
 * - shared：所选目标共同消耗同一份额度（「这几个模型合计 $5/天」）
 *
 * 分组归属按 `models.group_id` 的**当前值**实时判定；引用了已删除分组的规则视为失效。
 */
export type QuotaScope =
  | { type: 'all' }
  | { type: 'models'; modelIds: string[]; mode: 'each' | 'shared' }
  | { type: 'groups'; groupIds: string[]; mode: 'each' | 'shared' }

/**
 * 统计窗口。
 * - calendar：自然日/周/月，边界按全局配置的时区与周起始日计算，到点自动重置
 * - rolling：真实滑动窗口，任一时刻统计前 N 小时，旧用量逐笔释放
 * - anchored：首次获准请求启动一个固定 N 小时周期，到期整段重置；空闲时不预先计时
 * - total：永久累计，永不重置
 */
export type QuotaWindow =
  | { type: 'calendar'; period: 'day' | 'week' | 'month' }
  | { type: 'rolling'; hours: number }
  | { type: 'anchored'; hours: number }
  | { type: 'total' }

/** 日历周期的周起始日（中文语境默认周一）。 */
export type QuotaWeekStart = 'mon' | 'sun'

/**
 * 上限：`unlimited` 是「豁免」——配合更高的 `priority` 用来把个别模型从大范围规则里放行，
 * 不是一个很大的数字。优先级为 0 的豁免规则等价于不写这条规则。
 * `amount.value` 为非负数；0 表示无基础额度，仍可叠加当前周期的临时赠送。
 */
export type QuotaLimit = { kind: 'unlimited' } | { kind: 'amount'; value: number }

/**
 * 一条限额规则。同一优先级档内的多条规则同时生效，**任意一条触顶即拦截**。
 *
 * `id` 是稳定标识：用户覆写与周期内调整（临时额度/手动重置）都靠它绑定，
 * 编辑策略时绝不能重新生成已有规则的 id。
 */
export interface QuotaRule {
  currency?: CostCurrency
  id: string
  /** 可选备注，用于管理端列表与用户端进度条标题 */
  label: string | null
  scope: QuotaScope
  metric: QuotaMetric
  limit: QuotaLimit
  window: QuotaWindow
  /**
   * 优先级（0–99，默认 0，数字越大越优先）。
   *
   * 对每个模型的每一侧用量（文字 / 生图，见 `QuotaSide`），只有「命中它且计量这一侧的规则中
   * 优先级最高的那一档」生效，更低优先级的规则对这一侧既不计量也不拦截。因此「分组整体限额 +
   * 组内某个模型豁免」不必枚举组内其他模型，新模型进组也会自动落入分组规则；只豁免文字时，
   * 该模型的生图仍按低优先级规则计量。全部规则同为 0 时行为与无优先级概念时完全一致。
   */
  priority: number
}

/** 单条继承规则的用户级覆写；只写想改的字段，disabled=true 表示对该用户停用这条规则。 */
export interface QuotaRuleOverride {
  limit?: QuotaLimit
  window?: QuotaWindow
  disabled?: boolean
}

/** 用户级覆写：逐规则覆写 + 用户专属附加规则。 */
export interface UserQuotaOverrides {
  rules?: Record<string, QuotaRuleOverride>
  extraRules?: QuotaRule[]
}

/** 生效规则的来源，供界面标注「继承 / 已覆写 / 用户专属」。 */
export type QuotaRuleSource = 'policy' | 'override' | 'user'

/** 解析策略与用户覆写后的最终规则。 */
export interface EffectiveQuotaRule extends QuotaRule {
  source: QuotaRuleSource
}

/** 周期内调整：grant=临时增加额度（周期结束自动失效），reset=手动重置当前周期。 */
export type QuotaAdjustmentKind = 'grant' | 'reset'

/** web_search 工具的动作类型：上游把三者都记为一次 `web_search_call`。 */
export type WebSearchActionType = 'search' | 'open_page' | 'find_in_page'

/**
 * x_search（xAI，检索 X 站内内容）的动作类型。
 * 上游把每个子工具单独记为一次 server-side `custom_tool_call`，工具名即动作；
 * `x_search` 是未知 `x_*` 子工具的兜底归类，保证上游新增能力时仍可展示。
 */
export type XSearchActionType =
  | 'x_keyword_search'
  | 'x_semantic_search'
  | 'x_user_search'
  | 'x_thread_fetch'
  | 'x_search'

export type SearchActionType = WebSearchActionType | XSearchActionType

/**
 * 一步已完成的检索动作（新消息存于 messages.process_steps 的 search 条目）。
 * web_search 与 x_search 共用一个有序数组，以保留两类检索真实的交错次序；
 * 具体动作要等调用完成后的 output item 才给出，查询词在协议上是可选信息。
 */
export interface SearchAction {
  type: SearchActionType
  /** 服务端搜索工具以 HTTP 200 返回的业务错误码；仅失败调用存在。 */
  error?: string
  /** 检索类动作实际执行的查询词（web 一次调用可含多条，X 每次一条）。 */
  queries?: string[]
  /** open_page / find_in_page：目标页面 URL。 */
  url?: string
  /** find_in_page：页内查找的文本模式。 */
  pattern?: string
  /** x_search：限定检索的 X 账号（已去掉 @）。 */
  handles?: string[]
  /** x_search：排除的 X 账号（已去掉 @）。 */
  excludedHandles?: string[]
  /** x_search：检索时间范围下界（YYYY-MM-DD）。 */
  fromDate?: string
  /** x_search：检索时间范围上界（YYYY-MM-DD）。 */
  toDate?: string
  /** x_keyword_search：排序模式，上游原值（如 Latest / Top）。 */
  mode?: string
  /** x_thread_fetch：目标帖子 ID。 */
  postId?: string
  /**
   * search：本次检索读到的网页。OpenAI 需请求 `web_search_call.action.sources` 才返回，只有 URL；
   * Anthropic 的检索结果自带标题。回答里没有引用到的网页也在其中。
   */
  sources?: SearchSource[]
  /** Google 返回的搜索入口，仅在发起请求的用户界面中隔离展示。 */
  googleSearchSuggestions?: string[]
}

/** 一次检索读到的网页。 */
export interface SearchSource {
  url: string
  title?: string
}

/** Responses API assistant message item 的语义阶段。 */
export type AssistantPhase = 'commentary' | 'final_answer'

/**
 * 一次服务端代码执行（Anthropic code_execution 及其 bash / 文件编辑子工具、Gemini code_execution）。
 * 文件编辑操作也折算成一段可读的命令，界面与导出只需处理「代码 + 输出」一种形态。
 */
export interface CodeExecution {
  /** 代码语言（python / bash / diff 等），用于高亮；上游未给出时缺省。 */
  language?: string
  code: string
  /** 可展示的输出（stdout 与 stderr 合并）；Anthropic 程序化调用的 stdout 是密文，不在其中。 */
  output?: string
  /** 代码以非零退出码结束、上游标记 is_error，或工具本身报错。 */
  failed?: boolean
  /** 服务端工具以 HTTP 200 返回的业务错误码，例如 execution_time_exceeded。 */
  error?: string
}

/** 一轮生成中按真实发生顺序持久化的过程条目。 */
export type ProcessStep =
  | { kind: 'reasoning'; text: string }
  | { kind: 'commentary'; text: string }
  | { kind: 'search'; action: SearchAction }
  | { kind: 'code'; execution: CodeExecution }

/** web_search 引用注释（Responses API 扁平结构） */
export interface UrlCitation {
  type: 'url_citation'
  url: string
  title: string
  start_index: number
  end_index: number
}

/** 正文图片按文本偏移量定位，工具中间图按本轮代码执行顺序定位。 */
export type ImagePlacement =
  | { kind: 'inline'; textOffset: number }
  | { kind: 'code'; codeIndex: number }
  /** 上游拒绝继续生图时保留的最后一张预览，不算成品。 */
  | { kind: 'preview' }

export interface PositionedImage {
  attachmentId: string
  placement: ImagePlacement
}

/** 消息内容部件，存于 messages.content。图片/文件用 attachment_id 引用，不内联 base64。 */
export type ContentPart =
  | { type: 'input_text'; text: string }
  | {
      type: 'output_text'
      text: string
      annotations?: UrlCitation[]
      /** 仅在上游明确返回时保存；历史回放不得自行补全。 */
      phase?: AssistantPhase
    }
  | { type: 'input_image'; attachment_id: string; detail?: 'auto' | 'low' | 'high' }
  | {
      type: 'input_file'
      attachment_id: string
      filename: string
      /** 文件卡片展示元数据；旧消息可能没有，由消息 DTO 查询附件表后补齐。 */
      mime?: string
      byte_size?: number
    }
  | {
      type: 'image_result'
      attachment_id: string
      placement?: ImagePlacement
      revised_prompt?: string
      /** 生成文件的 MIME；GIF / SVG 不能再作为编辑源。旧消息缺省视为位图。 */
      mime?: string
      /** 生成时的参数与用时快照；此功能上线前的图片没有该字段。 */
      generation?: ImageGenerationDetails
    }

export interface MessageUsage {
  billingSegments?: BillingUsage[]
  /** 最近一次上游请求的输入量；续跑/重试累计用量时保留，用于上下文提醒。旧消息可缺省。 */
  lastInputTokens?: number
  /** 上游报告的总输入 token，包含缓存写入与缓存读取 token。 */
  inputTokens: number
  /** 本次写入提示词缓存的输入 token。 */
  cacheWriteTokens: number
  /** 本次从提示词缓存读取的输入 token。 */
  cachedTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
}

/** 个人使用情况面板的窗口视图（自然周期，边界按浏览器本地时区）。 */
export type UsageStatsView = 'day' | 'week' | 'month' | 'year'

/** 趋势分桶粒度：由窗口视图派生（今日=小时，本周/本月=天，本年=月）。 */
export type UsageTrendGranularity = 'hour' | 'day' | 'month'

/**
 * 用量日志的请求类型。
 * - chat：用户发起的正常生成（含生图）
 * - title：会话标题总结的后台调用；进入请求审计与成本统计，但不占用户额度
 */
export type UsageLogKind = 'chat' | 'title'

/**
 * 一次已结算上游调用的生命周期终态。`success` 仍保留旧的额度兼容口径，
 * 请求审计与界面状态应使用 outcome + terminalReason，避免把截断或取消误写成“成功”。
 */
export type UsageOutcome = 'completed' | 'incomplete' | 'failed' | 'canceled' | 'interrupted'

/** 请求事件列表使用的用户可见结果分类；拒绝与内容过滤由失败原因进一步细分。 */
export type UsageResult =
  | 'completed'
  | 'incomplete'
  | 'refused'
  | 'filtered'
  | 'failed'
  | 'canceled'
  | 'interrupted'

export type MessageStatus = 'complete' | 'streaming' | 'interrupted' | 'error'

/** 一次失败的结构化标识；文案另行保存，界面据此判断原因类别与可用的处理建议。 */
export interface RunErrorIdentity {
  /** 上游 error.type，或本站归一的失败类型（如 network_error、first_output_timeout）。 */
  errorType: string | null
  errorCode: string | null
  /** 上游实际返回的 HTTP 状态；未建立连接时为 null，流式响应内的错误为 200。 */
  httpStatus: number | null
}

/** 失败消息随消息固化的诊断信息；不含上游原文，可安全展示给消息所有者。 */
export interface MessageErrorDetail extends RunErrorIdentity {
  /** 本次生成自动重试的次数，不含首次请求。 */
  retryCount: number
}

export type RunState =
  | 'queued'
  | 'running'
  | 'completed'
  | 'incomplete'
  | 'failed'
  | 'canceled'
  | 'interrupted'

/** 主题偏好（持久化到 user_settings.theme） */
export type ThemePreference = 'system' | 'light' | 'dark'

/** 消息正文字号档位 */
export type MessageFontSize = 'small' | 'medium' | 'large'

/** 消息时间显示格式：智能 / 仅时间（按天分组）/ 完整日期时间。 */
export type MessageTimeFormat = 'smart' | 'time' | 'datetime'

/** ChatGPT 风重点色：驱动用户消息气泡与发送按钮。 */
export type AccentColor = 'default' | 'blue' | 'green' | 'yellow' | 'pink' | 'orange' | 'purple'

/** 新聊天光晕：跟随重点色，或独立使用一种彩色配色。 */
export type NewChatGlowColor = 'accent' | Exclude<AccentColor, 'default'>

/** 模型选择器列表视图：平铺（分组标题可折叠）/ 二级目录（先选分组再钻取模型）。 */
export type ModelPickerView = 'flat' | 'tree'

export type TimelineNavPosition = 'left' | 'right'

/**
 * 账户级用户偏好：服务端为源（持久化到 user_settings.preferences），
 * 前端以 localStorage 作首屏缓存避免闪烁。注意区别于 store/chat.ts 里的
 * 编排器临时态（选中模型 / 联网 / 思考等级 / 图片选项）。
 */
export interface UserPreferences {
  /** 新聊天的上下文默认值；已有聊天保存独立快照。 */
  contextPolicy: import('./context').ContextPolicy
  // —— 聊天行为 ——
  /** 上传时压缩聊天图片，保留原始分辨率，默认开启。 */
  compressUploadedImages: boolean
  /** 上传时把 Word / PowerPoint（doc、docx、ppt、pptx）转为 PDF，让模型同时读到文字与页面画面，默认开启。 */
  convertOfficeToPdf: boolean
  /** 打开对话时自动滚动到最新消息 */
  autoScrollOnOpen: boolean
  /** 显示「滚动到底部」浮动按钮 */
  showScrollToBottom: boolean
  /** 消息时间轴导航：悬停预览一轮问答，点击跳转（仅桌面端视图） */
  showTimelineNav: boolean
  /** 时间轴靠聊天区域的哪一侧显示，默认右侧。 */
  timelineNavPosition: TimelineNavPosition
  /** 新聊天渐变光晕背景：桌面端空会话输入框后方的柔和渐变背景 */
  showNewChatGradientGlow: boolean
  /** 新聊天光晕颜色；accent 表示跟随重点色，默认重点色对应蓝色光晕。 */
  newChatGlowColor: NewChatGlowColor
  /** 桌面端按 Enter 发送（关闭则 Enter 换行、Ctrl/⌘+Enter 发送） */
  sendOnEnterDesktop: boolean
  /** 手机端按 Enter 发送（关闭则 Enter 换行，点发送按钮发送） */
  sendOnEnterMobile: boolean
  /** 生成时自动展开过程轨；回答开始后自动折叠，关闭时始终默认折叠。 */
  defaultExpandReasoning: boolean
  /** 模型选择器的列表视图：平铺（分组标题可折叠）/ 二级目录（先选分组再选模型） */
  modelPickerView: ModelPickerView
  // —— 消息显示 ——
  /** 重点色：用户消息气泡、设置菜单色点与发送按钮 */
  accentColor: AccentColor
  /** 正文字号档位 */
  messageFontSize: MessageFontSize
  /**
   * 聊天区域宽度档位（0–100）：消息列与输入框从舒适阅读宽度（48rem）向可用宽度铺开的比例。
   * 0 固定为阅读宽度，100 铺满聊天区；按比例计算，窗口缩放时自动跟随，窄于阅读宽度时始终铺满。
   */
  chatWidth: number
  /** 在每条消息上显示时间 */
  showMessageTime: boolean
  /** 消息时间格式，默认智能显示。 */
  messageTimeFormat: MessageTimeFormat
  /** 在助手消息上显示所用模型名 */
  showModelLabel: boolean
  /** 在助手消息下方显示 Token / TPS / 耗时 明细 */
  showUsageStats: boolean
  /** 回答中的 Artifacts 进入视野后自动运行；关闭时需点击运行。 */
  autoRunArtifacts: boolean
  /** 复制回答或含公式的选区时附带排版（Word 中为可编辑公式）；关闭后只复制 Markdown / 纯文本。 */
  copyWithFormatting: boolean
}
