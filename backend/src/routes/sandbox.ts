/**
 * 沙箱路由（主应用）—— 运行时清单与**按需构建**（P1-17a）。
 *
 * 依据：`docs/子方案/Code模式工作区.md` §五之二 2；**2026-10-14 用户定案 B**：
 * 可用运行时由后端**探测本机镜像**得到（有就提供），用户选了本机没有的组合 ⇒ 后端**按需构建**。
 *
 * ★ 2026-10-14 修订：构建**改成长任务**（进度条 + 可取消）—— 四条端点：
 *   `GET  /api/sandbox/runtimes`                     已就绪的运行时 + 组件目录 + 能否按需构建
 *   `POST /api/sandbox/runtimes/build`               启动（或复用已在进行/已就绪的）→ 回 `buildId`
 *   `GET  /api/sandbox/runtimes/build/:buildId`      拿任务状态（阶段 / 百分比 / 日志尾 / 结局）
 *   `POST /api/sandbox/runtimes/build/:buildId/cancel` 取消（杀 docker build 进程）
 *
 * 全部端点登录即可读/用 —— 它们不含任何秘密，是"这台机器的运行时能力"。
 */

import { appMsg,
  AppError,
  buildSandboxRuntimeBodySchema,
  buildSandboxRuntimeResultSchema,
  isSandboxHostRegistrationCurrent,
  listSandboxRuntimesResultSchema,
  ok,
  SANDBOX_RUNTIME_LANGUAGE_SPECS,
  sandboxBuildJobSchema,
  type BuildSandboxRuntimeBody,
  type SandboxRuntimeCatalogItem,
  type SandboxRuntimeItem,
} from '@doubulea/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

import { config } from '../config.js'
import { requireAuthContext } from '../plugins/session.js'
import { listSandboxHostDrainIds } from '../services/sandboxHost.service.js'
import { loadSandboxCatalog } from '../sandbox/catalog.js'
import { listHostTargetsSafe } from '../sandbox/hostClient.js'
import {
  buildRuntimeAvailability,
  type RuntimeAvailabilityHost,
} from '../sandbox/runtimeAvailability.js'
import { listAllRuntimeRows } from '../sandbox/runtimeCatalog.js'
import {
  buildJobBelongsTo,
  buildJobOwnerOf,
  cancelSandboxBuild,
  canBuildSandboxRuntime,
  getSandboxBuildJob,
  startSandboxRuntimeBuild,
} from '../sandbox/runtimeBuild.js'

const buildIdParamsSchema = z.object({ buildId: z.string().min(1).max(128) })
/** 带实例的任务定位（多实例：任务只在那台的进程里） */
const instanceBuildIdParamsSchema = z.object({
  instanceId: z.string().min(1).max(120),
  buildId: z.string().min(1).max(128),
})

/** 构建任务归属（P1-25c-2：任务 Global，但仍按本人 + ADMIN 隔离） */
function buildJobAuthOf(request: Parameters<typeof requireAuthContext>[0]): { userId: string; isAdmin: boolean } {
  const auth = requireAuthContext(request)
  return { userId: auth.user.id, isAdmin: auth.user.role === 'ADMIN' }
}

/** host 模式的环境目录：`release.json` + `sandbox_runtimes` + 可调度 host 心跳（P1-25c-4） */
async function readHostRuntimeAvailability(canBuild: boolean): Promise<{
  installed: SandboxRuntimeItem[]
  catalog: SandboxRuntimeCatalogItem[]
}> {
  const [loaded, targets, drained] = await Promise.all([
    loadSandboxCatalog(),
    listHostTargetsSafe().catch(() => []),
    listSandboxHostDrainIds(),
  ])
  const now = Date.now()
  const hosts: RuntimeAvailabilityHost[] = targets.flatMap((target) => {
    const registration = target.registration
    if (registration === undefined) return []
    return [
      {
        hostId: target.hostId,
        current: isSandboxHostRegistrationCurrent(registration, now, config.sandbox.instanceHeartbeatSec),
        ready: registration.ready,
        drained: drained.has(target.hostId),
        hostPlatform: registration.hostPlatform,
        toolboxDigest: registration.toolbox.digest,
        agentVersion: registration.agent.version,
        agentDigest: registration.agent.digest,
        runtimes: registration.runtimes,
      },
    ]
  })
  const catalog = loaded.ok ? loaded.catalog : undefined
  const dynamicRows = catalog === undefined ? [] : await listAllRuntimeRows().catch(() => [])
  return buildRuntimeAvailability({
    manifestRuntimes: catalog?.runtimes ?? {},
    platforms: catalog?.manifest.platforms ?? [],
    toolboxDigest: catalog?.toolbox.digest ?? null,
    agentVersion: catalog?.agent.version ?? null,
    agentDigest: catalog?.agent.seed ?? null,
    currentBaseDigest: catalog?.base.digest ?? null,
    dynamicRows,
    buildable: canBuild,
    repo: config.sandbox.runtimeRepo,
    hosts,
  })
}

async function requireBuildJobAccess(
  request: Parameters<typeof requireAuthContext>[0],
  buildId: string,
): Promise<void> {
  const owner = await buildJobOwnerOf(buildId)
  if (owner === undefined) return
  if (!buildJobBelongsTo(owner.userId, buildJobAuthOf(request))) throw AppError.forbidden(appMsg('app.m353'))
}

