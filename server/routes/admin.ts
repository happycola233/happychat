import { Hono } from 'hono'
import { listActiveRequests } from '../services/active-requests'
import { streamRequestMonitor } from './request-monitor'
import type { Context } from 'hono'
import { desc, eq, inArray } from 'drizzle-orm'
import {
  modelCreateSchema,
  modelAccessUpdateSchema,
  modelBatchDeleteSchema,
  modelImportSchema,
  modelReorderSchema,
  modelUpdateSchema,
  providerCreateSchema,
  providerUpdateSchema,
} from '@shared/schemas/model-config'
import {
  customIconNameSchema,
  modelGroupAssignSchema,
  modelGroupCreateSchema,
  modelGroupReorderSchema,
  modelGroupUpdateSchema,
  modelIconBatchSchema,
} from '@shared/schemas/model-group'
import { MAX_CUSTOM_ICON_BYTES } from '@shared/util/modelIcon'
import { inviteCreateSchema, statsFilterSchema, userUpdateSchema } from '@shared/schemas/admin'
import { appConfigUpdateSchema } from '@shared/schemas/app-config'
import {
  quotaBatchAssignSchema,
  quotaGrantCreateSchema,
  quotaPolicyCreateSchema,
  quotaPolicyReorderSchema,
  quotaPolicyUpdateSchema,
  quotaPreviewSchema,
  quotaResetSchema,
  userQuotaUpdateSchema,
} from '@shared/schemas/quota'
import { providerProtocolSupportsModelKind } from '@shared/util/providerProtocol'
import { announcementCreateSchema, announcementUpdateSchema } from '@shared/schemas/announcement'
import { db } from '../db/client'
import {
  attachments,
  inviteCodes,
  modelIcons,
  modelRoutes,
  models,
  providers,
  usageLogs,
  users,
} from '../db/schema'
import { genInviteCode, newId } from '../lib/id'
import { providerClientFromRow } from '../provider/client'
import { requireAdmin } from '../auth/middleware'
import { destroyAllUserSessions } from '../auth/session'
import { jsonValidator } from '../http/validator'
import { getStats, listAdminUsers, listInvites, resetUserPassword } from '../services/admin'
import {
  getAnalytics,
  getOverview,
  getUserStats,
  listErrorEvents,
  listUsageEvents,
  type StatsFilter,
} from '../services/stats'
import { listSessions, revokeSession } from '../services/sessions'
import { getAppConfig, updateAppConfig } from '../services/appConfig'
import { advanceAllMessageQueues } from '../services/message-queue'
import {
  createAnnouncement,
  deleteAnnouncement,
  getAnnouncementAudience,
  listAdminAnnouncements,
  listAnnouncementReaders,
  resetAnnouncementReads,
  updateAnnouncement,
} from '../services/announcements'
import { listAllShares, revokeShare } from '../services/shares'
import {
  batchAssignQuotaPolicy,
  createQuotaGrant,
  createQuotaPolicy,
  deleteQuotaPolicy,
  duplicateQuotaPolicy,
  getAdminUserQuotaDetail,
  listAdminUserQuotas,
  listQuotaPolicies,
  previewUserQuota,
  reorderQuotaPolicies,
  resetAllUserQuotaPeriods,
  resetQuotaPeriod,
  revokeQuotaAdjustment,
  setDefaultQuotaPolicy,
  updateQuotaPolicy,
  updateUserQuota,
} from '../services/quota-admin'
import {
  applyModelIcons,
  assignModelsToGroup,
  clearCustomIconReferences,
  createModelGroup,
  deleteModelGroup,
  listAdminModelGroups,
  reorderModelGroups,
  updateModelGroup,
} from '../services/model-groups'
import {
  createModel,
  duplicateModel,
  getModelAccess,
  getProviderDetail,
  listAdminModels,
  listProviders,
  reorderModels,
  updateModel,
  updateModelAccess,
  MODEL_CONFIGURATION_ERROR_MESSAGES,
} from '../services/models'
import { getRouteHealth } from '../services/model-routes'
import { exportModelConfig, importModelConfig } from '../services/model-config-transfer'
import { modelConfigImportSchema } from '@shared/schemas/model-config-transfer'
import { exportQuotaConfig, importQuotaConfig } from '../services/quota-config-transfer'
import { quotaConfigImportSchema } from '@shared/schemas/quota-config-transfer'
import {
  getProviderModelCatalog,
  importProviderModels,
  ProviderConnectionChangedError,
  syncProviderModels,
} from '../services/providers'
import { removeUpload, removeUploadStrict, saveUpload } from '../storage/files'
import type { AppEnv } from '../http/types'
import { requestPreviewSchema } from '@shared/schemas/request-preview'
import { buildRequestPreview } from '../provider/request-preview'

export const adminRoutes = new Hono<AppEnv>()

adminRoutes.use('*', requireAdmin)

adminRoutes.get('/request-events/stream', streamRequestMonitor)

/** 解析统计/事件查询筛选；失败返回 null（由调用方回 400）。 */
function readFilter(c: Context): StatsFilter | null {
  const parsed = statsFilterSchema.safeParse(c.req.query())
  return parsed.success ? parsed.data : null
}

