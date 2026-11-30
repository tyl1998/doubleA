/**
 * 冷启动编排（P1-25b-2；设计稿 §3.3「host 拉镜像的网络通路与冷启动顺序」/ §十一 阶段 b「host 骨架 + 制品」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 顺序是契约（不是你随手排的）
 * ─────────────────────────────────────────────────────────────────────
 *   step 0  **manifest**：读 `release.json` → `parseReleaseManifest` → `release:check` 同款判据
 *           ⇒ 未签名 / digest 不是 top digest / 契约版本比 host 新 ⇒ **拒启**（§12「验签失败不启动」）；
 *   step 1  **侧车镜像**（egress / relay / docker-cli）：先拉 —— 因为后面拉起 egress 侧车前
 *           host 必须先有那个镜像，且**此时还没有 egress 侧车**，只能直连白名单或控制面代理。
 *           失败 ⇒ **不拒启**，降级成 `ready=false` + `detail='egress-image-missing'`（§3.3）；
 *   step 2  **toolbox**：pull → 验 digest → `docker cp /opt/toolbox` 物化 → 布局校验；
 *   step 3  **agent**：pull → 验 digest → 物化 seed/tools 两段 → 布局校验；
 *   step 4  **runtime**：基线变体各自 pull（**只拉本机平台覆盖的**；`partial` 的变体不进）；
 *   step 5  **catalog**：扫描本机（`intersectInstalledCatalog`）⇒ 注册值里的 `runtimes/toolbox/agent`。
 *
 * ★ 每一步的失败都**只影响它自己**：toolbox 失败 ⇒ `ready=false`（`toolbox-missing`），但 host 仍然注册
 *   （管理页要看见它、控制面要给它下发 egress 策略）。**没有一步会"静默成功"**：没装上就是没装上，
 *   catalog 只报扫描结果（§3.3 最后一条）。
 *
 * ★ 本文件**不连 Redis / 不写 DB**：它只返回"该注册什么"，注册由 `registration.ts` 做
 *   （host 不读 `chat.active`、不写 owner 键 —— 设计稿 §3.2 / §九）。
 */

import {
  HOST_API_CONTRACT_VERSION,
  isContainerDigest,
  parseReleaseManifest,
  releaseArtifactPlan,
  SANDBOX_CONTRACTS,
  type HostArtifactListResult,
  type ReleaseManifest,
  type SandboxHostRegistration,
} from '@doubulea/shared'

import type { ArtifactManager } from './artifacts/manager.js'
import { intersectInstalledCatalog, readLocalImages } from './artifacts/localImages.js'
import type { DynamicRuntimeEntry } from './artifacts/dynamicRuntimes.js'
import type { ArtifactPuller } from './artifacts/puller.js'
import {
  bootstrapBackoffMs,
  HOST_DETAIL_EGRESS_IMAGE_MISSING,
  HOST_DETAIL_EGRESS_PLACEHOLDER,
  SIDECAR_ARTIFACTS,
  sidecarReadiness,
  type SidecarStatus,
} from './sidecars.js'

/** manifest 的读取结果（`source` 给人看：文件路径 / `--release-json` 内联） */
export type ManifestLoad =
  | { ok: true; manifest: ReleaseManifest; source: string; warnings: string[] }
  | { ok: false; reason: 'missing' | 'unreadable' | 'invalid-json' | 'invalid-shape' | 'unsigned' | 'contract-ahead' | 'bad-digest'; detail: string; source: string }

/** 步骤名（进度事件与日志的同一套词汇） */
export const BOOTSTRAP_STEPS = ['manifest', 'sidecars', 'toolbox', 'agent', 'runtimes', 'catalog'] as const
export type BootstrapStep = (typeof BOOTSTRAP_STEPS)[number]

