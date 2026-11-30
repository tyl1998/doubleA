/**
 * host 管理页的**读出口 / 操作**契约（P1-25b-7）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §四（`sandbox:host` 注册值由管理页读）/
 *       §9（egress 策略下发与滞后）/ 实施计划 P1-25b-7。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 这一份管什么
 * ─────────────────────────────────────────────────────────────────────
 * `GET /api/admin/sandbox/hosts` 的列表形状、单台 host 的**实时明细**（健康 / 侧车 / 制品）、
 * 补拉制品（bootstrap）与摘流（drain）的请求 / 响应。**注册值本身**仍由 `shared#identity`
 * 定义（host 心跳写、控制面调度读），本文件只加"管理页视角"的投影（`current` / `drained` /
 * 与控制面 `release.json` 的期望值）。
 *
 * ⚠️ 本文件**零 IO**：键名与注册值判据在 `identity.ts`，host API 形状在 `hostApi.ts`；
 *    这里只组合它们，好让后端路由、后端回归与前端纯函数**共用一份**形状。
 *
 * ★ 明细（`health` / `sidecars` / `artifacts`）来自**实时 host 调用**，列表来自 Redis 注册值。
 *   两块的失败**互不影响**：读不到某台明细只让那一格显示错误，不把整页判成"没有 host"。
 */

import { z } from 'zod'

import {
  HOST_ARTIFACT_KINDS,
  hostArtifactGcResultSchema,
  hostArtifactListResultSchema,
  hostHealthSchema,
  hostSidecarListResultSchema,
} from './hostApi.js'
import { sandboxHostArtifactSchema } from './identity.js'

// ═════════════════════════════ 列表（Redis 注册值投影） ═════════════════════════════

/** 容量（与注册值同形；单独导出便于前端纯函数复用） */
export const sandboxHostCapacitySchema = z.object({
  slotsUsed: z.number().int().nonnegative(),
  slotsTotal: z.number().int().nonnegative(),
  queueDepth: z.number().int().nonnegative(),
})
export type SandboxHostCapacity = z.infer<typeof sandboxHostCapacitySchema>

/**
 * 一台 host 的管理页投影。
 *
 * · `current` —— 心跳仍在 `3 × 心跳` 内（`shared#isSandboxHostRegistrationCurrent`；读侧自算，
 *   不靠 Redis TTL，理由同实例页）；
 * · `drained` —— `sandbox:host-drain:{hostId}` 键存在（只挡新调度，已钉住的会话继续）；
 * · `detail` —— 注册值里的未就绪明细（`egress-image-missing` 等），`ready=true` 时通常为空。
 */
export const sandboxHostItemSchema = z.object({
  hostId: z.string().trim().min(1).max(120),
  hostApiUrl: z.string().trim().url(),
  ready: z.boolean(),
  detail: z.string().max(200).nullable(),
  hostPlatform: z.string().trim().min(1).max(64),
  heartbeatAt: z.number().int().positive(),
  current: z.boolean(),
  drained: z.boolean(),
  capacity: sandboxHostCapacitySchema,
  /** 本机**已安装**的 runtime（变体 → digest） */
  runtimes: z.record(z.string().min(1), z.string().min(1)),
  toolbox: z.object({ digest: z.string().trim().min(1) }),
  agent: sandboxHostArtifactSchema.shape.agent,
  /** 本机可达的 builder profile 摘要（可缺） */
  builderProfiles: z.array(z.string().trim().min(1).max(200)),
})
export type SandboxHostItem = z.infer<typeof sandboxHostItemSchema>

/**
 * 控制面 `release.json` 的**期望制品**投影（列表页做"制品是否一致"的比对基准）。
 *
 * `available=false` ⇒ 控制面没有可读的 manifest（空运行时 / 目录不可用）；此时页面必须显示
 * "无法比对"，而不是把缺目录渲染成"所有制品都不一致"。
 */
