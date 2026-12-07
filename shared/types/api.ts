import type { ModelUsageNotice } from '../schemas/user-notices'
import type {
  AnnouncementAudience,
  AnnouncementChannel,
  AnnouncementLevel,
  AnnouncementPhase,
  AnnouncementStatus,
  ContentPart,
  RequestCostBreakdown,
  CostCurrency,
  EffectiveQuotaRule,
  QuotaAdjustmentKind,
  QuotaLimit,
  QuotaMetric,
  QuotaRule,
  QuotaRuleSource,
  QuotaScope,
  QuotaSide,
  QuotaWeekStart,
  QuotaWindow,
  UserQuotaOverrides,
  MessageErrorDetail,
  MessageStatus,
  MessageUsage,
  ModelCapabilities,
  ModelAccessMode,
  ModelHardParams,
  ModelGroupIcon,
  ModelIcon,
  ModelKind,
  ModelParams,
  ModelPricing,
  ModelTag,
  ProviderProtocol,
  ProcessStep,
  ReasoningEffort,
  ReasoningEffortOption,
  Role,
  ThemePreference,
  UrlCitation,
  UsageLogKind,
  UsageOutcome,
  UsageResult,
  UsageStatsView,
  UsageTrendGranularity,
  UserPreferences,
  UserRole,
} from './domain'

/** 返回前端的用户信息（绝不含 passwordHash） */
export interface PublicUser {
  id: string
  username: string
  role: UserRole
  displayName: string | null
  /** 头像 URL（未设置时为 null，前端回退首字母占位） */
  avatarUrl: string | null
  /** 管理员重置密码后为 true；完成强制改密前不得进入业务界面。 */
  mustChangePassword: boolean
}

export interface AuthResponse {
  user: PublicUser
}

/** 当前用户的设置（主题 + 账户级偏好） */
export interface UserSettingsDTO {
  theme: ThemePreference
  preferences: UserPreferences
}

export interface BootstrapStatus {
  /** 系统中尚无任何用户：首位注册者免邀请码并成为管理员 */
  needsBootstrap: boolean
  /** 全局注册策略；首位注册者不受此设置限制 */
  registrationRequiresInviteCode: boolean
}

/** 统一错误响应结构 */
export interface ApiError {
  error: {
    message: string
    code?: string
    detail?: unknown
  }
}

// ===================== Provider / 模型 =====================

export interface ProviderDTO {
  id: string
  name: string
  baseUrl: string
  protocol: ProviderProtocol
  enabled: boolean
  hasApiKey: boolean
  apiKeyMask: string | null
  extraHeaderCount?: number
  /** 通过线路使用该供应商的模型数。 */
  modelCount: number
  /** 只有这一条供应商线路的模型数；删除供应商后这些模型将没有可用线路。 */
  exclusiveModelCount: number
  createdAt: number
}

/** 管理员编辑 Provider 时按需读取的详情，包含完整 API Key。 */
export interface ProviderDetailDTO extends ProviderDTO {
  apiKey: string
  extraHeaders?: Record<string, string>
}

/** 用户可见的模型信息（不含系统提示词、硬参数、密钥） */
export interface ModelDTO {
  /** 选用模型时展示的使用提示；null 表示未配置。 */
  usageNotice?: ModelUsageNotice | null
  id: string
  modelId: string
  displayName: string
  kind: ModelKind
  capabilities: ModelCapabilities
  /** 用户可见的模型简介（模型选择器 ⓘ 展示）；null=未配置 */
  description: string | null
  /** 用户可见的模型标签；可自定义主题色，null 时按文字自动配色。 */
  tags: ModelTag[]
  /** 用户可见的模型图标；null=自动识别品牌，initial=显式使用名称首字母。 */
  icon: ModelIcon | null
  /** 所属分组 id；null=未分组。 */
  groupId: string | null
  allowedEfforts: ReasoningEffortOption[]
  defaultEffort: ReasoningEffort | null
  defaultWebSearch: boolean
  defaultXSearch: boolean
  defaultCodeExecution: boolean
  defaultParams: ModelParams | null
}

/** 模型的一条上游线路（管理端）。 */
export interface ModelRouteDTO {
  id: string
  providerId: string
  providerName: string
  providerProtocol: ProviderProtocol
  /** 供应商被停用时该线路不参与调度。 */
  providerEnabled: boolean
  /** null=沿用模型 ID。 */
  upstreamModelId: string | null
  priority: number
  weight: number
  enabled: boolean
  /** 上游真实成本价；null=与用户计价相同。 */
  costPricing: ModelPricing | null
}

/**
 * 线路运行状况：熔断状态来自进程内实时记录（重启后清零），
 * 近 24 小时指标来自用量日志。
 */