// ---------------- Providers ----------------

adminRoutes.get('/providers', async (c) => {
  return c.json({ providers: await listProviders() })
})

adminRoutes.get('/providers/:id', async (c) => {
  const provider = await getProviderDetail(c.req.param('id'))
  if (!provider) return c.json({ error: { message: '提供商不存在', code: 'not_found' } }, 404)
  return c.json({ provider })
})

adminRoutes.post('/providers', jsonValidator(providerCreateSchema), async (c) => {
  const { name, baseUrl, apiKey, protocol, extraHeaders } = c.req.valid('json')
  const rows = await db
    .insert(providers)
    .values({ name, baseUrl, apiKey, protocol, extraHeaders })
    .returning()
  const row = rows[0]
  if (!row) return c.json({ error: { message: '创建失败' } }, 500)
  return c.json({ id: row.id })
})

adminRoutes.patch('/providers/:id', jsonValidator(providerUpdateSchema), async (c) => {
  const id = c.req.param('id')
  const input = c.req.valid('json')
  const result = db.transaction(
    (tx) => {
      const existing = tx.select().from(providers).where(eq(providers.id, id)).limit(1).get()
      if (!existing) return 'missing' as const

      const patch: Partial<typeof providers.$inferInsert> = {}
      if (input.name !== undefined) patch.name = input.name
      if (input.baseUrl !== undefined) patch.baseUrl = input.baseUrl
      if (input.enabled !== undefined) patch.enabled = input.enabled
      if (input.apiKey !== undefined) patch.apiKey = input.apiKey
      if (input.extraHeaders !== undefined) patch.extraHeaders = input.extraHeaders
      if (input.protocol !== undefined && input.protocol !== existing.protocol) {
        const providerModels = tx
          .select({ kind: models.kind })
          .from(modelRoutes)
          .innerJoin(models, eq(modelRoutes.modelId, models.id))
          .where(eq(modelRoutes.providerId, id))
          .all()
        if (
          providerModels.some(
            (model) => !providerProtocolSupportsModelKind(input.protocol!, model.kind),
          )
        ) {
          return 'protocol_in_use' as const
        }
        patch.protocol = input.protocol
      }
      tx.update(providers).set(patch).where(eq(providers.id, id)).run()
      return 'updated' as const
    },
    { behavior: 'immediate' },
  )
  if (result === 'missing') {
    return c.json({ error: { message: '提供商不存在', code: 'not_found' } }, 404)
  }
  if (result === 'protocol_in_use') {
    return c.json(
      {
        error: {
          message: '该提供商已有模型，切换协议前请先删除这些模型。',
          code: 'provider_protocol_in_use',
        },
      },
      400,
    )
  }
  return c.json({ ok: true })
})

adminRoutes.delete('/providers/:id', async (c) => {
  const id = c.req.param('id')
  // usage_logs.provider_label 保留历史快照；先断开 provider_id，避免早期迁移里的外键阻止删除。
  await db.update(usageLogs).set({ providerId: null }).where(eq(usageLogs.providerId, id))
  await db.delete(providers).where(eq(providers.id, id))
  return c.json({ ok: true })
})

/** 测试连接：拉取 /models，返回模型数量（失败由全局 UpstreamError 处理为友好中文）。 */
adminRoutes.post('/providers/:id/test', async (c) => {
  const [p] = await db
    .select()
    .from(providers)
    .where(eq(providers.id, c.req.param('id')))
    .limit(1)
  if (!p) return c.json({ error: { message: '提供商不存在', code: 'not_found' } }, 404)
  const upstream = await providerClientFromRow(p).listModels()
  return c.json({ ok: true, modelCount: upstream.length })
})

/** 同步模型：拉取上游 /models，新模型按推断默认配置入库（已存在的不覆盖管理员配置）。 */
adminRoutes.post('/providers/:id/sync', async (c) => {
  const kind = modelImportSchema.shape.geminiKind.safeParse(c.req.query('geminiKind'))
  if (!kind.success)
    return c.json({ error: { message: '请选择有效的 Gemini 接口', code: 'invalid_kind' } }, 400)
  const [p] = await db
    .select()
    .from(providers)
    .where(eq(providers.id, c.req.param('id')))
    .limit(1)
  if (!p) return c.json({ error: { message: '提供商不存在', code: 'not_found' } }, 404)
  try {
    return c.json(await syncProviderModels(p, kind.data))
  } catch (error) {
    if (!(error instanceof ProviderConnectionChangedError)) throw error
    return c.json({ error: { message: error.message, code: 'provider_connection_changed' } }, 409)
  }
})

/** 上游模型目录：带「已添加实例数」标注，供管理端挑选后按需添加。 */
adminRoutes.get('/providers/:id/catalog', async (c) => {
  const [p] = await db
    .select()
    .from(providers)
    .where(eq(providers.id, c.req.param('id')))
    .limit(1)
  if (!p) return c.json({ error: { message: '提供商不存在', code: 'not_found' } }, 404)
  return c.json({ models: await getProviderModelCatalog(p) })
})

