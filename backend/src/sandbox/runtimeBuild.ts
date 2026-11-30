/**
 * runtime 按需构建的**控制面编排**（P1-25c-2；v1 的 P1-17a 路径改为 builder 客户端）。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §7.2（流程）/ §7.3（Build API / 幂等键 / profile）
 *       / §5.2（runtime 分桶 / base 升级失效 / release 桶优先）与实施计划 P1-25c-2。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 与 v1 的根本差别
 * ─────────────────────────────────────────────────────────────────────
 *   ① **节点不 build**：这里不再 spawn `docker build`，而是签名调用 `sandbox-builder`；
 *   ② **先选 builder、再算键、再抢 `build:lock`**：`buildContextDigest` / `profileDigest` 都来自
 *      builder 的 `capabilities`，同一 (variant, base) 在**不同 profile** 的 builder 上是不同 key；
 *   ③ **DB 是任务权威**：`build_jobs` 记归属 `(userId, agentId)`、进度、日志尾、结局；Redis
 *      `build:job:{id}` 只是缓存视图 —— 任何控制面副本都能轮询 / 取消（不再"任务只在发起进程"）；
 *   ④ **成功写 `sandbox_runtimes` 桶**：`partial` 只进 `partial`；base 升级把旧桶标记 `superseded`。
 *
 * ⚠️ 保留 `interpretBuildLine`（nodeBootstrap 的 `sandbox-build.mjs` 进度解析仍用它）——
 *    它不是构建编排的一部分，只是"docker build 输出 → 阶段/百分比"的纯函数。
 */

import { randomUUID } from 'node:crypto'

import {
  appMsg,
  BUILD_API_CONTRACT_VERSION,
  builderPlatformCoverage,
  buildIdempotencyKey,
  buildJobKey,
  buildLockKey,
  isSandboxHostRegistrationCurrent,
  SANDBOX_BUILD_PHASES,
  sandboxBuildJobSchema,
  sandboxHostMatchesPlatform,
  sandboxVariantIdFromSelection,
  sandboxVariantLabel,
  type BuilderJobSnapshot,
  type SandboxBuildJob,
  type SandboxBuildPhase,
  type SandboxBuildStatus,
  type SandboxRuntimeSelection,
} from '@doubulea/shared'

import { config, type SandboxBuilderTargetConfig } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { getPrisma, Prisma } from '../infra/prisma.js'
import { ensureRedisConnected } from '../infra/redis.js'
import {
  BuilderCallError,
  cancelBuilderJob,
  createBuilderBuild,
  getBuilderJob,
  getBuilderLogs,
  hasConfiguredBuilder,
  listOnlineBuilders,
  type OnlineBuilder,
} from './builderClient.js'
import { loadSandboxCatalog } from './catalog.js'
import { listHostTargetsSafe, pullArtifactOnHost } from './hostClient.js'
import { listSandboxHostDrainIds } from '../services/sandboxHost.service.js'
import { readRuntimeRow, retireStaleBaseBuckets, writeRuntimeRow } from './runtimeCatalog.js'

/** 单条构建任务在 Redis 缓存视图里的保留期（DB 行的保留策略由运维 / GC 决定） */
const EPHEMERAL_JOB_RETENTION_MS = 10 * 60 * 1000

// ═════════════════════════════ 纯判据（回归直接断言）═════════════════════════

/** 候选 builder 的**最小投影**（来自 `capabilities`；`buildContextDigest` 可选 = 老 builder） */
export interface BuilderCandidate {
  builderId: string
  builderUrl: string
  profileDigest: string
  buildContextDigest?: string
  platforms: readonly string[]
  maxConcurrency: number
  running: number
  queued: number
}

/** 选中的 builder + 平台覆盖结论（`partial` = 只覆盖请求平台的子集） */
export interface BuilderChoice {
  candidate: BuilderCandidate
  coveredPlatforms: string[]
  missingPlatforms: string[]
  partial: boolean
}

/**
 * 选 builder：**全平台覆盖优先 → 上次用过的同台优先 → 负载低优先 → 队短优先 → id 稳定**。
 *
 * `preferredBuilderId` 让同 variant 尽量留在同一台（保住 apt/pip/npm 缓存，设计稿 §7.3）；
 * 它只是**偏好**：那台离线或覆盖不足时仍可选别的。
 *
 * ⚠️ 没有 `buildContextDigest` 的 builder 被**过滤掉**：控制面算不出幂等键，调用它只会得到
 *    `context-mismatch`（与其把错误留给 builder，不如明确另选一台 / 报错）。
 */
export function rankBuilderCandidates(
  candidates: readonly BuilderCandidate[],
  requestedPlatforms: readonly string[],
  preferredBuilderId?: string,
): BuilderChoice[] {
  const ranked = candidates
    .filter((candidate) => candidate.buildContextDigest !== undefined && candidate.buildContextDigest.trim() !== '')
    .map((candidate) => {
      const coverage = builderPlatformCoverage({ requested: requestedPlatforms, supported: candidate.platforms })
      return {
        candidate,
        coveredPlatforms: coverage.covered,
        missingPlatforms: coverage.missing,
        partial: coverage.partial,
      } satisfies BuilderChoice
    })
    .filter((choice) => choice.coveredPlatforms.length > 0)
  return ranked.sort((left, right) => {
    if (left.partial !== right.partial) return left.partial ? 1 : -1
    const preferred = (choice: BuilderChoice): number => (choice.candidate.builderId === preferredBuilderId ? 0 : 1)
    if (preferred(left) !== preferred(right)) return preferred(left) - preferred(right)
    const load = (choice: BuilderChoice): number =>
      (choice.candidate.running + choice.candidate.queued) / Math.max(1, choice.candidate.maxConcurrency)
    if (load(left) !== load(right)) return load(left) - load(right)
    if (left.candidate.queued !== right.candidate.queued) return left.candidate.queued - right.candidate.queued
    return left.candidate.builderId.localeCompare(right.candidate.builderId)
  })
}

