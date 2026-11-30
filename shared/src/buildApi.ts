/**
 * Build API 契约（`sandbox-builder` 的签名 HTTP API；P1-25a-1 / c-1 共用）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §7.1–§7.4（为什么需要 builder / 流程 / 构建 API / 前端语义）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 这一份存在的理由：幂等键错一位，catalog 就写错一行
 * ─────────────────────────────────────────────────────────────────────
 * 设计稿 §7.3 的幂等键是 **`variant + baseDigest + buildContextDigest + builderProfileDigest`**：
 *   · **`platform` 不进键**（平台覆盖写在 `release.json.platforms`，变了就是整体重建）；
 *   · **`builderProfileDigest` 必须进键**（源配置不同的 builder 产出不同 digest，共用 job 会把错 digest
 *     写进 catalog）；
 *   · 归属键是 **`(userId, agentId)`**，`conversationId` 可空、**不进幂等键**（新会话在构建成功前不存在）。
 * 这几个"进 / 不进"是本文件 {@link buildIdempotencyKey} 与 {@link buildJobOwner} 的全部意义 ——
 * 控制面（选 builder 前算键抢 `build:lock`）与 builder（去重）两边都调它，不许各拼一遍。
 *
 * ⚠️ 本文件**零 IO**；builder 不连 PG（任务持久化在控制面 `build_jobs`），所以这里的形状是
 *    控制面 ↔ builder 之间**唯一**的交换面。
 */

import { z } from 'zod'

import { containerDigestSchema, SANDBOX_CONTRACTS } from './sandboxSpec.js'
import { releasePlatformSchema, sandboxHostMatchesPlatform } from './artifactCatalog.js'
import { SANDBOX_RUNTIME_LANGUAGES, sandboxComponentsArg, sandboxVariantIdFromSelection } from './runtime.js'

/** Build API 的契约版本（进 `release.json.contracts.buildApi`） */
export const BUILD_API_CONTRACT_VERSION = SANDBOX_CONTRACTS.buildApi

/** 路径表（**唯一一份**；控制面 `builderClient.ts` 与 builder 路由注册都用它） */
export const BUILD_API_ROUTES = Object.freeze({
  createRuntimeBuild: '/builder/build/runtime',
  jobSnapshot: '/builder/build/jobs/:id',
  jobLogs: '/builder/build/jobs/:id/logs',
  jobCancel: '/builder/build/jobs/:id/cancel',
  capabilities: '/builder/capabilities',
})
export type BuildApiRoute = (typeof BUILD_API_ROUTES)[keyof typeof BUILD_API_ROUTES]

// ═════════════════════════════ 幂等键 / 归属 ═════════════════════════════

/**
 * 一个选择项（语言 + 版本）—— 与 `runtime.ts#SandboxRuntimeSelection` 同形，但**在契约边界重新校验**。
 * ⚠️ 版本**不得含 `-`**（会与变体 id 的分隔符冲突，见 `runtime.ts` 文件头）。
 */
export const buildComponentSchema = z.object({
  language: z.enum(SANDBOX_RUNTIME_LANGUAGES),
  version: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .refine((value) => !value.includes('-'), { message: 'version must not contain "-"' }),
})
export type BuildComponent = z.infer<typeof buildComponentSchema>

/**
 * 幂等键的四段（**逐段显式**，不拼一个字符串让调用方各拼各的）。
 *
 * @param variant 规范化变体 id（`runtime.ts#sandboxVariantIdFromSelection`）
 * @param baseDigest 当前 `release.json.sandbox.base.digest`
 * @param buildContextDigest runtime 构建上下文的摘要（**不含目标平台**，§5.2）
 * @param builderProfileDigest builder 自报的源配置摘要（§7.3）
 */
export interface BuildIdempotencyInput {
  variant: string
  baseDigest: string
  buildContextDigest: string
  builderProfileDigest: string
}

/**
 * 幂等键（**唯一构造**）：`{variant}|{hex(base)}|{hex(ctx)}|{profile}`。
 *
 * 用 `|` 而不是 `:` 分隔：`sha256:<hex>` 自带 `:`，混用会让"按 `:` 反解"出现歧义
 * （键本身不需要反解，但排障时要能一眼断词）。
 */
