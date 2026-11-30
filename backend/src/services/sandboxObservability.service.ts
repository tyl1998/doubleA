/**
 * 沙箱观测面板的聚合服务（P1-25f-3）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §四（注册值）/ §5.2（`release.json.contracts`）/
 *       §9（egress revision 滞后）/ §十二（契约偏斜）/ 实施计划 P1-25f-3；
 *       契约 `shared/src/sandboxObservability.ts`。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 这一份只做"把已有事实拼成页面视图"，不新增任何调度 / 清理 / 构建行为
 * ─────────────────────────────────────────────────────────────────────
 *   · **契约偏斜**：`release.json.contracts`（期望）vs `SANDBOX_CONTRACTS`（实现）vs
 *     每台 host `/host/health.contractVersion` / 每台 builder capabilities 实报；
 *   · **容量队列**：复用 `listSandboxHosts()` 的注册值投影（心跳判据不再造一份），
 *     容器数 / 磁盘水位只在全局聚合里逐台短超时读 health；
 *   · **egress 滞后**：控制面 revision 复用 `lastEgressRevision()`（与 `/admin/egress` 同源），
 *     host 实报 `health.egressRevision`，侧车状态复用 `GET /host/sidecars`；
 *   · **构建审计**：只读 `build_jobs` 最近 `limit` 条（24h 窗），不返回 `builderJobId` / 日志 / audit。
 *
 * ⚠️ **列表接口仍保持轻量**：本文件只在 `GET /api/admin/sandbox/observability` 被调用；
 *    host / builder 调用有并发上限、逐台超时，单台失败只降级为 `unknown`，绝不拖垮整页。
 * ⚠️ 进程内 10s 缓存 + 单飞（不新增 Redis key / DB 表）；`release.json` 不可用 ⇒ 契约块
 *    `available=false`，页面显示"无目录/无法比对"，不是"全部偏斜"。
 */

import {
  SANDBOX_BUILD_AUDIT_DEFAULT_LIMIT,
  SANDBOX_BUILD_AUDIT_WINDOW_HOURS,
  sandboxBuildAuditSummary,
  sandboxBuilderCapabilitiesLooseSchema,
  sandboxContractSkewVerdict,
  sandboxEgressLag,
  sandboxHostHealthLooseSchema,
  sandboxHostSidecarsLooseSchema,
  sandboxImplementedContracts,
  sandboxObservabilityResultSchema,
  type SandboxBuildAuditJob,
  type SandboxBuildAuditStatus,
  type SandboxBuildAuditView,
  type SandboxBuilderCapabilitiesLoose,
  type SandboxCapacityHostItem,
  type SandboxCapacitySummary,
  type SandboxCapacityView,
  type SandboxContractBuilderItem,
  type SandboxContractHostItem,
  type SandboxContractsView,
  type SandboxContractVersions,
  type SandboxEgressHostItem,
  type SandboxEgressView,
  type SandboxHostHealthLoose,
  type SandboxHostItem,
  type SandboxHostSidecarsLoose,
  type SandboxObservabilityResult,
} from '@doubulea/shared'

import { getLogger } from '../infra/logger.js'
import { getPrisma } from '../infra/prisma.js'
import { getArtifactGcStats } from '../sandbox/artifactGc.js'
import { configuredBuilderTargets, getBuilderCapabilitiesLoose } from '../sandbox/builderClient.js'
import { loadSandboxCatalog } from '../sandbox/catalog.js'
import { lastEgressRevision } from '../sandbox/egressPush.service.js'
import {
  describeHostCallFailure,
  getHostHealthLoose,
  listSidecarsLoose,
  type HostTarget,
} from '../sandbox/hostClient.js'
import { config, type SandboxBuilderTargetConfig } from '../config.js'
import { listSandboxHosts } from './sandboxHost.service.js'

/** 整份聚合结果的进程内缓存（10s；页面 15s 一刷，够用且不把 host 打成筛子） */
const OBSERVABILITY_CACHE_TTL_MS = 10_000