/**
 * 诊断事件名：主流程步骤之外，**单独**挂一条"这一步为什么没成"。
 * P1-25e 实测：`install` 的 `error`（例如 `layout-invalid: seed：缺文件 …`）只进返回值，
 * 日志里只有笼统的 `layout-invalid`，排查要靠手工 `docker cp` 复现 ⇒ 必须落一条带原因的日志。
 */
const DIAGNOSTIC_STEP_PREFIX = 'diagnostic-'
export type BootstrapEventStep = BootstrapStep | `${typeof DIAGNOSTIC_STEP_PREFIX}${BootstrapStep}`

export interface BootstrapEvent {
  step: BootstrapEventStep
  state: 'start' | 'done' | 'failed'
  detail: string
}

export interface BootstrapOutcome {
  /** 注册值的 `ready` / `detail`（sidecarReadiness 的产物 —— 单一推导） */
  ready: boolean
  detail: string | undefined
  sidecars: SidecarStatus[]
  /** 本机已安装的制品（`hostArtifactListResultSchema` 三数组；来自**扫描**，不是 from 本次 pull 的意图） */
  catalog: HostArtifactListResult
  /** 每步的结局（管理页 / 日志用） */
  steps: { step: BootstrapStep; ok: boolean; detail: string }[]
  manifest: ReleaseManifest
}

export interface BootstrapOptions {
  manifestText: string
  manifestSource: string
  manager: ArtifactManager
  puller: ArtifactPuller
  roots: { toolbox: string; agent: string }
  dockerBin?: string
  hostPlatform: string
  /** `requireSignature=false` 只允许在本地排障 / 回归里用（生产必须 true） */
  requireSignature?: boolean
  /** 重试上限（毫秒）；`0` = 只试一次 */
  retryMaxMs?: number
  /**
   * 侧车进程是否已经拉起（b-5 起由 `sidecarManager.ts` 判定：egress 容器按 digest 在跑、relay 可达）。
   * 缺省 `false` ⇒ 即使镜像齐了也不 ready（b-2~b-4 的语义不变）。
   */
  sidecarsRunning?: boolean
  /**
   * 侧车**已在跑**时的 `detail` 覆盖（`sidecarsRunning=true` 但 relay 不可达 ⇒ `relay-unreachable`）。
   * 只影响"不 ready 的原因"，不改变 `sidecarsRunning` 的判据。
   */
  sidecarDetail?: string
  /** 重试之间的等待（回归脚本传"立即返回"，生产用真 sleep） */
  sleep?: (ms: number) => Promise<void>
  onEvent?: (event: BootstrapEvent) => void
  /** 本机镜像读取（回归脚本传内存实现） */
  readImages?: typeof readLocalImages
  /** 非 manifest 的动态 runtime 登记（重启后从 state 文件恢复；扫描时只保留镜像仍在的） */
  dynamicRuntimes?: readonly DynamicRuntimeEntry[]
  maxAttempts?: number
}

const CONTRACT_KEYS = ['hostApi', 'sandboxSpec'] as const

/**
 * `release.json` 文本 → manifest（**与 `release:check` 同一套判据的运行时子集**）。
 *
 * 判据（顺序即失败原因）：
 *   ① 形状（shared 的 zod）；
 *   ② digest 全部是 top digest（`sha256:<64 hex>`）—— 否则后面"按 digest 引用"全都不成立；
 *   ③ `signing` 头存在（`requireSignature`）；
 *   ④ `contracts.hostApi / sandboxSpec` **不小于**本 host 实现的版本（§十二「契约偏斜：超范围拒绝启动」）。
 */
