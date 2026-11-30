/**
 * 制品安装的**编排**（P1-25b-2）：pull → 验 digest → 物化 → catalog。`POST /host/artifacts/pull` 与
 * cold start 都走这里（设计稿 §3.3：`runtime / toolbox / agent` 一律走**同一套** digest 校验与进度上报）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么只有一个入口
 * ─────────────────────────────────────────────────────────────────────
 * "不允许绕过该接口手工 `docker pull` 后声称已安装"⇒ 冷启动若另写一条"先拉再用"的路径，就会出现
 * 两种成功定义（接口说 verified，启动说 present）。本文件把它们合成一次 {@link ArtifactManager.install}，
 * 冷启动只是**循环调用它**。
 *
 * ★ `reuse` 判据：`docker image inspect` 读到的 top digest **逐字相等**才跳过拉取。重启后不重拉是
 *   must（`bootstrap` 每次启动都会跑）；但"本机有同名镜像、digest 不同"必须重拉 —— 不能只看 tag。
 */

import {
  digestDirName,
  HOST_API_CONTRACT_VERSION,
  type HostArtifactKind,
  type HostArtifactListResult,
  type ReleaseManifest,
} from '@doubulea/shared'

import { AgentBundle } from '../bundles/agentBundle.js'
import { ToolboxBundle } from '../bundles/toolboxBundle.js'
import type { DynamicRuntimeEntry } from './dynamicRuntimes.js'
import type { ArtifactPuller } from './puller.js'

/** 一次安装的结局（`state` 与 `hostArtifactPullResultSchema` 的三态对齐） */
export interface ArtifactInstallResult {
  kind: HostArtifactKind
  digest: string
  state: 'ready' | 'failed'
  materializedPath: string | null
  progress: number
  error: string | null
  /** `true` = 本机已有且校验过（没走 docker pull） */
  reused: boolean
}

export interface ArtifactManagerOptions {
  manifest: Pick<ReleaseManifest, 'sandbox' | 'runtimes' | 'infra'> & { build?: { repos?: Record<string, string> } }
  puller: ArtifactPuller
  toolbox: ToolboxBundle
  agent: AgentBundle
  /** `repoOf(repoKey)`：`manifest.build.repos` 缺项时的兜底（`HOST_ARTIFACT_REPO_PREFIX` + 末段名） */
  repoOf?: (key: 'host' | 'builder' | 'base' | 'toolbox' | 'agent' | 'egress' | 'relay' | 'dockerCli' | `runtime:${string}`) => string
  /** 启动时从 `{stateRoot}/dynamic-runtimes.json` 恢复的动态 runtime 登记（manifest 已有的变体忽略） */
  dynamicRuntimes?: readonly DynamicRuntimeEntry[]
  /** 动态登记变化时回调（main 负责落盘；回调失败不影响拉取） */
  onDynamicRuntimesChanged?: (entries: readonly DynamicRuntimeEntry[]) => void
  onProgress?: (event: { kind: HostArtifactKind; digest: string; state: 'pulling' | 'materializing' | 'ready' | 'failed'; ratio: number; message: string }) => void
}

/** `sandbox.toolbox.digest` / `sandbox.agent.{seed,tools}` / `runtimes[variant]` 的登记表 */
export function artifactDigests(manifest: Pick<ReleaseManifest, 'sandbox' | 'runtimes'>): {
  toolbox: string
  agentSeed: string
  agentTools: string
  runtimes: Record<string, string>
} {
  return {
    toolbox: manifest.sandbox.toolbox.digest,
    agentSeed: manifest.sandbox.agent.seed,
    agentTools: manifest.sandbox.agent.tools,
    runtimes: manifest.runtimes,
  }
}

export class ArtifactManager {
  private readonly options: ArtifactManagerOptions
  private readonly repos: Record<string, string | undefined>
  /** 非 manifest 的动态 runtime 登记（变体 → digest / base / builder profile） */
  private readonly dynamicRuntimes = new Map<string, DynamicRuntimeEntry>()

  constructor(options: ArtifactManagerOptions) {
    this.options = options
    this.repos = manifestRepos(options.manifest.build?.repos)
    for (const entry of options.dynamicRuntimes ?? []) {
      // manifest 里的基线永远优先：同变体若后来进了发布清单，以 `release.json` 为准。
      if (this.options.manifest.runtimes[entry.variant] !== undefined) continue
      // 旧 base 的动态桶不属于本机的调度面（base 升级后控制面会重建；这里不把它们当已安装）。
      if (entry.baseDigest !== this.options.manifest.sandbox.base.digest) continue
      this.dynamicRuntimes.set(entry.variant, { ...entry })
    }
  }