/** 手动挑选添加：每个 id 新建一个模型实例（同 id 可多实例）。 */
adminRoutes.post('/providers/:id/import-models', jsonValidator(modelImportSchema), async (c) => {
  const [p] = await db
    .select()
    .from(providers)
    .where(eq(providers.id, c.req.param('id')))
    .limit(1)
  if (!p) return c.json({ error: { message: '提供商不存在', code: 'not_found' } }, 404)
  try {
    const { modelIds, geminiKind } = c.req.valid('json')
    return c.json(await importProviderModels(p, modelIds, geminiKind))
  } catch (error) {
    if (!(error instanceof ProviderConnectionChangedError)) throw error
    return c.json({ error: { message: error.message, code: 'provider_connection_changed' } }, 409)
  }
})

// ---------------- Models ----------------

adminRoutes.post('/models/request-preview', jsonValidator(requestPreviewSchema), async (c) => {
  const input = c.req.valid('json')
  const provider = await db
    .select()
    .from(providers)
    .where(eq(providers.id, input.route.providerId))
    .get()
  if (!provider) return c.json({ error: { message: '提供商不存在', code: 'not_found' } }, 404)
  if (!providerProtocolSupportsModelKind(provider.protocol, input.model.kind)) {
    return c.json(
      { error: { message: '模型类型与提供商协议不匹配', code: 'provider_protocol_mismatch' } },
      400,
    )
  }
  c.header('Cache-Control', 'no-store')
  try {
    return c.json(buildRequestPreview(provider, input))
  } catch (error) {
    return c.json(
      {
        error: {
          message: error instanceof Error ? error.message : '无法构建请求，请检查参数',
          code: 'invalid_request_configuration',
        },
      },
      400,
    )
  }
})

adminRoutes.get('/models', async (c) => {
  return c.json({ models: await listAdminModels() })
})

/** 线路运行状况：实时熔断状态 + 近 24 小时请求指标；不传 routeIds 时返回全部线路。 */
adminRoutes.get('/route-health', async (c) => {
  const requested = c.req.query('routeIds')
  const routeIds = requested
    ? requested.split(',').filter(Boolean)
    : (await listAdminModels()).flatMap((model) => model.routes.map((route) => route.id))
  return c.json({ health: await getRouteHealth(routeIds) })
})

/** 导出模型配置 JSON；ids 为逗号分隔的模型 ID，省略时导出全部。 */
adminRoutes.get('/model-config/export', async (c) => {
  const ids = c.req.query('ids')?.split(',').filter(Boolean)
  c.header('Cache-Control', 'no-store')
  return c.json({ document: await exportModelConfig(ids) })
})

/** 预览导入：完整执行后回滚，返回逐项差异与问题。 */
adminRoutes.post('/model-config/preview', jsonValidator(modelConfigImportSchema), async (c) => {
  return c.json({ preview: await importModelConfig(c.req.valid('json').document, 'preview') })
})

/** 应用导入：全部条目在一个事务内生效，任一条出错则整份不生效。 */
adminRoutes.post('/model-config/apply', jsonValidator(modelConfigImportSchema), async (c) => {
  const preview = await importModelConfig(c.req.valid('json').document, 'apply')
  if (!preview.applied) {
    return c.json(
      { error: { message: '配置中存在问题，未做任何修改', code: 'invalid_model_config' }, preview },
      400,
    )
  }
  return c.json({ preview })
})

/** 单个模型的完整用户访问名单（管理员配置面板按需加载，避免塞进模型列表响应）。 */
adminRoutes.get('/models/:id/access', async (c) => {
  const access = await getModelAccess(c.req.param('id'))
  if (!access) return c.json({ error: { message: '模型不存在', code: 'not_found' } }, 404)
  return c.json(access)
})

/** 原子替换模型用户访问范围；未知用户会使整次修改失败。 */
adminRoutes.put('/models/:id/access', jsonValidator(modelAccessUpdateSchema), async (c) => {
  const result = await updateModelAccess(c.req.param('id'), c.req.valid('json'))
  if (!result.ok) {
    if (result.code === 'model_missing') {
      return c.json({ error: { message: '模型不存在', code: 'not_found' } }, 404)
    }
    return c.json(
      {
        error: {
          message: '部分用户已不存在，请刷新用户列表后重试',
          code: result.code,
          detail: { userIds: result.unknownUserIds },
        },
      },
      400,
    )
  }
  return c.json({ ok: true })
})

adminRoutes.post('/models', jsonValidator(modelCreateSchema), async (c) => {
  const input = c.req.valid('json')
  const result = await createModel(input)
  if (!result.ok) {
    return c.json(
      {
        error: {
          message: MODEL_CONFIGURATION_ERROR_MESSAGES[result.code],
          code: result.code,
        },
      },
      400,
    )
  }
  return c.json({ model: result.model })
})

adminRoutes.post('/models/:id/duplicate', async (c) => {
  const result = await duplicateModel(c.req.param('id'))
  if (!result.ok) {
    return c.json({ error: { message: '模型不存在', code: 'not_found' } }, 404)
  }
  return c.json({ model: result.model })
})