export function loadManifest(input: { text: string; source: string; requireSignature: boolean }): ManifestLoad {
  const parsed = parseReleaseManifest(safeJson(input.text))
  if (!parsed.ok) {
    const looksLikeJson = safeJson(input.text) !== undefined
    return { ok: false, reason: looksLikeJson ? 'invalid-shape' : 'invalid-json', detail: parsed.error, source: input.source }
  }
  const manifest = parsed.manifest
  const warnings: string[] = []

  const digests = collectDigests(manifest)
  const bad = digests.filter((item) => !isContainerDigest(item.digest))
  if (bad.length > 0) {
    return {
      ok: false,
      reason: 'bad-digest',
      detail: `不是 top digest：${bad.map((item) => `${item.path}=${item.digest}`).join(', ')}`,
      source: input.source,
    }
  }
  if (input.requireSignature && manifest.signing === undefined) {
    return { ok: false, reason: 'unsigned', detail: 'manifest 没有 signing 头 —— 未签名的发布清单不允许部署（§12）', source: input.source }
  }
  if (manifest.signing === undefined) warnings.push('manifest 未签名（requireSignature=false；只允许本地排障）')
  for (const key of CONTRACT_KEYS) {
    if (manifest.contracts[key] < SANDBOX_CONTRACTS[key]) {
      return {
        ok: false,
        reason: 'contract-ahead',
        detail: `manifest 的 contracts.${key}=${String(manifest.contracts[key])} 比本 host 实现的 ${String(SANDBOX_CONTRACTS[key])} 旧 —— 拒绝（§十二 契约偏斜）`,
        source: input.source,
      }
    }
    if (manifest.contracts[key] > SANDBOX_CONTRACTS[key]) {
      warnings.push(`manifest 的 contracts.${key}=${String(manifest.contracts[key])} 比本 host 新；本 host 只按 ${String(SANDBOX_CONTRACTS[key])} 解释`)
    }
  }
  if (!manifest.contracts.agent.includes(1)) warnings.push(`manifest 的 contracts.agent=${String(manifest.contracts.agent.join(','))} 不含 1`)
  return { ok: true, manifest, source: input.source, warnings }
}

/**
 * 跑一遍冷启动（**幂等**：每次重启都会跑；已装好的会 `reused`，不重拉 —— 见 `puller.hasImage`）。
 *
 * 返回 {@link BootstrapOutcome}：`ready`/`detail` 由 `sidecarReadiness` 单一推导，`catalog` 来自**扫描**。
 */