export const sandboxHostCatalogViewSchema = z.object({
  available: z.boolean(),
  release: z.string().nullable(),
  toolboxDigest: z.string().nullable(),
  agentVersion: z.number().int().positive().nullable(),
  agentSeedDigest: z.string().nullable(),
  /** 变体 → 期望 digest（manifest 基线） */
  runtimes: z.record(z.string().min(1), z.string().min(1)),
  /** manifest 覆盖的平台（判断某台 host 该装哪些变体） */
  platforms: z.array(z.string()),
  /** `available=false` 时的原因（给人看；`null` = 正常） */
  error: z.string().nullable(),
})
export type SandboxHostCatalogView = z.infer<typeof sandboxHostCatalogViewSchema>

/** `GET /api/admin/sandbox/hosts` 的 `data` */
export const sandboxHostsResultSchema = z.object({
  hosts: z.array(sandboxHostItemSchema),
  catalog: sandboxHostCatalogViewSchema,
  /** 心跳新鲜度基准：超过这个秒数没续期即视为离线（= `3 × 心跳`，关闭心跳时为兜底值） */
  offlineAfterSec: z.number().int().positive(),
  /** 读 Redis 注册表失败的原因；非 `null` 时 `hosts` 为空（**不是**"没有 host"） */
  error: z.string().nullable(),
})
export type SandboxHostsResult = z.infer<typeof sandboxHostsResultSchema>

// ═════════════════════════════ 单台实时明细 ═════════════════════════════

/**
 * 实时明细里的每个契约都**去掉 `contractVersion`**：老 host 回旧版本号时，管理页仍要能看见
 * 字段（契约偏斜属 `release:check` / 启动判据，不该让运维页整块空白）。解析失败时才记 `errors`。
 */
export const sandboxHostLiveHealthSchema = hostHealthSchema.omit({ contractVersion: true })
export const sandboxHostLiveSidecarsSchema = hostSidecarListResultSchema.omit({ contractVersion: true })
export const sandboxHostLiveArtifactsSchema = hostArtifactListResultSchema.omit({ contractVersion: true })

export type SandboxHostLiveHealth = z.infer<typeof sandboxHostLiveHealthSchema>
export type SandboxHostLiveSidecars = z.infer<typeof sandboxHostLiveSidecarsSchema>
export type SandboxHostLiveArtifacts = z.infer<typeof sandboxHostLiveArtifactsSchema>

/** `GET /api/admin/sandbox/hosts/:hostId` 的 `data`（三块各自可失败，失败原因进 `errors`） */
export const sandboxHostDetailSchema = z.object({
  hostId: z.string().trim().min(1),
  health: sandboxHostLiveHealthSchema.nullable(),
  sidecars: sandboxHostLiveSidecarsSchema.nullable(),
  artifacts: sandboxHostLiveArtifactsSchema.nullable(),
  errors: z.object({
    health: z.string().nullable(),
    sidecars: z.string().nullable(),
    artifacts: z.string().nullable(),
  }),
})
export type SandboxHostDetail = z.infer<typeof sandboxHostDetailSchema>

// ═════════════════════════════ 摘流 / 恢复 ═════════════════════════════

/**
 * `POST /api/admin/sandbox/hosts/:hostId/drain` 的请求体。
 *
 * 语义与 v1 实例摘流同款：`drained=true` ⇒ 控制面**不再把新会话调度到这台**；已钉在这台的会话
 * （`sandbox:owner` 指向它）继续服务。它不是下线：注册键继续续期、明细仍可读。
 */
export const sandboxHostDrainBodySchema = z.object({ drained: z.boolean() })
export type SandboxHostDrainBody = z.infer<typeof sandboxHostDrainBodySchema>

export const sandboxHostDrainResultSchema = z.object({
  hostId: z.string().trim().min(1),
  drained: z.boolean(),
})
export type SandboxHostDrainResult = z.infer<typeof sandboxHostDrainResultSchema>

// ═════════════════════════════ 补拉制品（bootstrap） ═════════════════════════════

/** 一步补拉：`skipped` = manifest 平台不覆盖该 host（不假装拉过） */
export const HOST_BOOTSTRAP_STEP_STATES = ['ready', 'failed', 'skipped'] as const
export type HostBootstrapStepState = (typeof HOST_BOOTSTRAP_STEP_STATES)[number]