/** `capabilities` → 纯候选（导出给回归构造；避免把 zod 对象带进排序判据） */
export function toBuilderCandidate(builder: OnlineBuilder): BuilderCandidate {
  return {
    builderId: builder.builderId,
    builderUrl: builder.builderUrl,
    profileDigest: builder.capabilities.profileDigest,
    ...(builder.capabilities.buildContextDigest === undefined
      ? {}
      : { buildContextDigest: builder.capabilities.buildContextDigest }),
    platforms: [...builder.capabilities.platforms],
    maxConcurrency: builder.capabilities.maxConcurrency,
    running: builder.capabilities.running,
    queued: builder.capabilities.queued,
  }
}

/** DB 行（只取本模块用到的列；不引生成类型，避免 `prisma generate` 未跑时脚本无法加载） */
export interface BuildJobRow {
  id: string
  userId: string
  agentId: string
  conversationId: string | null
  originInstanceId: string | null
  variant: string
  label: string
  components: unknown
  idempotencyKey: string
  baseDigest: string
  buildContextDigest: string
  builderProfileDigest: string
  platforms: string[]
  builderId: string
  builderJobId: string | null
  status: string
  phase: string
  detail: string | null
  progress: number
  logTail: string
  error: string | null
  imageDigest: string | null
  platformsCovered: string[]
  partial: boolean
  startedAt: bigint | null
  finishedAt: bigint | null
}

const DB_TO_JOB_STATUS: Readonly<Record<string, SandboxBuildStatus>> = {
  QUEUED: 'running',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  CANCELED: 'canceled',
}

const JOB_STATUS_TO_DB = {
  running: 'RUNNING',
  succeeded: 'SUCCEEDED',
  failed: 'FAILED',
  canceled: 'CANCELED',
} as const

/** DB 行 → 前端快照（`sandboxBuildJobSchema` 的同形对象） */
export function buildJobSnapshotOf(row: BuildJobRow, now: number = Date.now()): SandboxBuildJob {
  const status = DB_TO_JOB_STATUS[row.status]
  if (status === undefined) throw new Error(`build_jobs.status 取值不在契约内：${row.status}`)
  const phase = (SANDBOX_BUILD_PHASES as readonly string[]).includes(row.phase)
    ? (row.phase as SandboxBuildPhase)
    : status === 'succeeded'
      ? 'done'
      : 'queued'
  const startedAt = row.startedAt === null ? null : Number(row.startedAt)
  const finishedAt = row.finishedAt === null ? null : Number(row.finishedAt)
  const durationMs = startedAt === null ? 0 : Math.max(0, (finishedAt ?? now) - startedAt)
  return {
    buildId: row.id,
    // P1-25c-2：任务在 DB 全局持有，不再钉在某台后端进程；旧前端据此走不带实例的路径。
    instanceId: null,
    variant: row.variant,
    label: row.label,
    status,
    phase,
    detail: row.detail,
    progress: row.progress,
    log: row.logTail,
    image: row.imageDigest === null ? null : `${config.sandbox.runtimeRepo}@${row.imageDigest}`,
    error: row.error,
    durationMs,
  }
}

/** `status=partial` 的桶只覆盖子集；否则 `current`（设计稿 §5.2） */
export function runtimeStatusOf(snapshot: BuilderJobSnapshot): 'current' | 'partial' {
  return snapshot.partial || snapshot.platforms.length === 0 ? 'partial' : 'current'
}

// ═════════════════════════════ 立即可见 / 数据库 ═════════════════════════════

/** "还没落库就失败"的快照（选不到 builder / catalog 不可读）；仍可被前端轮询到 */
const ephemeralJobs = new Map<string, SandboxBuildJob>()
const ephemeralTimers = new Map<string, ReturnType<typeof setTimeout>>()

function keepEphemeral(job: SandboxBuildJob): SandboxBuildJob {
  ephemeralJobs.set(job.buildId, job)
  const existing = ephemeralTimers.get(job.buildId)
  if (existing !== undefined) clearTimeout(existing)
  const timer = setTimeout(() => {
    ephemeralJobs.delete(job.buildId)
    ephemeralTimers.delete(job.buildId)
  }, EPHEMERAL_JOB_RETENTION_MS)
  timer.unref?.()
  ephemeralTimers.set(job.buildId, timer)
  return job
}

async function settleImmediately(input: {
  variant: string
  label: string
  status: SandboxBuildStatus
  error: string | null
  log?: string
}): Promise<SandboxBuildJob> {
  const job = keepEphemeral({
    buildId: randomUUID(),
    instanceId: null,
    variant: input.variant,
    label: input.label,
    status: input.status,
    phase: input.status === 'succeeded' ? 'done' : 'queued',
    detail: null,
    progress: input.status === 'succeeded' ? 1 : 0,
    log: input.log ?? '',
    image: null,
    error: input.error,
    durationMs: 0,
  })
  await cacheSnapshot(job)
  return job
}

/** 把一份快照写进 `build:job:{id}`（失败只 warn；DB 未落库的失败快照也靠它跨副本可见） */
async function cacheSnapshot(job: SandboxBuildJob): Promise<void> {
  try {
    const redis = await ensureRedisConnected()
    await redis.set(buildJobKey(job.buildId), JSON.stringify(job), 'EX', config.sandbox.buildJobCacheTtlSec)
  } catch (error) {
    getLogger().warn({ err: error, buildId: job.buildId }, 'build:job 缓存写入失败')
  }
}