export async function runBootstrap(options: BootstrapOptions): Promise<BootstrapOutcome> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const readImages = options.readImages ?? readLocalImages
  const retryMaxMs = options.retryMaxMs ?? 0
  const maxAttempts = options.maxAttempts ?? defaultAttempts(retryMaxMs)
  const steps: BootstrapOutcome['steps'] = []
  const emit = (event: BootstrapEvent): void => options.onEvent?.(event)

  const loaded = loadManifest({ text: options.manifestText, source: options.manifestSource, requireSignature: options.requireSignature ?? true })
  if (!loaded.ok) {
    // manifest 不可用 ⇒ **没有 catalog 可报**（这是唯一会让调用方拒启的分支，见 main.ts）
    throw new BootstrapFatal(loaded.reason, loaded.detail)
  }
  const manifest = loaded.manifest
  steps.push({ step: 'manifest', ok: true, detail: `release=${manifest.release}${loaded.warnings.length > 0 ? `（${loaded.warnings.join('；')}）` : ''}` })
  emit({ step: 'manifest', state: 'done', detail: manifest.release })

  // ── step 1：侧车镜像（失败只降级，不拒启） ──────────────────────────────
  emit({ step: 'sidecars', state: 'start', detail: '' })
  // P1-25b-8 过渡守卫：三项仍与 host 同 digest ⇒ 不拉（拉的是错误 repo），也不起容器。
  const egressPlaceholder = manifest.infra.egress === manifest.sandbox.host
  const sidecarRun = egressPlaceholder
    ? {
        value: SIDECAR_ARTIFACTS.map<SidecarStatus>((artifact) => ({
          artifact,
          digest: manifest.infra[artifact],
          present: false,
          error: HOST_DETAIL_EGRESS_PLACEHOLDER,
        })),
        attempts: 0,
      }
    : await withRetry({
        maxAttempts,
        retryMaxMs,
        sleep,
        run: async () => {
          const statuses: SidecarStatus[] = []
          for (const artifact of SIDECAR_ARTIFACTS) {
            // ✅ P1-25b-8：显式 repo（`build.repos['infra.egress']` …）优先，见 ArtifactManager#repoFor。
            const repo = options.manager.repoFor(artifact) ?? ''
            const digest = options.manager.digestFor(artifact) ?? ''
            const present = await options.puller.hasImage({ repo, digest })
            if (present) {
              statuses.push({ artifact, digest, present, error: undefined })
              continue
            }
            const pulled = await options.puller.pull({ repo, digest })
            statuses.push({ artifact, digest, present: pulled.ok, error: pulled.ok ? undefined : `${pulled.reason}: ${pulled.detail}` })
          }
          return statuses
        },
        /** 全齐才算成功（否则退避重试；`retryMaxMs=0` ⇒ 只试一次） */
        ok: (statuses) => statuses.every((item) => item.present),
      })
  const sidecars = sidecarRun.value
  const sidecarsOk = sidecars.every((item) => item.present)
  const sidecarDetail = egressPlaceholder ? HOST_DETAIL_EGRESS_PLACEHOLDER : HOST_DETAIL_EGRESS_IMAGE_MISSING
  steps.push({
    step: 'sidecars',
    ok: sidecarsOk,
    detail: sidecarsOk ? 'egress / relay / docker-cli 就绪' : sidecarDetail,
  })
  emit({ step: 'sidecars', state: sidecarsOk ? 'done' : 'failed', detail: sidecarsOk ? 'ok' : sidecarDetail })

  // ── step 2 / 3：toolbox、agent（失败不拒启，但 ready=false） ──────────────
  const plan = releaseArtifactPlan(manifest)
  let toolboxOk = false
  emit({ step: 'toolbox', state: 'start', detail: '' })
  if (plan.toolbox[0] !== undefined) {
    const installed = await installWithRetry(options, 'toolbox', plan.toolbox[0].digest, undefined, maxAttempts, retryMaxMs, sleep)
    toolboxOk = installed
  }
  steps.push({ step: 'toolbox', ok: toolboxOk, detail: toolboxOk ? `digest=${plan.toolbox[0]?.digest ?? ''}` : 'toolbox 未就绪' })
  emit({ step: 'toolbox', state: toolboxOk ? 'done' : 'failed', detail: toolboxOk ? 'ok' : 'toolbox-missing' })

  let agentOk = false
  emit({ step: 'agent', state: 'start', detail: '' })
  const agentEntry = plan.agent[0]
  if (agentEntry !== undefined) {
    agentOk = await installWithRetry(options, 'agent', agentEntry.seed, undefined, maxAttempts, retryMaxMs, sleep)
  }
  steps.push({ step: 'agent', ok: agentOk, detail: agentOk ? `seed=${agentEntry?.seed ?? ''}` : 'agent 未就绪' })
  emit({ step: 'agent', state: agentOk ? 'done' : 'failed', detail: agentOk ? 'ok' : 'agent-missing' })

  // ── step 4：runtime（只拉本机平台覆盖的；partial 的变体不进） ──────────────
  emit({ step: 'runtimes', state: 'start', detail: '' })
  const runtimeResults: { variant: string; ok: boolean }[] = []
  for (const entry of plan.runtimes) {
    // 平台覆盖：manifest.platforms 不覆盖本机 ⇒ 跳过（设计稿 §5.2：`partial` 只算给匹配平台的 host）
    // ⚠️ 判据是"**本机平台**被覆盖"（`options.hostPlatform`），不是"任一 manifest 平台覆盖任一"——
    //    写成后者的话，manifest 里只要有 arm64 就会让 amd64 的 host 也去掉一个它拉不动的变体。
    if (!manifest.platforms.some((platform) => samePlatformFamily(platform, options.hostPlatform))) {
      runtimeResults.push({ variant: entry.variant, ok: false })
      continue
    }
    runtimeResults.push({ variant: entry.variant, ok: await installWithRetry(options, 'runtime', entry.digest, entry.variant, maxAttempts, retryMaxMs, sleep) })
  }
  const runtimesOk = runtimeResults.filter((item) => item.ok).length
  steps.push({ step: 'runtimes', ok: runtimeResults.length === 0 || runtimesOk > 0, detail: `${String(runtimesOk)}/${String(runtimeResults.length)} 变体就绪` })
  emit({ step: 'runtimes', state: 'done', detail: `${String(runtimesOk)}/${String(runtimeResults.length)}` })

  // ── step 5：catalog（**扫描**，不信"本次拉取的意图"） ──────────────────────
  emit({ step: 'catalog', state: 'start', detail: '' })
  const images = await readImages({ dockerBin: options.dockerBin })
  const installed = intersectInstalledCatalog({
    manifest,
    images: images.images,
    roots: options.roots,
    extraRuntimes: options.dynamicRuntimes ?? [],
  })
  const catalog: HostArtifactListResult = {
    contractVersion: HOST_API_CONTRACT_VERSION,
    runtimes: installed.runtimes,
    toolbox: installed.toolbox,
    agent: installed.agent,
  }
  if (images.error !== undefined) steps.push({ step: 'catalog', ok: false, detail: `读本机镜像失败：${images.error}` })
  else {
    steps.push({
      step: 'catalog',
      ok: true,
      detail: `runtimes=${String(catalog.runtimes.length)} toolbox=${String(catalog.toolbox.length)} agent=${String(catalog.agent.length)}`,
    })
  }
  emit({ step: 'catalog', state: 'done', detail: `runtimes=${String(catalog.runtimes.length)}` })

  // ── ready / detail（**单一推导**） ───────────────────────────────────────
  const readiness = sidecarReadiness({ sidecars, sidecarsRunning: options.sidecarsRunning ?? false, egressPlaceholder })
  const toolboxMissing = catalog.toolbox.length === 0
  const agentMissing = catalog.agent.length === 0
  // 优先级（P1-25e 实测修正）：核心制品 → 侧车**进程** → 侧车镜像。
  //   2026-11-26 现象：bootstrap 收尾时侧车已 `reused` 在跑，health 却停在 `egress-image-missing`，
  //   而真正卡住的是 agent（日志 `layout-invalid`）—— 侧车镜像那一项把更根本的原因盖掉了。
  //   侧车**进程**的 detail（`sidecars-not-started` / `relay-unreachable`）仍然优先，
  //   §3.3 的"侧车镜像缺失显式降级"保留在核心制品齐了的时候（F6 反例）。
  let ready = readiness.ready
  let detail = readiness.detail
  if (ready && toolboxMissing) {
    ready = false
    detail = 'toolbox-missing'
  } else if (ready && agentMissing) {
    ready = false
    detail = 'agent-missing'
  } else if (!ready && egressPlaceholder !== true && (toolboxMissing || agentMissing) && options.sidecarDetail !== undefined) {
    ready = false
    detail = agentMissing ? 'agent-missing' : 'toolbox-missing'
  } else if (!ready && options.sidecarDetail !== undefined) {
    detail = options.sidecarDetail
  }

  return { ready, detail, sidecars, catalog, steps, manifest }
}