export interface ModelRouteHealthDTO {
  routeId: string
  /** healthy=正常；degraded=最近有连续失败；cooling=熔断冷却中，暂时排到最后尝试。 */
  state: 'healthy' | 'degraded' | 'cooling'
  consecutiveFailures: number
  cooldownUntil: number | null
  lastFailureAt: number | null
  lastFailureMessage: string | null
  lastSuccessAt: number | null
  /** 近 24 小时由该线路最终承接的请求。 */
  recentRequests: number
  recentFailures: number
  /** 近 24 小时成功响应的平均上游首响应耗时。 */
  recentAvgLatencyMs: number | null
}

/** 管理员可见的完整模型配置 */
export interface AdminModelDTO extends ModelDTO {
  /** 按展示顺序排列的全部线路（含停用）。 */
  routes: ModelRouteDTO[]
  enabled: boolean
  /** 用户端开放范围；与 enabled 全局总开关相互独立。 */
  accessMode: ModelAccessMode
  /** accessMode=selected 时当前名单人数；all 时固定为 0。 */
  allowedUserCount: number
  defaultSystemPrompt: string | null
  /** 是否让服务端持久化并重放提供商私有上下文。 */
  replayProviderContext: boolean
  hardParams: ModelHardParams | null
  pricing: ModelPricing | null
  sort: number
}

/** 管理员读取/替换单个模型的用户访问范围。 */
export interface ModelAccessDTO {
  accessMode: ModelAccessMode
  /** selected 模式下的完整用户 ID 名单；all 模式下为空数组。 */
  userIds: string[]
}

/**
 * 模型分组（管理员定义的全站结构）。用户端据此渲染模型选择器的
 * 「平铺分组标题」与「二级目录」两种视图；不含任何管理员专属字段。
 */
export interface ModelGroupDTO {
  id: string
  name: string
  /** 分组图标；null=默认文件夹图形，none=完全不显示图标 */
  icon: ModelGroupIcon | null
  /** 默认文件夹图形颜色（#RRGGBB）；显式图标或无图标模式下为 null */
  color: string | null
  sort: number
}

/** 管理端分组列表：额外带组内模型数（含未上架/受限模型）与时间戳。 */
export interface AdminModelGroupDTO extends ModelGroupDTO {
  modelCount: number
  createdAt: number
  updatedAt: number
}

/** 管理员上传的自定义图标库条目。 */
export interface CustomIconDTO {
  id: string
  name: string
  createdAt: number
}

/** 内置图标目录条目；mono=SVG 内部使用 currentColor，可随主题变色（前端用 CSS mask 渲染）。 */
export interface LobeIconEntry {
  slug: string
  mono: boolean
}

export interface LobeIconCatalogDTO {
  version: string
  icons: LobeIconEntry[]
}

export interface SyncModelsResult {
  added: number
  total: number
  models: { modelId: string; isNew: boolean }[]
}

/** 供应商上游模型目录中的一项（管理端「挑选模型」用）。 */
export interface UpstreamCatalogModelDTO {
  modelId: string
  /** 该上游模型 id 在本站已存在的实例数（>0 时界面显示「已添加」）。 */
  existingCount: number
}

export interface ImportModelsResult {
  added: number
}

export interface ProviderTestResult {
  ok: boolean
  modelCount: number
}

// ===================== 会话 / 消息 =====================

/** 引用来源网站的展示信息；拿不到时字段为 null，前端改用主机名与通用图标。 */
export interface SiteProfileDTO {
  /** 去掉 `www.` 的小写主机名，与引用胶囊的主机名标签一致。 */
  host: string
  name: string | null
  iconUrl: string | null
  /** 服务端仍在获取该网站的信息，稍后再取。 */
  pending: boolean
}

export interface MessageDTO {
  id: string
  /** 用户消息的时间轴收藏；旧分享快照中可能不存在。 */
  bookmarked?: boolean
  conversationId: string
  parentId: string | null
  role: Role
  status: MessageStatus
  content: ContentPart[]
  modelId: string | null
  /** 模型显示名快照；公开分享页无需登录也可显示模型名。旧分享可能没有该字段。 */
  modelLabel?: string | null
  runId: string | null
  /** 思考、进展说明与检索动作按真实发生顺序组成的过程轨。 */
  processSteps: ProcessStep[]
  /** 从上游开始响应到第一段正文输出的耗时；无可靠事件或快照时为 null。 */
  reasoningDurationMs: number | null
  /**
   * 开启思考且上游已开始响应；耗时无法可靠计时（reasoningDurationMs 为 null）时据此保留思考状态。
   * 旧分享快照没有该字段，按耗时是否存在推断。
   */
  reasoningStarted?: boolean
  /** 整次生成的墙钟耗时；优先由 run 起止时间计算，无 run 时可使用消息快照。 */
  generationDurationMs: number | null
  annotations: UrlCitation[] | null
  usage: MessageUsage | null
  /** 请求时价格快照计算的预估成本（USD）；旧消息/分享快照可能没有该字段。 */
  costUsd?: number | null
  costBreakdown?: RequestCostBreakdown | null
  errorMessage: string | null
  /** 失败原因的结构化标识；升级前的失败消息与旧分享快照没有该字段。 */
  errorDetail?: MessageErrorDetail | null
  createdAt: number
}

