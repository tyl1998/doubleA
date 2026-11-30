/**
 * 沙箱观测面板的**纯数据契约**（P1-25f-3）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §四（注册值）/ §5.2（`release.json.contracts`）/
 *       §9（egress revision 滞后）/ §十二（契约偏斜）/ 实施计划 P1-25f-3。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 这一份只管"页面看到的事实"，不管怎么取
 * ─────────────────────────────────────────────────────────────────────
 * 四块观测：契约偏斜 / host 容量与队列 / egress 策略滞后 / 构建审计。它们是**控制面管理页字段**，
 * 不是 Host API 契约 ⇒ **不改 `HOST_API_CONTRACT_VERSION`**，旧 host 缺字段只能显示"未知"。
 *
 * ★ 三条不能退让的判据：
 *   ① 版本号是普通 `string`/`number`，**不写死等于 8** —— 页面要能显示"这台还是 7"；
 *   ② 读不到 = `unknown`，**never** 用 `0` / `false` 冒充（否则"不知道"会被读成"没问题"）；
 *   ③ `release.json` 不可用 ⇒ 契约块 `available=false`，前端只说"无目录/无法比对"，
 *      不能把缺目录渲染成"全部偏斜"（与列表页 `sandboxHostCatalogViewSchema` 同一纪律）。
 *
 * ⚠️ 本文件零 IO、不 import backend / frontend；schema 由后端 `.parse()` 兜底、前端纯函数消费。
 */

import { z } from 'zod'

import { releaseContractsSchema } from './artifactCatalog.js'
import { builderCapabilitiesSchema } from './buildApi.js'
import { hostHealthSchema, hostSidecarListResultSchema, hostSidecarStatuses } from './hostApi.js'
import { SANDBOX_CONTRACTS } from './sandboxSpec.js'

// ═════════════════════════════ 判定取值 ═════════════════════════════

/** 契约偏斜：相等 = `ok`；不等 = `skew`；读不到 = `unknown`（**不是** skew） */
export const SANDBOX_CONTRACT_SKEW_VERDICTS = ['ok', 'skew', 'unknown'] as const
export type SandboxContractSkewVerdict = (typeof SANDBOX_CONTRACT_SKEW_VERDICTS)[number]

/** egress revision：相等 = `ok`；host 更旧 = `lagging`；任一侧读不到 = `unknown` */
export const SANDBOX_EGRESS_LAG_VERDICTS = ['ok', 'lagging', 'unknown'] as const
export type SandboxEgressLagVerdict = (typeof SANDBOX_EGRESS_LAG_VERDICTS)[number]

/** 观测面板展示的契约维度（`release.json.contracts` 的同名四项） */
export const SANDBOX_CONTRACT_NAMES = ['agent', 'sandboxSpec', 'hostApi', 'buildApi'] as const
export type SandboxContractName = (typeof SANDBOX_CONTRACT_NAMES)[number]

/** 构建审计的任务状态（DB 枚举的小写投影；`queued` 只在 builder 侧存在） */
export const SANDBOX_BUILD_AUDIT_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'canceled'] as const
export type SandboxBuildAuditStatus = (typeof SANDBOX_BUILD_AUDIT_STATUSES)[number]

/** 构建审计默认时间窗 / 条数（页面摘要与后端查询同源） */
export const SANDBOX_BUILD_AUDIT_WINDOW_HOURS = 24
export const SANDBOX_BUILD_AUDIT_DEFAULT_LIMIT = 20

// ═════════════════════════════ 实时读的"宽松"形状 ═════════════════════════════

/**
 * 契约偏斜要能读出**旧版本号**：严格 schema 的 `contractVersion` 是字面量，会把"这台是 7"
 * 解析失败成"读不到"。这里只把版本号放宽成可选整数，其余字段仍校验。
 *
 * `contractVersion` 缺失 = 更老的 host / builder 没报 ⇒ 调用方记 `unknown`。
 */
export const sandboxHostHealthLooseSchema = hostHealthSchema
  .omit({ contractVersion: true })
  .extend({ contractVersion: z.number().int().positive().optional() })
export type SandboxHostHealthLoose = z.infer<typeof sandboxHostHealthLooseSchema>

export const sandboxHostSidecarsLooseSchema = hostSidecarListResultSchema.omit({ contractVersion: true })
export type SandboxHostSidecarsLoose = z.infer<typeof sandboxHostSidecarsLooseSchema>

export const sandboxBuilderCapabilitiesLooseSchema = builderCapabilitiesSchema
  .omit({ contractVersion: true })
  .extend({ contractVersion: z.number().int().positive().optional() })