adminRoutes.post('/models/reorder', jsonValidator(modelReorderSchema), async (c) => {
  const result = await reorderModels(c.req.valid('json').modelIds)
  if (!result.ok) {
    return c.json(
      {
        error: {
          message: '模型列表已变化，请刷新后重试',
          code: result.code,
          detail: { invalidIds: result.invalidIds },
        },
      },
      400,
    )
  }
  return c.json({ ok: true })
})

adminRoutes.patch('/models/:id', jsonValidator(modelUpdateSchema), async (c) => {
  const result = await updateModel(c.req.param('id'), c.req.valid('json'))

  if (!result.ok) {
    if (result.code === 'model_missing') {
      return c.json({ error: { message: '模型不存在', code: 'not_found' } }, 404)
    }
    return c.json(
      {
        error: {
          message: MODEL_CONFIGURATION_ERROR_MESSAGES[result.code],
          code: result.code,
        },
      },
      400,
    )
  }
  return c.json({ ok: true })
})

adminRoutes.delete('/models/:id', async (c) => {
  await db.delete(models).where(eq(models.id, c.req.param('id')))
  return c.json({ ok: true })
})

adminRoutes.post('/models/batch-delete', jsonValidator(modelBatchDeleteSchema), async (c) => {
  // 单条 DELETE 原子删除整批；沿用单删的外键行为，保留历史聊天与用量记录。
  const deleted = await db
    .delete(models)
    .where(inArray(models.id, c.req.valid('json').modelIds))
    .returning({ id: models.id })
  return c.json({ ok: true, deleted: deleted.length })
})

/** 批量套用图标（管理端「批量识别图标」）。任一模型不存在则整批失败。 */
adminRoutes.post('/models/icons/batch', jsonValidator(modelIconBatchSchema), async (c) => {
  const result = await applyModelIcons(c.req.valid('json').items)
  if (!result.ok) {
    if (result.code === 'icon_missing') {
      return c.json({ error: { message: '所选图标不存在，请刷新后重试', code: result.code } }, 400)
    }
    return c.json(
      {
        error: {
          message: '部分模型已不存在，请刷新后重试',
          code: result.code,
          detail: { modelIds: result.invalidIds },
        },
      },
      400,
    )
  }
  return c.json({ ok: true, updated: result.updated })
})

// ---------------- 模型分组 ----------------

adminRoutes.get('/model-groups', async (c) => {
  return c.json({ groups: await listAdminModelGroups() })
})

adminRoutes.post('/model-groups', jsonValidator(modelGroupCreateSchema), async (c) => {
  const result = await createModelGroup(c.req.valid('json'))
  if (!result.ok) {
    return c.json({ error: { message: '所选图标不存在，请刷新后重试', code: result.code } }, 400)
  }
  return c.json({ group: result.group })
})

adminRoutes.patch('/model-groups/:id', jsonValidator(modelGroupUpdateSchema), async (c) => {
  const result = await updateModelGroup(c.req.param('id'), c.req.valid('json'))
  if (!result.ok) {
    if (result.code === 'group_missing') {
      return c.json({ error: { message: '分组不存在', code: 'not_found' } }, 404)
    }
    return c.json({ error: { message: '所选图标不存在，请刷新后重试', code: result.code } }, 400)
  }
  return c.json({ group: result.group })
})

/** 删除分组：组内模型回到未分组，不会被删除。 */
adminRoutes.delete('/model-groups/:id', async (c) => {
  const removed = await deleteModelGroup(c.req.param('id'))
  if (!removed) return c.json({ error: { message: '分组不存在', code: 'not_found' } }, 404)
  return c.json({ ok: true })
})

adminRoutes.post('/model-groups/reorder', jsonValidator(modelGroupReorderSchema), async (c) => {
  const result = await reorderModelGroups(c.req.valid('json').groupIds)
  if (!result.ok) {
    return c.json(
      {
        error: {
          message: '分组列表已变化，请刷新后重试',
          code: result.code,
          detail: { invalidIds: result.invalidIds },
        },
      },
      400,
    )
  }
  return c.json({ ok: true })
})

/** 批量把模型移入分组（groupId=null 为移出分组）。 */
adminRoutes.post('/model-groups/assign', jsonValidator(modelGroupAssignSchema), async (c) => {
  const { groupId, modelIds } = c.req.valid('json')
  const result = await assignModelsToGroup(groupId, modelIds)
  if (!result.ok) {
    if (result.code === 'group_missing') {
      return c.json({ error: { message: '分组不存在，请刷新后重试', code: 'not_found' } }, 404)
    }
    return c.json(
      {
        error: {
          message: '部分模型已不存在，请刷新后重试',
          code: result.code,
          detail: { modelIds: result.invalidIds },
        },
      },
      400,
    )
  }
  return c.json({ ok: true, moved: result.moved })
})

// ---------------- 自定义图标库 ----------------

/** 图标是小图；1MB 足以容纳任何合理的 SVG/PNG，也能挡住误传的大图。 */
const CUSTOM_ICON_MIMES = new Set([
  'image/svg+xml',
  'image/png',
  'image/webp',
  'image/jpeg',
  'image/gif',
])

adminRoutes.get('/model-icons/custom', async (c) => {
  const rows = await db.select().from(modelIcons).orderBy(desc(modelIcons.createdAt))
  return c.json({
    icons: rows.map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: row.createdAt.getTime(),
    })),
  })
})