export interface ConversationDTO {
  contextPolicy: import('./context').ContextPolicy
  id: string
  title: string | null
  modelId: string | null
  /** 所属文件夹 id；null=未分组 */
  folderId: string | null
  activeLeafId: string | null
  pinnedAt: number | null
  createdAt: number
  updatedAt: number
}

/** 聊天附件清单只提供展示元数据，原文件按需加载。 */
export interface ConversationAttachmentDTO {
  id: string
  filename: string
  mime: string | null
  byteSize: number | null
  available: boolean
}

/** 聊天文件夹（侧边栏分组）：支持自定义主题色、Emoji 图标与置顶。 */
export interface FolderDTO {
  id: string
  name: string
  /** 主题色（#RRGGBB）；旧数据中的 null 按默认黄色显示 */
  color: string | null
  /** 图标 Emoji；null=默认文件夹图标 */
  emoji: string | null
  pinnedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface ConversationSearchResultDTO {
  conversation: ConversationDTO
  messageId: string | null
  matchType: 'title' | 'message'
  role: Role | null
  snippet: string
}

export interface ConversationDetail {
  conversation: ConversationDTO
  /** 会话内所有消息（分支树）；前端从 activeLeafId 向上构建可见路径 */
  messages: MessageDTO[]
  /** 该会话最近一次生成所用模型（DB id），用于打开会话时恢复模型选择 */
  lastModelId: string | null
  /** 该会话最近一次生成的联网/X 搜索/代码执行/思考设置，用于恢复控件 */
  lastParams: {
    web_search?: boolean
    x_search?: boolean
    code_execution?: boolean
    reasoning_effort?: ReasoningEffort
  } | null
  /** 消息用量行的成本展示口径；人民币汇率仅随响应返回，不持久化。 */
  messageCostDisplay: MessageCostDisplayDTO
}

export interface SendResult {
  conversation: ConversationDTO
  userMessage: MessageDTO
  assistantMessage: MessageDTO
}

export interface AttachmentDTO {
  id: string
  kind: 'image' | 'file'
  mime: string
  filename: string
  byteSize: number
}

/** 导出预览（导出弹窗实时展示产物结构与主文件文本片段）。 */
export interface ExportPreviewDTO {
  /** 最终下载文件名（含扩展名；打包时为 .zip） */
  filename: string
  /** file=单文件；zip=ZIP 包（主文件 + assets/ 附件） */
  kind: 'file' | 'zip'
  mime: string
  /** 主文本文件内容（超长时截断） */
  preview: string
  truncated: boolean
  /** kind=zip 时的条目名与字节数 */
  entries: { name: string; size: number }[] | null
  /** 参与导出的消息条数 */
  messageCount: number
}

// ===================== 管理后台 =====================

export interface InviteCodeDTO {
  id: string
  code: string
  note: string | null
  maxUses: number
  usedCount: number
  disabled: boolean
  expiresAt: number | null
  createdAt: number
}

export interface AdminUserDTO {
  id: string
  username: string
  role: UserRole
  displayName: string | null
  /** 已上传头像的公开读取地址；未上传时为 null。 */
  avatarUrl: string | null
  disabled: boolean
  /** 已由管理员重置密码，正等待用户使用临时密码登录并设置新密码。 */
  mustChangePassword: boolean
  /** 是否允许分享：null=随全局，true/false=按用户覆盖 */
  canShare: boolean | null
  createdAt: number
  /** 最近一次密码登录时间；不代表最近一次模型请求。 */
  lastLoginAt: number | null
  conversationCount: number
}

/** 管理员重置用户密码后的单次响应；临时密码不会持久化明文。 */
export interface AdminPasswordResetResult {
  temporaryPassword: string
}

export interface StatsDTO {
  totals: { users: number; conversations: number; messages: number; runs: number; errors: number }
  tokens: {
    input: number
    cacheWrite: number
    cached: number
    output: number
    reasoning: number
    image: number
    total: number
  }
  byModel: { model: string; calls: number; totalTokens: number }[]
  byUser: { username: string; calls: number; totalTokens: number }[]
}

export interface ErrorLogDTO {
  retrySummary?: import('./retry').RetryAuditSummary | null
  id: string
  scope: string
  errorType: string | null
  code: string | null
  httpStatus: number | null
  message: string
  detail: Record<string, unknown> | null
  userId: string | null
  username: string | null
  runId: string | null
  createdAt: number
}

export interface ActiveRequestDTO {
  runId: string
  userId: string
  username: string | null
  /** 模型配置 ID；同名配置靠它区分，模型已删除时为 null。 */
  modelId: string | null
  modelLabel: string | null
  modelDisplayName: string | null
  providerLabel: string | null
  reasoningEffort: string | null
  createdAt: number
  startedAt: number | null
  progress: import('./run-progress').RunProgress | null
  retrySummary: import('./retry').RetryAuditSummary | null
}

export interface ActiveRequestsDTO extends Paginated<ActiveRequestDTO> {
  observedAt: number
}

export interface UsageLogDTO {
  costDisplay?: MessageCostDisplayDTO
  /** 上游真实成本明细（按实际线路成本价结算）；迁移前的记录与计费明细相同。 */
  costBreakdown?: RequestCostBreakdown | null
  /** 用户计费明细（额度与用户可见金额的口径）。 */
  billedCostBreakdown?: RequestCostBreakdown | null
  retrySummary?: import('./retry').RunRetrySummary | null
  id: string
  /** 对话生成对应的 run；标题总结及 run 已被级联删除的历史事件为 null。 */
  runId: string | null
  /** 请求发生时的会话快照；会话删除后仍保留该值用于审计关联。 */
  conversationId: string | null
  userId: string | null
  username: string | null
  providerId: string | null
  providerLabel: string | null
  /** 最终承接请求的线路；线路删除或迁移前无法归属的记录为 null。 */
  routeId: string | null
  /** 模型配置 ID；同名配置靠它区分，模型已删除时为 null。 */
  modelId: string | null
  /** 请求时的上游模型 ID 快照。 */
  modelLabel: string | null
  /** 请求时的模型外显名称；迁移前记录在模型仍存在时由当前配置补齐。 */
  modelDisplayName: string | null
  /** 请求类型：chat=用户对话，title=会话标题总结 */
  kind: UsageLogKind
  inputTokens: number
  cacheWriteTokens: number
  cachedTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  imageTokens: number
  /** 请求实际保留的最终成图数量快照；不含输入图片和中间预览。 */
  generatedImageCount: number
  /** 已结算调用的生命周期终态；不再从 success 布尔值猜测。 */
  outcome: UsageOutcome
  /** 终止原因，例如 max_output_tokens、refusal、content_filter、user_cancelled。 */
  terminalReason: string | null
  /** 供列表展示与筛选的稳定分类，由 outcome + terminalReason 派生。 */
  result: UsageResult
  /** 旧额度/聚合兼容字段；请求事件状态不得再直接使用它。 */
  success: boolean
  errorType: string | null
  /** 上游真实成本。 */
  cost: number
  /** 用户计费金额。 */
  billedCost: number
  /** 该次请求保存的原始 reasoning_effort 值，不映射为模型配置的展示描述。 */
  reasoningEffort: string | null
  /** 从生成引擎开始到 run 终态的墙钟耗时；关联 run 不存在时为 null。 */
  durationMs: number | null
  /** 从首次实际向上游发送 HTTP 请求到首次成功响应头；仅失败响应可用时取首次失败响应。 */
  upstreamResponseLatencyMs: number | null
  /** 从生成引擎开始到首个可见正文 delta 的墙钟延时。 */
  firstTokenLatencyMs: number | null
  /** 输出 Token /（总耗时 - 首字延时）；无法取得首字事件时为 null。 */
  generationTokensPerSecond: number | null
  createdAt: number
}

// ===================== 统计 / 分析（细分后台）=====================

/** 通用分页结果。 */
export interface Paginated<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
}