/** manifest 不可用（唯一会让 host 拒启的分支；`main.ts` 捕获它并以非 0 退出） */
export class BootstrapFatal extends Error {
  readonly reason: string
  constructor(reason: string, detail: string) {
    super(`${reason}: ${detail}`)
    this.name = 'BootstrapFatal'
    this.reason = reason
  }
}

/**
 * 把 {@link BootstrapOutcome} 变成 `sandbox:host:{hostId}` 注册值（形状来自 `shared#identity`）。
 *
 * ⚠️ 这里**只**组装；写 Redis 在 `registration.ts`（本批用一个极小的 RESP 客户端，理由见那里）。
 *   `capacity.slotsUsed` 在 b-3 之前恒 0（容量管理器还没落地），`queueDepth` 同理。
 */
export function bootstrapRegistration(input: {
  outcome: BootstrapOutcome
  hostId: string
  hostApiUrl: string
  hostPlatform: string
  slotsTotal: number
  builderProfiles?: readonly string[]
  now: number
}): SandboxHostRegistration {
  const { outcome } = input
  const toolbox = outcome.catalog.toolbox[0]?.digest
  const agent = outcome.catalog.agent[0]
  return {
    hostId: input.hostId,
    hostApiUrl: input.hostApiUrl,
    capacity: { slotsUsed: 0, slotsTotal: input.slotsTotal, queueDepth: 0 },
    runtimes: Object.fromEntries(outcome.catalog.runtimes.map((item) => [item.variant, item.digest])),
    // ⚠️ schema 要求 toolbox / agent 必填：本机确实没装时给"未装"标记，而不是伪造一个 digest
    toolbox: { digest: toolbox ?? 'absent' },
    agent: { version: agent?.version ?? 1, digest: agent?.digest ?? 'absent' },
    ready: outcome.ready,
    ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
    hostPlatform: input.hostPlatform,
    ...(input.builderProfiles === undefined ? {} : { builderProfiles: [...input.builderProfiles] }),
    heartbeatAt: input.now,
  }
}