/** 逐台 host / builder 的超时：观测页不该等满 60s，读不到就标 unknown */
const OBSERVABILITY_CALL_TIMEOUT_MS = 3_000

/** 并发上限（host / builder 分别生效） */
const OBSERVABILITY_CONCURRENCY = 4

/** 心跳已超时的 host 不发起调用（结果仍是 unknown；原因用稳定英文码，不拼中文） */
const STALE_HOST_DETAIL = 'heartbeat-stale'

/** 一台 host 的实时读数（health / sidecars 各自可失败） */
interface HostLiveRead {
  health: SandboxHostHealthLoose | null
  sidecars: SandboxHostSidecarsLoose | null
  healthError: string | null
  sidecarsError: string | null
}

/** 一台 builder 的实报（capabilities 调不通 = 离线，仍展示在契约块） */
interface BuilderLiveRead {
  target: SandboxBuilderTargetConfig
  capabilities: SandboxBuilderCapabilitiesLoose | null
  error: string | null
}

let cached: { at: number; value: SandboxObservabilityResult } | null = null
let inFlight: Promise<SandboxObservabilityResult> | null = null

/** `GET /api/admin/sandbox/observability` 的服务入口（ADMIN 由路由判） */
export async function getSandboxObservability(options: { now?: number; cache?: boolean } = {}): Promise<SandboxObservabilityResult> {
  const now = options.now ?? Date.now()
  if (options.cache !== false && cached !== null && now - cached.at < OBSERVABILITY_CACHE_TTL_MS) return cached.value
  if (inFlight !== null) return inFlight
  const pending = aggregate(now)
    .then((value) => {
      cached = { at: value.generatedAt, value }
      return value
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      getLogger().error({ err: error }, '沙箱观测聚合失败（本拍降级为空视图）')
      return degradedResult(now, message)
    })
    .finally(() => {
      inFlight = null
    })
  inFlight = pending
  return pending
}

/** 供回归 / 排障：清掉进程内缓存（不触发 IO） */
export function resetSandboxObservabilityCache(): void {
  cached = null
  inFlight = null
}

async function aggregate(now: number): Promise<SandboxObservabilityResult> {
  const [listed, catalog] = await Promise.all([listSandboxHosts(), loadSandboxCatalog()])
  const [hostLive, builderLive] = await Promise.all([
    mapLimited(listed.hosts, OBSERVABILITY_CONCURRENCY, readHostLive),
    readBuilders(),
  ])
  const liveByHost = new Map<string, HostLiveRead>()
  hostLive.forEach((read, index) => {
    const host = listed.hosts[index]
    if (host !== undefined) liveByHost.set(host.hostId, read)
  })
  const expected = catalog.ok ? catalog.catalog.manifest.contracts : null
  const catalogError = catalog.ok ? null : `${catalog.reason}: ${catalog.detail}`
  const buildAudit = await readBuildAudit(now)

  return sandboxObservabilityResultSchema.parse({
    generatedAt: now,
    cacheTtlSec: Math.round(OBSERVABILITY_CACHE_TTL_MS / 1000),
    contracts: buildContractsView({ expected, catalogError, hosts: listed.hosts, liveByHost, builders: builderLive }),
    capacity: buildCapacityView(listed, liveByHost),
    egress: buildEgressView(listed, liveByHost),
    buildAudit,
    artifactGc: readArtifactGcView(),
  })
}

// ═════════════════════════════ 并发与实时读 ═════════════════════════════

/** 有上限的并发 map（保持输入顺序；单台失败由调用方在 `fn` 里自行降级） */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      const item = items[index]
      if (item === undefined) return
      results[index] = await fn(item)
    }
  })
  await Promise.all(workers)
  return results
}