export type SandboxBuilderCapabilitiesLoose = z.infer<typeof sandboxBuilderCapabilitiesLooseSchema>

// ═════════════════════════════ 纯判定（后端 / 前端共用） ═════════════════════════════

/**
 * 契约版本判定（**纯函数**）。
 *
 * · `expected=null`（`release.json` 不可用）或 `actual=null`（调不通 / 老 host 不报）⇒ `unknown`；
 * · `agent` 的期望是数组（一份 release 可服务多个 agent 契约版本）⇒ 命中任一即 `ok`；
 * · 其余三项是单值 ⇒ 相等才 `ok`。
 */
export function sandboxContractSkewVerdict(
  expected: number | readonly number[] | null | undefined,
  actual: number | null | undefined,
): SandboxContractSkewVerdict {
  if (expected === null || expected === undefined || actual === null || actual === undefined) return 'unknown'
  const allowed = typeof expected === 'number' ? [expected] : [...expected]
  return allowed.includes(actual) ? 'ok' : 'skew'
}

/**
 * egress revision 判定（**纯函数**）：`applied >= expected` 即 `ok`（host 比控制面新不算滞后），
 * `applied < expected` ⇒ `lagging` 并给出落后多少；任一侧为 `null` ⇒ `unknown`。
 */
export function sandboxEgressLag(expected: number | null | undefined, applied: number | null | undefined): {
  verdict: SandboxEgressLagVerdict
  lag: number | null
} {
  if (expected === null || expected === undefined || applied === null || applied === undefined) {
    return { verdict: 'unknown', lag: null }
  }
  if (applied >= expected) return { verdict: 'ok', lag: 0 }
  return { verdict: 'lagging', lag: expected - applied }
}

/** 控制面实现的契约版本（`release.json.contracts` 的对照项；正常是编译期常量） */
export function sandboxImplementedContracts(): z.infer<typeof releaseContractsSchema> {
  return {
    agent: [...SANDBOX_CONTRACTS.agent],
    sandboxSpec: SANDBOX_CONTRACTS.sandboxSpec,
    hostApi: SANDBOX_CONTRACTS.hostApi,
    buildApi: SANDBOX_CONTRACTS.buildApi,
  }
}

// ═════════════════════════════ 契约偏斜 ═════════════════════════════

/** 控制面期望（`release.json.contracts`）与实现（编译期常量）同形 */
export const sandboxContractVersionsSchema = releaseContractsSchema
export type SandboxContractVersions = z.infer<typeof sandboxContractVersionsSchema>

export const sandboxContractHostItemSchema = z.object({
  hostId: z.string().trim().min(1).max(120),
  /** 心跳仍在 `3 × 心跳` 内（离线 host 的实报一定是 unknown） */
  online: z.boolean(),
  /** host 实报的 `contractVersion`（= hostApi）；`null` = 调不通 / 不报（unknown） */
  actual: z.number().int().positive().nullable(),
  verdict: z.enum(SANDBOX_CONTRACT_SKEW_VERDICTS),
  /** 读不到时的原因（给人看；`null` = 正常） */
  error: z.string().max(400).nullable(),
})
export type SandboxContractHostItem = z.infer<typeof sandboxContractHostItemSchema>

export const sandboxContractBuilderItemSchema = z.object({
  builderId: z.string().trim().min(1).max(200),
  /** capabilities 调得通 = 在线；离线仍是"配置了但这台没应答" */
  online: z.boolean(),
  /** builder 实报的 `contractVersion`（= buildApi）；`null` = 调不通 / 不报（unknown） */
  actual: z.number().int().positive().nullable(),
  verdict: z.enum(SANDBOX_CONTRACT_SKEW_VERDICTS),
  error: z.string().max(400).nullable(),
})
export type SandboxContractBuilderItem = z.infer<typeof sandboxContractBuilderItemSchema>

export const sandboxContractsViewSchema = z.object({
  /** `false` = 控制面没有可读的 `release.json` ⇒ 无法比对（不是全部偏斜） */
  available: z.boolean(),
  error: z.string().max(400).nullable(),
  expected: sandboxContractVersionsSchema.nullable(),
  implemented: sandboxContractVersionsSchema,
  hosts: z.array(sandboxContractHostItemSchema),
  builders: z.array(sandboxContractBuilderItemSchema),
  /** host + builder 中判定为 skew / unknown 的数量 */
  skewCount: z.number().int().nonnegative(),
  unknownCount: z.number().int().nonnegative(),
})
export type SandboxContractsView = z.infer<typeof sandboxContractsViewSchema>

