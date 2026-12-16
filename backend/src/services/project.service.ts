/**
 * 项目服务（连续工作空间，P1-26c）
 *
 * 依据：`docs/01` 决策 40、`docs/05` P1-26、`docs/06` P1-26c、设计
 *      `docs/子方案/连续工作空间延长.md` §三 3.1 / §四 4.2 / §五 5.1。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三条口径
 * ─────────────────────────────────────────────────────────────────────
 * ① **仅本人**：所有查询带 `ownerId: viewer.id`，别人的项目与不存在的 id 一律 **404**
 *    （与会话/定时任务同族；ADMIN 无后门）。
 * ② **项目持有工作区但按需创建**：项目行可以在没有任何工作区的情况下存在；工作区行在本项目
 *    第一次被会话绑定时才创建（`ensureProjectWorkspace`），避免给"只建了个空项目"的人白建宿主目录。
 * ③ **删除 = 软删**：`removeProject` 只写 `deletedAt`；目录 + 索引 + 冷备由
 *    `workspace/reaper.ts#reapExpiredProjects` 在独立保留期后回收（删会话不删项目目录）。
 */

import { randomUUID } from 'node:crypto'

import { appMsg, AppError, canViewAsset, type CreateProjectBody, type ListProjectsQuery, type ProjectItem, type ProjectListResult, type UpdateProjectBody, type UserRole } from '@doubulea/shared'

import { getLogger } from '../infra/logger.js'
import { getPrisma } from '../infra/prisma.js'
import { config } from '../config.js'
import { workspaceDirOf } from '../workspace/paths.js'
import { ensureWorkspaceById } from '../workspace/service.js'
import type { ConversationViewer } from './conversation.service.js'

const PROJECT_SELECT = {
  id: true,
  name: true,
  agentId: true,
  runtime: true,
  createdAt: true,
  updatedAt: true,
  workspace: { select: { id: true } },
  agent: { select: { name: true } },
} as const

interface ProjectRow {
  id: string
  name: string
  agentId: string | null
  runtime: string | null
  createdAt: Date
  updatedAt: Date
  workspace: { id: string } | null
  agent: { name: string } | null
}

/** 行 → 对外形态（**唯一出口**） */
function toItem(row: ProjectRow): ProjectItem {
  return {
    id: row.id,
    name: row.name,
    agentId: row.agentId,
    agentName: row.agent?.name ?? null,
    runtime: row.runtime,
    workspaceId: row.workspace?.id ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

/**
 * 校验默认执行智能体：存在、未软删、且对调用者可见（私有 Agent 对他人 404）。
 * `undefined` = 不绑定（放行）；`null` 由调用方当作"清除"。
 */
async function assertVisibleAgent(agentId: string | undefined, viewer: ConversationViewer): Promise<void> {
  if (agentId === undefined) return
  const db = getPrisma()
  const agent = await db.agent.findFirst({
    where: { id: agentId, deletedAt: null },
    select: { id: true, createdBy: true, visibility: true },
  })
  if (agent === null) throw AppError.notFound(appMsg('app.m000'))
  const role: UserRole =
    viewer.role ?? (await db.user.findUnique({ where: { id: viewer.id }, select: { role: true } }))?.role ?? 'MEMBER'
  if (!canViewAsset({ ownerId: agent.createdBy, visibility: agent.visibility }, { id: viewer.id, role })) {
    throw AppError.notFound(appMsg('app.m000'))
  }
}

/** 本人的项目列表（`GET /api/projects`；`createdAt desc`，排除已软删） */
export async function listProjects(query: ListProjectsQuery, viewer: ConversationViewer): Promise<ProjectListResult> {
  const db = getPrisma()
  const where = { ownerId: viewer.id, deletedAt: null } as const
  const [rows, total] = await db.$transaction([
    db.project.findMany({
      where,
      select: PROJECT_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: query.offset,
      take: query.limit,
    }),
    db.project.count({ where }),
  ])
  return {
    items: (rows as unknown as ProjectRow[]).map(toItem),
    total,
    offset: query.offset,
    limit: query.limit,
  }
}

/** 取本人一个**未删除**项目；不存在 / 不是我的 / 已软删都 404 */
export async function findMyProject(id: string, viewer: ConversationViewer): Promise<ProjectRow> {
  const row = await getPrisma().project.findFirst({
    where: { id, ownerId: viewer.id, deletedAt: null },
    select: PROJECT_SELECT,
  })
  if (row === null) throw AppError.notFound(appMsg('app.m367'))
  return row as unknown as ProjectRow
}

/** 建项目（`POST /api/projects`）。工作区按需在首次绑定时创建，见文件头 ② */
export async function createProject(body: CreateProjectBody, viewer: ConversationViewer): Promise<ProjectItem> {
  await assertVisibleAgent(body.agentId, viewer)
  const runtime = body.runtime === undefined || body.runtime.trim() === '' ? null : body.runtime.trim()
  const created = await getPrisma().project.create({
    data: {
      ownerId: viewer.id,
      name: body.name,
      ...(body.agentId === undefined ? {} : { agentId: body.agentId }),
      runtime,
    },
    select: PROJECT_SELECT,
  })
  getLogger().info({ projectId: created.id, userId: viewer.id }, '已创建项目')
  return toItem(created as unknown as ProjectRow)
}

/** 改项目（`PATCH /api/projects/:id`；逐字段可选；agentId/runtime 传 null 表示清除） */
export async function updateProject(
  id: string,
  body: UpdateProjectBody,
  viewer: ConversationViewer,
): Promise<ProjectItem> {
  const existing = await findMyProject(id, viewer)
  if (body.agentId !== undefined && body.agentId !== null) await assertVisibleAgent(body.agentId, viewer)
  const updated = await getPrisma().project.update({
    where: { id: existing.id },
    data: {
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.agentId === undefined ? {} : { agentId: body.agentId }),
      ...(body.runtime === undefined
        ? {}
        : { runtime: body.runtime === null || body.runtime.trim() === '' ? null : body.runtime.trim() }),
    },
    select: PROJECT_SELECT,
  })
  return toItem(updated as unknown as ProjectRow)
}

/** 软删项目（`DELETE /api/projects/:id`；目录过独立保留期后由 reaper 收） */
export async function removeProject(id: string, viewer: ConversationViewer): Promise<{ id: string }> {
  const existing = await findMyProject(id, viewer)
  await getPrisma().project.update({ where: { id: existing.id }, data: { deletedAt: new Date() } })
  getLogger().info({ projectId: existing.id, userId: viewer.id }, '已软删项目（工作区过保留期后回收）')
  return { id: existing.id }
}

/**
 * 调度器用：解析一个**可运行**的项目（P1-26d）。
 *
 * 与 {@link findMyProject} 的差别只有两条，都为了"定时任务能如实报告为什么没跑"：
 *   · 不存在 / 不是本人 ⇒ 404（与会话删除后的 FK 置空兜底同口径）；
 *   · **已软删 ⇒ 409 + `data.code=PROJECT_DELETED`**（`findMyProject` 把它与"不存在"合并成 404，
 *     而调度器需要把这一轮明确记为 FAILED，且不产生垃圾会话）。
 *
 * 返回前**强制**把宿主目录与钉机记录（`workspace:owner:{workspaceId}`）就绪：
 * 无 host / host 不可达时在**建会话之前**明确失败 —— 这正是设计稿 §5.3 "不凭空开跑"的落点。
 */
export interface RunnableProject {
  projectId: string
  workspaceId: string
  runtime: string | null
}

export async function resolveRunnableProject(
  projectId: string,
  ownerId: string,
): Promise<RunnableProject> {
  const row = await getPrisma().project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      ownerId: true,
      deletedAt: true,
      runtime: true,
      workspace: { select: { id: true } },
    },
  })
  if (row === null || row.ownerId !== ownerId) throw AppError.notFound(appMsg('app.m367'))
  if (row.deletedAt !== null) {
    throw AppError.conflict(appMsg('app.m371'), { code: 'PROJECT_DELETED' })
  }
  const workspaceId = row.workspace?.id ?? (await ensureProjectWorkspace(row.id))
  await ensureWorkspaceById(workspaceId, { projectId: row.id })
  return { projectId: row.id, workspaceId, runtime: row.runtime }
}

