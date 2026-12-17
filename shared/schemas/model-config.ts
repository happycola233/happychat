import { z } from 'zod'
import {
  contextTiersSchema,
  tokenPricingShape,
  timezoneSchema,
  pricingTimeSchema,
  pricingEndTimeSchema,
  validatePricingPeriods,
} from './pricing'
import { defaultReasoningEffortDescription } from '../constants'
import {
  GIF_FRAME_COUNT_MAX,
  GIF_FRAME_COUNT_MIN,
  GIF_FRAME_DURATION_MAX_MS,
  GIF_FRAME_DURATION_MIN_MS,
  IMAGE_COUNT_MAX,
  IMAGE_PARTIAL_IMAGES_MAX,
} from '../util/imageOptions'
import {
  MODEL_TAG_COLOR_PATTERN,
  MODEL_TAG_MAX_COUNT,
  MODEL_TAG_MAX_LABEL_LENGTH,
} from '../util/modelTags'
import { isSafeReasoningEffortValue } from '../util/reasoning'
import { modelIconSchema } from './model-group'
import { providerHeadersSchema } from './provider-headers'
import { modelUsageNoticeSchema } from './user-notices'

export const providerCreateSchema = z.object({
  name: z.string().trim().min(1, '请填写名称').max(60),
  baseUrl: z.string().url('Base URL 格式不正确'),
  apiKey: z.string().min(1, '请填写 API Key'),
  protocol: z.enum(['openai', 'anthropic', 'gemini']).default('openai'),
  extraHeaders: providerHeadersSchema.optional(),
})

export const providerUpdateSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  baseUrl: z.string().url('Base URL 格式不正确').optional(),
  apiKey: z.string().min(1).optional(),
  protocol: z.enum(['openai', 'anthropic', 'gemini']).optional(),
  enabled: z.boolean().optional(),
  extraHeaders: providerHeadersSchema.optional(),
})

export const capabilitiesSchema = z.object({
  vision: z.boolean(),
  file_input: z.boolean(),
  web_search: z.boolean(),
  // 后加入的能力位：老客户端与历史记录不会带该字段，缺省按不支持处理。
  x_search: z.boolean().default(false),
  image_generation: z.boolean(),
  reasoning: z.boolean(),
  // 后加入的能力位，缺省规则同 x_search。
  code_execution: z.boolean().default(false),
  artifacts: z.boolean().default(false),
})

/** reasoning.effort 是上游标识符：允许自定义，但禁止空白和控制字符。 */
export const effortSchema = z
  .string()
  .trim()
  .min(1, '请填写推理等级值')
  .max(64, '推理等级值不能超过 64 个字符')
  .refine(isSafeReasoningEffortValue, '推理等级值不能包含空白、控制或不可见字符')

export const reasoningEffortOptionSchema = z.object({
  value: effortSchema,
  description: z.string().trim().min(1, '请填写推理等级描述').max(80, '描述不能超过 80 个字符'),
})

// 兼容旧管理端提交的 string[]；服务端解析后始终得到对象数组。
const reasoningEffortOptionInputSchema = z.union([
  reasoningEffortOptionSchema,
  effortSchema.transform((value) => ({
    value,
    description: defaultReasoningEffortDescription(value),
  })),
])

export const reasoningEffortOptionsSchema = z
  .array(reasoningEffortOptionInputSchema)
  .max(16, '单个模型最多配置 16 个推理等级')
  .superRefine((options, ctx) => {
    const seen = new Set<string>()
    options.forEach((option, index) => {
      if (seen.has(option.value)) {
        ctx.addIssue({
          code: 'custom',
          message: `推理等级值「${option.value}」重复`,
          path: [index, 'value'],
        })
      }
      seen.add(option.value)
    })
  })

/** 用户可见的模型简介，选择器 ⓘ 展示。 */
export const modelDescriptionSchema = z.string().trim().max(500, '模型描述不能超过 500 个字符')

export const MODEL_DISPLAY_NAME_MAX_LENGTH = 80

const modelTagLabelSchema = z
  .string()
  .trim()
  .min(1, '标签不能为空')
  .max(MODEL_TAG_MAX_LABEL_LENGTH, `单个标签不能超过 ${MODEL_TAG_MAX_LABEL_LENGTH} 个字符`)

/** 自定义标签色只接受完整十六进制值，出参统一为小写。 */
export const modelTagColorSchema = z
  .string()
  .regex(MODEL_TAG_COLOR_PATTERN, '标签颜色格式不正确')
  .transform((color) => color.toLowerCase())