// ═════════════════════════════ host 容量与队列 ═════════════════════════════

export const sandboxCapacityHostItemSchema = z.object({
  hostId: z.string().trim().min(1).max(120),
  /** 心跳仍在 `3 × 心跳` 内（与列表 `current` 同一条判据） */
  online: z.boolean(),
  ready: z.boolean(),
  /** `ready=false` 的注册值明细（与离线分开显示） */
  detail: z.string().max(200).nullable(),
  drained: z.boolean(),
  slotsUsed: z.number().int().nonnegative(),
  slotsTotal: z.number().int().nonnegative(),
  queueDepth: z.number().int().nonnegative(),
  /** 以下三项来自实时 `GET /host/health`；`null` = 读不到（**不是 0**） */
  containers: z.number().int().nonnegative().nullable(),
  diskUsedBytes: z.number().int().nonnegative().nullable(),
  diskFreeBytes: z.number().int().nonnegative().nullable(),
  /** health 读取失败原因（心跳超时的 host 不发起调用，记 `heartbeat-stale`） */
  error: z.string().max(400).nullable(),
})
export type SandboxCapacityHostItem = z.infer<typeof sandboxCapacityHostItemSchema>

export const sandboxCapacitySummarySchema = z.object({
  hostCount: z.number().int().nonnegative(),
  online: z.number().int().nonnegative(),
  offline: z.number().int().nonnegative(),
  notReady: z.number().int().nonnegative(),
  drained: z.number().int().nonnegative(),
  slotsUsed: z.number().int().nonnegative(),
  slotsTotal: z.number().int().nonnegative(),
  queueDepth: z.number().int().nonnegative(),
})
export type SandboxCapacitySummary = z.infer<typeof sandboxCapacitySummarySchema>

export const sandboxCapacityViewSchema = z.object({
  hosts: z.array(sandboxCapacityHostItemSchema),
  summary: sandboxCapacitySummarySchema,
  /** 读 `sandbox:host:*` 注册表失败的原因（非 `null` 时 `hosts` 为空，**不是"没有 host"**） */
  error: z.string().max(400).nullable(),
})
export type SandboxCapacityView = z.infer<typeof sandboxCapacityViewSchema>

// ═════════════════════════════ egress 策略滞后 ═════════════════════════════

export const sandboxEgressHostItemSchema = z.object({
  hostId: z.string().trim().min(1).max(120),
  /** 控制面当前 revision；`null` = 本进程还没下发过（不知道别的副本推到了哪） */
  expectedRevision: z.number().int().nonnegative().nullable(),
  /** host 实报的 `health.egressRevision`；`null` = 老 host 不返回 / 读不到 */
  appliedRevision: z.number().int().nonnegative().nullable(),
  /** `lagging` 时 = expected - applied；否则 `null` */
  lag: z.number().int().nonnegative().nullable(),
  verdict: z.enum(SANDBOX_EGRESS_LAG_VERDICTS),
  /** 沿用 `GET /host/sidecars` 的 egress 侧车状态；读不到 = `unknown` */
  sidecarStatus: z.enum(hostSidecarStatuses),
  sidecarDetail: z.string().max(200).nullable(),
  error: z.string().max(400).nullable(),
})
export type SandboxEgressHostItem = z.infer<typeof sandboxEgressHostItemSchema>

export const sandboxEgressViewSchema = z.object({
  expectedRevision: z.number().int().nonnegative().nullable(),
  /** 本进程最近一次下发时刻（毫秒）；`null` = 还没推过 */
  pushedAt: z.number().int().positive().nullable(),
  hosts: z.array(sandboxEgressHostItemSchema),
  okCount: z.number().int().nonnegative(),
  laggingCount: z.number().int().nonnegative(),
  unknownCount: z.number().int().nonnegative(),
})
export type SandboxEgressView = z.infer<typeof sandboxEgressViewSchema>

// ═════════════════════════════ 构建审计 ═════════════════════════════

export const sandboxBuildAuditJobSchema = z.object({
  id: z.string().trim().min(1).max(64),
  variant: z.string().trim().min(1).max(200),
  label: z.string().trim().min(1).max(200),
  status: z.enum(SANDBOX_BUILD_AUDIT_STATUSES),
  /** DB 里的阶段字符串（不强绑枚举：老任务可能留着旧阶段名） */
  phase: z.string().trim().min(1).max(40),
  progress: z.number().min(0).max(1),
  builderId: z.string().trim().min(1).max(200),
  platforms: z.array(z.string()),
  /** `null` = 还没产出镜像（失败 / 运行中） */
  imageDigest: z.string().trim().min(1).max(120).nullable(),
  partial: z.boolean(),
  /** 失败原因（截断；`null` = 无） */
  error: z.string().max(2000).nullable(),
  createdAt: z.number().int().positive(),
  startedAt: z.number().int().positive().nullable(),
  finishedAt: z.number().int().positive().nullable(),
})
export type SandboxBuildAuditJob = z.infer<typeof sandboxBuildAuditJobSchema>

