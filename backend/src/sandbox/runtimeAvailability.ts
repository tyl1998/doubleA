/**
 * 环境选择器的**可用性投影**（P1-25c-4）—— `GET /api/sandbox/runtimes` 的 `runtimes` / `catalog`。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §7.4（`canBuild` = builder 在线；runtimes = catalog ∩
 *       可调度 host，未安装标可构建）与实施计划 P1-25c-4。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 两个集合，别混
 * ─────────────────────────────────────────────────────────────────────
 *   · `installed`：至少一台**可调度 host** 的心跳里 `runtimes[variant] === 期望 digest`。
 *     这是"现在选中就能跑"的集合（旧前端的 `runtimes` 语义）。
 *   · `catalog`：控制面目录里**已知**的变体（`release.json.runtimes` + `sandbox_runtimes.current`），
 *     含尚未安装的；`installed=false` 时前端标"可构建"，选中即触发构建。
 *
 * ⚠️ 判据全部是**纯函数**：host 心跳、manifest、DB 行由调用方喂进来；回归直接断言。
 * ⚠️ **不回退 `none`**：目录里没有的变体不会凭空出现在 catalog 里（阶段 c 的口径）。
 */

import {
  isContainerDigest,
  SANDBOX_VARIANT_EMPTY,
  sandboxHostMatchesPlatform,
  sandboxVariantLabel,
  type SandboxRuntimeCatalogItem,
  type SandboxRuntimeItem,
  type SandboxRuntimeRow,
} from '@doubulea/shared'

/** 一台 host 的可用性投影（来自 `sandbox:host` 心跳 + 摘流标记） */
export interface RuntimeAvailabilityHost {
  hostId: string
  /** 心跳是否在 `3 × 心跳` 内 */
  current: boolean
  /** host 自检是否通过 */
  ready: boolean
  /** 是否被摘流（摘流只挡新调度，环境目录也不该把它算作"已就绪"） */
  drained: boolean
  hostPlatform: string
  toolboxDigest: string
  agentVersion: number
  agentDigest: string
  /** 变体 → 已安装 digest */
  runtimes: Readonly<Record<string, string>>
}

/** 控制面目录（manifest 读不到时只靠动态桶；两边都没有 ⇒ 空目录） */
export interface RuntimeAvailabilityCatalog {
  /** `release.json.runtimes`（基线的发行桶） */
  manifestRuntimes: Readonly<Record<string, string>>
  /** manifest 覆盖的平台；没有 manifest 时为空数组（不做平台筛） */
  platforms: readonly string[]
  toolboxDigest: string | null
  agentVersion: number | null
  agentDigest: string | null
  currentBaseDigest: string | null
  /** `sandbox_runtimes` 的行（只取本模块判断动态变体） */
  dynamicRows: readonly SandboxRuntimeRow[]
  /** 至少一台在线 builder ⇒ 未安装的变体标可构建 */
  buildable: boolean
  /** 运行时镜像仓库前缀（拼 `repo@digest` 给人看） */
  repo: string
}

export interface RuntimeAvailabilityView {
  /** 已就绪（兼容旧字段 `runtimes`） */
  installed: SandboxRuntimeItem[]
  /** 目录全集（含未安装） */
  catalog: SandboxRuntimeCatalogItem[]
}

/** 本 base 下、有唯一 current digest 的动态变体（多个 digest = 不猜，不列） */
export function dynamicRuntimeDigests(rows: readonly SandboxRuntimeRow[], currentBaseDigest: string | null): Map<string, string> {
  const byVariant = new Map<string, Set<string>>()
  for (const row of rows) {
    if (currentBaseDigest === null || row.baseDigest !== currentBaseDigest) continue
    if (row.status !== 'current' || row.digest === null || !isContainerDigest(row.digest)) continue
    const set = byVariant.get(row.variant) ?? new Set<string>()
    set.add(row.digest)
    byVariant.set(row.variant, set)
  }
  const unique = new Map<string, string>()
  for (const [variant, digests] of byVariant) {
    if (digests.size !== 1) continue
    unique.set(variant, [...digests][0] as string)
  }
  return unique
}

/** host 是否可参与调度（新鲜 + ready + 未摘流 + 平台 / toolbox / agent 与目录一致） */
export function hostSchedulableForCatalog(host: RuntimeAvailabilityHost, catalog: RuntimeAvailabilityCatalog): boolean {
  if (!host.current || !host.ready || host.drained) return false
  if (catalog.platforms.length > 0 && !sandboxHostMatchesPlatform([...catalog.platforms], host.hostPlatform)) return false
  if (catalog.toolboxDigest !== null && host.toolboxDigest !== catalog.toolboxDigest) return false
  if (
    catalog.agentVersion !== null &&
    catalog.agentDigest !== null &&
    (host.agentVersion !== catalog.agentVersion || host.agentDigest !== catalog.agentDigest)
  ) {
    return false
  }
  return true
}

/**
 * 目录 + host 心跳 → `{installed, catalog}`。
 *
 * manifest 基线的变体**优先**（与 `selectRuntimeForHost` 的 release 桶优先同口径）；动态变体只在
 * manifest 没有该 id 时补进来。
 */
export function buildRuntimeAvailability(input: RuntimeAvailabilityCatalog & { hosts: readonly RuntimeAvailabilityHost[] }): RuntimeAvailabilityView {
  const expected = new Map<string, { digest: string; source: 'release' | 'dynamic' }>()
  for (const [variant, digest] of Object.entries(input.manifestRuntimes)) {
    if (!isContainerDigest(digest)) continue
    expected.set(variant, { digest, source: 'release' })
  }
  for (const [variant, digest] of dynamicRuntimeDigests(input.dynamicRows, input.currentBaseDigest)) {
    if (!expected.has(variant)) expected.set(variant, { digest, source: 'dynamic' })
  }

  const schedulable = input.hosts.filter((host) => hostSchedulableForCatalog(host, input))
  const catalog: SandboxRuntimeCatalogItem[] = []
  for (const [variant, entry] of expected) {
    if (variant === SANDBOX_VARIANT_EMPTY || variant.trim() === '') continue
    const hosts = schedulable
      .filter((host) => host.runtimes[variant] === entry.digest)
      .map((host) => host.hostId)
      .sort((left, right) => left.localeCompare(right))
    catalog.push({
      id: variant,
      label: sandboxVariantLabel(variant),
      image: hosts.length > 0 ? `${input.repo}@${entry.digest}` : null,
      installed: hosts.length > 0,
      hosts,
      buildable: input.buildable,
      source: entry.source,
    })
  }
  catalog.sort((left, right) => left.id.localeCompare(right.id))

  const installed = catalog
    .filter((item) => item.installed && item.image !== null)
    .map((item) => ({ id: item.id, label: item.label, image: item.image as string }))
  return { installed, catalog }
}