adminRoutes.post('/model-icons/custom', async (c) => {
  const body = await c.req.parseBody()
  const file = body['file']
  if (!(file instanceof File)) {
    return c.json({ error: { message: '未收到文件', code: 'no_file' } }, 400)
  }
  const mime = (file.type.split(';')[0] ?? '').trim().toLowerCase()
  if (!CUSTOM_ICON_MIMES.has(mime)) {
    return c.json({ error: { message: '图标需为 SVG/PNG/WebP/JPEG/GIF', code: 'bad_type' } }, 400)
  }
  if (file.size === 0) return c.json({ error: { message: '文件为空', code: 'empty' } }, 400)
  if (file.size > MAX_CUSTOM_ICON_BYTES) {
    return c.json({ error: { message: '图标最大 1MB', code: 'too_large' } }, 400)
  }
  const nameField =
    typeof body['name'] === 'string' ? body['name'] : file.name.replace(/\.[^.]+$/, '')
  const parsedName = customIconNameSchema.safeParse(nameField)
  if (!parsedName.success) {
    return c.json(
      {
        error: {
          message: parsedName.error.issues[0]?.message ?? '图标名称不合法',
          code: 'invalid_request',
        },
      },
      400,
    )
  }

  const id = newId()
  const buf = Buffer.from(await file.arrayBuffer())
  // 复用附件落盘层：第一个参数是子目录名，图标不属于任何用户，统一放 uploads/model-icons/。
  // 走这一层的好处是文件必然落在受管上传目录内，removeUpload 的越界删除防护同样生效。
  const storagePath = saveUpload('model-icons', id, file.name || `${id}.svg`, mime, buf)
  try {
    await db.insert(modelIcons).values({ id, name: parsedName.data, storagePath, mime })
  } catch (error) {
    // 落盘成功但写库失败：回滚磁盘文件，避免留下无人引用的孤儿。
    removeUpload(storagePath)
    throw error
  }
  return c.json({ icon: { id, name: parsedName.data, createdAt: Date.now() } })
})

/** 删除自定义图标：同时把引用它的模型/分组图标置空（JSON 列无法靠 FK 级联）。 */
adminRoutes.delete('/model-icons/custom/:id', async (c) => {
  const id = c.req.param('id')
  const removed = db.transaction(
    (tx) => {
      const icon = tx.select().from(modelIcons).where(eq(modelIcons.id, id)).limit(1).get()
      if (!icon) return false
      clearCustomIconReferences(tx, id)
      tx.delete(modelIcons).where(eq(modelIcons.id, id)).run()
      // SQL 已执行但事务尚未提交；删盘失败会抛错并回滚引用与图标库记录。
      removeUploadStrict(icon.storagePath)
      return true
    },
    { behavior: 'immediate' },
  )
  if (!removed) return c.json({ error: { message: '图标不存在', code: 'not_found' } }, 404)
  return c.json({ ok: true })
})

// ---------------- 邀请码 ----------------

adminRoutes.get('/invites', async (c) => c.json({ invites: await listInvites() }))

adminRoutes.post('/invites', jsonValidator(inviteCreateSchema), async (c) => {
  const { note, maxUses, expiresInDays } = c.req.valid('json')
  const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 86_400_000) : null
  const code = genInviteCode()
  await db
    .insert(inviteCodes)
    .values({ code, note: note ?? null, maxUses, expiresAt, createdBy: c.get('user').id })
  return c.json({ ok: true, code })
})

adminRoutes.patch('/invites/:id', async (c) => {
  const [inv] = await db
    .select()
    .from(inviteCodes)
    .where(eq(inviteCodes.id, c.req.param('id')))
    .limit(1)
  if (!inv) return c.json({ error: { message: '邀请码不存在', code: 'not_found' } }, 404)
  await db.update(inviteCodes).set({ disabled: !inv.disabled }).where(eq(inviteCodes.id, inv.id))
  return c.json({ ok: true })
})

adminRoutes.delete('/invites/:id', async (c) => {
  await db.delete(inviteCodes).where(eq(inviteCodes.id, c.req.param('id')))
  return c.json({ ok: true })
})

// ---------------- 用户 ----------------

adminRoutes.get('/users', async (c) => c.json({ users: await listAdminUsers() }))

adminRoutes.patch('/users/:id', jsonValidator(userUpdateSchema), async (c) => {
  const id = c.req.param('id')
  if (id === c.get('user').id) {
    return c.json({ error: { message: '不能修改自己的角色或状态', code: 'self' } }, 400)
  }
  const input = c.req.valid('json')
  const patch: Partial<typeof users.$inferInsert> = {}
  if (input.role !== undefined) patch.role = input.role
  if (input.disabled !== undefined) patch.disabled = input.disabled
  if (input.canShare !== undefined) patch.canShare = input.canShare
  await db.update(users).set(patch).where(eq(users.id, id))
  return c.json({ ok: true })
})