export const modelTagSchema = z.object({
  label: modelTagLabelSchema,
  color: modelTagColorSchema.nullable().default(null),
})

// 兼容旧管理端提交的 string[]；服务端解析后始终得到对象数组。
const modelTagInputSchema = z.union([
  modelTagSchema,
  modelTagLabelSchema.transform((label) => ({ label, color: null })),
])

/** 用户可见的模型标签，直接显示在模型列表里。 */
export const modelTagsSchema = z
  .array(modelTagInputSchema)
  .max(MODEL_TAG_MAX_COUNT, `单个模型最多 ${MODEL_TAG_MAX_COUNT} 个标签`)
  .superRefine((tags, ctx) => {
    const seenLabels = new Set<string>()
    tags.forEach((tag, index) => {
      if (seenLabels.has(tag.label)) {
        ctx.addIssue({
          code: 'custom',
          message: `标签「${tag.label}」重复`,
          path: [index, 'label'],
        })
      }
      seenLabels.add(tag.label)
    })
  })

export const imageOptionsSchema = z.object({
  // 只校验形态；与模型、输出格式不兼容的尺寸由 resolveImageOptions 按比例换到可用档位，
  // 前端显示与服务端发送使用同一份解析结果。
  size: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^(auto|\d{2,5}x\d{2,5})$/, '分辨率格式应为 1024x1024')
    .optional(),
  quality: z.enum(['auto', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  output_format: z.enum(['png', 'jpeg', 'webp', 'gif', 'svg']).optional(),
  output_compression: z.number().int().min(0).max(100).optional(),
  background: z.enum(['auto', 'opaque', 'transparent']).optional(),
  moderation: z.enum(['low', 'auto']).optional(),
  partial_images: z.number().int().min(0).max(IMAGE_PARTIAL_IMAGES_MAX).optional(),
  n: z.number().int().min(1).max(IMAGE_COUNT_MAX).optional(),
  complexity: z.enum(['low', 'medium', 'high']).optional(),
  frame_count: z.number().int().min(GIF_FRAME_COUNT_MIN).max(GIF_FRAME_COUNT_MAX).optional(),
  frame_duration_ms: z
    .number()
    .int()
    .min(GIF_FRAME_DURATION_MIN_MS)
    .max(GIF_FRAME_DURATION_MAX_MS)
    .optional(),
})

export const modelParamsSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  verbosity: z.enum(['low', 'medium', 'high']).optional(),
  max_output_tokens: z.number().int().positive().optional(),
  max_completion_tokens: z.number().int().positive().optional(),
  max_tokens: z.number().int().positive().optional(),
  reasoning_effort: effortSchema.optional(),
  web_search: z.boolean().optional(),
  x_search: z.boolean().optional(),
  code_execution: z.boolean().optional(),
  image: imageOptionsSchema.optional(),
})

const priceSchema = z.number().nonnegative()
export const imageGenerationPricingSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('tokens'),
    textInput: priceSchema.optional(),
    imageInput: priceSchema.optional(),
    imageOutput: priceSchema.optional(),
    cachedTextInput: priceSchema.optional(),
    cachedImageInput: priceSchema.optional(),
  }),
  z.object({
    mode: z.literal('per_request'),
    price: priceSchema.optional(),
  }),
  z.object({
    mode: z.literal('per_image'),
    price: priceSchema.optional(),
    tiers: z
      .array(
        z.object({
          size: z
            .string()
            .trim()
            .regex(/^\d+x\d+$/, '请填写尺寸，例如 1024x1024')
            .optional(),
          quality: z.string().trim().min(1).max(40).optional(),
          price: priceSchema,
        }),
      )
      .max(50)
      .superRefine((tiers, ctx) => {
        const keys = new Set<string>()
        tiers.forEach((tier, index) => {
          const key = `${tier.size ?? ''}/${tier.quality ?? ''}`
          if ((!tier.size && !tier.quality) || keys.has(key)) {
            ctx.addIssue({
              code: 'custom',
              path: [index],
              message: '请指定尺寸或质量，且不要重复添加相同档位',
            })
          }
          keys.add(key)
        })
      })
      .optional(),
  }),
])

const pricingTableSchema = z.object({
  ...tokenPricingShape,
  imageGeneration: imageGenerationPricingSchema.optional(),
  contextTiers: contextTiersSchema.optional(),
})