  /** 动态 runtime 登记（按变体排序；冷启动 catalog / 心跳 / 管理页共用） */
  dynamicRuntimeEntries(): DynamicRuntimeEntry[] {
    return [...this.dynamicRuntimes.values()].sort((left, right) => left.variant.localeCompare(right.variant))
  }

  /**
   * 登记一个**成功拉取**的动态 runtime。
   *
   * 同变体新 digest 覆盖旧值：一个 host 的注册值只能表达"我现在装着哪个 digest"，控制面调度时
   * 以自己 `sandbox_runtimes` 的桶为准，host 侧只需要跟上最近一次被要求安装的那份。
   */
  registerDynamicRuntime(entry: DynamicRuntimeEntry): void {
    if (this.options.manifest.runtimes[entry.variant] !== undefined) return
    const existing = this.dynamicRuntimes.get(entry.variant)
    if (
      existing !== undefined &&
      existing.digest === entry.digest &&
      existing.baseDigest === entry.baseDigest &&
      existing.builderProfileDigest === entry.builderProfileDigest
    ) {
      return
    }
    this.dynamicRuntimes.set(entry.variant, { ...entry })
    this.options.onDynamicRuntimesChanged?.(this.dynamicRuntimeEntries())
  }

  /** 本机已安装的 catalog（`GET /host/artifacts/list` / `POST /host/artifacts/pull` 的 `kind=runtime` 用） */
  list(): HostArtifactListResult {
    const digests = artifactDigests(this.options.manifest)
    const manifestVariants = new Set(Object.keys(digests.runtimes))
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      runtimes: [
        ...Object.entries(digests.runtimes).map(([variant, digest]) => ({
          variant,
          digest,
          baseDigest: this.options.manifest.sandbox.base.digest,
        })),
        ...this.dynamicRuntimeEntries()
          .filter((entry) => !manifestVariants.has(entry.variant))
          .map((entry) => ({ variant: entry.variant, digest: entry.digest, baseDigest: entry.baseDigest })),
      ],
      toolbox: [{ digest: digests.toolbox }],
      agent: [{ version: this.options.manifest.sandbox.agent.version, digest: digests.agentSeed }],
    }
  }

  /**
   * 装一个制品（**唯一**的 pull→验→物化路径）。
   *
   * @param input.kind    `toolbox` / `agent` / `runtime` / 侧车
   * @param input.digest  top digest（manifest 基线见 {@link ArtifactManager.digestFor}；动态 runtime 由
   *                      控制面签名请求携带，拉取成功后用 {@link ArtifactManager.registerDynamicRuntime} 登记）
   */
  async install(input: { kind: HostArtifactKind; digest: string; variant?: string | undefined }): Promise<ArtifactInstallResult> {
    const progress = (state: 'pulling' | 'materializing' | 'ready' | 'failed', ratio: number, message: string): void => {
      this.options.onProgress?.({ kind: input.kind, digest: input.digest, state, ratio, message })
    }

    // P1-25b-8 过渡守卫：占位清单里 `infra.* === sandbox.host`。**不拉、不建**任何侧车容器 ——
    // 拿 host 的 digest 去侧车 repo 拉只会 `pull-failed`，拿 host 镜像起 egress 则是错误镜像。
    if (isSidecarKind(input.kind) && input.digest === this.options.manifest.sandbox.host) {
      progress('failed', 0, 'egress-placeholder')
      return fail(input.kind, input.digest, 'egress-placeholder: manifest.infra.* 仍等于 sandbox.host（阶段 a 的占位）—— 先发布独立侧车制品（P1-25b-8）')
    }

    const repo = this.repoFor(input.kind, input.variant)
    if (repo === undefined) {
      progress('failed', 0, '没有 repo')
      return fail(input.kind, input.digest, '没有 repo（manifest.build.repos 缺这一项，预览前缀也拼不出来）')
    }

    // ── 已有且校验过 ⇒ 直接复用（**host 每次重启都会跑 bootstrap，不重拉是 must**；§3.3 第 1 步同理） ──
    const alreadyPresent = await this.options.puller.hasImage({ repo, digest: input.digest })
    if (alreadyPresent) {
      if (input.kind === 'toolbox') {
        const layout = await this.options.toolbox.verifyLayout(this.options.toolbox.pathFor(input.digest))
        if (layout.ok) {
          progress('ready', 1, 'reused')
          return { kind: input.kind, digest: input.digest, state: 'ready', materializedPath: this.options.toolbox.pathFor(input.digest), progress: 1, error: null, reused: true }
        }
      } else if (input.kind === 'agent') {
        const seedPath = this.options.agent.pathFor(this.options.manifest.sandbox.agent.seed, 'seed')
        const toolsPath = this.options.agent.pathFor(this.options.manifest.sandbox.agent.tools, 'tools')
        if (this.options.agent.verifyLayout(seedPath, 'seed').ok && this.options.agent.verifyLayout(toolsPath, 'tools').ok) {
          progress('ready', 1, 'reused')
          return { kind: input.kind, digest: input.digest, state: 'ready', materializedPath: seedPath, progress: 1, error: null, reused: true }
        }
      } else {
        progress('ready', 1, 'reused')
        return { kind: input.kind, digest: input.digest, state: 'ready', materializedPath: null, progress: 1, error: null, reused: true }
      }
      // 镜像在但**字节不在**（上次物化中途崩了）⇒ 落到下面，重新 `docker create` + `cp`
    }

    // ── runtime / 侧车：只有镜像，没有物化字节（宿主不需要 docker cp） ──────────
    if (input.kind === 'runtime' || input.kind === 'egress' || input.kind === 'relay' || input.kind === 'dockerCli' || input.kind === 'host') {
      progress('pulling', 0.1, 'pull')
      const pulled = await this.options.puller.pull({ repo, digest: input.digest })
      if (!pulled.ok) {
        progress('failed', 1, pulled.reason)
        return fail(input.kind, input.digest, `${pulled.reason}: ${pulled.detail}`)
      }
      progress('ready', 1, 'verified')
      return { kind: input.kind, digest: input.digest, state: 'ready', materializedPath: null, progress: 1, error: null, reused: false }
    }

    // ── toolbox / agent：镜像 + 物化字节 ─────────────────────────────────
    progress('pulling', 0.1, 'pull')
    const pulled = await this.options.puller.pull({ repo, digest: input.digest })
    if (!pulled.ok) {
      progress('failed', 1, pulled.reason)
      return fail(input.kind, input.digest, `${pulled.reason}: ${pulled.detail}`)
    }
    progress('materializing', 0.7, 'materialize')

    if (input.kind === 'toolbox') {
      const bundle = await this.options.toolbox.materialize({ ref: pulled.ref, digest: input.digest })
      if (!bundle.ok) {
        progress('failed', 1, bundle.reason)
        return fail(input.kind, input.digest, `${bundle.reason}: ${bundle.detail}`)
      }
      progress('ready', 1, bundle.reused ? 'reused' : 'materialized')
      return { kind: input.kind, digest: input.digest, state: 'ready', materializedPath: bundle.path, progress: 1, error: null, reused: bundle.reused }
    }

    // agent：一次物化两段（pull 只对 seed 那一次做——tools 与 seed **同一个镜像**，见 §5.2 `sandbox.agent`）
    const agentBundle = await this.options.agent.materialize({
      ref: pulled.ref,
      seedDigest: this.options.manifest.sandbox.agent.seed,
      toolsDigest: this.options.manifest.sandbox.agent.tools,
    })
    if (!agentBundle.ok) {
      progress('failed', 1, agentBundle.reason)
      return fail(input.kind, input.digest, `${agentBundle.reason}: ${agentBundle.detail}`)
    }
    // 契约里 agent 的物化路径 = **seed** 那一段（`/opt/pi/agent` 的挂载源）；tools 是另一个 bind
    progress('ready', 1, agentBundle.reused ? 'reused' : 'materialized')
    return {
      kind: input.kind,
      digest: input.digest,
      state: 'ready',
      materializedPath: agentBundle.seedPath,
      progress: 1,
      error: null,
      reused: agentBundle.reused,
    }
  }

  /**
   * 本 manifest 下可能出现 runtime 镜像的**仓库集合**（GC 用）。
   *
   * 同一份发布的所有变体共用一个 repo（`release/lib/products.mjs`），但 `build.repos` 允许
   * `runtime:<variant>` 逐项覆盖；GC 只删这些 repo 下的镜像 —— 不能拿"猜出来的前缀"去 `docker image rm`。
   */
  runtimeRepos(): string[] {
    const repos = new Set<string>()
    const fallback = this.repos.runtime
    if (fallback !== undefined && fallback.trim() !== '') repos.add(fallback)
    for (const [key, repo] of Object.entries(this.repos)) {
      if (key.startsWith('runtime:') && repo !== undefined && repo.trim() !== '') repos.add(repo)
    }
    const common = this.runtimeRepoFromManifest()
    if (common !== undefined && common.trim() !== '') repos.add(common)
    for (const variant of Object.keys(this.options.manifest.runtimes)) {
      const repo = this.repoFor('runtime', variant)
      if (repo !== undefined && repo.trim() !== '') repos.add(repo)
    }
    return [...repos].sort()
  }

  /** 同一份发布的所有 runtime 变体共用一个 repo（`build.repos['runtime:*']` 的任一项） */
  private runtimeRepoFromManifest(): string | undefined {
    const entries = Object.entries(this.repos)
      .filter(([key, repo]) => key.startsWith('runtime:') && repo !== undefined && repo.trim() !== '')
      .sort(([left], [right]) => left.localeCompare(right))
    return entries[0]?.[1]
  }

  /** 制品 → 仓库（`manifest.build.repos` 优先；缺项按 `repoOf` 兜底） */
  repoFor(kind: HostArtifactKind, variant?: string | undefined): string | undefined {
    if (kind === 'runtime') {
      if (variant === undefined) return undefined
      // 动态变体没有 `runtime:<variant>` 这一项 ⇒ 用同发布里任一 runtime repo；再兜底到前缀推导
      return (
        this.repos[`runtime:${variant}`] ??
        this.repos.runtime ??
        this.runtimeRepoFromManifest() ??
        this.options.repoOf?.(`runtime:${variant}`)
      )
    }
    if (kind === 'host') return this.repos.sandboxHost ?? this.repos.host ?? this.options.repoOf?.('host')
    // P1-25b-8：显式 repo 优先（`build.repos['infra.egress']`…）；旧 manifest 没有显式键时才退回
    // 裸 kind / 前缀推导（本地排障 / b-8 之前的清单）。
    if (isSidecarKind(kind)) return this.repos[`infra.${kind}`] ?? this.repos[kind] ?? this.options.repoOf?.(kind)
    return this.repos[kind] ?? this.options.repoOf?.(kind as 'toolbox' | 'agent' | 'base' | 'builder')
  }

  /**
   * 该 (kind, variant) 在**manifest** 里登记的 digest（**基线**；动态 runtime 不在这里，见
   * {@link ArtifactManager.dynamicRuntimeEntries}）。
   * `host` 不在 manifest 里（host 自己的镜像由部署方按 digest 起容器），恒 `undefined`。
   */
  digestFor(kind: HostArtifactKind, variant?: string | undefined): string | undefined {
    const digests = artifactDigests(this.options.manifest)
    const infra = this.options.manifest.infra
    switch (kind) {
      case 'toolbox':
        return digests.toolbox
      case 'agent':
        return digests.agentSeed
      case 'runtime':
        return variant === undefined ? undefined : digests.runtimes[variant]
      case 'egress':
        return infra.egress
      case 'relay':
        return infra.relay
      case 'dockerCli':
        return infra.dockerCli
      case 'host':
        return undefined
    }
  }

  /** 物化目录名（给管理页 / 日志：`{root}/{hex}` 里的 hex） */
  dirName(digest: string): string {
    return digestDirName(digest)
  }
}

/** 侧车制品（独立 digest / 显式 `infra.*` repo；P1-25b-8） */
function isSidecarKind(kind: HostArtifactKind): kind is 'egress' | 'relay' | 'dockerCli' {
  return kind === 'egress' || kind === 'relay' || kind === 'dockerCli'
}

function fail(kind: HostArtifactKind, digest: string, error: string): ArtifactInstallResult {
  return { kind, digest, state: 'failed', materializedPath: null, progress: 1, error: error.slice(0, 400), reused: false }
}

/** `build.repos` 的记录（键 = `release/lib/manifest.mjs` 写的那套） */
function manifestRepos(repos: Record<string, string> | undefined): Record<string, string | undefined> {
  return repos ?? {}
}