/**
 * 解析 / 创建一个项目的**工作区 id**（供 `createConversation` 绑定项目时用）。
 *
 * · 已有工作区行 ⇒ 直接返回（同一项目永远只有一份，`workspaces.project_id` 是唯一键）；
 * · 没有 ⇒ 生成一个新 uuid，`ensureWorkspaceById(..., { projectId })` 建行 + 建宿主目录；
 *   两个会话并发首绑时，后者的 `create` 会撞 `project_id` 唯一键 ⇒ 回读已存在的那份。
 *
 * ⚠️ 工作区 id 用 `randomUUID()`（v4）：本仓"不手搓 uuid7"针对的是"别假装生成 v7"，
 *    工作区主键不依赖时间有序，v4 与仓内 `confirmId` / `fileKey` 的用法一致。
 */
export async function ensureProjectWorkspace(projectId: string): Promise<string> {
  const db = getPrisma()
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { id: true, workspace: { select: { id: true } } },
  })
  if (project === null) throw AppError.notFound(appMsg('app.m367'))
  if (project.workspace !== null) return project.workspace.id

  // ① **先建 DB 行**（`project_id` 唯一键即并发仲裁）：两个会话首绑同一项目时，后到者在这里
  //    撞唯一键 ⇒ 回读赢家，**不会**各自在 host 上建一份空目录（先开 host 目录再建行会漏目录）。
  //    `rootPath` 是宿主绝对路径的占位（host 模式下真正根由 host 回报，DB 这列不参与读写）。
  const workspaceId = randomUUID()
  try {
    await db.workspace.create({
      data: { id: workspaceId, projectId, rootPath: workspaceDirOf(config.workspace.root, workspaceId), headVersion: 0n },
    })
  } catch (error) {
    const again = await db.workspace.findUnique({ where: { projectId }, select: { id: true } })
    if (again !== null) return again.id
    throw error
  }
  // ② 再**尽力**建宿主目录 + 钉机（host 暂不可用不阻断建会话：目录在首次派活 / 触达时还会再 ensure）。
  await ensureWorkspaceById(workspaceId, { projectId }).catch((error: unknown) => {
    getLogger().warn({ err: error, projectId, workspaceId }, '项目工作区宿主目录预建失败（首次派活时重试）')
  })
  return workspaceId
}