export function buildIdempotencyKey(input: BuildIdempotencyInput): string {
  return [input.variant, segment(input.baseDigest), segment(input.buildContextDigest), input.builderProfileDigest].join('|')
}

function segment(value: string): string {
  const trimmed = value.trim()
  return trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed
}

/**
 * `build_jobs` 的**归属键**（§7.2 注：`conversationId` 可空、仅审计，不进幂等键）。
 *
 * @returns 归属字符串 `{userId}|{agentId}` —— DB 侧用两列存，这里只给"唯一判据"的形态，
 *          好让"两个 job 是不是同一个人的同一个 Agent"在纯函数层就能断言。
 */
export function buildJobOwner(input: { userId: string; agentId: string }): string {
  return `${input.userId}|${input.agentId}`
}

/**
 * 平台覆盖判定（**控制面与 builder 共用一份**）。
 *
 * `request.platforms` = 控制面从 `release.json.platforms` 抄来的"本次要覆盖的全平台"；
 * `capabilities.platforms` = builder **如实上报**的本机能构建 / push 的平台。两者求交：
 *   · 交为空 ⇒ 这台 builder 不能接这个 job（控制面应另选一台，builder 回 409 `platforms-uncovered`）；
 *   · 交是子集 ⇒ 本次构建**只登记 `partial`**（不进 `current`，只能给匹配平台的 host 用，设计稿 §5.2 / §12）。
 *
 * ⚠️ 平台匹配与 host 的同一口径（`sandboxHostMatchesPlatform`：`linux/arm64` 匹配 `linux/arm64/v8`），
 *    否则"builder 说支持 arm64、控制面说请求 arm64/v8"会在两边各判一次、结论相反。
 * ⚠️ `platforms` **不进幂等键**（见 {@link buildIdempotencyKey}）：覆盖变化整体重建，不是新 key。
 */
export function builderPlatformCoverage(input: {
  requested: readonly string[]
  supported: readonly string[]
}): { covered: string[]; missing: string[]; partial: boolean } {
  const covered = input.requested.filter((platform) => input.supported.some((supported) => sandboxHostMatchesPlatform([platform], supported)))
  const missing = input.requested.filter((platform) => !covered.includes(platform))
  return { covered, missing, partial: missing.length > 0 }
}

/**
 * 构建请求与 builder 自身事实的**逐项核对**（控制面算键、builder 复核共用一份）。
 *
 * | 顺序 | 判据 | 为什么在 builder 侧而不是控制面 |
 * |---|---|---|
 * | ① | `components` 规范化后必须逐字等于 `variant` | 否则会拿 A 变体的 key 建出 B 变体镜像，catalog 写错行 |
 * | ② | 请求里的 `builderProfileDigest` 必须等于本机 `capabilities.profileDigest` | 控制面可能选错 builder（源配置漂移 ⇒ 同键不同 digest） |
 * | ③ | 请求里的 `buildContextDigest` 必须等于本机 runtime 构建上下文摘要 | 构建脚本变了就必须产生新 key，旧镜像才不会被"同键"复用 |
 * | ④ | 请求里的 `idempotencyKey` 必须等于按四段重算的值 | 防止调用方各拼一遍（少一段、写成别的分隔符） |
 *
 * builder 只**比较**不"相信"：任一不一致都明确拒收，绝不"按请求的 key 建一个别的东西"。
 */
export type BuilderRequestVerdict =
  | { ok: true; idempotencyKey: string }
  | {
      ok: false
      reason: 'variant-mismatch' | 'profile-mismatch' | 'context-mismatch' | 'idempotency-key-mismatch'
      expected: string
      actual: string
    }