export const sandboxBuildAuditSummarySchema = z.object({
  windowHours: z.number().int().positive(),
  limit: z.number().int().positive(),
  queued: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  canceled: z.number().int().nonnegative(),
  /** 计入平均耗时的样本数（只算 `startedAt` / `finishedAt` 都有的成功任务） */
  durationSamples: z.number().int().nonnegative(),
  averageSuccessMs: z.number().int().nonnegative().nullable(),
})
export type SandboxBuildAuditSummary = z.infer<typeof sandboxBuildAuditSummarySchema>

export const sandboxBuildAuditViewSchema = z.object({
  jobs: z.array(sandboxBuildAuditJobSchema),
  summary: sandboxBuildAuditSummarySchema,
  /** 读 `build_jobs` 失败的原因（非 `null` 时 `jobs` 为空） */
  error: z.string().max(400).nullable(),
})
export type SandboxBuildAuditView = z.infer<typeof sandboxBuildAuditViewSchema>

/**
 * 构建审计汇总（**纯函数**，后端与页面共用同一份口径）。
 *
 * · 只看 `[now - windowHours, now]` 内创建的任务；按 `createdAt` 倒序截断到 `limit`；
 * · 平均成功耗时只统计 `status=succeeded` 且 `startedAt` / `finishedAt` 都非空、后者 ≥ 前者的任务；
 * · `queued` 是 DB 里尚未开跑的状态（`running` 才是 builder 已接活）。
 */
export function sandboxBuildAuditSummary(
  jobs: readonly SandboxBuildAuditJob[],
  options: { now: number; windowHours?: number; limit?: number },
): SandboxBuildAuditSummary {
  const windowHours = options.windowHours ?? SANDBOX_BUILD_AUDIT_WINDOW_HOURS
  const limit = options.limit ?? SANDBOX_BUILD_AUDIT_DEFAULT_LIMIT
  const since = options.now - windowHours * 60 * 60 * 1000
  const selected = [...jobs]
    .filter((job) => job.createdAt >= since && job.createdAt <= options.now)
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, limit)

  const summary: SandboxBuildAuditSummary = {
    windowHours,
    limit,
    queued: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    canceled: 0,
    durationSamples: 0,
    averageSuccessMs: null,
  }
  let totalDuration = 0
  for (const job of selected) {
    summary[job.status] += 1
    if (job.status !== 'succeeded') continue
    if (job.startedAt === null || job.finishedAt === null) continue
    if (job.finishedAt < job.startedAt) continue
    totalDuration += job.finishedAt - job.startedAt
    summary.durationSamples += 1
  }
  if (summary.durationSamples > 0) {
    summary.averageSuccessMs = Math.round(totalDuration / summary.durationSamples)
  }
  return summary
}

// ═════════════════════════════ 制品 GC（可选加分项） ═════════════════════════════

/** f-1 周期清理器的进程内读数（**只展示**；不是新契约，也不触发清理） */
export const sandboxArtifactGcViewSchema = z.object({
  running: z.boolean(),
  intervalSec: z.number().int().nonnegative(),
  /** 本进程最近一轮的开始时刻（毫秒）；`null` = 还没跑过 */
  lastRunAt: z.number().int().positive().nullable(),
})
export type SandboxArtifactGcView = z.infer<typeof sandboxArtifactGcViewSchema>

// ═════════════════════════════ 聚合结果 ═════════════════════════════

/** `GET /api/admin/sandbox/observability` 的 `data`（四块各自可失败，单块失败不拖垮整页） */
export const sandboxObservabilityResultSchema = z.object({
  /** 聚合快照的生成时刻（毫秒） */
  generatedAt: z.number().int().positive(),
  /** 进程内缓存 TTL（秒）；`0` = 未缓存 */
  cacheTtlSec: z.number().int().nonnegative(),
  contracts: sandboxContractsViewSchema,
  capacity: sandboxCapacityViewSchema,
  egress: sandboxEgressViewSchema,
  buildAudit: sandboxBuildAuditViewSchema,
  artifactGc: sandboxArtifactGcViewSchema.nullable(),
})
export type SandboxObservabilityResult = z.infer<typeof sandboxObservabilityResultSchema>