/** 概览页：核心指标 + 请求健康时间线。 */
export interface OverviewDTO {
  bucket: 'hour' | 'day'
  /** 紧邻所选区间的等长上一时段；全部时间不比较。 */
  previous: {
    requests: number
    tokens: number
    cost: number
    billedCost: number
    activeUsers: number
  } | null
  outcomes: { result: UsageResult; count: number }[]
  totals: {
    requests: number
    /** legacy success=true 占比；截断与取消不算上游失败。 */
    successRate: number // 0-1
    tokens: number
    cacheRate: number // cached / input，0-1
    rpm: number // 最近 60 分钟请求/分
    tpm: number // 最近 60 分钟 token/分
    /** 上游真实成本（按各线路成本价结算）。 */
    cost: number
    /** 按用户计价的计费金额；与成本之差即毛利。 */
    billedCost: number
    users: number
    conversations: number
    messages: number
    errors: number
    activeUsers: number
    failedRequests: number
    avgDurationMs: number | null
    avgFirstTokenLatencyMs: number | null
  }
  /** 按时间桶的请求量与错误量，用于健康时间线。 */
  healthTimeline: { ts: number; requests: number; errors: number }[]
}

/** 分析页时间序列的一个数据点。 */
export interface AnalyticsSeriesPoint {
  ts: number
  requests: number
  totalTokens: number
  inputTokens: number
  cacheWriteTokens: number
  cachedTokens: number
  outputTokens: number
  reasoningTokens: number
  cost: number
}