// ───────────────────────────── 内部小工具 ─────────────────────────────

/** 装一个制品并退避重试（`kind` 由调用方给 —— 从 digest 反推类别是靠猜，判据不行但"猜错"的代价很高） */
async function installWithRetry(
  options: BootstrapOptions,
  kind: 'toolbox' | 'agent' | 'runtime',
  digest: string,
  variant: string | undefined,
  maxAttempts: number,
  retryMaxMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  const result = await withRetry({
    maxAttempts,
    retryMaxMs,
    sleep,
    run: () => options.manager.install({ kind, digest, ...(variant === undefined ? {} : { variant }) }),
    ok: (installed) => installed.state === 'ready',
  })
  // P1-25e 验收：`install` 的 `error` 只进返回值，日志里只有笼统的 `layout-invalid` ⇒ 这里补一条。
  if (result.value.state !== 'ready' && result.value.error !== null) {
    const step = kind === 'runtime' ? 'runtimes' : kind
    // 用独立事件名：主流程的 `bootstrap-{step}:failed` 只表达"这一步没成"，具体原因放这里
    try {
      options.onEvent?.({ step: `${DIAGNOSTIC_STEP_PREFIX}${step}`, state: 'failed', detail: result.value.error })
    } catch {
      // 观测失败不能改变编排结果
    }
  }
  return result.value.state === 'ready'
}

/** 通用退避（首次立即执行；失败则 `bootstrapBackoffMs(attempt, cap)` 后重试，直到 `maxAttempts`） */
export async function withRetry<T>(input: {
  maxAttempts: number
  retryMaxMs: number
  sleep: (ms: number) => Promise<void>
  run: () => Promise<T>
  ok: (value: T) => boolean
}): Promise<{ value: T; attempts: number }> {
  let attempt = 0
  for (;;) {
    const value = await input.run()
    if (input.ok(value) || attempt + 1 >= Math.max(1, input.maxAttempts)) return { value, attempts: attempt + 1 }
    await input.sleep(bootstrapBackoffMs(attempt, input.retryMaxMs))
    attempt += 1
  }
}

/** `retryMaxMs=0` ⇒ 1 次；否则按 1s/2s/4s… 封顶覆盖到上限（最多 6 次，避免长尾） */
function defaultAttempts(retryMaxMs: number): number {
  if (retryMaxMs <= 0) return 1
  return 6
}