/** 读缓存视图（只在 DB 无行时用：例如"选不到 builder"的失败快照） */
async function readCachedJob(buildId: string): Promise<SandboxBuildJob | undefined> {
  try {
    const redis = await ensureRedisConnected()
    const raw = await redis.get(buildJobKey(buildId))
    if (raw === null) return undefined
    const parsed = sandboxBuildJobSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

async function findJob(buildId: string): Promise<BuildJobRow | undefined> {
  const row = await getPrisma().buildJob.findUnique({ where: { id: buildId } })
  return row === null ? undefined : (row as unknown as BuildJobRow)
}

async function findJobByKey(idempotencyKey: string): Promise<BuildJobRow | undefined> {
  const row = await getPrisma().buildJob.findUnique({ where: { idempotencyKey } })
  return row === null ? undefined : (row as unknown as BuildJobRow)
}

/** Prisma 唯一键冲突（并发写同键任务时的正常竞争，不是异常） */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002'
}

/** 写 DB 的**可变列**（`components` / 归属 / 幂等四段只在创建时写） */
async function persistJob(row: BuildJobRow): Promise<void> {
  await getPrisma().buildJob.update({
    where: { id: row.id },
    data: {
      builderId: row.builderId,
      builderJobId: row.builderJobId,
      status: row.status as never,
      phase: row.phase,
      detail: row.detail,
      progress: row.progress,
      logTail: row.logTail,
      error: row.error,
      imageDigest: row.imageDigest,
      platformsCovered: [...row.platformsCovered],
      partial: row.partial,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
    },
  })
  await syncJobCache(row)
}

/** Redis `build:job:{id}` 缓存视图（失败只 warn：DB 已成功，缓存是可重建的） */
async function syncJobCache(row: BuildJobRow): Promise<void> {
  try {
    const redis = await ensureRedisConnected()
    const snapshot = buildJobSnapshotOf(row)
    await redis.set(buildJobKey(row.id), JSON.stringify(snapshot), 'EX', config.sandbox.buildJobCacheTtlSec)
  } catch (error) {
    getLogger().warn({ err: error, buildId: row.id }, 'build:job 缓存写入失败（DB 已是权威）')
  }
}

function applyBuilderSnapshot(row: BuildJobRow, snapshot: BuilderJobSnapshot): { justFinished: boolean } {
  const nextStatus = JOB_STATUS_TO_DB[
    snapshot.state === 'queued' ? 'running' : snapshot.state
  ] ?? JOB_STATUS_TO_DB.running
  const justFinished = row.status !== nextStatus && (nextStatus === 'SUCCEEDED' || nextStatus === 'FAILED' || nextStatus === 'CANCELED')
  row.status = nextStatus
  row.phase = snapshot.phase
  row.detail = snapshot.detail
  row.progress = Math.max(row.progress, snapshot.progress)
  row.logTail = snapshot.logTail
  row.error = snapshot.error
  row.imageDigest = snapshot.digest
  row.platformsCovered = [...snapshot.platforms]
  row.partial = snapshot.partial
  if (snapshot.startedAt !== null) row.startedAt = BigInt(snapshot.startedAt)
  if (snapshot.finishedAt !== null) row.finishedAt = BigInt(snapshot.finishedAt)
  return { justFinished }
}

// ═════════════════════════════ 锁 ═════════════════════════════

type LockOutcome = { kind: 'acquired' } | { kind: 'busy'; buildId: string | undefined } | { kind: 'unavailable' }

async function acquireBuildLock(idempotencyKey: string, buildId: string): Promise<LockOutcome> {
  try {
    const redis = await ensureRedisConnected()
    const key = buildLockKey(idempotencyKey)
    const acquired = await redis.set(key, buildId, 'EX', config.sandbox.buildLockTtlSec, 'NX')
    if (acquired === 'OK') return { kind: 'acquired' }
    const existing = await redis.get(key)
    return { kind: 'busy', buildId: existing ?? undefined }
  } catch (error) {
    getLogger().warn({ err: error }, 'build:lock 不可用（Redis 故障）；退化为 DB 唯一键 + builder 去重')
    return { kind: 'unavailable' }
  }
}

async function releaseBuildLock(idempotencyKey: string, buildId: string): Promise<void> {
  try {
    const redis = await ensureRedisConnected()
    await redis.eval(
      'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',
      1,
      buildLockKey(idempotencyKey),
      buildId,
    )
  } catch (error) {
    getLogger().warn({ err: error, buildId }, 'build:lock 释放失败（TTL 会兜底）')
  }
}

// ═════════════════════════════ 对外 API ═════════════════════════════

/**
 * 能否**按需构建** = 至少配置了一台 builder 且 capabilities 调得通（设计稿 §7.4）。
 *
 * ⚠️ 不再看"本机有没有构建上下文"：那是 v1 的判据；v2 节点不 build。
 */
export async function canBuildSandboxRuntime(): Promise<boolean> {
  if (!hasConfiguredBuilder()) return false
  try {
    return (await listOnlineBuilders()).length > 0
  } catch (error) {
    getLogger().warn({ err: error }, 'builder capabilities 探测失败 ⇒ canBuild=false')
    return false
  }
}

export interface StartSandboxRuntimeBuildOptions {
  /** 旧前端带上来的目标实例：P1-25c-2 起**不再参与判据**（任务 Global；任意控制面副本都能轮询 / 取消） */
  expectedInstanceId?: string
  /** 归属键（路由必传；回归 / 脚本可省略为 `unknown`） */
  userId?: string
  agentId?: string
  conversationId?: string | null
}

/**
 * 启动一个构建任务（立刻返回快照；构建在 builder 上异步跑）。
 *
 * 顺序（设计稿 §7.2 第 2 步）：读 release catalog → 列出在线 builder → **选 builder** → 用它的
 * `profileDigest` / `buildContextDigest` 算完整幂等键 → 抢 `build:lock` → 写 `build_jobs` → 调 builder。
 */
export async function startSandboxRuntimeBuild(
  components: readonly SandboxRuntimeSelection[],
  options: StartSandboxRuntimeBuildOptions = {},
): Promise<SandboxBuildJob> {
  const variant = sandboxVariantIdFromSelection(components)
  const label = sandboxVariantLabel(variant)
  if (components.length > 0 && variant === 'none') {
    return settleImmediately({ variant, label, status: 'failed', error: appMsg('app.m352').text })
  }

  const catalog = await loadSandboxCatalog()
  if (!catalog.ok) {
    return settleImmediately({
      variant,
      label,
      status: 'failed',
      error: appMsg('app.m343', { p0: `${catalog.reason}: ${catalog.detail}` }).text,
    })
  }
  const baseDigest = catalog.catalog.base.digest
  const requestedPlatforms = [...catalog.catalog.manifest.platforms]
  // base 升级：旧 base 的桶整体失效（幂等；不等于删除 —— 已在跑的容器仍要靠行复用）
  await retireStaleBaseBuckets(baseDigest).catch((error: unknown) => {
    getLogger().warn({ err: error }, 'base 升级失效旧 runtime 桶失败（不影响本次构建）')
  })

  if (!hasConfiguredBuilder()) {
    return settleImmediately({ variant, label, status: 'failed', error: appMsg('app.m346').text })
  }
  const online = await listOnlineBuilders()
  if (online.length === 0) {
    return settleImmediately({ variant, label, status: 'failed', error: appMsg('app.m347').text })
  }

  // 同 variant 尽量留在上次的 builder（缓存亲和）；只在**同 profile** 有意义，故先按 profile 分组再偏好 id
  const preferred = await preferredBuilderForVariant(variant)
  const candidates = online.map(toBuilderCandidate)
  const withContext = candidates.filter((candidate) => candidate.buildContextDigest !== undefined && candidate.buildContextDigest !== '')
  if (withContext.length === 0) {
    return settleImmediately({
      variant,
      label,
      status: 'failed',
      error: appMsg('app.m348', { p0: candidates.map((candidate) => candidate.builderId).join(', ') }).text,
    })
  }
  const ranked = rankBuilderCandidates(candidates, requestedPlatforms, preferred)
  const chosen = ranked[0]
  if (chosen === undefined) {
    return settleImmediately({
      variant,
      label,
      status: 'failed',
      error: appMsg('app.m349', { p0: requestedPlatforms.join(', ') }).text,
    })
  }

  const idempotencyKey = buildIdempotencyKey({
    variant,
    baseDigest,
    buildContextDigest: chosen.candidate.buildContextDigest as string,
    builderProfileDigest: chosen.candidate.profileDigest,
  })

  // 同键已有任务：运行中 / 成功 ⇒ 复用；失败 / 取消 ⇒ 允许重试（重置同一行，幂等键唯一）
  const existing = await findJobByKey(idempotencyKey)
  if (existing !== undefined) {
    const existingStatus = DB_TO_JOB_STATUS[existing.status]
    if (existingStatus === 'succeeded') {
      // 崩溃窗口兜底：DB 已成功但进程在写桶前退出 ⇒ 这里幂等补写一次（同 digest 覆盖同桶）
      if (existing.imageDigest !== null) {
        await recordSuccessBucket(existing).catch((error: unknown) => {
          getLogger().warn({ err: error, buildId: existing.id }, '补写 runtime 桶失败（不影响复用快照）')
        })
      }
      return buildJobSnapshotOf(existing)
    }
    if (existingStatus === 'running') {
      if (isZombieStart(existing)) {
        // 崩溃窗口：写了 build_jobs 但没拿到 builderJobId（builder 调用没走完）⇒ 放锁后重试
        await releaseBuildLock(existing.idempotencyKey, existing.id)
      } else {
        const refreshed = await refreshJob(existing)
        if (DB_TO_JOB_STATUS[refreshed.status] !== 'failed' && DB_TO_JOB_STATUS[refreshed.status] !== 'canceled') {
          return buildJobSnapshotOf(refreshed)
        }
        // 上一次已经死了但锁还在：先放锁，再按重试处理
        await releaseBuildLock(existing.idempotencyKey, existing.id)
      }
    }
  }

  const buildId = randomUUID()
  const lock = await acquireBuildLock(idempotencyKey, buildId)
  if (lock.kind === 'busy') {
    const reused = lock.buildId === undefined ? undefined : await findJob(lock.buildId)
    if (reused !== undefined) {
      const reusedStatus = DB_TO_JOB_STATUS[reused.status]
      if (reusedStatus !== 'failed' && reusedStatus !== 'canceled' && !(reusedStatus === 'running' && isZombieStart(reused))) {
        return buildJobSnapshotOf(await refreshJob(reused))
      }
      // 锁还在、任务已经死了 ⇒ 放掉遗留锁再抢一次（否则失败过的同一键永远重试不了）
      await releaseBuildLock(reused.idempotencyKey, reused.id)
      const retry = await acquireBuildLock(idempotencyKey, buildId)
      if (retry.kind === 'busy') {
        const other = retry.buildId === undefined ? undefined : await findJob(retry.buildId)
        if (other !== undefined) return buildJobSnapshotOf(await refreshJob(other))
      }
    } else {
      getLogger().warn({ buildId: lock.buildId, idempotencyKey }, 'build:lock 指向的任务不存在（前一次在写库前崩溃），继续新建')
    }
  }

  const now = Date.now()
  let row: BuildJobRow
  try {
    row = await createOrResetJob({
      buildId,
      existing,
      userId: options.userId ?? 'unknown',
      agentId: options.agentId ?? 'unknown',
      conversationId: options.conversationId ?? null,
      originInstanceId: config.sandbox.controlPlaneId,
      variant,
      label,
      components,
      idempotencyKey,
      baseDigest,
      buildContextDigest: chosen.candidate.buildContextDigest as string,
      builderProfileDigest: chosen.candidate.profileDigest,
      platforms: requestedPlatforms,
      builderId: chosen.candidate.builderId,
      startedAt: BigInt(now),
    })
  } catch (error) {
    await releaseBuildLock(idempotencyKey, buildId)
    if (isUniqueViolation(error)) {
      const raced = await findJobByKey(idempotencyKey)
      if (raced !== undefined) return buildJobSnapshotOf(await refreshJob(raced))
    }
    throw error
  }

  const target = targetOf(row.builderId)
  if (target === undefined) {
    await markFailed(row, appMsg('app.m350', { p0: row.builderId, p1: appMsg('app.m355').text }).text)
    return buildJobSnapshotOf(row)
  }
  const secret = config.sandbox.builderSigningKey
  if (secret === undefined) {
    await markFailed(row, appMsg('app.m347').text)
    return buildJobSnapshotOf(row)
  }

  try {
    const snapshot = await createBuilderBuild(target, {
      contractVersion: BUILD_API_CONTRACT_VERSION,
      idempotencyKey,
      variant,
      components: components.map((component) => ({ language: component.language, version: component.version })),
      baseDigest,
      buildContextDigest: chosen.candidate.buildContextDigest as string,
      builderProfileDigest: chosen.candidate.profileDigest,
      platforms: requestedPlatforms,
      audit: {
        userId: row.userId,
        agentId: row.agentId,
        conversationId: row.conversationId,
      },
    }, { secret })
    row.builderJobId = snapshot.buildId
    const { justFinished } = applyBuilderSnapshot(row, snapshot)
    await persistJob(row)
    if (justFinished) await finishJob(row)
    return buildJobSnapshotOf(row)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await markFailed(row, appMsg('app.m350', { p0: row.builderId, p1: message }).text)
    getLogger().warn({ err: error, buildId, builderId: row.builderId }, '构建启动失败')
    return buildJobSnapshotOf(row)
  }
}

/**
 * 启动阶段的僵尸任务：DB 已写（RUNNING）但还没拿到 builderJobId，且超过 builder 调用超时的 2 倍。
 * 这不是"正在构建"，而是"控制面在调用 builder 前/中断了" —— 允许同一键重试。
 */
function isZombieStart(row: BuildJobRow): boolean {
  if (row.status !== 'RUNNING' || row.builderJobId !== null) return false
  const startedAt = row.startedAt === null ? 0 : Number(row.startedAt)
  const threshold = Math.max(120_000, config.sandbox.builderCallTimeoutMs * 2)
  return startedAt > 0 && Date.now() - startedAt > threshold
}

/** 同 variant 最近的 builder（缓存亲和；查 DB，不猜） */
async function preferredBuilderForVariant(variant: string): Promise<string | undefined> {
  try {
    const row = await getPrisma().buildJob.findFirst({
      where: { variant, builderJobId: { not: null } },
      orderBy: { updatedAt: 'desc' },
      select: { builderId: true },
    })
    return row?.builderId
  } catch {
    return undefined
  }
}

function targetOf(builderId: string): SandboxBuilderTargetConfig | undefined {
  return config.sandbox.builderTargets.find((target) => target.builderId === builderId)
}

async function createOrResetJob(input: {
  buildId: string
  existing: BuildJobRow | undefined
  userId: string
  agentId: string
  conversationId: string | null
  originInstanceId: string
  variant: string
  label: string
  components: readonly SandboxRuntimeSelection[]
  idempotencyKey: string
  baseDigest: string
  buildContextDigest: string
  builderProfileDigest: string
  platforms: string[]
  builderId: string
  startedAt: bigint
}): Promise<BuildJobRow> {
  const prisma = getPrisma()
  const componentsJson = input.components.map((component) => ({ ...component })) as unknown as Prisma.InputJsonValue
  const data = {
    userId: input.userId,
    agentId: input.agentId,
    conversationId: input.conversationId,
    originInstanceId: input.originInstanceId,
    variant: input.variant,
    label: input.label,
    components: componentsJson,
    idempotencyKey: input.idempotencyKey,
    baseDigest: input.baseDigest,
    buildContextDigest: input.buildContextDigest,
    builderProfileDigest: input.builderProfileDigest,
    platforms: input.platforms,
    builderId: input.builderId,
    builderJobId: null,
    status: 'QUEUED' as const,
    phase: 'queued',
    detail: null,
    progress: 0,
    logTail: '',
    error: null,
    imageDigest: null,
    platformsCovered: [] as string[],
    partial: false,
    startedAt: input.startedAt,
    finishedAt: null,
  }
  if (input.existing === undefined) {
    const created = await prisma.buildJob.create({ data: { id: input.buildId, ...data } })
    return created as unknown as BuildJobRow
  }
  const updated = await prisma.buildJob.update({ where: { id: input.existing.id }, data })
  return updated as unknown as BuildJobRow
}

/** 刷新一个非终态任务（GET / cancel 都会走这里；DB 写回后同步缓存） */
async function refreshJob(row: BuildJobRow): Promise<BuildJobRow> {
  const status = DB_TO_JOB_STATUS[row.status]
  if (status !== 'running' || row.builderJobId === null) return row
  const target = targetOf(row.builderId)
  const secret = config.sandbox.builderSigningKey
  if (target === undefined || secret === undefined) {
    getLogger().warn({ buildId: row.id, builderId: row.builderId }, 'builder 不在配置里 / 无密钥：无法刷新任务')
    return row
  }
  try {
    const snapshot = await getBuilderJob(target, row.builderJobId, { secret })
    const { justFinished } = applyBuilderSnapshot(row, snapshot)
    await persistJob(row)
    if (justFinished) await finishJob(row)
    return row
  } catch (error) {
    if (error instanceof BuilderCallError && error.reason === 'unknown-job') {
      row.status = 'FAILED'
      row.phase = 'done'
      row.error = appMsg('app.m356').text
      row.finishedAt = BigInt(Date.now())
      await persistJob(row)
      await releaseBuildLock(row.idempotencyKey, row.id)
      await recordFailureBucket(row)
      return row
    }
    getLogger().warn({ err: error, buildId: row.id, builderId: row.builderId }, 'refresh builder job 失败（保留上次快照）')
    return row
  }
}

async function markFailed(row: BuildJobRow, error: string): Promise<void> {
  const now = Date.now()
  row.status = 'FAILED'
  row.phase = 'done'
  row.error = error
  row.progress = Math.max(row.progress, 0)
  row.finishedAt = BigInt(now)
  await persistJob(row)
  await releaseBuildLock(row.idempotencyKey, row.id)
  await recordFailureBucket(row)
}

/** 日志落库的尾部上限（与 v1 的 `BUILD_LOG_TAIL_CHARS` 同档；完整原始日志仍在 builder 内存态里） */
const BUILD_LOG_TAIL_CHARS = 16_000

/**
 * 终态时向 builder 抓一次完整日志（NDJSON 回放），只落**尾部** 16k。
 *
 * 为什么只落尾部：DB 行会被反复轮询读取，整段日志会让轮询响应几何膨胀；排障关心的
 * 恰恰是最后失败的那几段。builder 重启后内存日志丢失，所以这是"尽量多留一点"的窗口。
 */
async function captureBuilderLogs(row: BuildJobRow): Promise<void> {
  if (row.builderJobId === null) return
  const target = targetOf(row.builderId)
  const secret = config.sandbox.builderSigningKey
  if (target === undefined || secret === undefined) return
  try {
    const lines = await getBuilderLogs(target, row.builderJobId, { secret })
    const text = lines.join('\n')
    row.logTail = text.length > BUILD_LOG_TAIL_CHARS ? text.slice(-BUILD_LOG_TAIL_CHARS) : text
    await persistJob(row)
  } catch (error) {
    getLogger().warn({ err: error, buildId: row.id }, '抓取 builder 完整日志失败（保留快照日志尾）')
  }
}

/** 终态收口：抓一次完整日志 → 成功写 runtime 桶 / 失败登记失败行 → 放锁 */
async function finishJob(row: BuildJobRow): Promise<void> {
  await captureBuilderLogs(row)
  const status = DB_TO_JOB_STATUS[row.status]
  if (status === 'succeeded') {
    if (row.imageDigest === null) {
      row.status = 'FAILED'
      row.phase = 'done'
      row.error = appMsg('app.m354').text
      row.finishedAt = BigInt(Date.now())
      await persistJob(row)
      await recordFailureBucket(row)
    } else {
      await recordSuccessBucket(row)
    }
  } else if (status === 'failed') {
    await recordFailureBucket(row)
  }
  await releaseBuildLock(row.idempotencyKey, row.id)
}

async function recordSuccessBucket(row: BuildJobRow): Promise<void> {
  if (row.imageDigest === null) return
  const bucket = {
    variant: row.variant,
    baseDigest: row.baseDigest,
    builderProfileDigest: row.builderProfileDigest,
  }
  const status = row.partial || row.platformsCovered.length === 0 ? 'partial' : 'current'
  const platforms = row.platformsCovered.length === 0 ? [...row.platforms] : [...row.platformsCovered]
  try {
    await writeRuntimeRow({
      bucket,
      digest: row.imageDigest,
      status,
      platforms,
      builtBy: row.builderId,
      builtAt: row.finishedAt === null ? Date.now() : Number(row.finishedAt),
    })
    getLogger().info({ buildId: row.id, variant: row.variant, digest: row.imageDigest, status }, 'runtime 桶已写入（P1-25c-2）')
    // 构建成功 ⇒ 主动让**能跑该平台的 host** 先把镜像拉下来（P1-25c：动态变体不在 manifest 里，
    // 只等派活时再 pull 会让环境选择器在"已构建成功"之后仍显示未就绪）。
    // ⚠️ manifest 基线的 digest 由 `release.json` 决定（调度不读 DB 行）⇒ 不为它们做分发。
    // ⚠️ 不 await：拉取可能几分钟，构建状态轮询不能被它拖住；失败只 warn，派活路径仍会再试。
    void (async () => {
      const loaded = await loadSandboxCatalog()
      if (!loaded.ok || loaded.catalog.runtimes[row.variant] !== undefined) return
      await installRuntimeOnHosts({
        buildId: row.id,
        variant: row.variant,
        digest: row.imageDigest as string,
        baseDigest: row.baseDigest,
        platforms,
      })
    })().catch((error: unknown) => {
      getLogger().warn({ err: error, buildId: row.id, variant: row.variant }, '构建成功后向 host 分发 runtime 失败（派活时仍会再拉）')
    })
  } catch (error) {
    // 桶写失败不能把已成功的构建判成失败：任务结局以 builder 为准，下一次同键启动会幂等补写
    getLogger().warn({ err: error, buildId: row.id, variant: row.variant }, 'runtime 桶写入失败（任务仍为 succeeded）')
  }
}

/**
 * 构建成功后把新 digest **主动分发**到可调度 host（P1-25c 动态 runtime 的补位）。
 *
 * 判据与调度一致：心跳新鲜 + ready + 未摘流 + 平台覆盖。已经上报同 digest 的 host 跳过。
 * 失败只 warn：真正的兜底仍是 `ensureSandbox` 的"缺 digest ⇒ 先 pull 再 create"。
 */
async function installRuntimeOnHosts(input: {
  buildId: string
  variant: string
  digest: string
  baseDigest: string
  platforms: readonly string[]
}): Promise<void> {
  const [targets, drained] = await Promise.all([listHostTargetsSafe(), listSandboxHostDrainIds()])
  const now = Date.now()
  for (const target of targets) {
    const registration = target.registration
    if (registration === undefined) continue
    if (!isSandboxHostRegistrationCurrent(registration, now, config.sandbox.instanceHeartbeatSec)) continue
    if (!registration.ready || drained.has(target.hostId)) continue
    if (!input.platforms.some((platform) => sandboxHostMatchesPlatform([platform], registration.hostPlatform))) continue
    if (registration.runtimes[input.variant] === input.digest) continue
    try {
      const pulled = await pullArtifactOnHost({
        host: target,
        request: {
          requestId: `install-${input.buildId}-${target.hostId}`,
          artifact: {
            kind: 'runtime',
            variant: input.variant,
            digest: input.digest,
            baseDigest: input.baseDigest,
          },
        },
      })
      if (pulled.state === 'ready') {
        getLogger().info({ buildId: input.buildId, hostId: target.hostId, variant: input.variant }, 'runtime 已分发到 host')
      } else {
        getLogger().warn({ buildId: input.buildId, hostId: target.hostId, variant: input.variant, error: pulled.error }, 'host 拉取 runtime 未就绪')
      }
    } catch (error) {
      getLogger().warn({ err: error, buildId: input.buildId, hostId: target.hostId, variant: input.variant }, '向 host 分发 runtime 失败（派活时仍会再拉）')
    }
  }
}

async function recordFailureBucket(row: BuildJobRow): Promise<void> {
  const bucket = {
    variant: row.variant,
    baseDigest: row.baseDigest,
    builderProfileDigest: row.builderProfileDigest,
  }
  try {
    const existing = await readRuntimeRow(bucket)
    if (existing !== undefined && existing.digest !== null) return
    await writeRuntimeRow({
      bucket,
      digest: null,
      status: 'failed',
      platforms: [],
      builtBy: row.builderId,
      builtAt: row.finishedAt === null ? Date.now() : Number(row.finishedAt),
    })
  } catch (error) {
    getLogger().warn({ err: error, buildId: row.id }, '登记构建失败行失败（不影响任务结局）')
  }
}

/**
 * 端点用：拿任务当前快照（DB 权威；运行中会向 builder 拉一次最新进度）。
 *
 * `expectedInstanceId` 只是兼容旧路径：P1-25c-2 起任务 Global，**不再**按实例过滤。
 */
export async function getSandboxBuildJob(buildId: string, expectedInstanceId?: string): Promise<SandboxBuildJob | undefined> {
  void expectedInstanceId
  const ephemeral = ephemeralJobs.get(buildId)
  if (ephemeral !== undefined) return ephemeral
  const row = await findJob(buildId)
  if (row === undefined) return readCachedJob(buildId)
  const refreshed = await refreshJob(row)
  return buildJobSnapshotOf(refreshed)
}

/**
 * 取消任务：调 builder 取消（真终止 `docker buildx`），本地标 `canceled` 并放锁。
 *
 * 幂等：已终态 / 查不到都不报错（查不到回 `undefined`，由路由转 404）。
 */
export async function cancelSandboxBuild(buildId: string, expectedInstanceId?: string): Promise<SandboxBuildJob | undefined> {
  void expectedInstanceId
  const ephemeral = ephemeralJobs.get(buildId)
  if (ephemeral !== undefined) return ephemeral
  const row = await findJob(buildId)
  if (row === undefined) return readCachedJob(buildId)
  if (DB_TO_JOB_STATUS[row.status] === 'running') {
    const target = targetOf(row.builderId)
    const secret = config.sandbox.builderSigningKey
    if (target !== undefined && secret !== undefined && row.builderJobId !== null) {
      try {
        const result = await cancelBuilderJob(target, row.builderJobId, { secret })
        if (result.canceled) {
          // 用户点取消 = 明确意图；builder 的 runner 会 abort，状态在下一拍前可能仍是 running
          row.status = 'CANCELED'
          row.phase = 'done'
          row.finishedAt = BigInt(Date.now())
        } else {
          // 已结束（成功/失败）：以 builder 快照为准，别把已成功的构建标成 canceled
          const snapshot = await getBuilderJob(target, row.builderJobId, { secret })
          applyBuilderSnapshot(row, snapshot)
        }
      } catch (error) {
        getLogger().warn({ err: error, buildId }, 'builder 取消失败（本地仍标 canceled）')
        row.status = 'CANCELED'
        row.phase = 'done'
        row.finishedAt = BigInt(Date.now())
      }
    } else {
      row.status = 'CANCELED'
      row.phase = 'done'
      row.finishedAt = BigInt(Date.now())
    }
    await captureBuilderLogs(row)
    await persistJob(row)
    await releaseBuildLock(row.idempotencyKey, row.id)
  }
  return buildJobSnapshotOf(row)
}

/** 构建任务归属校验（路由用；ADMIN 放行 —— 与其它资源"本人 + ADMIN"的口径一致） */
export function buildJobBelongsTo(rowUserId: string, auth: { userId: string; isAdmin: boolean }): boolean {
  return auth.isAdmin || rowUserId === auth.userId
}

/** 查任务归属（路由在返回前调用；不存在 ⇒ `undefined`） */
export async function buildJobOwnerOf(buildId: string): Promise<{ userId: string; agentId: string } | undefined> {
  const row = await findJob(buildId)
  if (row === undefined) return undefined
  return { userId: row.userId, agentId: row.agentId }
}

// ═════════════════════════════ docker build 输出解析（v1 保留给 nodeBootstrap）═════════════════════════════

/** 阶段顺序（**只前进**；v1 的 docker build 输出解析用） */
export const SANDBOX_BUILD_PHASE_ORDER: readonly SandboxBuildPhase[] = [
  'queued',
  'preparing',
  'apt',
  'language',
  'verifying',
  'done',
]

/** 一行 docker build 输出的解读结果（纯数据；`undefined` 字段 = 这一行没给出该信息） */
export interface BuildLineInterpretation {
  progress?: number
  phase?: SandboxBuildPhase
  detail?: string
}

/** 把 docker build 的一行输出翻成"阶段 + 百分比"（纯函数、零 IO；nodeBootstrap 用） */
export function interpretBuildLine(line: string): BuildLineInterpretation {
  const result: BuildLineInterpretation = {}
  const buildkit = /#\d+\s+\[(?:\w+\s+)?(\d+)\/(\d+)\]/u.exec(line)
  const classic = /Step\s+(\d+)\/(\d+)\s*:/u.exec(line)
  const matched = buildkit ?? classic
  if (matched?.[1] !== undefined && matched[2] !== undefined) {
    const step = Number(matched[1])
    const total = Number(matched[2])
    if (total > 0) result.progress = Math.min(0.85, 0.1 + 0.75 * (step / total))
  }
  const lower = line.toLowerCase()
  if (/apt-get|apt install|sources\.list|deb\.debian/u.test(lower)) result.phase = 'apt'
  else if (/=== 组件：|install-python|pip install|golang|openjdk|maven|rustc|cargo|python3-pip|venv/u.test(lower)) {
    result.phase = 'language'
    const detail = phaseDetail(line)
    if (detail !== undefined) result.detail = detail
  } else if (/selfcheck|自检/u.test(lower)) result.phase = 'verifying'
  else if (/load build definition|load \.dockerignore|transferring context|load metadata/u.test(lower)) {
    result.phase = 'preparing'
  }
  return result
}

function phaseDetail(line: string): string | undefined {
  const component = /=== 组件：([^=]+=[^\s]+) ===/u.exec(line)
  if (component?.[1] !== undefined) return component[1]
  const run = /RUN\s+(.{0,60})/u.exec(line)
  if (run?.[1] !== undefined) return run[1].trim()
  return undefined
}

// ═════════════════════════════ 僵尸任务对账 ═════════════════════════════

/**
 * `RUNNING` 任务多久没被刷新就值得向 builder 复核一次。
 *
 * 与 {@link isZombieStart} 同一量级：短于 builder 调用超时的两倍，"很久没动"可能只是长 RUN 阶段；
 * 超过它就必须问一次 —— builder 可能已经重启（内存态丢失），控制面却还停在 `verifying`。
 */
const BUILD_JOB_STALE_MS = Math.max(120_000, config.sandbox.builderCallTimeoutMs * 2)
const BUILD_JOB_RECONCILE_INTERVAL_MS = 60_000

/**
 * 对账 `RUNNING` 的构建任务：向 builder 重新拉快照。
 *
 * 为什么需要它：builder **不持久化**任务（设计稿 §7.2 第 7 步），重启后旧 buildId 不存在。
 * 如果没人再轮询那个任务（用户关掉了构建弹窗 / 换了页面），`build_jobs` 会永远停在 `RUNNING`，
 * 管理页也就一直显示"运行中"。这里按 `updatedAt` 找出久未刷新的行，交给 {@link refreshJob}：
 *   · builder 回 `unknown-job` ⇒ 标 `FAILED`（`app.m356`）；
 *   · builder 还能答 ⇒ 推进度并刷新 `updatedAt`（下一轮不再算 stale）；
 *   · builder 暂时不可达 ⇒ 保留原样，下一轮再试。
 *
 * 单轮上限 50：构建任务量级是"几台 builder × 少量并发"，不做全表扫。
 */
export async function reconcileStaleBuildJobs(options: { now?: number; staleMs?: number } = {}): Promise<{
  checked: number
  refreshed: number
  failed: number
}> {
  const now = options.now ?? Date.now()
  const staleMs = Math.max(0, options.staleMs ?? BUILD_JOB_STALE_MS)
  const rows = await getPrisma().buildJob.findMany({
    where: { status: 'RUNNING', updatedAt: { lt: new Date(now - staleMs) } },
    orderBy: { updatedAt: 'asc' },
    take: 50,
  })
  let refreshed = 0
  let failed = 0
  for (const raw of rows) {
    const row = raw as unknown as BuildJobRow
    const before = row.status
    try {
      await refreshJob(row)
    } catch (error) {
      getLogger().warn({ err: error, buildId: row.id }, '对账僵尸构建任务失败（保留原状，下一轮再试）')
      continue
    }
    if (row.status === 'FAILED' && before !== 'FAILED') failed += 1
    else refreshed += 1
  }
  if (rows.length > 0) {
    getLogger().info({ checked: rows.length, refreshed, failed }, '僵尸构建任务对账完成')
  }
  return { checked: rows.length, refreshed, failed }
}

let buildReconcileTimer: NodeJS.Timeout | undefined
let buildReconcileTicking: Promise<void> | undefined

/** 启动僵尸构建任务对账器（进程级；启动先跑一轮，之后每 60s） */
export function startBuildJobReconciler(): boolean {
  if (buildReconcileTimer !== undefined) return false
  runBuildReconcileTick()
  buildReconcileTimer = setInterval(runBuildReconcileTick, BUILD_JOB_RECONCILE_INTERVAL_MS)
  buildReconcileTimer.unref()
  return true
}

export async function stopBuildJobReconciler(): Promise<void> {
  if (buildReconcileTimer !== undefined) {
    clearInterval(buildReconcileTimer)
    buildReconcileTimer = undefined
  }
  const pending = buildReconcileTicking
  if (pending !== undefined) await pending.catch((error: unknown) => {
    getLogger().debug({ err: error }, '等待在飞的僵尸构建任务对账时出错（进程正在退出，已忽略）')
  })
}

function runBuildReconcileTick(): void {
  if (buildReconcileTicking !== undefined) return
  buildReconcileTicking = reconcileStaleBuildJobs()
    .then(() => undefined)
    .catch((error: unknown) => {
      getLogger().warn({ err: error }, '僵尸构建任务对账出错（下一轮继续）')
    })
    .finally(() => {
      buildReconcileTicking = undefined
    })
}