export interface AnalyticsDTO {
  bucket: 'hour' | 'day'
  series: AnalyticsSeriesPoint[]
  models: UsageBreakdownDTO[]
  providers: UsageBreakdownDTO[]
}

/** 用量排行保留已删除对象的快照；仅 id 非空时可以继续按对象筛选。 */
export interface UsageBreakdownDTO {
  key: string
  id: string | null
  label: string
  requests: number
  totalTokens: number
  cost: number
  failedRequests: number
}

/** 分用户统计（分析页用户表 / 用户详情头部）。 */
export interface UserStatDTO {
  userId: string
  username: string
  displayName: string | null
  requests: number
  conversations: number
  messages: number
  totalTokens: number
  reasoningTokens: number
  imageGenerations: number
  fileUploads: number
  cost: number
  errors: number
  /** legacy success=true 占比；截断与取消不算上游失败。 */
  successRate: number // 0-1
  /** 筛选范围内最近一条用量日志的时间。 */
  lastUsageAt: number | null
  topModels: { model: string; calls: number }[]
}

/** 管理端登录会话。 */
export interface AdminSessionDTO {
  id: string
  userId: string
  username: string
  userAgent: string | null
  loginIp: string | null
  lastSeenIp: string | null
  lastSeenAt: number | null
  createdAt: number
  expiresAt: number
}

// ===================== 全局设置 / 分享 =====================

/** 全局应用设置（管理员可改）。 */
export interface AppConfigDTO {
  upstreamRetry: import('../schemas/retry').RetryPolicy
  quotaWarningMessage: string | null
  quotaExhaustedMessage: string | null
  contextOptimizationSuggestion: import('../schemas/user-notices').ContextOptimizationSuggestion
  registrationRequiresInviteCode: boolean
  sharingEnabled: boolean
  /** 是否在助手消息用量明细中展示本次预估成本。 */
  showCost: boolean
  /** 仅控制聊天消息用量行；统计显示币种和各条额度的币种分别配置。 */
  costCurrency: CostCurrency
  titleEnabled: boolean
  titleModelId: string | null
  titlePrompt: string | null
  /** 用户限额总开关；关闭时不做任何判定，配置与用量计数完整保留。 */
  quotaEnabled: boolean
  /** 日历周期（天/周/月）的边界时区（IANA）。 */
  quotaTimezone: string
  /** 周窗口的起始日。 */
  quotaWeekStart: QuotaWeekStart
  /** 用户端「即将用尽」提示的触发占比（0–1）。 */
  quotaWarnThreshold: number
  maintenance: import('../schemas/maintenance').MaintenanceConfig
}

/** 公开的维护状态：未在维护时 notice 为 null。 */
export interface MaintenanceStatusDTO {
  notice: import('../schemas/maintenance').MaintenanceNotice | null
}

/** 聊天消息用量行的成本展示上下文。 */
export interface MessageCostDisplayDTO {
  legacyRateAt?: number
  currency: CostCurrency
  /** 无请求汇率快照的旧账使用首次取得的固定折算基准。 */
  usdToCnyRate: number | null
}

// ===================== 用户限额 =====================

/** 限额策略模板；rules 为空数组即「无限额度」策略。 */
export interface QuotaPolicyDTO {
  id: string
  name: string
  description: string | null
  rules: QuotaRule[]
  /** 未显式绑定策略的用户使用该策略 */
  isDefault: boolean
  sort: number
  createdAt: number
  updatedAt: number
}

/** 管理端策略列表：额外带绑定人数（含通过「默认策略」间接绑定的人数）。 */
export interface AdminQuotaPolicyDTO extends QuotaPolicyDTO {
  boundUserCount: number
}