async function readHostLive(item: SandboxHostItem): Promise<HostLiveRead> {
  if (!item.current) {
    return { health: null, sidecars: null, healthError: STALE_HOST_DETAIL, sidecarsError: STALE_HOST_DETAIL }
  }
  const target: HostTarget = { hostId: item.hostId, hostApiUrl: item.hostApiUrl }
  const [healthSettled, sidecarsSettled] = await Promise.allSettled([
    getHostHealthLoose(target, { timeoutMs: OBSERVABILITY_CALL_TIMEOUT_MS }),
    listSidecarsLoose(target, { timeoutMs: OBSERVABILITY_CALL_TIMEOUT_MS }),
  ])

  const healthParsed = healthSettled.status === 'fulfilled' ? sandboxHostHealthLooseSchema.safeParse(healthSettled.value) : undefined
  const sidecarsParsed = sidecarsSettled.status === 'fulfilled' ? sandboxHostSidecarsLooseSchema.safeParse(sidecarsSettled.value) : undefined

  return {
    health: healthParsed?.success === true ? healthParsed.data : null,
    sidecars: sidecarsParsed?.success === true ? sidecarsParsed.data : null,
    healthError: describeSettled(healthSettled, healthParsed),
    sidecarsError: describeSettled(sidecarsSettled, sidecarsParsed),
  }
}

async function readBuilders(): Promise<BuilderLiveRead[]> {
  const targets = configuredBuilderTargets()
  if (targets.length === 0) return []
  const secret = config.sandbox.builderSigningKey
  if (secret === undefined || secret.trim() === '') {
    return targets.map((target) => ({ target, capabilities: null, error: 'no-signing-key' }))
  }
  return await mapLimited(targets, OBSERVABILITY_CONCURRENCY, async (target) => {
    try {
      const data = await getBuilderCapabilitiesLoose(target, { secret, timeoutMs: OBSERVABILITY_CALL_TIMEOUT_MS })
      const parsed = sandboxBuilderCapabilitiesLooseSchema.safeParse(data)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        return {
          target,
          capabilities: null,
          error: issue === undefined ? '响应形状不符' : `${issue.path.join('.')}: ${issue.message}`,
        }
      }
      return { target, capabilities: parsed.data, error: null }
    } catch (error) {
      return { target, capabilities: null, error: error instanceof Error ? error.message : String(error) }
    }
  })
}

function describeSettled(
  settled: PromiseSettledResult<unknown>,
  parsed: { success: boolean; error?: { issues: Array<{ path: Array<string | number>; message: string }> } } | undefined,
): string | null {
  if (settled.status === 'rejected') return describeHostCallFailure(settled.reason)
  if (parsed !== undefined && !parsed.success) {
    const issue = parsed.error?.issues[0]
    return issue === undefined ? '响应形状不符' : `${issue.path.join('.')}: ${issue.message}`
  }
  return null
}

// ═════════════════════════════ 契约偏斜 ═════════════════════════════

function buildContractsView(input: {
  expected: SandboxContractVersions | null
  catalogError: string | null
  hosts: readonly SandboxHostItem[]
  liveByHost: ReadonlyMap<string, HostLiveRead>
  builders: readonly BuilderLiveRead[]
}): SandboxContractsView {
  const hostItems: SandboxContractHostItem[] = input.hosts.map((host) => {
    const live = input.liveByHost.get(host.hostId)
    const actual = live?.health?.contractVersion ?? null
    return {
      hostId: host.hostId,
      online: host.current,
      actual,
      verdict: sandboxContractSkewVerdict(input.expected?.hostApi ?? null, actual),
      error: live?.healthError ?? null,
    }
  })
  const builderItems: SandboxContractBuilderItem[] = input.builders.map((builder) => ({
    builderId: builder.target.builderId,
    online: builder.error === null,
    actual: builder.capabilities?.contractVersion ?? null,
    verdict: sandboxContractSkewVerdict(input.expected?.buildApi ?? null, builder.capabilities?.contractVersion ?? null),
    error: builder.error,
  }))
  const verdicts = [...hostItems.map((item) => item.verdict), ...builderItems.map((item) => item.verdict)]
  return {
    available: input.expected !== null,
    error: input.catalogError,
    expected: input.expected,
    implemented: sandboxImplementedContracts(),
    hosts: hostItems,
    builders: builderItems,
    skewCount: verdicts.filter((verdict) => verdict === 'skew').length,
    unknownCount: verdicts.filter((verdict) => verdict === 'unknown').length,
  }
}

