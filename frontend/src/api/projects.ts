/**
 * 项目接口封装（连续工作空间，P1-26e 承接 P1-26c 的后端能力）
 *
 * 依据：`docs/01` 决策 40、`docs/06` P1-26e、设计 `docs/子方案/连续工作空间延长.md` §三 / §十一。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 信封层级（与后端 `routes/projects.ts` 逐条对齐）
 * ─────────────────────────────────────────────────────────────────────
 * | 端点 | 成功响应的 `data` |
 * |------|------------------|
 * | `GET    /api/projects`      | `{ items, total, offset, limit }`（`ProjectListResult`） |
 * | `POST   /api/projects`      | **裸 `ProjectItem`** |
 * | `PATCH  /api/projects/:id`  | **裸 `ProjectItem`** |
 * | `DELETE /api/projects/:id`  | **裸 `RemoveProjectResult`**（`{ id }`，软删） |
 *
 * ⚠️ 项目权限**仅本人**（`projects.owner_id`）：别人的项目与不存在的 id 都是 404（服务端判据）。
 *    前端不判角色，直接用服务端下发的列表。
 */

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  CreateProjectBody,
  ProjectItem,
  ProjectListResult,
  RemoveProjectResult,
  UpdateProjectBody,
} from '@doubulea/shared'

import { request } from './client.js'

/** 项目列表/详情共用前缀（一次写操作让列表与任一详情一起过期） */
export const PROJECTS_QUERY_KEY = ['projects'] as const

/** 列表页一次最多取多少条（= `shared#listProjectsQuerySchema` 的 `limit` 上限 100；一次取满、客户端分页） */
export const PROJECTS_PAGE_LIMIT_MAX = 100

export interface ListProjectsParams {
  offset?: number
  limit?: number
}

export function fetchProjects(params: ListProjectsParams = {}): Promise<ProjectListResult> {
  const search = new URLSearchParams()
  if (params.offset !== undefined) search.set('offset', String(params.offset))
  if (params.limit !== undefined) search.set('limit', String(params.limit))
  const suffix = search.size === 0 ? '' : `?${search.toString()}`
  return request<ProjectListResult>(`/api/projects${suffix}`)
}

export function useProjects(params: ListProjectsParams = {}) {
  return useQuery({
    queryKey: [...PROJECTS_QUERY_KEY, 'list', params.offset ?? 0, params.limit ?? PROJECTS_PAGE_LIMIT_MAX] as const,
    queryFn: () => fetchProjects(params),
    placeholderData: keepPreviousData,
  })
}

function invalidateProjects(queryClient: ReturnType<typeof useQueryClient>): void {
  void queryClient.invalidateQueries({ queryKey: PROJECTS_QUERY_KEY })
}

/** 新建项目（默认 Agent / 固定 runtime 均可选；空 = 不绑定 / 不固定） */
export function useCreateProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (body: CreateProjectBody) =>
      request<ProjectItem>('/api/projects', { method: 'POST', body }),
    onSuccess: () => invalidateProjects(queryClient),
  })
}

/** 改项目（逐字段可选；`agentId` / `runtime` 传 `null` 表示清除） */
export function useUpdateProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateProjectBody }) =>
      request<ProjectItem>(`/api/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
    onSuccess: () => invalidateProjects(queryClient),
  })
}

/** 软删项目（工作区目录过独立保留期后才回收；删会话不受影响） */
export function useRemoveProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) =>
      request<RemoveProjectResult>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: () => invalidateProjects(queryClient),
  })
}