/** 一条仍然有效的临时额度（周期结束或到期后自动失效）。 */
export interface QuotaGrantDTO {
  currency?: CostCurrency
  id: string
  ruleId: string | null
  bucketKey: string | null
  metric: QuotaMetric
  amount: number
  note: string | null
  /** 失效时刻；null=不会自动失效（仅「永久累计」窗口可能出现） */
  expiresAt: number | null
  createdAt: number
  createdByName: string | null
}

/** 管理端可见的周期调整记录（临时额度 + 手动重置）。 */
export interface QuotaAdjustmentDTO extends QuotaGrantDTO {
  kind: QuotaAdjustmentKind
  effectiveFrom: number
  periodStart: number
  /** 是否仍作用于当前周期（周期已切换或已过期则为 false） */
  active: boolean
}

/**
 * 一个「额度桶」的实时用量。
 * 「各自独立」的规则会按目标展开成多个桶（每个模型/分组一条），
 * 「共享额度」与「全部模型」只有一个桶（bucketKey=null）。
 * 数组顺序与策略 / 专属规则的展示顺序一致；前端按 ruleId 收拢后再渲染。
 */
export interface QuotaBucketUsageDTO {
  currency?: CostCurrency
  ruleId: string
  bucketKey: string | null
  /** 桶的展示名（模型显示名 / 分组名）；单桶规则为 null */
  bucketLabel: string | null
  /**
   * 共享额度（或「全部模型」被部分接管后）实际覆盖的模型展示名。
   * 各自独立桶为 null（每个桶已有 `bucketLabel`）；仍覆盖全部可用模型时也为 null。
   */
  targetLabels: string[] | null
  /** 优先级接管后该桶实际覆盖的模型；null 表示仍覆盖全部可用模型。 */
  effectiveModelIds: string[] | null
  /**
   * 只计量一侧用量的模型：另一侧已被更高优先级规则接管（如只豁免了文字，生图仍计入本桶）。
   * 缺省或未列出的模型按规则口径完整计量。
   */
  onlySideByModelId?: Record<string, QuotaSide>
  label: string | null
  source: QuotaRuleSource
  scope: QuotaScope
  metric: QuotaMetric
  window: QuotaWindow
  limit: QuotaLimit
  /** 规则优先级（0=默认档，数字越大越优先） */
  priority: number
  used: number
  granted: number
  /** 基础上限 + 临时额度；null=无限额度 */
  effectiveLimit: number | null
  remaining: number | null
  /** 已用占比，可能 >1（暂停限额或单次超支）；null=无限额度 */
  percent: number | null
  blocked: boolean
  /** 首次请求起算窗口是否已有活动周期；其他窗口恒为 true。 */
  periodActive: boolean
  /** 当前周期起点（窗口的真实起点，与临时额度/重置记录的绑定键一致） */
  periodStart: number
  /** 实际计量起点：日历/滚动/永久累计被手动重置后会晚于 periodStart；首次请求周期重置后回到未启动（与 periodStart 同为 0） */
  usageStart: number
  /** 下次整段重置时刻；滚动窗口、永久累计和未启动的首次请求周期为 null */
  periodEnd: number | null
  grants: QuotaGrantDTO[]
  /**
   * 站点不向用户展示金额：金额类额度已换算为占比（上限 100、已用为百分比），
   * 界面只显示百分比。仅出现在用户端视图。
   */
  amountHidden?: boolean
  /** 规则当前失效（如引用了已删除的分组）：不参与拦截，管理端标注 */
  invalid: boolean
  /** 桶内模型全部被更高优先级规则接管：不计量也不拦截，管理端标注 */
  shadowed: boolean
}

/** 用户自己的额度视图；quotaEnabled=false 时只返回 `enabled:false`。 */
export interface MyQuotaDTO {
  /** 接近限额时展示的站点文案；不参与额度判断。 */
  warningMessage?: string | null
  /** 已达到限额时展示的站点文案；为空时仅展示额度状态。 */
  exhaustedMessage?: string | null
  enabled: boolean
  /** 管理员已暂停限额：不拦截，但用量仍在累计 */
  paused: boolean
  unlimited: boolean
  /** 当前限额是否阻塞该用户可用的全部模型；暂停限额或没有可用模型时为 false */
  allModelsBlocked: boolean
  policyName: string | null
  warnThreshold: number
  rules: QuotaBucketUsageDTO[]
  /** 额度已用尽、当前不可用的模型（DB id） */
  blockedModelIds: string[]
  /** 生图额度已用尽：这些模型仍可对话，但本轮不会生成图片。 */
  imageGenerationBlockedModelIds: string[]
}