/** `linux/arm64/v8` 与 `linux/arm64` 同族（与 `shared#sandboxHostMatchesPlatform` 同一判据，但只在本文件内用） */
function samePlatformFamily(left: string, right: string): boolean {
  const family = (value: string): string => value.trim().split('/').slice(0, 2).join('/')
  return family(left) === family(right)
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** manifest 里**所有**按 digest 引用的位置（顺序稳定 = 报错信息可断言） */
function collectDigests(manifest: ReleaseManifest): { path: string; digest: string }[] {
  const out: { path: string; digest: string }[] = []
  for (const role of ['backend', 'gateway', 'frontend', 'sandboxHost', 'sandboxBuilder'] as const) {
    out.push({ path: `platform.${role}`, digest: manifest.platform[role] })
  }
  out.push({ path: 'sandbox.host', digest: manifest.sandbox.host })
  out.push({ path: 'sandbox.builder', digest: manifest.sandbox.builder })
  out.push({ path: 'sandbox.base', digest: manifest.sandbox.base.digest })
  out.push({ path: 'sandbox.toolbox', digest: manifest.sandbox.toolbox.digest })
  out.push({ path: 'sandbox.agent.seed', digest: manifest.sandbox.agent.seed })
  out.push({ path: 'sandbox.agent.tools', digest: manifest.sandbox.agent.tools })
  for (const [variant, digest] of Object.entries(manifest.runtimes)) out.push({ path: `runtimes.${variant}`, digest })
  out.push({ path: 'infra.egress', digest: manifest.infra.egress })
  out.push({ path: 'infra.relay', digest: manifest.infra.relay })
  out.push({ path: 'infra.dockerCli', digest: manifest.infra.dockerCli })
  return out
}

/**
 * 测试 / 排障：`manifest.build.repos` 缺项时的兜底仓库名。
 *
 * ⚠️ 命名**必须**与 `release/lib/products.mjs` 的 `repo` 末段一致（`doubulea-sandbox-toolbox` /
 *    `doubulea/sandbox-toolbox` 这类"中划线 vs 斜杠"的差异，会让兜底拼出的仓库名与真实仓库不同
 *    ⇒ 症状是"按兜底拉了一辈子 404"，而 manifest 里明明有正确的 repo）。所以这里只做前缀拼接，
 *    末段名沿用登记表的写法：
 *      · toolbox / agent / base → `doubulea/sandbox-<name>`（release 里是 `doubulea/sandbox-toolbox`）；
 *      · runtime → `doubulea/sandbox-runtime`；
 *      · 侧车 → `doubulea-sandbox-<name>`（`dockerCli` → `doubulea-sandbox-docker-cli`）。
 */
export function fallbackRepoOf(prefix: string): (key: string) => string {
  const base = prefix.replace(/\/+$/u, '')
  const nameOf = (key: string): string => {
    if (key.startsWith('runtime:')) return 'doubulea/sandbox-runtime'
    if (key === 'dockerCli') return 'doubulea-sandbox-docker-cli'
    if (key === 'egress' || key === 'relay' || key === 'host' || key === 'builder') return `doubulea-sandbox-${key}`
    return `doubulea/sandbox-${key}`
  }
  return (key) => (base === '' ? nameOf(key) : `${base}/${nameOf(key)}`)
}

/** 给 `registration.ts` / 管理页用的 `ready` 摘要（不含秘密） */
export function bootstrapSummary(outcome: BootstrapOutcome): Record<string, unknown> {
  return {
    ready: outcome.ready,
    detail: outcome.detail,
    release: outcome.manifest.release,
    runtimes: outcome.catalog.runtimes.map((item) => item.variant),
    toolbox: outcome.catalog.toolbox.length > 0,
    agent: outcome.catalog.agent.length > 0,
    steps: outcome.steps,
    sidecars: outcome.sidecars,
  }
}

/** `ArtifactManager` 的只读视图（`server.ts` 的 `GET /host/artifacts/list` 用它） */
export function managerCatalog(manager: ArtifactManager): HostArtifactListResult {
  return manager.list()
}
