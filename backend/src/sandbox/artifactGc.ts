/**
 * 制品 GC 的控制面侧（P1-25f-1）。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2（runtime 分桶 / `superseded`）/ §5.3（toolbox /
 *       agent 按 digest 物化）/ §十二（registry 保留策略）；实施计划 P1-25f-1。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 谁决定删什么
 * ─────────────────────────────────────────────────────────────────────
 *   · 控制面只负责 **存活集**：`release.json` 的基线 + `sandbox_runtimes` 里本 base 的
 *     `current` / `partial` 桶（动态构建的 runtime **不在 manifest 里**，不告诉 host 就会被误删）；
 *   · host 负责 **引用计数与删除**：它还能看到本机运行中容器的 label（控制面看不到别的机器的容器），
 *     两者合并后才删；控制面**不**下发"要删什么"。
 *
 * ⚠️ 拿不到 `release.json` 时整轮跳过：没有基线就不知道哪些 digest 仍被 manifest 引用，宁可留着。
 * ⚠️ DB 行清理（`superseded` / `failed`）与镜像回收分开：行删了只代表"不再保留这个桶"，镜像仍由
 *    host 按引用计数回收；顺序反过来会让"行已删、镜像还在"变成永久垃圾，但不会误删在跑容器。
 */

import {
  releaseArtifactPlan,
  type ArtifactGcKeep,
  type HostArtifactGcResult,
  type SandboxRuntimeRow,
} from '@doubulea/shared'

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { loadSandboxCatalog } from './catalog.js'
import { gcArtifactsOnHost, HostCallError, listHostRegistrations, listHostTargetsSafe } from './hostClient.js'
import { listAllRuntimeRows, pruneRuntimeRows, retireStaleBaseBuckets } from './runtimeCatalog.js'

/** 从 manifest + DB 桶算出"控制面认为还活着"的 digest（纯函数；回归直接断言） */
export function artifactKeepFrom(input: {
  manifest:
    | {
        runtimes: Record<string, string>
        sandbox: { toolbox: { digest: string }; agent: { version: number; seed: string; tools: string } }
      }
    | undefined
  rows: readonly SandboxRuntimeRow[]
  currentBaseDigest: string | null
}): ArtifactGcKeep {
  const keep: { runtimes: Set<string>; toolbox: Set<string>; agent: Set<string> } = {
    runtimes: new Set<string>(),
    toolbox: new Set<string>(),
    agent: new Set<string>(),
  }
  if (input.manifest !== undefined) {
    const plan = releaseArtifactPlan(input.manifest)
    for (const item of plan.runtimes) keep.runtimes.add(item.digest)
    for (const item of plan.toolbox) keep.toolbox.add(item.digest)
    for (const item of plan.agent) {
      keep.agent.add(item.seed)
      keep.agent.add(item.tools)
    }
  }
  for (const row of input.rows) {
    if (input.currentBaseDigest !== null && row.baseDigest !== input.currentBaseDigest) continue
    if (row.status !== 'current' && row.status !== 'partial') continue
    if (row.digest === null) continue
    keep.runtimes.add(row.digest)
  }
  return {
    runtimes: [...keep.runtimes].sort(),
    toolbox: [...keep.toolbox].sort(),
    agent: [...keep.agent].sort(),
  }
}

export interface ArtifactKeepSnapshot {
  release: string
  baseDigest: string
  keep: ArtifactGcKeep
}

/** 当前保留集快照（ADMIN 只读出口；给 registry 保留策略 / 排障用） */
export async function readArtifactKeepSnapshot(): Promise<
  { ok: true; snapshot: ArtifactKeepSnapshot } | { ok: false; reason: 'catalog-unavailable' | 'runtime-rows-unavailable'; detail: string }
