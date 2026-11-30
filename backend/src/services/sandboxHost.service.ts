/**
 * host 管理页的服务层（P1-25b-7）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §四（`sandbox:host` 注册值）/ §3.3（Host API）/
 *       §9（egress revision 滞后）/ 实施计划 P1-25b-7；契约 `shared/src/sandboxHost.ts`。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三件事，各有唯一落点
 * ─────────────────────────────────────────────────────────────────────
 *   ① **列表**：读 Redis 的 `sandbox:host:*` + `sandbox:host-drain:*`，与控制面 `release.json`
 *      的期望 digest 并排交给前端（**不做健康探测** —— 列表 10s 一刷，逐台打 host 会把页面拖成 N 个超时）。
 *   ② **明细**：单台才做实时 host 调用（health / sidecars / artifacts），三块各自可失败。
 *   ③ **写**：`drain` 只写 `sandbox:host-drain:{hostId}`（调度读它，见 `sandbox/scheduler.ts`）；
 *      `bootstrap` 按 manifest 逐项 `POST /host/artifacts/pull`（**只拉取**，不重启 host、不改注册值）。
 *
 * ⚠️ **控制面仍然只经 `hostClient` 调 host**（签名 / 信封唯一出口）；本文件不碰 docker.sock。
 * ⚠️ `bootstrap` 成功后 host 的 `ready` / `runtimes` **不会立刻变**：注册值来自它**冷启动时的扫描**，
 *    要等它重启；页面上必须明说，否则会被误读成"点了补齐还是未就绪 ⇒ 功能坏了"。
 */

import {
  AppError,
  appMsg,
  isSandboxHostRegistrationCurrent,
  isSandboxInstanceId,
  registrationTtlSec,
  sandboxHostBootstrapResultSchema,
  sandboxHostDrainKey,
  sandboxHostDrainResultSchema,
  sandboxHostKey,
  sandboxHostsResultSchema,
  sandboxHostDetailSchema,
  sandboxHostLiveArtifactsSchema,
  sandboxHostLiveHealthSchema,
  sandboxHostLiveSidecarsSchema,
  sandboxHostMatchesPlatform,
  SANDBOX_HOST_DRAIN_KEY_PREFIX,
  type HostBootstrapStepState,
  type SandboxHostBootstrapResult,
  type SandboxHostBootstrapStep,
  type SandboxHostCatalogView,
  type SandboxHostDetail,
  type SandboxHostDrainResult,
  type SandboxHostItem,
  type SandboxHostsResult,
} from '@doubulea/shared'

import { config } from '../config.js'
import { ensureRedisConnected, readRegistrationRaw } from '../infra/redis.js'
import { getLogger } from '../infra/logger.js'
import { loadSandboxCatalog, type SandboxCatalog } from '../sandbox/catalog.js'
import {
  describeHostCallFailure,
  getHostHealthLoose,
  listArtifactsLoose,
  listHostRegistrations,
  listSidecarsLoose,
  pullArtifactOnHost,
  resolveHostTarget,
} from '../sandbox/hostClient.js'

/** `SCAN` 只需要这一个方法（ioredis 的重载签名；回归可以塞一个同类桩） */
interface ScanRedis {
  scan: (cursor: string, matchToken: 'MATCH', pattern: string, countToken: 'COUNT', count: string) => Promise<[string, string[]]>
}

/**
 * 读一遍 host 摘流标记（`SCAN sandbox:host-drain:*`；**只扫键不读值** —— 键在 = 已摘流）。
 *
 * 与 `readControlPlaneDrainMarks` 同款：注册值写坏了也该能被摘流排除。
 */
export async function readSandboxHostDrainMarks(redis: ScanRedis): Promise<string[]> {
  const ids: string[] = []
  let cursor = '0'
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', `${SANDBOX_HOST_DRAIN_KEY_PREFIX}:*`, 'COUNT', '100')
    cursor = next
    for (const key of batch) {
      if (!key.startsWith(`${SANDBOX_HOST_DRAIN_KEY_PREFIX}:`)) continue
      const hostId = key.slice(SANDBOX_HOST_DRAIN_KEY_PREFIX.length + 1)
      if (isSandboxInstanceId(hostId) && !ids.includes(hostId)) ids.push(hostId)
    }
  } while (cursor !== '0')
  return ids
}

/** 调度侧入口：当前进程可读到的摘流 host（读失败 ⇒ 空集，**不阻塞调度**；同 v1 网关口径） */
export async function listSandboxHostDrainIds(): Promise<ReadonlySet<string>> {
  try {
    const redis = await ensureRedisConnected()
    return new Set(await readSandboxHostDrainMarks(redis))
  } catch (error) {
    getLogger().warn({ err: error }, '读取 host 摘流标记失败（本拍按未摘流处理）')
    return new Set()
  }
}

