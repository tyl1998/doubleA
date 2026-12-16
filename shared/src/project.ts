/**
 * 项目（连续工作空间）契约（P1-26c）
 *
 * 依据：`docs/01` 决策 40、`docs/05` P1-26、`docs/06` P1-26c、设计
 *      `docs/子方案/连续工作空间延长.md` §三 3.1 / §四 4.2 / §五 5.1。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 一条口径：**项目是"一份长期工作区"的持有者**，会话仍一次性
 * ─────────────────────────────────────────────────────────────────────
 * · `Project` 持有 `workspace`（单 FK 在 `workspaces.project_id`）与默认 Agent / 固定 runtime；
 * · 绑定同一项目的**普通会话 / 定时任务**拿到同一个 `workspaceId`（工作区目录跨会话续接）；
 * · 删除会话**不删项目工作区**；删除项目先软删（`deletedAt`），过保留期后由 reaper 收目录 + 索引 + 冷备。
 *
 * ⚠️ 权限与其余用户私有资源同族：**仅本人**（`projects.owner_id`），ADMIN 无后门；
 *    别人的项目与不存在的 id 返回同一个 404。
 */

import { z } from 'zod'

import { offsetPageOf } from './envelope.js'
import { validationMessage } from './i18n/validation.js'

// ───────────────────────────── 取值域与上限 ─────────────────────────────

/** 项目名长度上限（与 DB `varchar(120)` 一致） */
export const PROJECT_NAME_MAX_CHARS = 120
/** 项目固定运行时 id 长度上限（与 DB `varchar(200)` 一致；空串表示"不固定"） */
export const PROJECT_RUNTIME_MAX_LEN = 200

// ───────────────────────────── 投影 ─────────────────────────────

/**
 * 一个项目（列表 / 详情 / 建 / 改共用同一投影）。
 *
 * · `agentId` / `agentName`：默认执行智能体（可空 —— 允许先建项目后选 Agent；Agent 被删时置空）；
 * · `runtime`：固定运行时（可空 = 不固定，沿会话自身语义）。绑定同一工作区的会话继承它；
 * · `workspaceId`：该项目持有的工作区 id（尚未创建过工作区时为 `null`）。
 */
export const projectItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  agentId: z.string().nullable(),
  agentName: z.string().nullable(),
  runtime: z.string().nullable(),
  workspaceId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type ProjectItem = z.infer<typeof projectItemSchema>

// ───────────────────────────── 列表 ─────────────────────────────

export const listProjectsQuerySchema = z.object({
  offset: z.coerce.number().int().min(0, validationMessage('validation.common.offsetNotNegative')).default(0),
  limit: z.coerce
    .number()
    .int()
    .min(1, validationMessage('validation.common.limitMin'))
    .max(100, validationMessage('validation.common.limitMax'))
    .default(20),
})
export type ListProjectsQuery = z.infer<typeof listProjectsQuerySchema>

export const projectListResultSchema = offsetPageOf(projectItemSchema)
export type ProjectListResult = z.infer<typeof projectListResultSchema>

// ───────────────────────────── 建 / 改 ─────────────────────────────

export const createProjectBodySchema = z.object({
  name: z
    .string({ required_error: validationMessage('validation.project.nameRequired') })
    .trim()
    .min(1, validationMessage('validation.project.nameRequired'))
    .max(PROJECT_NAME_MAX_CHARS, validationMessage('validation.project.nameTooLong', { max: PROJECT_NAME_MAX_CHARS })),
  /** 默认执行智能体（可空：允许先建项目后选 Agent） */
  agentId: z.string().uuid(validationMessage('validation.project.agentIdNotUuid')).optional(),
  /** 固定运行时（可空；空串 / 缺省 = 不固定） */
  runtime: z
    .string()
    .trim()
    .max(PROJECT_RUNTIME_MAX_LEN, validationMessage('validation.project.runtimeTooLong', { max: PROJECT_RUNTIME_MAX_LEN }))
    .optional(),
})
export type CreateProjectBody = z.infer<typeof createProjectBodySchema>

/**
 * 改项目：逐字段可选（只改传了的）。
 *
 * `agentId` / `runtime` 支持 `null` / 空串表示**清除**（回到"未固定"）—— 与建项目时的可空语义一致。
 */
export const updateProjectBodySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, validationMessage('validation.project.nameRequired'))
      .max(PROJECT_NAME_MAX_CHARS)
      .optional(),
    agentId: z.string().uuid(validationMessage('validation.project.agentIdNotUuid')).nullable().optional(),
    runtime: z
      .string()
      .trim()
      .max(PROJECT_RUNTIME_MAX_LEN, validationMessage('validation.project.runtimeTooLong', { max: PROJECT_RUNTIME_MAX_LEN }))
      .nullable()
      .optional(),
  })
  .refine((value) => Object.keys(value).length > 0, validationMessage('validation.project.atLeastOneChange'))
export type UpdateProjectBody = z.infer<typeof updateProjectBodySchema>

// ───────────────────────────── 路径参数 / 删 ─────────────────────────────

export const projectIdParamsSchema = z.object({
  id: z.string().uuid(validationMessage('validation.project.idNotUuid')),
})
export type ProjectIdParams = z.infer<typeof projectIdParamsSchema>

/** 软删项目的响应（项目行保留 `deletedAt`，工作区过保留期后才收） */
export const removeProjectResultSchema = z.object({
  id: z.string(),
})
export type RemoveProjectResult = z.infer<typeof removeProjectResultSchema>