/** 所有单价使用所选币种；每个时段有独立价目表。 */
export const pricingSchema = z
  .object({
    currency: z.enum(['USD', 'CNY']).optional(),
    timezone: timezoneSchema.optional(),
    contextTiers: contextTiersSchema.optional(),
    excludedDates: z.array(z.iso.date('请选择有效日期')).max(366, '最多设置 366 个日期').optional(),
    periods: z
      .array(
        z.object({
          id: z.string().min(1),
          label: z.string().trim().min(1, '请填写时段名称').max(40),
          weekdays: z
            .array(z.number().int().min(1).max(7))
            .min(1, '请选择星期')
            .refine((days) => new Set(days).size === days.length, '星期不能重复'),
          start: pricingTimeSchema,
          end: pricingEndTimeSchema,
          pricing: pricingTableSchema,
        }),
      )
      .max(20, '最多设置 20 个定价时段')
      .refine(
        (periods) => new Set(periods.map((period) => period.id)).size === periods.length,
        '时段 id 不能重复',
      )
      .superRefine(validatePricingPeriods)
      .optional(),
    ...tokenPricingShape,
    image: z.number().min(0).optional(),
    imageGeneration: imageGenerationPricingSchema.optional(),
    imagePricingModelId: z.string().min(1).optional(),
  })
  .refine((pricing) => !(pricing.imageGeneration && pricing.imagePricingModelId), {
    message: '请选择自定义生图定价或已有生图定价',
  })

export const MODEL_ROUTE_MAX_COUNT = 20
export const MODEL_ROUTE_PRIORITY_MAX = 99
export const MODEL_ROUTE_WEIGHT_MAX = 100

/** 线路成本价：与用户计价同构，但必须直接填写生图价格，不引用其他模型的计费价。 */
export const routeCostPricingSchema = pricingSchema.refine(
  (pricing) => !pricing.imagePricingModelId,
  '成本价请直接填写生图价格',
)

/** 一条上游线路；id 用于更新时保留线路身份（请求审计按线路统计）。 */
export const modelRouteInputSchema = z.object({
  id: z.string().min(1).optional(),
  providerId: z.string().min(1, '请选择供应商'),
  // 空字符串与 null 都表示沿用模型 ID。
  upstreamModelId: z
    .string()
    .trim()
    .max(120, '上游模型 ID 不能超过 120 个字符')
    .nullable()
    .optional()
    .transform((value) => value || null),
  priority: z
    .number()
    .int('优先级必须是整数')
    .min(0, '优先级不能小于 0')
    .max(MODEL_ROUTE_PRIORITY_MAX, `优先级不能大于 ${MODEL_ROUTE_PRIORITY_MAX}`)
    .default(0),
  weight: z
    .number()
    .int('权重必须是整数')
    .min(1, '权重至少为 1')
    .max(MODEL_ROUTE_WEIGHT_MAX, `权重不能大于 ${MODEL_ROUTE_WEIGHT_MAX}`)
    .default(1),
  enabled: z.boolean().default(true),
  costPricing: routeCostPricingSchema.nullable().default(null),
})

/** 完整替换模型的线路集合；数组顺序即展示顺序。 */
export const modelRoutesSchema = z
  .array(modelRouteInputSchema)
  .min(1, '至少需要一条线路')
  .max(MODEL_ROUTE_MAX_COUNT, `单个模型最多 ${MODEL_ROUTE_MAX_COUNT} 条线路`)
  .refine((routes) => {
    const ids = routes.flatMap((route) => (route.id ? [route.id] : []))
    return new Set(ids).size === ids.length
  }, '线路 ID 不能重复')

const modelKindSchema = z.enum([
  'responses',
  'chat',
  'anthropic',
  'gemini',
  'gemini_generate_content',
  'image',
])

export const modelUpdateSchema = z.object({
  usageNotice: modelUsageNoticeSchema.nullable().optional(),
  routes: modelRoutesSchema.optional(),
  modelId: z.string().trim().min(1).max(120).optional(),
  displayName: z.string().trim().min(1).max(MODEL_DISPLAY_NAME_MAX_LENGTH).optional(),
  description: modelDescriptionSchema.nullable().optional(),
  tags: modelTagsSchema.optional(),
  icon: modelIconSchema.nullable().optional(),
  groupId: z.string().min(1).nullable().optional(),
  enabled: z.boolean().optional(),
  kind: modelKindSchema.optional(),
  capabilities: capabilitiesSchema.optional(),
  defaultSystemPrompt: z.string().nullable().optional(),
  defaultParams: modelParamsSchema.nullable().optional(),
  hardParams: z.record(z.string(), z.unknown()).nullable().optional(),
  pricing: pricingSchema.nullable().optional(),
  allowedEfforts: reasoningEffortOptionsSchema.optional(),
  defaultEffort: effortSchema.nullable().optional(),
  replayProviderContext: z.boolean().optional(),
  defaultWebSearch: z.boolean().optional(),
  defaultXSearch: z.boolean().optional(),
  defaultCodeExecution: z.boolean().optional(),
  sort: z.number().int().optional(),
})