adminRoutes.delete('/users/:id', async (c) => {
  const id = c.req.param('id')
  if (id === c.get('user').id) {
    return c.json({ error: { message: '不能删除自己', code: 'self' } }, 400)
  }
  // 与用户自删一致：事务内同时快照文件路径并级联删行，防止并发附件/分支写入漏清理。
  const deletedResources = db.transaction(
    (tx) => {
      const targetUser = tx
        .select({ avatarPath: users.avatarPath })
        .from(users)
        .where(eq(users.id, id))
        .get()
      const attachmentRows = tx
        .select({ storagePath: attachments.storagePath })
        .from(attachments)
        .where(eq(attachments.userId, id))
        .all()

      tx.delete(users).where(eq(users.id, id)).run()
      return { attachmentRows, avatarPath: targetUser?.avatarPath ?? null }
    },
    { behavior: 'immediate' },
  )
  for (const attachment of deletedResources.attachmentRows) removeUpload(attachment.storagePath)
  if (deletedResources.avatarPath) removeUpload(deletedResources.avatarPath)
  return c.json({ ok: true })
})

adminRoutes.post('/users/:id/reset-password', async (c) => {
  const id = c.req.param('id')
  if (id === c.get('user').id) {
    return c.json({ error: { message: '请在个人设置中修改自己的密码', code: 'self' } }, 400)
  }
  const result = await resetUserPassword(id)
  if (!result) return c.json({ error: { message: '用户不存在', code: 'not_found' } }, 404)
  // 响应含只展示一次的临时凭据，禁止浏览器或中间代理缓存。
  c.header('Cache-Control', 'no-store')
  return c.json(result)
})

// ---------------- 会话（账号中心）----------------

adminRoutes.get('/sessions', async (c) => {
  const userId = c.req.query('userId') || undefined
  return c.json({ sessions: await listSessions(userId) })
})

adminRoutes.delete('/sessions/:id', async (c) => {
  await revokeSession(c.req.param('id'))
  return c.json({ ok: true })
})

adminRoutes.post('/users/:id/revoke-sessions', async (c) => {
  await destroyAllUserSessions(c.req.param('id'))
  return c.json({ ok: true })
})

// ---------------- 统计 / 分析 / 事件 ----------------

const badFilter = (c: Context) =>
  c.json({ error: { message: '筛选参数有误', code: 'invalid_request' } }, 400)

// ---------------- 全局设置 / 分享管理 ----------------

adminRoutes.get('/app-config', async (c) => c.json({ config: await getAppConfig() }))

adminRoutes.patch('/app-config', jsonValidator(appConfigUpdateSchema), async (c) => {
  const wasInMaintenance = (await getAppConfig()).maintenance.enabled
  const config = await updateAppConfig(c.req.valid('json'))
  // 维护期间搁置的排队消息在维护结束时接着发送；不等待它们，设置保存立即返回。
  if (wasInMaintenance && !config.maintenance.enabled) void advanceAllMessageQueues()
  return c.json({ config })
})

// ---------------- 站内公告 ----------------

adminRoutes.get('/announcements', async (c) => {
  return c.json({ announcements: await listAdminAnnouncements() })
})

/** 单条公告的完整精确受众名单；列表响应只带人数。 */
adminRoutes.get('/announcements/:id/audience', async (c) => {
  const audience = await getAnnouncementAudience(c.req.param('id'))
  if (!audience) return c.json({ error: { message: '公告不存在', code: 'not_found' } }, 404)
  return c.json(audience)
})

adminRoutes.post('/announcements', jsonValidator(announcementCreateSchema), async (c) => {
  const result = await createAnnouncement(c.req.valid('json'), c.get('user').id)
  if (!result.ok) {
    if (result.code === 'unknown_images')
      return c.json(
        { error: { message: '有图片已失效，请移除后重新上传', code: result.code } },
        400,
      )
    if (result.code === 'unknown_users') {
      return c.json(
        {
          error: {
            message: '部分用户已不存在，请刷新受众名单后重试',
            code: result.code,
            detail: { userIds: result.unknownUserIds },
          },
        },
        400,
      )
    }
    return c.json({ error: { message: '请至少选择 1 位用户', code: result.code } }, 400)
  }
  return c.json({ announcement: result.announcement })
})

adminRoutes.patch('/announcements/:id', jsonValidator(announcementUpdateSchema), async (c) => {
  const result = await updateAnnouncement(c.req.param('id'), c.req.valid('json'))
  if (!result.ok) {
    if (result.code === 'unknown_images')
      return c.json(
        { error: { message: '有图片已失效，请移除后重新上传', code: result.code } },
        400,
      )
    if (result.code === 'announcement_missing') {
      return c.json({ error: { message: '公告不存在', code: 'not_found' } }, 404)
    }
    if (result.code === 'unknown_users') {
      return c.json(
        {
          error: {
            message: '部分用户已不存在，请刷新受众名单后重试',
            code: result.code,
            detail: { userIds: result.unknownUserIds },
          },
        },
        400,
      )
    }
    return c.json({ error: { message: '请至少选择 1 位用户', code: result.code } }, 400)
  }
  return c.json({ announcement: result.announcement })
})

adminRoutes.delete('/announcements/:id', async (c) => {
  await deleteAnnouncement(c.req.param('id'))
  return c.json({ ok: true })
})