export function builderRequestVerdict(input: {
  request: Pick<BuilderBuildRequest, 'variant' | 'components' | 'baseDigest' | 'buildContextDigest' | 'builderProfileDigest' | 'idempotencyKey'>
  /** 本机 `capabilities.profileDigest` */
  profileDigest: string
  /** 本机 runtime 构建上下文摘要 */
  buildContextDigest: string
}): BuilderRequestVerdict {
  const normalizedVariant = sandboxVariantIdFromSelection(input.request.components)
  if (normalizedVariant !== input.request.variant) {
    return { ok: false, reason: 'variant-mismatch', expected: normalizedVariant, actual: input.request.variant }
  }
  if (input.request.builderProfileDigest !== input.profileDigest) {
    return { ok: false, reason: 'profile-mismatch', expected: input.profileDigest, actual: input.request.builderProfileDigest }
  }
  if (input.request.buildContextDigest !== input.buildContextDigest) {
    return { ok: false, reason: 'context-mismatch', expected: input.buildContextDigest, actual: input.request.buildContextDigest }
  }
  const expected = buildIdempotencyKey({
    variant: input.request.variant,
    baseDigest: input.request.baseDigest,
    buildContextDigest: input.request.buildContextDigest,
    builderProfileDigest: input.request.builderProfileDigest,
  })
  if (expected !== input.request.idempotencyKey) {
    return { ok: false, reason: 'idempotency-key-mismatch', expected, actual: input.request.idempotencyKey }
  }
  return { ok: true, idempotencyKey: expected }
}

/** 构建上下文摘要的计算口径（builder 侧实现、release/CI 也可复用同一段说明） */
export const BUILD_CONTEXT_DIGEST_ALGORITHM = 'sorted-relative-path + mode + file-bytes'

/**
 * 把 `COMPONENTS` 的构造固定在这里（builder 与 `runtime/Dockerfile` 的唯一交换面）。
 * 直接透传 `runtime.ts#sandboxComponentsArg`，不让 builder 自己拼 `lang=ver,…`。
 */
export function builderComponentsArg(request: Pick<BuilderBuildRequest, 'components'>): string {
  return sandboxComponentsArg(request.components)
}

// ═════════════════════════════ 启动构建 ═════════════════════════════

/**
 * `POST /builder/build/runtime`（§7.3）—— 控制面 → builder。
 *
 * ⚠️ **builder 不做业务编排**：`userId/agentId/conversationId` 只做审计与限流回传，
 *    builder 不据此判权限（权限已在控制面判过；用户不直连 builder）。
 */
export const builderBuildRequestSchema = z.object({
  contractVersion: z.literal(BUILD_API_CONTRACT_VERSION),
  /** 控制面生成的幂等键（= {@link buildIdempotencyKey}；builder 只比较，不重算） */
  idempotencyKey: z.string().trim().min(1).max(512),
  variant: z.string().trim().min(1).max(200),
  components: z.array(buildComponentSchema).max(8),
  /** 构建基线（`FROM base@sha256`；digest-only） */
  baseDigest: containerDigestSchema,
  buildContextDigest: containerDigestSchema,
  builderProfileDigest: z.string().trim().min(1).max(200),
  /** 本次要在哪些平台 push manifest list（= `release.json.platforms`；**不进幂等键**） */
  platforms: z.array(releasePlatformSchema).min(1),
  /** 推送目标仓库（`{repo}@{digest}`；缺省 = builder 自己的默认仓库） */
  repo: z.string().trim().min(1).max(255).optional(),
  /** 审计用（不参与判据） */
  audit: z
    .object({
      userId: z.string().trim().min(1),
      agentId: z.string().trim().min(1),
      conversationId: z.string().trim().min(1).nullable(),
    })
    .optional(),
})
export type BuilderBuildRequest = z.infer<typeof builderBuildRequestSchema>

/** 构建阶段（`runtime.ts#SANDBOX_BUILD_PHASES` 同集合；builder 端到端多一个 push 步骤） */
export const BUILDER_BUILD_PHASES = ['queued', 'preparing', 'apt', 'language', 'verifying', 'push', 'done'] as const
export type BuilderBuildPhase = (typeof BUILDER_BUILD_PHASES)[number]

