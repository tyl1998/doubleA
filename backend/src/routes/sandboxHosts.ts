/**
 * 沙箱 host 管理路由（P1-25b-7）—— `GET  /api/admin/sandbox/hosts`
 *                                   `GET  /api/admin/sandbox/hosts/:hostId`
 *                                   `POST /api/admin/sandbox/hosts/:hostId/drain`
 *                                   `POST /api/admin/sandbox/hosts/:hostId/bootstrap`
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §四（`sandbox:host` 注册值 / 管理页）/
 *       §3.3（Host API）/ §9（egress 下发）/ 实施计划 P1-25b-7；契约 `shared/src/sandboxHost.ts`。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 权限与读写边界
 * ─────────────────────────────────────────────────────────────────────
 * **仅 ADMIN**：这是平台级运维事实（哪些 host 在线、各自多忙、装了什么），与"某个人的会话"无关；
 * 与会话侧 `GET /api/sandbox/runtimes`（登录即可）刻意不同族。
 *
 * · 列表 / 明细**只读注册值与 host API**（控制面是唯一调用方，host 不连 PG）；
 * · `drain` 写的是 `sandbox:host-drain:{hostId}`（调度读它），**不是**改 `sandbox:host` ——
 *   那个键归 host 心跳，直接改下一拍就被覆盖；
 * · `bootstrap` 逐项 `POST /host/artifacts/pull`（host 验 digest / 物化 / 复用），控制面不碰 docker。
 *
 * ⚠️ 明细与补拉是**实时 host 调用**：host 离线 ⇒ 路由回 404（`app.m345`）或明细块内错误，
 *    不把"调不通"伪装成"没有数据"。
 */

import {
  AppError,
  appMsg,
  ok,
  sandboxArtifactGcBodySchema,
  sandboxArtifactGcResultSchema,
  sandboxArtifactKeepResultSchema,
  sandboxHostArtifactGcBodySchema,
  sandboxHostArtifactGcReportSchema,
  sandboxHostBootstrapResultSchema,
  sandboxHostDrainBodySchema,
  sandboxHostDrainResultSchema,
  sandboxObservabilityResultSchema,
  type SandboxArtifactGcBody,
  type SandboxHostArtifactGcBody,
  type SandboxHostDrainBody,
} from '@doubulea/shared'
import type { FastifyInstance } from 'fastify'

import { flushHostWorkspaceBackups } from '../workspace/hostFlush.js'
import { gcAllSandboxHostArtifacts, gcSandboxHostArtifacts, readArtifactKeepSnapshot } from '../sandbox/artifactGc.js'
import { getSandboxObservability } from '../services/sandboxObservability.service.js'
import {
  bootstrapSandboxHost,
  describeSandboxHost,
  listSandboxHosts,
  setSandboxHostDrained,
} from '../services/sandboxHost.service.js'