/** 「谁已读」名单。 */
adminRoutes.get('/announcements/:id/readers', async (c) => {
  return c.json({ readers: await listAnnouncementReaders(c.req.param('id')) })
})

/** 重置已读：清空该公告的所有确认回执，之后会对全部受众再次推送。 */
adminRoutes.post('/announcements/:id/reset-reads', async (c) => {
  const ok = await resetAnnouncementReads(c.req.param('id'))
  if (!ok) return c.json({ error: { message: '公告不存在', code: 'not_found' } }, 404)
  return c.json({ ok: true })
})

// ---------------- 用户限额 ----------------

/** 导出额度策略 JSON；ids 为逗号分隔的策略 ID，省略时导出全部。 */
adminRoutes.get('/quota-config/export', async (c) => {
  const ids = c.req.query('ids')?.split(',').filter(Boolean)
  c.header('Cache-Control', 'no-store')
  return c.json({ document: await exportQuotaConfig(ids) })
})

/** 预览导入：完整执行后回滚，返回逐项差异与问题。 */
adminRoutes.post('/quota-config/preview', jsonValidator(quotaConfigImportSchema), async (c) => {
  return c.json({ preview: await importQuotaConfig(c.req.valid('json').document, 'preview') })
})

/** 应用导入：全部策略在一个事务内生效，任一条出错则整份不生效。 */
adminRoutes.post('/quota-config/apply', jsonValidator(quotaConfigImportSchema), async (c) => {
  const preview = await importQuotaConfig(c.req.valid('json').document, 'apply')
  if (!preview.applied) {
    return c.json(
      { error: { message: '配置中存在问题，未做任何修改', code: 'invalid_quota_config' }, preview },
      400,
    )
  }
  return c.json({ preview })
})

adminRoutes.get('/quota/policies', async (c) => {
  return c.json({ policies: await listQuotaPolicies() })
})

adminRoutes.post('/quota/policies', jsonValidator(quotaPolicyCreateSchema), async (c) => {
  return c.json({ policy: await createQuotaPolicy(c.req.valid('json')) })
})

adminRoutes.patch('/quota/policies/:id', jsonValidator(quotaPolicyUpdateSchema), async (c) => {
  const result = await updateQuotaPolicy(c.req.param('id'), c.req.valid('json'))
  if (!result.ok) return c.json({ error: { message: '策略不存在', code: 'not_found' } }, 404)
  return c.json({ policy: result.policy })
})

/** 删除策略：绑定用户回退到默认策略；唯一的默认策略不允许删除。 */
adminRoutes.delete('/quota/policies/:id', async (c) => {
  const result = await deleteQuotaPolicy(c.req.param('id'))
  if (!result.ok) {
    if (result.code === 'policy_missing') {
      return c.json({ error: { message: '策略不存在', code: 'not_found' } }, 404)
    }
    return c.json(
      {
        error: {
          message: '请先把其他策略设为默认，再删除当前默认策略',
          code: result.code,
        },
      },
      400,
    )
  }
  return c.json({ ok: true, releasedUsers: result.releasedUsers })
})

adminRoutes.post('/quota/policies/:id/duplicate', async (c) => {
  const result = await duplicateQuotaPolicy(c.req.param('id'))
  if (!result.ok) return c.json({ error: { message: '策略不存在', code: 'not_found' } }, 404)
  return c.json({ policy: result.policy })
})

adminRoutes.post('/quota/policies/:id/default', async (c) => {
  const result = await setDefaultQuotaPolicy(c.req.param('id'))
  if (!result.ok) return c.json({ error: { message: '策略不存在', code: 'not_found' } }, 404)
  return c.json({ ok: true })
})

adminRoutes.post('/quota/policies/reorder', jsonValidator(quotaPolicyReorderSchema), async (c) => {
  const result = await reorderQuotaPolicies(c.req.valid('json').policyIds)
  if (!result.ok) {
    return c.json(
      {
        error: {
          message: '策略列表已变化，请刷新后重试',
          code: result.code,
          detail: { invalidIds: result.invalidIds },
        },
      },
      400,
    )
  }
  return c.json({ ok: true })
})

adminRoutes.get('/quota/users', async (c) => {
  return c.json({ users: await listAdminUserQuotas() })
})

adminRoutes.get('/quota/users/:id', async (c) => {
  const days = Number(c.req.query('days') ?? 30)
  const detail = await getAdminUserQuotaDetail(c.req.param('id'), {
    currency: c.req.query('currency') === 'CNY' ? 'CNY' : 'USD',
    days: Number.isFinite(days) ? Math.max(1, Math.min(731, days)) : 30,
  })
  if (!detail) return c.json({ error: { message: '用户不存在', code: 'not_found' } }, 404)
  return c.json({ detail })
})

adminRoutes.put('/quota/users/:id', jsonValidator(userQuotaUpdateSchema), async (c) => {
  const result = await updateUserQuota(c.req.param('id'), c.req.valid('json'), c.get('user').id)
  if (!result.ok) {
    if (result.code === 'user_missing') {
      return c.json({ error: { message: '用户不存在', code: 'not_found' } }, 404)
    }
    return c.json({ error: { message: '所选策略不存在，请刷新后重试', code: result.code } }, 400)
  }
  return c.json({ ok: true })
})