export function registerSandboxRoutes(app: FastifyInstance): void {
  /**
   * `GET /api/sandbox/runtimes` —— 已就绪运行时 + 组件目录 + 能否按需构建（供会话选择器用）。
   *
   * ★ 多机（P1-14）：顶层 `runtimes/canBuild` = **承接本次请求的那台**（兼容旧前端）；
   *   `instances[]` 给出每台在线实例各自的能力（来自心跳），`servedBy` 指向本机那一项。
   *   ⚠️ 只依赖 Redis 注册表 + 本机探测，**不**去远端实例拉取（网关没有服务身份，见 `router/`）。
   */
  app.get('/api/sandbox/runtimes', { preHandler: app.requireAuth }, async () => {
    const canBuild = await canBuildSandboxRuntime()
    // v2 的"可用环境"来自控制面目录 ∩ 可调度 host，不再看承接请求的那台机器。
    const availability = await readHostRuntimeAvailability(canBuild)
    return ok(
      listSandboxRuntimesResultSchema.parse({
        runtimes: availability.installed,
        catalog: availability.catalog,
        languages: SANDBOX_RUNTIME_LANGUAGE_SPECS.map((spec) => ({
          language: spec.language,
          label: spec.label,
          defaultVersion: spec.defaultVersion,
          suggestions: [...spec.suggestions],
          hint: spec.hint,
          baseVersion: spec.baseVersion ?? null,
          baseVersionSource: spec.baseVersionSource ?? null,
        })),
        fallbackImage: null,
        canBuild,
        execution: 'host',
        // 不暴露 v1 实例钉机列表：选择器只列环境，落点由控制面调度。
        instances: [],
        servedBy: null,
      }),
    )
  })

  /**
   * `POST /api/sandbox/runtimes/build` —— **启动**一个构建任务（P1-17a · 定案 B）。
   *
   * 幂等/去重：已有同变体镜像 ⇒ 直接回 `succeeded` 快照；同 tag 已有在跑的 job ⇒ 复用它的快照。
   * **立刻返回**（不阻塞在 docker build 上）—— 前端拿 `buildId` 去轮询 {@link getSandboxBuildJob}。
   */
  app.post<{ Body: BuildSandboxRuntimeBody }>(
    '/api/sandbox/runtimes/build',
    { preHandler: app.requireAuth, schema: { body: buildSandboxRuntimeBodySchema } },
    async (request) =>
      ok(
        buildSandboxRuntimeResultSchema.parse(
          await startSandboxRuntimeBuild(request.body.components, {
            expectedInstanceId: request.body.instanceId ?? undefined,
            userId: requireAuthContext(request).user.id,
            agentId: request.body.agentId,
            conversationId: request.body.conversationId ?? null,
          }),
        ),
      ),
  )

  /**
   * `GET /api/sandbox/runtimes/build/:instanceId/:buildId` —— 拿构建任务状态（前端轮询画进度条）。
   *
   * ★ 多实例（P1-14）：任务**只存在于发起它的那个进程** ⇒ 路径里带实例 id，网关据此**点名路由**
   *   （`shared/router.ts#instanceTargetOf` + `selectUpstream` 的 `pinned`）。落到别的实例时是 404，
   *   且该实例只会认**自己**的 buildId（`expectedInstanceId`）。
   *
   * 旧的 `/build/:buildId` 保留：单实例/直连后端时仍可用（多实例下可能被路由到别的实例而 404 —— 这正是要避免的）。
   */
  app.get<{ Params: { instanceId: string; buildId: string } }>(
    '/api/sandbox/runtimes/build/:instanceId/:buildId',
    { preHandler: app.requireAuth, schema: { params: instanceBuildIdParamsSchema } },
    async (request) => {
      await requireBuildJobAccess(request, request.params.buildId)
      const job = await getSandboxBuildJob(request.params.buildId, request.params.instanceId)
      if (job === undefined) throw AppError.notFound(appMsg('app.m022'))
      return ok(sandboxBuildJobSchema.parse(job))
    },
  )

  app.get<{ Params: { buildId: string } }>(
    '/api/sandbox/runtimes/build/:buildId',
    { preHandler: app.requireAuth, schema: { params: buildIdParamsSchema } },
    async (request) => {
      await requireBuildJobAccess(request, request.params.buildId)
      const job = await getSandboxBuildJob(request.params.buildId)
      if (job === undefined) throw AppError.notFound(appMsg('app.m023'))
      return ok(sandboxBuildJobSchema.parse(job))
    },
  )

  /** `POST /api/sandbox/runtimes/build/:instanceId/:buildId/cancel` —— 取消（该实例上的那一份；幂等） */
  app.post<{ Params: { instanceId: string; buildId: string } }>(
    '/api/sandbox/runtimes/build/:instanceId/:buildId/cancel',
    { preHandler: app.requireAuth, schema: { params: instanceBuildIdParamsSchema } },
    async (request) => {
      await requireBuildJobAccess(request, request.params.buildId)
      const job = await cancelSandboxBuild(request.params.buildId, request.params.instanceId)
      if (job === undefined) throw AppError.notFound(appMsg('app.m022'))
      return ok(sandboxBuildJobSchema.parse(job))
    },
  )

  /** `POST /api/sandbox/runtimes/build/:buildId/cancel`（旧路径；见上） */
  app.post<{ Params: { buildId: string } }>(
    '/api/sandbox/runtimes/build/:buildId/cancel',
    { preHandler: app.requireAuth, schema: { params: buildIdParamsSchema } },
    async (request) => {
      await requireBuildJobAccess(request, request.params.buildId)
      const job = await cancelSandboxBuild(request.params.buildId)
      if (job === undefined) throw AppError.notFound(appMsg('app.m023'))
      return ok(sandboxBuildJobSchema.parse(job))
    },
  )
}