export function registerSandboxHostRoutes(app: FastifyInstance): void {
  /** 列表：注册值 + 摘流标记 + 控制面 `release.json` 的期望制品（前端据此比对） */
  app.get('/api/admin/sandbox/hosts', { preHandler: app.requireAdmin }, async () => ok(await listSandboxHosts()))

  /**
   * P1-25f-3 观测面板（仅 ADMIN，只读）：契约偏斜 / 容量队列 / egress 滞后 / 构建审计。
   *
   * ⚠️ 与列表刻意分开：列表保持轻量（只读注册值），本端点才会逐台短超时调用 host / builder，
   *    因此有进程内 10s 缓存 + 单飞；单台读不到只降级为 `unknown`，不会让整页失败。
   */
  app.get('/api/admin/sandbox/observability', { preHandler: app.requireAdmin }, async () =>
    ok(sandboxObservabilityResultSchema.parse(await getSandboxObservability())),
  )

  /** 单台实时明细（health / sidecars / artifacts 三块各自失败） */
  app.get<{ Params: { hostId: string } }>(
    '/api/admin/sandbox/hosts/:hostId',
    { preHandler: app.requireAdmin },
    async (request) => ok(await describeSandboxHost(request.params.hostId)),
  )

  /**
   * 摘流 / 恢复（确认框在页面；语义只挡**新会话**，已钉住的继续）。
   * 404 = 这台不在注册表里（摘一台不存在的机器没有意义，且十有八九是 id 敲错）。
   */
  app.post<{ Params: { hostId: string }; Body: SandboxHostDrainBody }>(
    '/api/admin/sandbox/hosts/:hostId/drain',
    { preHandler: app.requireAdmin, schema: { body: sandboxHostDrainBodySchema } },
    async (request) => {
      // §8.2：drain 前把这台 host 上活会话的冷备排空（尽力；失败只 warn，不阻断摘流）
      if (request.body.drained) await flushHostWorkspaceBackups(request.params.hostId)
      return ok(sandboxHostDrainResultSchema.parse(await setSandboxHostDrained(request.params.hostId, request.body.drained)))
    },
  )

  /**
   * 补拉制品（bootstrap）：按 `release.json` 逐项拉取侧车 / toolbox / agent / runtime。
   *
   * ⚠️ 成功 ≠ 立刻可调度：host 的注册值（`ready` / `runtimes`）来自它**冷启动时的扫描**，
   *    要等 host 重启；页面文案必须说清（否则"点了补齐还是未就绪"会被误读成坏了）。
   */
  app.post<{ Params: { hostId: string } }>(
    '/api/admin/sandbox/hosts/:hostId/bootstrap',
    { preHandler: app.requireAdmin },
    async (request) => ok(sandboxHostBootstrapResultSchema.parse(await bootstrapSandboxHost(request.params.hostId))),
  )

  /**
   * 单台 host 的制品 GC（P1-25f-1）。`dryRun` 只给计划；真正删除需要对 host 的签名调用。
   *
   * 旧 host（`hostApi<8`）没有该端点 ⇒ 报告里 `reason=unsupported`（200），不是 500 ——
   * "这台还不支持收 GC"与"GC 执行失败"是两件事。
   */
  app.post<{ Params: { hostId: string }; Body: SandboxHostArtifactGcBody }>(
    '/api/admin/sandbox/hosts/:hostId/gc',
    { preHandler: app.requireAdmin, schema: { body: sandboxHostArtifactGcBodySchema } },
    async (request) => {
      const report = await gcSandboxHostArtifacts(request.params.hostId, { dryRun: request.body.dryRun === true })
      if (report.reason === 'host-not-registered') throw AppError.notFound(appMsg('app.m345', { p0: request.params.hostId }))
      return ok(sandboxHostArtifactGcReportSchema.parse(report))
    },
  )

  /** 全量 GC：逐台下发存活集 + 清 `sandbox_runtimes` 过期桶（`dryRun` 连 DB 也不写） */
  app.post<{ Body: SandboxArtifactGcBody }>(
    '/api/admin/sandbox/artifacts/gc',
    { preHandler: app.requireAdmin, schema: { body: sandboxArtifactGcBodySchema } },
    async (request) => {
      const report = await gcAllSandboxHostArtifacts({
        dryRun: request.body.dryRun === true,
        prune: request.body.prune !== false,
      })
      return ok(sandboxArtifactGcResultSchema.parse(report))
    },
  )

  /**
   * registry 保留策略的**最小保留集**（P1-25f-1）：当前 release 的基线 + 本 base 的
   * current/partial 动态桶。registry 管理端按它做 pruning；本平台不直接删除 registry 清单。
   */
  app.get('/api/admin/sandbox/artifacts/keep', { preHandler: app.requireAdmin }, async () => {
    const loaded = await readArtifactKeepSnapshot()
    if (!loaded.ok) throw AppError.internal(appMsg('app.m343', { p0: loaded.detail }))
    return ok(sandboxArtifactKeepResultSchema.parse(loaded.snapshot))
  })
}