/** 构建结局 */
export const BUILDER_BUILD_STATES = ['queued', 'running', 'succeeded', 'failed', 'canceled'] as const
export type BuilderBuildState = (typeof BUILDER_BUILD_STATES)[number]

/**
 * 快照（`GET /builder/build/jobs/:id`）。控制面把它**转写**进 `build_jobs` + `build:job:*` 缓存，
 * 前端看到的是 `runtime.ts#sandboxBuildJobSchema` —— 两份形状不同是刻意的：builder 那份带
 * `digest` / `platforms` 这些 catalog 需要的字段，前端不需要。
 */
export const builderJobSnapshotSchema = z.object({
  contractVersion: z.literal(BUILD_API_CONTRACT_VERSION),
  buildId: z.string().trim().min(1),
  idempotencyKey: z.string().trim().min(1),
  builderId: z.string().trim().min(1),
  variant: z.string().trim().min(1),
  state: z.enum(BUILDER_BUILD_STATES),
  phase: z.enum(BUILDER_BUILD_PHASES),
  detail: z.string().nullable(),
  /** 进度 0..1（只增不减；仅用于观感） */
  progress: z.number().min(0).max(1),
  /** 日志尾（截断；完整日志走 `jobLogs` 流） */
  logTail: z.string(),
  /** 成功后的 manifest list **top digest**（单一平台只有 `partial` 时也回） */
  digest: containerDigestSchema.nullable(),
  /** 本次实际覆盖的平台 */
  platforms: z.array(releasePlatformSchema),
  /** `partial` = 只覆盖了 `platforms` 的子集（不进 `current`，只能给匹配平台的 host 用） */
  partial: z.boolean(),
  /** 失败原因（`state=failed` 时非空） */
  error: z.string().nullable(),
  startedAt: z.number().int().positive().nullable(),
  finishedAt: z.number().int().positive().nullable(),
})
export type BuilderJobSnapshot = z.infer<typeof builderJobSnapshotSchema>

/** 启动响应 = 快照（同 `runtime.ts#startSandboxBuildResultSchema` 的思路：立刻回带当前状态） */
export const builderBuildResultSchema = builderJobSnapshotSchema
export type BuilderBuildResult = z.infer<typeof builderBuildResultSchema>

/** `GET /builder/capabilities`（§7.3：在线 / 并发 / 支持的包源 / `profileDigest`） */
export const builderCapabilitiesSchema = z.object({
  contractVersion: z.literal(BUILD_API_CONTRACT_VERSION),
  builderId: z.string().trim().min(1),
  version: z.string().trim().min(1),
  /** 自报的源配置摘要（控制面**必须**把它算进幂等键） */
  profileDigest: z.string().trim().min(1).max(200),
  /**
   * 本机 runtime 构建上下文摘要（P1-25c-1 的附加字段；控制面算幂等键时要它：
   * c-2 先选 builder、再拿这份摘要算 `buildContextDigest`。老 builder 没有 ⇒ 控制面回退到
   * "让 builder 自己核对"或拒绝该台）。
   */
  buildContextDigest: containerDigestSchema.optional(),
  /** 本 builder 的 docker 真正能构建 / push 的平台（如实上报；单平台 ⇒ 控制面只登记 `partial`） */
  platforms: z.array(releasePlatformSchema).min(1),
  /** 并发上限与当前占用（builder 串行或有限并发，§7.3） */
  maxConcurrency: z.number().int().positive(),
  running: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  /** 包源摘要（人看；不参与判据 —— 判据是 `profileDigest`） */
  sources: z.record(z.string(), z.string()).optional(),
})
export type BuilderCapabilities = z.infer<typeof builderCapabilitiesSchema>

/** `POST /builder/build/jobs/:id/cancel` 的 `data` */
export const builderCancelResultSchema = z.object({
  contractVersion: z.literal(BUILD_API_CONTRACT_VERSION),
  buildId: z.string().trim().min(1),
  /** `true` = 这次请求真的取消了在跑的构建；`false` = 已经结束（幂等，不算错） */
  canceled: z.boolean(),
})
export type BuilderCancelResult = z.infer<typeof builderCancelResultSchema>