> {
  const catalog = await loadSandboxCatalog()
  if (!catalog.ok) return { ok: false, reason: 'catalog-unavailable', detail: catalog.detail }
  let rows: SandboxRuntimeRow[]
  try {
    rows = await listAllRuntimeRows()
  } catch (error) {
    return { ok: false, reason: 'runtime-rows-unavailable', detail: errorMessage(error) }
  }
  return {
    ok: true,
    snapshot: {
      release: catalog.catalog.manifest.release,
      baseDigest: catalog.catalog.base.digest,
      keep: artifactKeepFrom({ manifest: catalog.catalog.manifest, rows, currentBaseDigest: catalog.catalog.base.digest }),
    },
  }
}

export interface HostArtifactGcReport {
  hostId: string
  ok: boolean
  dryRun: boolean
  /** 成功时的 host 回执；失败为 null */
  result: HostArtifactGcResult | null
  /** 失败原因（`HostCallError.reason` / `unsupported`） */
  reason: string | null
  message: string | null
}

export interface ArtifactGcRunReport {
  dryRun: boolean
  /** 本轮采用的存活集；`null` = 跳过了（没有 catalog / 读桶失败） */
  keep: ArtifactGcKeep | null
  hosts: HostArtifactGcReport[]
  /** 过期的 `superseded` / `failed` 行删除数（dryRun 恒 0） */
  prunedRuntimeRows: number
  /** 跳过原因（没有 catalog / DB 不可用 / 已关闭） */
  skipped: string | null
}

/** 单台 host 的 GC（管理页 / 排障；不写 DB） */
export async function gcSandboxHostArtifacts(hostId: string, options: { dryRun?: boolean } = {}): Promise<HostArtifactGcReport> {
  const targets = await listHostTargetsSafe()
  const target = targets.find((item) => item.hostId === hostId)
  if (target === undefined) {
    return { hostId, ok: false, dryRun: options.dryRun === true, result: null, reason: 'host-not-registered', message: null }
  }
  const catalog = await loadSandboxCatalog()
  if (!catalog.ok) {
    return { hostId, ok: false, dryRun: options.dryRun === true, result: null, reason: 'catalog-unavailable', message: catalog.detail }
  }
  const rows = await listAllRuntimeRows().catch(() => [])
  const keep = artifactKeepFrom({ manifest: catalog.catalog.manifest, rows, currentBaseDigest: catalog.catalog.base.digest })
  return await gcOneHost(target, keep, options.dryRun === true)
}

/**
 * 全量 GC（周期清理器 / ADMIN 手动触发）：先让旧 base 桶失效，再逐台 host 下发存活集，最后清过期行。
 *
 * ⚠️ host 调用串行：GC 会 `docker image rm` / 删目录，并发打满会让宿主机 IO 抖动；主机数量是"几台"量级。
 */