/** 控制面 `release.json` → 页面比对基准（读不到 ⇒ `available:false`，不猜 digest） */
async function readCatalogView(): Promise<SandboxHostCatalogView> {
  const loaded = await loadSandboxCatalog()
  if (!loaded.ok) {
    return {
      available: false,
      release: null,
      toolboxDigest: null,
      agentVersion: null,
      agentSeedDigest: null,
      runtimes: {},
      platforms: [],
      error: `${loaded.reason}: ${loaded.detail}`,
    }
  }
  const catalog = loaded.catalog
  return {
    available: true,
    release: catalog.manifest.release,
    toolboxDigest: catalog.toolbox.digest,
    agentVersion: catalog.agent.version,
    agentSeedDigest: catalog.agent.seed,
    runtimes: { ...catalog.runtimes },
    platforms: [...catalog.manifest.platforms],
    error: null,
  }
}

/**
 * 心跳"多久算离线"（= `3 × 心跳`；关闭心跳时 `registrationTtlSec` 给 60s 兜底）。
 * 在线判定本身走 `shared#isSandboxHostRegistrationCurrent`（**同一判据**，不在这里重算）。
 */
function offlineAfterSec(): number {
  return registrationTtlSec(config.sandbox.instanceHeartbeatSec)
}

/** `GET /api/admin/sandbox/hosts` */
export async function listSandboxHosts(): Promise<SandboxHostsResult> {
  let hosts: SandboxHostItem[] = []
  let error: string | null = null
  try {
    const redis = await ensureRedisConnected()
    const [drained, targets] = await Promise.all([readSandboxHostDrainMarks(redis), listHostRegistrations()])
    const now = Date.now()
    const drainedSet = new Set(drained)
    const heartbeatSec = config.sandbox.instanceHeartbeatSec
    hosts = targets
      .flatMap((target) => {
        const registration = target.registration
        if (registration === undefined) return []
        return [
          {
            hostId: registration.hostId,
            hostApiUrl: registration.hostApiUrl,
            ready: registration.ready,
            detail: registration.detail ?? null,
            hostPlatform: registration.hostPlatform,
            heartbeatAt: registration.heartbeatAt,
            current: isSandboxHostRegistrationCurrent(registration, now, heartbeatSec),
            drained: drainedSet.has(registration.hostId),
            capacity: registration.capacity,
            runtimes: registration.runtimes,
            toolbox: registration.toolbox,
            agent: registration.agent,
            builderProfiles: registration.builderProfiles ?? [],
          },
        ]
      })
      .sort((left, right) => left.hostId.localeCompare(right.hostId))
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  }
  return sandboxHostsResultSchema.parse({
    hosts,
    catalog: await readCatalogView(),
    offlineAfterSec: offlineAfterSec(),
    error,
  })
}

/** 摘流 / 恢复（404 = 这台不在注册表里；摘一台不存在的机器只会留下永远没人读的脏键） */
export async function setSandboxHostDrained(hostId: string, drained: boolean): Promise<SandboxHostDrainResult> {
  const redis = await ensureRedisConnected()
  const registered = await readRegistrationRaw(sandboxHostKey(hostId))
  if (registered === null) throw AppError.notFound(appMsg('app.m345', { p0: hostId }))
  if (drained) await redis.set(sandboxHostDrainKey(hostId), '1')
  else await redis.del(sandboxHostDrainKey(hostId))
  getLogger().info({ hostId, drained }, 'host 摘流标记已更新（drained=true ⇒ 控制面不再把新会话调度给它）')
  return sandboxHostDrainResultSchema.parse({ hostId, drained })
}