// ═════════════════════════════ 容量与队列 ═════════════════════════════

function buildCapacityView(
  listed: Awaited<ReturnType<typeof listSandboxHosts>>,
  liveByHost: ReadonlyMap<string, HostLiveRead>,
): SandboxCapacityView {
  const hosts: SandboxCapacityHostItem[] = listed.hosts.map((host) => {
    const live = liveByHost.get(host.hostId)
    return {
      hostId: host.hostId,
      online: host.current,
      ready: host.ready,
      detail: host.detail,
      drained: host.drained,
      slotsUsed: host.capacity.slotsUsed,
      slotsTotal: host.capacity.slotsTotal,
      queueDepth: host.capacity.queueDepth,
      containers: live?.health?.containerCount ?? null,
      diskUsedBytes: live?.health?.diskUsedBytes ?? null,
      diskFreeBytes: live?.health?.diskFreeBytes ?? null,
      error: live?.healthError ?? null,
    }
  })
  const summary: SandboxCapacitySummary = {
    hostCount: hosts.length,
    online: hosts.filter((host) => host.online).length,
    offline: hosts.filter((host) => !host.online).length,
    notReady: hosts.filter((host) => !host.ready).length,
    drained: hosts.filter((host) => host.drained).length,
    slotsUsed: hosts.reduce((total, host) => total + host.slotsUsed, 0),
    slotsTotal: hosts.reduce((total, host) => total + host.slotsTotal, 0),
    queueDepth: hosts.reduce((total, host) => total + host.queueDepth, 0),
  }
  return { hosts, summary, error: listed.error }
}

// ═════════════════════════════ egress 滞后 ═════════════════════════════

function buildEgressView(
  listed: Awaited<ReturnType<typeof listSandboxHosts>>,
  liveByHost: ReadonlyMap<string, HostLiveRead>,
): SandboxEgressView {
  const last = lastEgressRevision()
  const expectedRevision = last.revision > 0 ? last.revision : null
  const hosts: SandboxEgressHostItem[] = listed.hosts.map((host) => {
    const live = liveByHost.get(host.hostId)
    const appliedRevision = live?.health?.egressRevision ?? null
    const lag = sandboxEgressLag(expectedRevision, appliedRevision)
    const sidecar = live?.sidecars?.sidecars.find((item) => item.artifact === 'egress')
    return {
      hostId: host.hostId,
      expectedRevision,
      appliedRevision,
      lag: lag.verdict === 'lagging' ? lag.lag : null,
      verdict: lag.verdict,
      sidecarStatus: sidecar?.status ?? 'unknown',
      sidecarDetail: sidecar?.detail ?? null,
      error: joinErrors(live?.healthError ?? null, live?.sidecarsError ?? null),
    }
  })
  return {
    expectedRevision,
    pushedAt: last.pushedAt,
    hosts,
    okCount: hosts.filter((host) => host.verdict === 'ok').length,
    laggingCount: hosts.filter((host) => host.verdict === 'lagging').length,
    unknownCount: hosts.filter((host) => host.verdict === 'unknown').length,
  }
}

function joinErrors(...values: Array<string | null>): string | null {
  const unique = [...new Set(values.filter((value): value is string => value !== null && value !== ''))]
  return unique.length === 0 ? null : unique.join('；')
}

// ═════════════════════════════ 构建审计 ═════════════════════════════