/** 批量修改策略：只改策略绑定，不动各用户已有的覆写与暂停状态。 */
adminRoutes.post('/quota/users/batch-assign', jsonValidator(quotaBatchAssignSchema), async (c) => {
  const { userIds, policyId } = c.req.valid('json')
  const result = await batchAssignQuotaPolicy(userIds, policyId)
  if (!result.ok) {
    if (result.code === 'policy_missing') {
      return c.json({ error: { message: '所选策略不存在，请刷新后重试', code: 'not_found' } }, 404)
    }
    return c.json(
      {
        error: {
          message: '部分用户已不存在，请刷新后重试',
          code: result.code,
          detail: { userIds: result.invalidIds },
        },
      },
      400,
    )
  }
  return c.json({ ok: true, updated: result.updated })
})

/** 一键重置全部用户的当前周期；没有可重置周期的用户跳过。 */
adminRoutes.post('/quota/users/reset-all', async (c) => {
  return c.json({ ok: true, ...(await resetAllUserQuotaPeriods(c.get('user').id)) })
})

/** 手动重置当前周期：日历/滚动/永久抬高统计起点；首次请求起算清空锚点。不删除用量日志。 */
adminRoutes.post('/quota/users/:id/reset', jsonValidator(quotaResetSchema), async (c) => {
  const result = await resetQuotaPeriod(c.req.param('id'), c.req.valid('json'), c.get('user').id)
  if (!result.ok) {
    const messages = {
      rule_missing: '该规则已不存在，请刷新后重试',
      bucket_required: '这条规则为「各自独立额度」，请选择具体的模型或分组',
      bucket_unknown: '目标模型或分组已不在这条规则的范围内，请刷新后重试',
      no_rules: '该用户当前没有任何限额规则',
      period_not_started: '首次请求起算周期尚未开始，当前没有可重置的用量',
      nothing_to_reset: '该用户当前没有可重置的用量',
    } as const
    return c.json({ error: { message: messages[result.code], code: result.code } }, 400)
  }
  return c.json({ ok: true, resetRules: result.resetRules })
})

/** 临时增加额度：只在当前周期有效，到期自动失效，不改动长期配置。 */
adminRoutes.post('/quota/users/:id/grants', jsonValidator(quotaGrantCreateSchema), async (c) => {
  const result = await createQuotaGrant(c.req.param('id'), c.req.valid('json'), c.get('user').id)
  if (!result.ok) {
    const messages = {
      rule_missing: '该规则已不存在，请刷新后重试',
      bucket_required: '这条规则为「各自独立额度」，请选择具体的模型或分组',
      bucket_unknown: '目标模型或分组已不在这条规则的范围内，请刷新后重试',
      unlimited_rule: '该规则已是豁免（不限额），无需赠送',
      amount_not_integer: '请求次数只能赠送整数',
      period_not_started: '首次请求起算周期尚未开始，请在用户首次请求后再赠送临时额度',
    } as const
    return c.json({ error: { message: messages[result.code], code: result.code } }, 400)
  }
  return c.json({ grant: result.grant })
})

adminRoutes.delete('/quota/grants/:id', async (c) => {
  const removed = await revokeQuotaAdjustment(c.req.param('id'))
  if (!removed) return c.json({ error: { message: '记录不存在', code: 'not_found' } }, 404)
  return c.json({ ok: true })
})

/** 保存前预览：用草稿策略/覆写按真实用量算出最终生效结果。 */
adminRoutes.post('/quota/preview', jsonValidator(quotaPreviewSchema), async (c) => {
  const preview = await previewUserQuota(c.req.valid('json'))
  if (!preview) return c.json({ error: { message: '用户不存在', code: 'not_found' } }, 404)
  return c.json({ preview })
})

adminRoutes.get('/shares', async (c) => c.json({ shares: await listAllShares() }))

adminRoutes.post('/shares/:id/revoke', async (c) => {
  await revokeShare(c.req.param('id'), null)
  return c.json({ ok: true })
})

adminRoutes.get('/stats', async (c) => c.json(await getStats()))

adminRoutes.get('/overview', async (c) => {
  const f = readFilter(c)
  if (!f) return badFilter(c)
  return c.json({ overview: await getOverview(f) })
})

adminRoutes.get('/analytics', async (c) => {
  const f = readFilter(c)
  if (!f) return badFilter(c)
  return c.json({ analytics: await getAnalytics(f) })
})

adminRoutes.get('/user-stats', async (c) => {
  const f = readFilter(c)
  if (!f) return badFilter(c)
  return c.json({ users: await getUserStats(f) })
})

adminRoutes.get('/active-requests', (c) => {
  const f = readFilter(c)
  if (!f) return badFilter(c)
  return c.json(listActiveRequests(f))
})

adminRoutes.get('/usage-events', async (c) => {
  const f = readFilter(c)
  if (!f) return badFilter(c)
  return c.json(await listUsageEvents(f))
})

adminRoutes.get('/error-events', async (c) => {
  const f = readFilter(c)
  if (!f) return badFilter(c)
  return c.json(await listErrorEvents(f))
})