export const sandboxHostBootstrapStepSchema = z.object({
  kind: z.enum(HOST_ARTIFACT_KINDS),
  /** `kind=runtime` 时的变体 id；其余为 `null` */
  variant: z.string().nullable(),
  digest: z.string().trim().min(1),
  state: z.enum(HOST_BOOTSTRAP_STEP_STATES),
  /** 失败原因（给人看；`state != failed` ⇒ `null`） */
  error: z.string().max(400).nullable(),
})
export type SandboxHostBootstrapStep = z.infer<typeof sandboxHostBootstrapStepSchema>

/**
 * `POST /api/admin/sandbox/hosts/:hostId/bootstrap` 的 `data`。
 *
 * ⚠️ 它**只拉取**（`POST /host/artifacts/pull` 逐项），不重启 host、不改注册值 —— host 的
 * `ready` / 已安装 runtime 要等它下一次冷启动自检后才反映。页面文案必须说清这一点，
 * 否则"点了补齐还是未就绪"会被误读成功能没生效。
 */
export const sandboxHostBootstrapResultSchema = z.object({
  hostId: z.string().trim().min(1),
  release: z.string().trim().min(1),
  steps: z.array(sandboxHostBootstrapStepSchema),
})
export type SandboxHostBootstrapResult = z.infer<typeof sandboxHostBootstrapResultSchema>

// ═════════════════════════════ 制品 GC（P1-25f-1） ═════════════════════════════

/** `POST /api/admin/sandbox/hosts/:hostId/gc` 的请求体（`dryRun` = 只算计划） */
export const sandboxHostArtifactGcBodySchema = z.object({ dryRun: z.boolean().optional() })
export type SandboxHostArtifactGcBody = z.infer<typeof sandboxHostArtifactGcBodySchema>

/** 单台 host 的 GC 回执（`ok=false` 时 `result=null`、`reason` 给出跳过的原因） */
export const sandboxHostArtifactGcReportSchema = z.object({
  hostId: z.string().trim().min(1),
  ok: z.boolean(),
  dryRun: z.boolean(),
  result: hostArtifactGcResultSchema.nullable(),
  reason: z.string().trim().min(1).nullable(),
  message: z.string().max(1000).nullable(),
})
export type SandboxHostArtifactGcReport = z.infer<typeof sandboxHostArtifactGcReportSchema>

/** `POST /api/admin/sandbox/artifacts/gc` 的请求体 */
export const sandboxArtifactGcBodySchema = z.object({
  dryRun: z.boolean().optional(),
  /** `false` = 不清 `sandbox_runtimes` 过期行（只回收镜像 / 目录） */
  prune: z.boolean().optional(),
})
export type SandboxArtifactGcBody = z.infer<typeof sandboxArtifactGcBodySchema>

/**
 * `GET /api/admin/sandbox/artifacts/keep` 的 `data`：当前**必须保留**的 digest 集合。
 *
 * registry 保留策略拿它当最小保留集（当前 release 的基线 + 本 base 的 current/partial 动态桶）；
 * 实际删除 registry 清单由 registry 管理端执行，本平台的 host GC 只回收**本机**镜像与物化目录。
 */
export const sandboxArtifactKeepResultSchema = z.object({
  release: z.string().trim().min(1),
  baseDigest: z.string().trim().min(1),
  keep: z.object({
    runtimes: z.array(z.string()),
    toolbox: z.array(z.string()),
    agent: z.array(z.string()),
  }),
})
export type SandboxArtifactKeepResult = z.infer<typeof sandboxArtifactKeepResultSchema>

/** 全量 GC 的 `data`（`skipped` 非空 = 整轮没跑，通常是没有 catalog / 桶读取失败） */
export const sandboxArtifactGcResultSchema = z.object({
  dryRun: z.boolean(),
  keep: z
    .object({
      runtimes: z.array(z.string()),
      toolbox: z.array(z.string()),
      agent: z.array(z.string()),
    })
    .nullable(),
  hosts: z.array(sandboxHostArtifactGcReportSchema),
  prunedRuntimeRows: z.number().int().nonnegative(),
  skipped: z.string().max(1000).nullable(),
})
export type SandboxArtifactGcResult = z.infer<typeof sandboxArtifactGcResultSchema>