/** 管理端用户限额列表的一行。 */
export interface AdminUserQuotaDTO {
  userId: string
  username: string
  displayName: string | null
  /** 与账号中心同源；未上传时为 null，前端回退姓名首字母。 */
  avatarUrl: string | null
  role: UserRole
  disabled: boolean
  policyId: string | null
  policyName: string | null
  /** 未显式绑定策略，当前跟随默认策略 */
  usingDefaultPolicy: boolean
  enforcementPaused: boolean
  pausedAt: number | null
  note: string | null
  unlimited: boolean
  /** 用户级覆写条数（含专属规则），列表显示「已覆写 N 项」 */
  overrideCount: number
  /** 当前全部额度桶；包含失效、被更高优先级接管及显式豁免的规则，管理端不得隐藏。顺序与策略展示顺序一致。 */
  rules: QuotaBucketUsageDTO[]
  blocked: boolean
  /** 最近一条模型请求用量日志的时间，与账号登录时间无关。 */
  lastUsageAt: number | null
}

/** 单个用户的限额明细（管理端弹窗 / 用户详情页）。 */
export interface AdminUserQuotaDetailDTO {
  userId: string
  username: string
  displayName: string | null
  /** 本快照的周期边界时区；前端必须用它格式化 periodStart / periodEnd / usageStart。 */
  quotaTimezone: string
  warnThreshold: number
  policyId: string | null
  policyName: string | null
  usingDefaultPolicy: boolean
  enforcementPaused: boolean
  pausedAt: number | null
  note: string | null
  overrides: UserQuotaOverrides
  effectiveRules: EffectiveQuotaRule[]
  rules: QuotaBucketUsageDTO[]
  adjustments: QuotaAdjustmentDTO[]
  /** 按模型的消费构成（默认近 30 天，随查询参数变化） */
  byModel: UsageModelStatDTO[]
}

/** 保存前预览：草稿策略/覆写按真实用量算出的最终生效结果。 */
export interface QuotaPreviewDTO {
  unlimited: boolean
  rules: QuotaBucketUsageDTO[]
  /** 保存后会立即处于「已耗尽」的桶（管理端给出警示） */
  blockedRules: QuotaBucketUsageDTO[]
}

// ===================== 个人使用情况 =====================

/** 热力图的一格（按用户本地日聚合）。 */
export interface UsageHeatmapCellDTO {
  /** YYYY-MM-DD（用户本地日） */
  date: string
  requests: number
  totalTokens: number
  cost: number
}

export interface UsageModelStatDTO {
  modelId: string | null
  /** 模型外显名称；模型已删除时保留日志中的历史名称。 */
  modelLabel: string
  requests: number
  totalTokens: number
  cost: number
}

export interface UsageTrendPointDTO {
  ts: number
  requests: number
  totalTokens: number
  cost: number
}

/** 个人使用情况面板的一次性数据包。 */
export interface UsageStatsDTO {
  /** 当前窗口视图（今日 / 本周 / 本月 / 本年） */
  view: UsageStatsView
  /** 窗口起点（含）与终点（不含），按用户本地时区的自然周期边界 */
  windowStart: number
  windowEnd: number
  /** 趋势分桶粒度，由视图派生 */
  granularity: UsageTrendGranularity
  /** 站点不向用户展示金额：所有金额字段已置 0，界面隐藏花费相关内容。 */
  costHidden?: boolean
  /** 热力图覆盖天数；恒为「近一年」视角，与 view 无关 */
  rangeDays: number
  totals: {
    /** 以下指标均按当前窗口统计（对话/消息按窗口内新建计） */
    conversations: number
    messages: number
    requests: number
    totalTokens: number
    cost: number
    imageGenerations: number
    /** 窗口内有请求的天数（本地日） */
    activeDays: number
    /** 连续活跃天数按「近一年」滚动计算，不随窗口变化 */
    currentStreak: number
    longestStreak: number
  }
  heatmap: UsageHeatmapCellDTO[]
  byModel: UsageModelStatDTO[]
  /** 24 项，索引=本地小时 */
  byHour: number[]
  /** 7 项，索引 0=周日 */
  byWeekday: number[]
  trend: UsageTrendPointDTO[]
  topModel: UsageModelStatDTO | null
  busiestHour: number | null
  busiestWeekday: number | null
  firstUsedAt: number | null
}

// ===================== 站内公告 =====================

/** 管理端可见的完整公告记录（含派生运行态与已读统计）。 */
export interface AdminAnnouncementDTO {
  id: string
  title: string
  body: string
  level: AnnouncementLevel
  channel: AnnouncementChannel
  audience: AnnouncementAudience
  status: AnnouncementStatus
  pinned: boolean
  publishAt: number | null
  expiresAt: number | null
  createdByName: string | null
  createdAt: number
  updatedAt: number
  /** status + 生效窗口派生的运行态 */
  phase: AnnouncementPhase
  /** 已读人数 */
  readCount: number
  /** 目标受众总人数（用于「已读 X/Y 人」） */
  audienceCount: number
}