async function readBuildAudit(now: number): Promise<SandboxBuildAuditView> {
  try {
    const since = new Date(now - SANDBOX_BUILD_AUDIT_WINDOW_HOURS * 60 * 60 * 1000)
    const rows = await getPrisma().buildJob.findMany({
      where: { createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      take: SANDBOX_BUILD_AUDIT_DEFAULT_LIMIT,
      select: {
        id: true,
        variant: true,
        label: true,
        status: true,
        phase: true,
        progress: true,
        builderId: true,
        platforms: true,
        imageDigest: true,
        partial: true,
        error: true,
        createdAt: true,
        startedAt: true,
        finishedAt: true,
      },
    })
    const jobs: SandboxBuildAuditJob[] = rows.map((row) => ({
      id: row.id,
      variant: row.variant,
      label: row.label,
      status: auditStatusOf(row.status),
      phase: row.phase.trim() === '' ? 'queued' : row.phase.slice(0, 40),
      progress: Math.min(1, Math.max(0, row.progress)),
      builderId: row.builderId,
      platforms: [...row.platforms],
      imageDigest: row.imageDigest,
      partial: row.partial,
      error: row.error === null ? null : row.error.slice(0, 2000),
      createdAt: row.createdAt.getTime(),
      startedAt: epochMs(row.startedAt),
      finishedAt: epochMs(row.finishedAt),
    }))
    return {
      jobs,
      summary: sandboxBuildAuditSummary(jobs, { now, windowHours: SANDBOX_BUILD_AUDIT_WINDOW_HOURS, limit: SANDBOX_BUILD_AUDIT_DEFAULT_LIMIT }),
      error: null,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    getLogger().warn({ detail: message }, '读取 build_jobs 失败（构建审计降级为空）')
    return {
      jobs: [],
      summary: sandboxBuildAuditSummary([], { now, windowHours: SANDBOX_BUILD_AUDIT_WINDOW_HOURS, limit: SANDBOX_BUILD_AUDIT_DEFAULT_LIMIT }),
      error: message,
    }
  }
}

/** DB 枚举（大写）→ 契约取值（小写）；未知值按 `queued` 保底并留一条 warn 线索 */
function auditStatusOf(status: string): SandboxBuildAuditStatus {
  const normalized = status.toLowerCase()
  if (
    normalized === 'queued' ||
    normalized === 'running' ||
    normalized === 'succeeded' ||
    normalized === 'failed' ||
    normalized === 'canceled'
  ) {
    return normalized
  }
  getLogger().warn({ status }, 'build_jobs 出现未知状态（按 queued 展示）')
  return 'queued'
}

/** Prisma `BigInt?` → epoch 毫秒（`null` / 非正数 = 不知道） */
function epochMs(value: bigint | null): number | null {
  if (value === null) return null
  const ms = Number(value)
  return Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : null
}

// ═════════════════════════════ 制品 GC（可选展示） ═════════════════════════════

function readArtifactGcView(): SandboxObservabilityResult['artifactGc'] {
  const stats = getArtifactGcStats()
  return {
    running: stats.running,
    intervalSec: stats.intervalSec,
    lastRunAt: stats.lastRunAt === undefined ? null : stats.lastRunAt,
  }
}

// ═════════════════════════════ 兜底 ═════════════════════════════

function degradedResult(now: number, message: string): SandboxObservabilityResult {
  const emptyCapacity: SandboxCapacitySummary = {
    hostCount: 0,
    online: 0,
    offline: 0,
    notReady: 0,
    drained: 0,
    slotsUsed: 0,
    slotsTotal: 0,
    queueDepth: 0,
  }
  return sandboxObservabilityResultSchema.parse({
    generatedAt: now,
    cacheTtlSec: Math.round(OBSERVABILITY_CACHE_TTL_MS / 1000),
    contracts: {
      available: false,
      error: message,
      expected: null,
      implemented: sandboxImplementedContracts(),
      hosts: [],
      builders: [],
      skewCount: 0,
      unknownCount: 0,
    },
    capacity: { hosts: [], summary: emptyCapacity, error: message },
    egress: { expectedRevision: null, pushedAt: null, hosts: [], okCount: 0, laggingCount: 0, unknownCount: 0 },
    buildAudit: {
      jobs: [],
      summary: sandboxBuildAuditSummary([], { now, windowHours: SANDBOX_BUILD_AUDIT_WINDOW_HOURS, limit: SANDBOX_BUILD_AUDIT_DEFAULT_LIMIT }),
      error: message,
    },
    artifactGc: null,
  })
}