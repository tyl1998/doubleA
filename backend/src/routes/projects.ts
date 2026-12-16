/**
 * 项目路由（连续工作空间，P1-26c）—— `/api/projects` 四条
 *
 * 依据：`docs/01` 决策 40、`docs/06` P1-26c、设计 `docs/子方案/连续工作空间延长.md` §三 3.1。
 *
 *   · `GET    /api/projects`      本人的项目列表；
 *   · `POST   /api/projects`      新建（校验默认 Agent 可见）；
 *   · `PATCH  /api/projects/:id`  改（名字 / 默认 Agent / 固定 runtime）；
 *   · `DELETE /api/projects/:id`  **软删**（目录 + 索引 + 冷备过独立保留期后由 reaper 收）。
 *
 * 权限与其余用户私有资源同族：**仅本人**（判据落在服务层 `where`），别人的项目与不存在的 id
 * 返回同一个 404。⚠️ 不要在这里加 `requireAdmin`。
 *
 * 「换个会话接着用这个环境」的入口 = `POST /api/conversations` 带 `projectId`（见
 * `routes/conversations.ts` + `services/conversation.service.ts#createConversation`），本文件不另开端点。
 */

import {
  createProjectBodySchema,
  listProjectsQuerySchema,
  ok,
  projectIdParamsSchema,
  updateProjectBodySchema,
  type CreateProjectBody,
  type ListProjectsQuery,
  type ProjectIdParams,
  type UpdateProjectBody,
} from '@doubulea/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'

import { requireAuthContext } from '../plugins/session.js'
import { createProject, listProjects, removeProject, updateProject } from '../services/project.service.js'
import type { ConversationViewer } from '../services/conversation.service.js'

/** 取调用者 —— 项目按 `projects.owner_id` 收窄，不按角色判权 */
function viewerOf(request: FastifyRequest): ConversationViewer {
  const user = requireAuthContext(request).user
  return { id: user.id, role: user.role }
}

export function registerProjectRoutes(app: FastifyInstance): void {
  /** 本人的项目列表（offset/limit 分页，`createdAt desc`） */
  app.get<{ Querystring: ListProjectsQuery }>(
    '/api/projects',
    { preHandler: app.requireAuth, schema: { querystring: listProjectsQuerySchema } },
    async (request) => ok(await listProjects(request.query, viewerOf(request))),
  )

  /** 新建项目（服务层校验默认 Agent 存在、未软删且对调用者可见） */
  app.post<{ Body: CreateProjectBody }>(
    '/api/projects',
    { preHandler: app.requireAuth, schema: { body: createProjectBodySchema } },
    async (request) => ok(await createProject(request.body, viewerOf(request))),
  )

  /** 改项目（逐字段可选；agentId / runtime 传 null 表示清除） */
  app.patch<{ Params: ProjectIdParams; Body: UpdateProjectBody }>(
    '/api/projects/:id',
    {
      preHandler: app.requireAuth,
      schema: { params: projectIdParamsSchema, body: updateProjectBodySchema },
    },
    async (request) => ok(await updateProject(request.params.id, request.body, viewerOf(request))),
  )

  /** 软删项目（工作区目录过独立保留期后才回收；删会话不受影响） */
  app.delete<{ Params: ProjectIdParams }>(
    '/api/projects/:id',
    { preHandler: app.requireAuth, schema: { params: projectIdParamsSchema } },
    async (request) => ok(await removeProject(request.params.id, viewerOf(request))),
  )
}