/** 管理员按需读取的公告完整受众范围；公告列表只返回人数，避免重复传输大名单。 */
export interface AnnouncementAudienceDTO {
  audience: AnnouncementAudience
  /** selected 模式下的完整用户 ID 名单；all 模式下为空数组。 */
  userIds: string[]
}

/** 管理端「谁已读」名单中的一项。 */
export interface AnnouncementReaderDTO {
  userId: string
  username: string
  displayName: string | null
  readAt: number
}

/** 用户端可见的一条生效公告（含当前用户是否已读）。 */
export interface UserAnnouncementDTO {
  id: string
  title: string
  body: string
  level: AnnouncementLevel
  channel: AnnouncementChannel
  pinned: boolean
  publishAt: number | null
  createdAt: number
  /** 当前用户是否已读（已确认） */
  read: boolean
}

/** 用户自己/管理员看到的一条分享记录。 */
export interface SharedChatDTO {
  id: string
  token: string
  conversationId: string
  title: string | null
  showAvatar: boolean
  showName: boolean
  /** 是否包含用户上传的图片/文件 */
  includeAttachments: boolean
  /** 快照内消息条数 */
  messageCount: number
  expiresAt: number | null
  revoked: boolean
  createdAt: number
  /** 快照最近一次刷新时间 */
  updatedAt: number
  /** 快照内的消息 id（会话属主查询单条分享时返回，用于分享弹窗回显选择） */
  sharedMessageIds?: string[]
  /** 管理端列表附带的拥有者用户名 */
  ownerUsername?: string
}

/** 公开分享视图（无需登录）。 */
export interface PublicShareDTO {
  title: string | null
  messages: MessageDTO[]
  /** 公开页是否展示消息成本；读取时使用当前全局设置。 */
  showCost: boolean
  /** 只用于公开聊天消息用量行，不改变快照中保存的原始 USD 成本。 */
  messageCostDisplay: MessageCostDisplayDTO
  createdAt: number
  /** 快照最近一次刷新时间 */
  updatedAt: number
  /** false 时用户上传的图片/文件已被属主排除，页面以文字占位显示 */
  attachmentsIncluded: boolean
  owner: { name: string | null; avatarUrl: string | null }
}

// ===================== 模型配置导入导出 =====================

/** 导出的模型配置文档（不含 API Key 与用户名单）。 */
export interface ModelConfigDocumentDTO {
  format: string
  version: number
  exportedAt: string
  /** 只读参考：线路可引用的供应商。 */
  providers: {
    id: string
    name: string
    protocol: ProviderProtocol
    baseUrl: string
    enabled: boolean
  }[]
  /** 只读参考：已有分组。 */
  groups: { id: string; name: string }[]
  models: import('../schemas/model-config-transfer').ModelConfigEntry[]
}

/** 配置导入（模型配置、额度策略共用）里单个条目的处理结果。 */
export type ConfigImportAction = 'create' | 'update' | 'unchanged' | 'error'

export interface ConfigImportItemDTO {
  /** 在文档条目数组中的下标。 */
  index: number
  action: ConfigImportAction
  /** 更新的对象 ID，或已应用的新建对象 ID；预览中的新建对象为 null。 */
  id: string | null
  label: string
  /** 将发生变化的字段（中文名）。 */
  changes: string[]
  errors: string[]
  /** 不阻止导入的提示。 */
  notes: string[]
}

export interface ConfigImportPreviewDTO {
  /** 没有任何错误，可以应用。 */
  valid: boolean
  /** 本次请求已提交到数据库（仅应用且无错误时为 true）。 */
  applied: boolean
  /** 文档本身的问题（格式标识、版本、数量）。 */
  documentErrors: string[]
  /** 条目之外的连带变化，如「新建分组：Claude 系列」「设为默认策略：VIP」。 */
  notices: string[]
  items: ConfigImportItemDTO[]
  summary: Record<ConfigImportAction, number>
}

/** 额度策略导入导出文档。 */
export interface QuotaConfigDocumentDTO {
  format: string
  version: number
  exportedAt: string
  /** 只读参考：规则可引用的模型配置（同名配置请用 id 引用）。 */
  models: { id: string; name: string; group: string | null }[]
  /** 只读参考：规则可引用的模型分组。 */
  groups: { id: string; name: string }[]
  policies: import('../schemas/quota-config-transfer').QuotaConfigPolicyEntry[]
}