/** `GET /api/admin/sandbox/hosts/:hostId`（实时明细；三块各自失败，不整页失败） */
export async function describeSandboxHost(hostId: string): Promise<SandboxHostDetail> {
  const target = await resolveHostTarget(hostId)
  if (target === undefined) throw AppError.notFound(appMsg('app.m345', { p0: hostId }))

  const [healthResult, sidecarsResult, artifactsResult] = await Promise.allSettled([
    getHostHealthLoose(target),
    listSidecarsLoose(target),
    listArtifactsLoose(target),
  ])

  const health = healthResult.status === 'fulfilled' ? sandboxHostLiveHealthSchema.safeParse(healthResult.value) : undefined
  const sidecars = sidecarsResult.status === 'fulfilled' ? sandboxHostLiveSidecarsSchema.safeParse(sidecarsResult.value) : undefined
  const artifacts = artifactsResult.status === 'fulfilled' ? sandboxHostLiveArtifactsSchema.safeParse(artifactsResult.value) : undefined

  return sandboxHostDetailSchema.parse({
    hostId,
    health: health?.success === true ? health.data : null,
    sidecars: sidecars?.success === true ? sidecars.data : null,
    artifacts: artifacts?.success === true ? artifacts.data : null,
    errors: {
      health: describeSettled(healthResult, health),
      sidecars: describeSettled(sidecarsResult, sidecars),
      artifacts: describeSettled(artifactsResult, artifacts),
    },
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

/**
 * 补拉制品（`POST /api/admin/sandbox/hosts/:hostId/bootstrap`）。
 *
 * 顺序与 host 冷启动一致（侧车 → toolbox → agent → runtime）；平台不覆盖的变体**跳过**。
 * 每一项都走 `POST /host/artifacts/pull`（host 自己的 digest 校验 / 物化 / 复用判据），
 * 控制面**不**碰 docker。失败只记进结果，不中断后续项（一台机器上缺一个变体不影响其余）。
 */
export async function bootstrapSandboxHost(hostId: string): Promise<SandboxHostBootstrapResult> {
  const target = await resolveHostTarget(hostId)
  if (target === undefined) throw AppError.notFound(appMsg('app.m345', { p0: hostId }))
  const loaded = await loadSandboxCatalog()
  if (!loaded.ok) throw AppError.conflict(appMsg('app.m343', { p0: loaded.detail }))
  const catalog = loaded.catalog
  const registration = target.registration
  if (registration === undefined) throw AppError.notFound(appMsg('app.m345', { p0: hostId }))

  const platformOk = sandboxHostMatchesPlatform(catalog.manifest.platforms, registration.hostPlatform)
  const steps: SandboxHostBootstrapStep[] = []
  const plan = bootstrapPlanOf(catalog)

  for (const item of plan) {
    if (!platformOk) {
      steps.push(stepOf(item, 'skipped', null))
      continue
    }
    const requestId = bootstrapRequestId({ hostId, kind: item.kind, variant: item.variant, digest: item.digest })
    try {
      const result = await pullArtifactOnHost({
        host: target,
        request: {
          requestId,
          artifact: {
            kind: item.kind,
            ...(item.variant === undefined ? {} : { variant: item.variant }),
            digest: item.digest,
            ...(item.repo === undefined ? {} : { repo: item.repo }),
          },
        },
      })
      steps.push(stepOf(item, result.state === 'ready' ? 'ready' : 'failed', result.state === 'ready' ? null : result.error ?? 'host 拉取未就绪'))
    } catch (error) {
      steps.push(stepOf(item, 'failed', describeHostCallFailure(error)))
    }
  }

  const failed = steps.filter((step) => step.state === 'failed').length
  getLogger().info(
    { hostId, release: catalog.manifest.release, steps: steps.length, failed },
    failed === 0 ? 'host 制品补拉完成' : `host 制品补拉：${String(failed)} 项失败`,
  )
  return sandboxHostBootstrapResultSchema.parse({ hostId, release: catalog.manifest.release, steps })
}

/**
 * 侧车 repo（P1-25b-8）：**显式 `infra.<kind>` 优先**；旧 manifest 没有显式键时才退回裸 kind /
 * `sandboxHost`（阶段 a 的占位语义，只服务 b-8 之前的清单）。
 */
function sidecarRepo(repos: Record<string, string>, kind: 'egress' | 'relay' | 'dockerCli'): string | undefined {
  return repos[`infra.${kind}`] ?? repos[kind] ?? repos.sandboxHost ?? repos.host
}

function stepOf(
  item: { kind: SandboxHostBootstrapStep['kind']; variant?: string; digest: string },
  state: HostBootstrapStepState,
  error: string | null,
): SandboxHostBootstrapStep {
  return {
    kind: item.kind,
    variant: item.variant ?? null,
    digest: item.digest,
    state,
    error,
  }
}

/** 请求 id（≤120 字符；只做"同一次补拉重试"去重，不参与归属） */
function bootstrapRequestId(input: { hostId: string; kind: string; variant?: string; digest: string }): string {
  const tag = input.variant ?? input.digest.replace(/^sha256:/u, '').slice(0, 12)
  return `bs-${input.hostId}-${input.kind}-${tag}-${String(Date.now())}`.slice(0, 120)
}

/** 给回归用：catalog 已加载时生产 plan（避免回归重写一遍顺序） */
export function bootstrapPlanOf(catalog: SandboxCatalog): Array<{ kind: SandboxHostBootstrapStep['kind']; variant?: string; digest: string; repo?: string }> {
  const repos = catalog.manifest.build?.repos ?? {}
  return [
    { kind: 'egress', digest: catalog.manifest.infra.egress, repo: sidecarRepo(repos, 'egress') },
    { kind: 'relay', digest: catalog.manifest.infra.relay, repo: sidecarRepo(repos, 'relay') },
    { kind: 'dockerCli', digest: catalog.manifest.infra.dockerCli, repo: sidecarRepo(repos, 'dockerCli') },
    { kind: 'toolbox', digest: catalog.toolbox.digest, repo: repos.toolbox },
    { kind: 'agent', digest: catalog.agent.seed, repo: repos.agent },
    ...Object.entries(catalog.runtimes).map(([variant, digest]) => ({
      kind: 'runtime' as const,
      variant,
      digest,
      ...(repos[`runtime:${variant}`] === undefined ? {} : { repo: repos[`runtime:${variant}`] }),
    })),
  ]
}