export async function gcAllSandboxHostArtifacts(options: { dryRun?: boolean; prune?: boolean } = {}): Promise<ArtifactGcRunReport> {
  const dryRun = options.dryRun === true
  const catalog = await loadSandboxCatalog()
  if (!catalog.ok) {
    return { dryRun, keep: null, hosts: [], prunedRuntimeRows: 0, skipped: `catalog-unavailable: ${catalog.detail}` }
  }
  // `dryRun` 不写 DB：旧 base 的失效是下一轮真实 GC 的第一步，预演只按当前行给存活集。
  if (!dryRun) {
    try {
      await retireStaleBaseBuckets(catalog.catalog.base.digest)
    } catch (error) {
      return { dryRun, keep: null, hosts: [], prunedRuntimeRows: 0, skipped: `retire-stale-buckets-failed: ${errorMessage(error)}` }
    }
  }

  let rows: SandboxRuntimeRow[]
  try {
    rows = await listAllRuntimeRows()
  } catch (error) {
    return { dryRun, keep: null, hosts: [], prunedRuntimeRows: 0, skipped: `runtime-rows-unavailable: ${errorMessage(error)}` }
  }
  const keep = artifactKeepFrom({ manifest: catalog.catalog.manifest, rows, currentBaseDigest: catalog.catalog.base.digest })
  let targets: Awaited<ReturnType<typeof listHostRegistrations>>
  try {
    targets = await listHostRegistrations()
  } catch (error) {
    // 读不到注册表 ⇒ 不知道有哪些 host 在用旧 digest；这一轮连 DB 行也不清（保字优先）。
    return { dryRun, keep: null, hosts: [], prunedRuntimeRows: 0, skipped: `host-registry-unavailable: ${errorMessage(error)}` }
  }
  const hosts: HostArtifactGcReport[] = []
  for (const target of targets) {
    hosts.push(await gcOneHost(target, keep, dryRun))
  }

  let prunedRuntimeRows = 0
  if (!dryRun && options.prune !== false) {
    try {
      const pruned = await pruneRuntimeRows({
        now: Date.now(),
        retentionMs: config.sandbox.runtimeRetentionDays * 24 * 60 * 60 * 1000,
      })
      prunedRuntimeRows = pruned.removed
    } catch (error) {
      // 行清理失败不影响 host 回收结果；下一轮再来
      getLogger().warn({ err: error }, 'runtime 过期桶清理失败（下一轮继续）')
    }
  }

  const failed = hosts.filter((host) => !host.ok).length
  getLogger().info(
    {
      dryRun,
      hosts: hosts.length,
      failed,
      keptRuntimes: keep.runtimes.length,
      prunedRuntimeRows,
    },
    dryRun ? '制品 GC 预演完成' : '制品 GC 完成',
  )
  return { dryRun, keep, hosts, prunedRuntimeRows, skipped: null }
}

async function gcOneHost(
  target: Awaited<ReturnType<typeof listHostTargetsSafe>>[number],
  keep: ArtifactGcKeep,
  dryRun: boolean,
): Promise<HostArtifactGcReport> {
  try {
    const result = await gcArtifactsOnHost({ host: target, request: { dryRun, keep } })
    return { hostId: target.hostId, ok: true, dryRun, result, reason: null, message: null }
  } catch (error) {
    if (error instanceof HostCallError) {
      // 501 = 旧 host（P1-25f-1 之前）还没实现该端点：不是"这台坏了"，跳过即可。
      const reason = error.status === 501 ? 'unsupported' : error.reason
      return { hostId: target.hostId, ok: false, dryRun, result: null, reason, message: error.message }
    }
    return { hostId: target.hostId, ok: false, dryRun, result: null, reason: 'unreachable', message: errorMessage(error) }
  }
}

/** 周期 GC 的启停（进程级；`SANDBOX_ARTIFACT_GC_SEC=0` 关闭） */
let timer: NodeJS.Timeout | undefined
let ticking: Promise<void> | undefined
let lastRunAt: number | undefined

export function startArtifactGc(): boolean {
  if (config.sandbox.artifactGcSec <= 0 || timer !== undefined) return false
  const intervalMs = config.sandbox.artifactGcSec * 1000
  timer = setInterval(runTick, intervalMs)
  timer.unref()
  getLogger().info({ intervalSec: config.sandbox.artifactGcSec }, '制品 GC 周期清理器已启动')
  return true
}

export async function stopArtifactGc(): Promise<void> {
  if (timer !== undefined) {
    clearInterval(timer)
    timer = undefined
  }
  const pending = ticking
  if (pending !== undefined) {
    await pending.catch((error: unknown) => {
      getLogger().debug({ err: error }, '等待在飞的制品 GC 轮次时出错（进程正在退出，已忽略）')
    })
  }
}

export function getArtifactGcStats(): { running: boolean; intervalSec: number; lastRunAt: number | undefined } {
  return { running: timer !== undefined, intervalSec: config.sandbox.artifactGcSec, lastRunAt }
}

function runTick(): void {
  if (ticking !== undefined) return
  ticking = (async () => {
    lastRunAt = Date.now()
    try {
      await gcAllSandboxHostArtifacts()
    } catch (error) {
      getLogger().error({ err: error }, '制品 GC 出错（下一轮继续）')
    } finally {
      ticking = undefined
    }
  })()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}