const defaultCapabilities = {
  vision: false,
  file_input: false,
  web_search: false,
  x_search: false,
  code_execution: false,
  image_generation: false,
  reasoning: false,
  artifacts: false,
}

/** 手动添加模型：线路 + modelId 必填，其余给合理默认。 */
export const modelCreateSchema = z.object({
  usageNotice: modelUsageNoticeSchema.nullable().optional(),
  routes: modelRoutesSchema,
  modelId: z.string().trim().min(1, '请填写模型 ID').max(120),
  displayName: z.string().trim().min(1, '请填写显示名称').max(MODEL_DISPLAY_NAME_MAX_LENGTH),
  description: modelDescriptionSchema.nullable().optional(),
  tags: modelTagsSchema.default([]),
  icon: modelIconSchema.nullable().default(null),
  groupId: z.string().min(1).nullable().default(null),
  kind: modelKindSchema.default('responses'),
  enabled: z.boolean().default(true),
  capabilities: capabilitiesSchema.default(defaultCapabilities),
  defaultSystemPrompt: z.string().nullable().optional(),
  defaultParams: modelParamsSchema.nullable().optional(),
  hardParams: z.record(z.string(), z.unknown()).nullable().optional(),
  pricing: pricingSchema.nullable().optional(),
  allowedEfforts: reasoningEffortOptionsSchema.default([]),
  defaultEffort: effortSchema.nullable().optional(),
  replayProviderContext: z.boolean().default(false),
  defaultWebSearch: z.boolean().default(false),
  defaultXSearch: z.boolean().default(false),
  defaultCodeExecution: z.boolean().default(false),
  sort: z.number().int().default(0),
})

/** 管理端从上游目录挑选模型批量添加（每个 id 新建一个实例，同 id 可多实例）。 */
export const modelImportSchema = z.object({
  geminiKind: modelKindSchema.extract(['gemini', 'gemini_generate_content']).optional(),
  modelIds: z
    .array(z.string().trim().min(1).max(120))
    .min(1, '请选择要添加的模型')
    .max(200, '一次最多添加 200 个模型'),
})

/** 管理员在模型列表中拖/点排序后，一次性提交完整顺序，避免相邻模型 sort 冲突。 */
export const modelReorderSchema = z.object({
  modelIds: z
    .array(z.string().min(1))
    .min(1, '请选择要排序的模型')
    .refine((ids) => new Set(ids).size === ids.length, '模型顺序不能包含重复项'),
})

export const modelBatchDeleteSchema = z.object({
  modelIds: z
    .array(z.string().trim().min(1))
    .min(1, '请选择要删除的模型')
    .max(1000, '单次最多删除 1000 个模型')
    .refine((ids) => new Set(ids).size === ids.length, '模型列表不能包含重复项'),
})

/**
 * 原子替换单个模型的用户访问范围。userIds 始终传完整名单，服务端不会做增量合并；
 * all 模式下名单会被清空。显式 accessMode 避免“空名单”被误解成“全部用户”。
 */
export const MODEL_ACCESS_USER_LIMIT = 10_000

export const modelAccessUpdateSchema = z.object({
  accessMode: z.enum(['all', 'selected']),
  userIds: z
    .array(z.string().trim().min(1, '用户 ID 不能为空'))
    .max(MODEL_ACCESS_USER_LIMIT, '单个模型最多指定 10000 位用户')
    .refine((ids) => new Set(ids).size === ids.length, '用户列表不能包含重复项'),
})

export type ProviderCreateInput = z.infer<typeof providerCreateSchema>
export type ProviderUpdateInput = z.infer<typeof providerUpdateSchema>
export type ModelRouteInput = z.infer<typeof modelRouteInputSchema>
export type ModelUpdateInput = z.infer<typeof modelUpdateSchema>
export type ModelCreateInput = z.infer<typeof modelCreateSchema>
export type ModelImportInput = z.infer<typeof modelImportSchema>
export type ModelReorderInput = z.infer<typeof modelReorderSchema>
export type ModelBatchDeleteInput = z.infer<typeof modelBatchDeleteSchema>
export type ModelAccessUpdateInput = z.infer<typeof modelAccessUpdateSchema>
