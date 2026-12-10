/**
 * `sandbox-host` 入口（P1-25b-2）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 启动顺序（与 `bootstrap.ts` 的冷启动顺序**是同一件事**，这里只负责"失败怎么办"）
 * ─────────────────────────────────────────────────────────────────────
 *   1. `loadHostConfig`：env 不合法 / 绑定端口失败 ⇒ 非 0 退出（配置错误没有降级空间）；
 *   2. 读 `release.json` + 契约判据（`loadManifest`）；
 *      ——**manifest 不可用的唯一分支是拒启**（未签名 / digest 坏 / 契约偏斜）；
 *   3. `claimSandboxHost`：同 id 的活 host 在别的机器上 ⇒ **拒启**并打印冲突原值（设计稿 §4）；
 *      Redis 不可达 ⇒ 不拒启（同 v1 纪律：注册表离线更可能是 Redis 的问题，不是 host 的）；
 *   4. 起 Host API（`createHostServer`）——**先起服务再 bootstrap**：控制面要能探活与下发密钥，
 *      而制品拉取可能要几分钟；
 *   5. `runBootstrap`：失败**不退出**，以 `ready=false` + `detail` 注册（§3.3 的显式降级）；
 *      之后（b-5）**按 digest 拉起 egress 侧车**并重算就绪（侧车起来了才算 ready）；
 *   6. `heartbeat.start()`（每拍顺带核对侧车，digest 变了会重建）；
 *   7. `SIGTERM` / `SIGINT`：停心跳 → 按归属删注册 → 关服务（**不删容器**，§8.3）。
 *
 * ★ 本文件**唯一**允许碰 `process.exit` 的地方是 fatal 分支；其余失败都是降级 + 日志。
 */

import { existsSync, readFileSync } from 'node:fs'

import { HOST_WORKSPACE_CALLBACK_ROUTES, newSandboxHostRegistration, type SandboxHostRegistration, type HostWorkspaceWatcherBatch } from '@doubulea/shared'

import { AgentBundle } from './bundles/agentBundle.js'
import { ToolboxBundle } from './bundles/toolboxBundle.js'
import { ArtifactGc } from './artifacts/gc.js'
import { loadDynamicRuntimes, mergeInstalledRuntimes, mergeRuntimeRegistration, saveDynamicRuntimes } from './artifacts/dynamicRuntimes.js'
import type { DynamicRuntimeEntry } from './artifacts/dynamicRuntimes.js'
import { ArtifactManager } from './artifacts/manager.js'
import { DockerArtifactPuller } from './artifacts/puller.js'
import {
  bootstrapRegistration,
  bootstrapSummary,
  BootstrapFatal,
  fallbackRepoOf,
  loadManifest,
  runBootstrap,
  type BootstrapOutcome,
} from './bootstrap.js'
import { CapacityLedger } from './capacity.js'
import { describeHostConfig, loadHostConfig } from './config.js'
import { spawnRunner } from './exec.js'
import { DockerLifecycle } from './docker/lifecycle.js'
import { createEgressPolicyManager } from './egressPolicy.js'
import { ensureStateRoots, startHostProcess } from './processGuard.js'
import { createHeartbeat, withReadiness, type HeartbeatLoop } from './heartbeat.js'
import { createHostLogger } from './log.js'
import { claimSandboxHost, releaseSandboxHost, ResplRedis, type RedisConnection } from './registration.js'
import type { CapacitySnapshot } from './capacity.js'
import { checkTrustedKey, readReleaseFile } from './releaseFile.js'
import { createHostServer } from './server.js'
import { postSignedHostCallback } from './callback/post.js'
import { WorkspaceBackup } from './workspace/backup.js'
import { WorkspaceGc } from './workspace/gc.js'
import { createMinioWorkspaceStore } from './workspace/s3.js'
import { WorkspaceService } from './workspace/service.js'
import { WorkspaceWatcher } from './workspace/watcher.js'
import { createSidecarManager } from './sidecarManager.js'
import { liveHostReadiness } from './sidecars.js'

/** 读 `package.json` 的 version（镜像里路径 = 仓库根的 `sandbox-host/package.json`；读不到回 `0.1.0`） */
function hostVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : '0.1.0'
  } catch {
    return '0.1.0'
  }
}

function describeIssues(issues: readonly { field: string; message: string }[]): string {
  return issues.map((issue) => `${issue.field}: ${issue.message}`).join('\n  ')
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes('--check-config')
  const loaded = loadHostConfig()
  if (!loaded.ok) {
    // 配置错误走 stderr（logger 还没建）；这是唯一"宁可红也别跑"的一类
    process.stderr.write(`sandbox-host 配置不合法：\n  ${describeIssues(loaded.issues)}\n`)
    process.exit(2)
    return
  }
  const config = loaded.config
  const logger = createHostLogger(config)
  const description = describeHostConfig(config)

  if (checkOnly || config.mode === 'check') {
    process.stdout.write(`sandbox-host 配置（--check-config）：\n`)
    for (const [key, value] of Object.entries(description)) process.stdout.write(`  ${key}: ${value}\n`)
    for (const warning of loaded.warnings) process.stderr.write(`  ⚠️ ${warning.field}: ${warning.message}\n`)
    return
  }

  logger.info({ event: 'config', ...description }, 'sandbox-host 启动')
  // 启动期目录兜底：宿主 bind 覆盖时 stateRoot / workspace / skill 根可能不存在（多机常态）。
  // 建不出来 ⇒ 配置错误（exit 2），不要跑到 bootstrap 才反复失败。
  const dirs = ensureStateRoots([config.roots.state, config.roots.toolbox, config.roots.agent, config.workspace.root, config.workspace.skillRoot])
  if (!dirs.ok) {
    logger.fatal({ event: 'state-root-unwritable', detail: dirs.detail }, '执行面目录建不出来 —— 拒绝启动')
    process.exit(2)
    return
  }

  // ── 2. manifest ────────────────────────────────────────────────────────
  const release = readReleaseFile({
    releaseFile: config.release.file,
    trustedKeyFile: config.release.trustedKeyFile,
    stateRoot: config.roots.state,
    exists: existsSync,
    readFile: (path) => readFileSync(path, 'utf8'),
  })
  if (!release.ok) {
    logger.fatal({ event: 'release-missing', source: release.source, reason: release.reason, detail: release.detail }, '没有可用的 release.json —— 拒绝启动')
    process.exit(3)
    return
  }
  const manifestCheck = loadManifest({ text: release.text, source: release.source, requireSignature: true })
  if (!manifestCheck.ok) {
    logger.fatal({ event: 'release-rejected', source: manifestCheck.source, reason: manifestCheck.reason, detail: manifestCheck.detail }, 'release.json 不可用 —— 拒绝启动')
    process.exit(3)
    return
  }
  for (const warning of manifestCheck.warnings) logger.warn({ event: 'release-warning', detail: warning }, warning)

  const trusted = checkTrustedKey({ manifestPublicKeyPem: manifestCheck.manifest.signing?.publicKeyPem, trustedKeyPem: release.trustedKeyPem })
  if (!trusted.ok) {
    logger.fatal({ event: 'trust-root-mismatch', detail: trusted.detail }, '信任根不一致 —— 拒绝启动（§12）')
    process.exit(3)
    return
  }

  // ── 3. Redis + 抢注 ────────────────────────────────────────────────────
  const redisUrl = config.redisUrl
  let redis: RedisConnection | undefined
  let redisClient: ResplRedis | undefined
  if (redisUrl !== undefined && redisUrl.trim() !== '') {
    try {
      redisClient = await ResplRedis.open(redisUrl)
      redis = redisClient
    } catch (error) {
      logger.error({ event: 'redis-unavailable', detail: error instanceof Error ? error.message : String(error) }, 'Redis 不可达：继续启动（注册表离线只影响调度，不影响已有容器）')
    }
  } else {
    logger.warn({ event: 'redis-not-configured' }, '没有 SANDBOX_HOST_REDIS_URL：本进程不会写 sandbox:host（只适合本地排障）')
  }

  // ── 4. 制品管理（b-2 的核心） ───────────────────────────────────────────
  const puller = new DockerArtifactPuller({
    registries: config.registries,
    proxy: config.registryProxy,
    dockerBin: config.dockerBin,
  })
  const toolbox = new ToolboxBundle({ toolboxRoot: config.roots.toolbox, dockerBin: config.dockerBin })
  const agent = new AgentBundle({ agentRoot: config.roots.agent, dockerBin: config.dockerBin })
  // 非 manifest 的动态 runtime 登记（重启后仍能上报已拉过的变体；坏文件 ⇒ 空，不影响启动）
  const dynamicRuntimeFile = `${config.roots.state}/dynamic-runtimes.json`
  const manager = new ArtifactManager({
    manifest: manifestCheck.manifest,
    puller,
    toolbox,
    agent,
    repoOf: fallbackRepoOf(config.registries.repoPrefix),
    dynamicRuntimes: loadDynamicRuntimes(dynamicRuntimeFile),
    onDynamicRuntimesChanged: (entries) => {
      if (!saveDynamicRuntimes(dynamicRuntimeFile, entries)) {
        logger.warn({ event: 'dynamic-runtime-persist-failed', file: dynamicRuntimeFile }, '动态 runtime 登记落盘失败（本次拉取与调度不受影响；重启后会丢这份记忆）')
      }
    },
    onProgress: (event) => logger.info({ event: 'artifact-progress', ...event }, event.message),
  })

  // ── 4a. egress 策略落盘（b-5）：策略由控制面推，host 只写文件（侧车 5s 热重载） ────────────
  const egressPolicy = createEgressPolicyManager({
    policyFile: `${config.egress.policyDir}/policy.json`,
    log: (level, fields, message) => logger[level](fields, message),
  })
  const sidecars = createSidecarManager({
    dockerBin: config.dockerBin,
    network: config.network,
    infra: manifestCheck.manifest.infra,
    hostDigest: manifestCheck.manifest.sandbox.host,
    // 侧车镜像的存在性判断与 `docker create` 必须用同一套 `{repo}@{digest}`（裸 digest 在 OrbStack 下恒失败）
    repos: {
      egress: manager.repoFor('egress'),
      relay: manager.repoFor('relay'),
      dockerCli: manager.repoFor('dockerCli'),
    },
    egress: {
      containerName: config.egress.containerName,
      policyDir: config.egress.policyDir,
      containerPolicyDir: config.egress.containerPolicyDir,
      containerPolicyPath: config.egress.containerPolicyPath,
      port: config.egress.port,
      modelIdleTimeoutMs: config.egress.modelIdleTimeoutMs,
    },
    relayUrl: config.relayUrl,
    containerNames: {
      relay: config.sidecars.relayContainer,
      dockerCli: config.sidecars.dockerCliContainer,
    },
    log: (level, fields, message) => logger[level](fields, message),
  })

  // ── 4b. 容器生命周期（b-3）：容量 + 登记册 + 对账（**不建任何容器**） ─────────────────
  const ledger = new CapacityLedger({ slotsTotal: config.slots, queueTtlMs: config.queueTtlMs })
  const lifecycleRunner = spawnRunner({ timeoutMs: 120_000 })
  const lifecycle = new DockerLifecycle({
    dockerBin: config.dockerBin,
    runner: lifecycleRunner,
    network: config.network,
    ledger,
    hostId: config.hostId,
    ...(config.ownerClaim === 'host' && redis !== undefined
      ? { owner: { redis, ttlMs: config.ownerClaimTtlMs } }
      : {}),
    // 物化目录：**只报 manifest 登记过的那一份**（`docker cp` 的落点由 `{root}/{hex}` 唯一决定）。
    // 目录在不在由 `bootstrap` 负责装；这里不查存在性 —— 查了也不会改变 `docker create` 的 argv。
    materialized: () => ({
      toolbox: toolbox.pathFor(manifestCheck.manifest.sandbox.toolbox.digest),
      agentSeed: agent.pathFor(manifestCheck.manifest.sandbox.agent.seed, 'seed'),
      agentTools: agent.pathFor(manifestCheck.manifest.sandbox.agent.tools, 'tools'),
    }),
    stopTimeoutSec: config.stopTimeoutSec,
    idleTtlMs: config.idleTtlSec * 1_000,
    // `docker create` 的镜像引用必须 `{repo}@{digest}`（裸 top digest ⇒ No such image）——
    // repo 由 manifest 的 `build.repos['runtime:<variant>']` 提供，与 artifact pull 同一份来源。
    repoFor: (kind, variant) => manager.repoFor(kind, variant),
    onEvent: (event) => {
      const level = event.type === 'error' ? 'warn' : 'debug'
      logger[level]({ event: `lifecycle-${event.type}`, ...event.detail }, `lifecycle ${event.type}`)
    },
  })

  // ── 4d. 制品 GC（P1-25f-1）：存活集 = manifest + 运行中容器 label + 控制面额外给的动态桶 ──
  const artifactGc = new ArtifactGc({
    manifest: manifestCheck.manifest,
    manager,
    toolbox,
    agent,
    dockerBin: config.dockerBin,
    runner: lifecycleRunner,
    containers: async () => {
      const listed = await lifecycle.listContainers()
      if (!listed.ok) throw new Error(`容器清单读取失败：${listed.error.reason}`)
      return listed.value.containers.map((container) => container.labels)
    },
    log: { warn: (fields, message) => logger.warn({ event: 'artifact-gc', ...fields }, message) },
  })

  // P1-25b-8 过渡守卫：三项仍与 host 同 digest ⇒ 特指"占位清单"，不是"镜像没拉到"。
  const egressPlaceholder = manifestCheck.manifest.infra.egress === manifestCheck.manifest.sandbox.host

  let outcome: BootstrapOutcome | undefined
  /** 核心制品（toolbox/agent）是否就绪 —— 与侧车实时状态分开（后者由 heartbeat 每拍更新） */
  let coreReady = false
  /** 三项侧车镜像是否都在（heartbeat 用 `probeUnmanaged` 刷新） */
  let sidecarImagesPresent = false
  /** 侧车进程实时状态（egress label / relay 探活；bootstrap + heartbeat 共同写） */
  let sidecarState: { sidecarsRunning: boolean; detail: string | undefined } = { sidecarsRunning: false, detail: undefined }

  /**
   * health / 注册值的**实时**就绪：`coreReady && sidecarImagesPresent && sidecarState.sidecarsRunning`。
   *
   * ⚠️ 不再直接读 `outcome.ready`：bootstrap 一次失败就把 ready 写死会让心跳恢复后 health 永远 false
   *    （P1-25b-5 遗留缺陷，2026-11-26 实测）。
   */
  const liveReadiness = (): { ready: boolean; detail: string | undefined } =>
    liveHostReadiness({
      coreReady,
      ...(outcome?.detail === undefined ? {} : { coreDetail: outcome.detail }),
      sidecarImagesPresent,
      sidecarsRunning: sidecarState.sidecarsRunning,
      ...(sidecarState.detail === undefined ? {} : { sidecarDetail: sidecarState.detail }),
      egressPlaceholder,
    })

  const readiness = (): { ready: boolean; detail: string | undefined; catalog: ReturnType<ArtifactManager['list']>; manifest?: BootstrapOutcome['manifest'] } | undefined => {
    if (outcome === undefined) return undefined
    const live = liveReadiness()
    return {
      ready: live.ready,
      detail: live.detail,
      catalog: mergeInstalledRuntimes(outcome.catalog, manager.dynamicRuntimeEntries()),
      manifest: outcome.manifest,
    }
  }

  // 抢注用的注册值：`bootstrap` 还没跑完 ⇒ 先按 `ready=false` 占位（§3.3 冷启动第 2 步）
  let registration = bootstrapRegistration({
    outcome: {
      ready: false,
      detail: 'bootstrapping',
      sidecars: [],
      // ⚠️ 启动占位**不能**用 `manager.list()`：那是"manifest 期望"，不是"本机已装"。
      //    用它注册会让管理页在 bootstrap 完成前显示「toolbox/agent 一致 · 运行时 7/7」——
      //    哪怕物化还没开始（2026-11-25 实测）。空 catalog = 如实回答"还没扫描到"。
      catalog: { ...manager.list(), runtimes: [], toolbox: [], agent: [] },
      steps: [],
      manifest: manifestCheck.manifest,
    },
    hostId: config.hostId,
    hostApiUrl: config.hostApiUrl,
    hostPlatform: config.hostPlatform,
    slotsTotal: config.slots,
    now: Date.now(),
  })

  /** 注册值里补齐**动态 runtime**（manifest 基线优先；心跳每拍都会带上最新登记） */
  const withDynamicRuntimes = (current: SandboxHostRegistration, entries: readonly DynamicRuntimeEntry[]): SandboxHostRegistration => ({
    ...current,
    runtimes: mergeRuntimeRegistration(current.runtimes, entries, manifestCheck.manifest.runtimes),
  })

  if (redis !== undefined) {
    const claim = await claimSandboxHost({
      redis,
      registration,
      heartbeatSec: config.heartbeatSec,
      selfHost: config.hostApiUrl,
    })
    if (claim.verdict === 'conflict') {
      logger.fatal({ event: 'identity-conflict', key: `sandbox:host:${config.hostId}`, existing: claim.existing }, '同 id 的 host 已在别的机器上运行 —— 拒绝启动（改 SANDBOX_HOST_ID 或修掉那台）')
      redisClient?.close()
      process.exit(1)
      return
    }
    logger.info({ event: 'identity-claim', verdict: claim.verdict }, 'sandbox:host 抢注完成')
  }

  // ── 5. Host API（先起服务，再 bootstrap） ───────────────────────────────
  // ── 4c. workspace 数据面（d-1 / d-2）：字节根 + 闸门 + 冷备 + GC + watcher；不连库、不写 Redis ──
  const objectStore = config.s3 === undefined ? undefined : createMinioWorkspaceStore(config.s3)
  const workspaceBackup = new WorkspaceBackup({
    root: config.workspace.root,
    store: objectStore,
    debounceMs: config.workspace.backupDebounceMs,
    log: {
      warn: (fields, message) => logger.warn({ event: 'workspace-backup', ...fields }, message),
      debug: (fields, message) => logger.debug({ event: 'workspace-backup', ...fields }, message),
    },
  })
  const workspaceWatcher = new WorkspaceWatcher({
    root: config.workspace.root,
    intervalMs: config.workspace.watchMs,
    hostId: config.hostId,
    backup: workspaceBackup,
    log: {
      warn: (fields, message) => logger.warn({ event: 'workspace-watcher', ...fields }, message),
      debug: (fields, message) => logger.debug({ event: 'workspace-watcher', ...fields }, message),
    },
    deliver: async (batch: HostWorkspaceWatcherBatch) => {
      if (config.callback.url === undefined) return { ok: false, status: 503, message: '未配置 SANDBOX_HOST_CALLBACK_URL' }
      if (config.signingKeyPem === undefined) return { ok: false, status: 403, message: '未配置 host 签名密钥' }
      const body = Buffer.from(JSON.stringify(batch), 'utf8')
      const result = await postSignedHostCallback(
        {
          baseUrl: config.callback.url,
          signingKey: config.signingKeyPem,
          hostId: config.hostId,
          timeoutMs: config.callback.timeoutMs,
        },
        { path: HOST_WORKSPACE_CALLBACK_ROUTES.events, body },
      )
      return { ok: result.ok, status: result.status, message: result.ok ? undefined : result.text.slice(0, 500) }
    },
  })
  const workspaceGc = new WorkspaceGc({
    root: config.workspace.root,
    store: objectStore,
    beforeRemove: (conversationId) => {
      workspaceBackup.dropConversation(conversationId)
      workspaceWatcher.forget(conversationId)
    },
    log: { warn: (fields, message) => logger.warn({ event: 'workspace-gc', ...fields }, message) },
  })
  const workspace = new WorkspaceService({
    root: config.workspace.root,
    skillRoot: config.workspace.skillRoot,
    limits: {
      bodyMaxBytes: config.workspace.bodyMaxBytes,
      rawMaxBytes: config.workspace.rawMaxBytes,
      zipMaxFiles: config.workspace.zipMaxFiles,
      zipMaxBytes: config.workspace.zipMaxBytes,
      listMaxEntries: config.workspace.listMaxEntries,
    },
    backup: workspaceBackup,
    gc: workspaceGc,
  })

  const version = hostVersion()
  const server = createHostServer({
    config,
    version,
    manager,
    gc: artifactGc,
    readiness,
    lifecycle,
    egressPolicy,
    sidecars,
    workspace,
    log: (level, fields, message) => logger[level](fields, message),
    onExecDone: (info) => logger.debug({ event: 'exec-done', ...info }, 'exec 结束'),
    // 磁盘水位属 b-5；本批如实上报 null，而不是编一个数
    disk: () => ({ usedBytes: null, freeBytes: null }),
  })
  const address = await server.listen()
  logger.info({ event: 'listening', bind: address.host, port: address.port }, 'Host API 已就绪')
  workspaceWatcher.start()

  let heartbeat: HeartbeatLoop | undefined
  const startHeartbeat = (): void => {
    if (redis === undefined || heartbeat !== undefined) return
    heartbeat = createHeartbeat({
      redis: async () => redis,
      registration: () => registration,
      // 每拍刷新 `capacity`（名额与队列**同源**：心跳里顺手把过期排队项清掉，避免位次被"幽灵"占着）
      refresh: async (previous) => {
        lifecycle.sweepQueue()
        // b-5：每拍核对侧车（digest 变了 ⇒ 重建），并把**实时**结论带回注册值 / health。
        // 侧车镜像存在性与 `ensureEgress` 共用 `repos`（`{repo}@{digest}`）。
        try {
          await sidecars.ensureEgress()
          const probe = await sidecars.probeUnmanaged()
          const running = await sidecars.running()
          sidecarImagesPresent = probe.imagesPresent
          sidecarState = { sidecarsRunning: running.sidecarsRunning, detail: running.detail }
          // bootstrap 还没跑完时不动注册值（占位是 `bootstrapping`，由 bootstrap 整体替换）
          if (outcome !== undefined) {
            const live = liveReadiness()
            registration = withReadiness(registration, live.ready, live.detail)
          }
        } catch (error) {
          logger.warn({ event: 'sidecar-probe-failed', detail: error instanceof Error ? error.message : String(error) }, '侧车探测失败（保持上一次结论）')
        }
        // 动态 runtime：拉取成功的那一刻起就要让心跳带出去（select 器 / 调度都读注册值）。
        const dynamic = manager.dynamicRuntimeEntries()
        registration = withDynamicRuntimes(registration, dynamic)
        return withDynamicRuntimes(withCapacity(previous, lifecycle.capacitySnapshot()), dynamic)
      },
      heartbeatSec: config.heartbeatSec,
      onEvent: (event) => {
        const level = event.type === 'conflict' || event.type === 'error' ? 'warn' : 'debug'
        logger[level]({ event: `heartbeat-${event.type}`, detail: event.detail }, event.detail)
      },
    })
    heartbeat.start()
  }
  startHeartbeat()

  // ── 6. bootstrap（失败不退出） ──────────────────────────────────────────
  try {
    // ── 6a. 侧车（b-5）：**先拉后起**（§3.3）。egress 按 digest 起停；relay / docker-cli 只如实上报。
    //    ⚠️ 起不来**不退出**：以 `ready=false` + 具体 detail 注册（控制面不派活，但策略照样推过来）。
    //    放在 `runBootstrap` 之前：`bootstrap` 的就绪判定要用"侧车真的在跑"，而不是"起完再说"。
    sidecarState = { sidecarsRunning: false, detail: undefined }
    try {
      const egressAction = await sidecars.ensureEgress()
      if (egressAction.action === 'failed') logger.warn({ event: 'sidecar-egress-failed', detail: egressAction.detail }, 'egress 侧车起不来：以 ready=false 注册')
      const probe = await sidecars.probeUnmanaged()
      const running = await sidecars.running()
      sidecarImagesPresent = probe.imagesPresent
      sidecarState = { sidecarsRunning: running.sidecarsRunning, detail: running.detail }
      logger.info({ event: 'sidecars', egress: egressAction.action, ...running }, running.sidecarsRunning ? '侧车就绪（egress 按 digest 在跑）' : `侧车未就绪：${running.detail ?? '-'}`)
    } catch (error) {
      sidecarState = { sidecarsRunning: false, detail: 'sidecar-probe-failed' }
      logger.warn({ event: 'sidecar-probe-failed', detail: error instanceof Error ? error.message : String(error) }, '侧车探测失败：以 ready=false 注册')
    }

    const result = await runBootstrap({
      manifestText: release.text,
      manifestSource: release.source,
      manager,
      puller,
      roots: { toolbox: config.roots.toolbox, agent: config.roots.agent },
      dockerBin: config.dockerBin,
      hostPlatform: config.hostPlatform,
      requireSignature: true,
      retryMaxMs: config.bootstrapRetryMaxMs,
      // 重启后从 state 文件恢复的动态 runtime（镜像还在才算装好；`intersectInstalledCatalog` 会过滤）
      dynamicRuntimes: manager.dynamicRuntimeEntries(),
      sidecarsRunning: sidecarState.sidecarsRunning,
      ...(sidecarState.detail === undefined ? {} : { sidecarDetail: sidecarState.detail }),
      onEvent: (event) => logger.info({ event: `bootstrap-${event.step}`, state: event.state, detail: event.detail }, event.detail),
    })
    outcome = result
    // 核心制品与侧车分开记：后续 heartbeat 只更新侧车那两项，不重启也能让 health 从 false 回到 true。
    coreReady = result.catalog.toolbox.length > 0 && result.catalog.agent.length > 0
    sidecarImagesPresent = result.sidecars.length > 0 && result.sidecars.every((item) => item.present)
    const live = liveReadiness()
    registration = withReadiness(
      bootstrapRegistration({
        outcome: result,
        hostId: config.hostId,
        hostApiUrl: config.hostApiUrl,
        hostPlatform: config.hostPlatform,
        slotsTotal: config.slots,
        now: Date.now(),
      }),
      live.ready,
      live.detail,
    )
    logger.info({ event: 'bootstrap-done', ...bootstrapSummary(result) }, live.ready ? 'bootstrap 完成（ready）' : `bootstrap 降级（ready=false，detail=${live.detail ?? '-'}）`)
    // ⚠️ bootstrap 跑了几分钟，这期间心跳 tick 写的是 outcome 就位**之前**的旧结论（bootstrap 占位）。
    //    bootstrapping 占位已经把启动期的 egress / 心跳探测结论吃掉了（实测 2026-11-26：bootstrap 期间
    //    egress 已 reused，结束后 health 仍停在 egress-image-missing 直到下一拍）⇒ 这里立刻补一次复核。
    const postProbe = await sidecars.probeUnmanaged()
    const postRunning = await sidecars.running()
    sidecarImagesPresent = postProbe.imagesPresent
    sidecarState = { sidecarsRunning: postRunning.sidecarsRunning, detail: postRunning.detail }
    const postLive = liveReadiness()
    registration = withReadiness(registration, postLive.ready, postLive.detail)
    if (postLive.ready !== live.ready) {
      logger.info({ event: 'readiness-rechecked', ready: postLive.ready, detail: postLive.detail }, 'bootstrap 后复核侧车结论')
    }
  } catch (error) {
    if (error instanceof BootstrapFatal) {
      // manifest 在 `loadManifest` 之后又变坏 —— 只可能是实现错误，不降级
      logger.fatal({ event: 'bootstrap-fatal', reason: error.reason, detail: error.message }, 'bootstrap 致命错误')
      process.exit(4)
      return
    }
    logger.error({ event: 'bootstrap-error', detail: error instanceof Error ? error.message : String(error) }, 'bootstrap 失败：以 ready=false 注册')
    registration = withReadiness(registration, false, 'bootstrap-error')
  } finally {
    // 让 `readiness()` 在 bootstrap 结束后至少有一个可答的 catalog（即使失败）
    outcome ??= {
      ready: false,
      detail: 'bootstrap-error',
      sidecars: [],
      // ⚠️ 启动占位**不能**用 `manager.list()`：那是"manifest 期望"，不是"本机已装"。
      //    用它注册会让管理页在 bootstrap 完成前显示「toolbox/agent 一致 · 运行时 7/7」——
      //    哪怕物化还没开始（2026-11-25 实测）。空 catalog = 如实回答"还没扫描到"。
      catalog: { ...manager.list(), runtimes: [], toolbox: [], agent: [] },
      steps: [],
      manifest: manifestCheck.manifest,
    }
  }

  // ── 6b. 启动对账（§8.3：**只对齐账本、不删容器**） ─────────────────────────
  try {
    const reconciled = await lifecycle.reconcile()
    registration = withCapacity(registration, lifecycle.capacitySnapshot())
    logger.info({ event: 'lifecycle-reconciled', ...reconciled }, `启动对账完成：本机 ${String(reconciled.containers)} 个沙箱容器，名额占用 ${String(reconciled.slotsUsed)}`)
  } catch (error) {
    // 对账失败**不退出**：容器还在跑，控制面仍能按 `sandbox:host` 调度（只是账本可能偏旧）
    logger.warn({ event: 'lifecycle-reconcile-failed', detail: error instanceof Error ? error.message : String(error) }, '启动对账失败：继续服务（账本可能偏旧）')
  }
  let reconcileTimer: ReturnType<typeof setInterval> | undefined
  if (config.reconcileSec > 0) {
    reconcileTimer = setInterval(() => {
      void lifecycle
        .reconcile()
        .then(() => {
          registration = withCapacity(registration, lifecycle.capacitySnapshot())
        })
        .catch((error: unknown) => logger.warn({ event: 'lifecycle-reconcile-failed', detail: error instanceof Error ? error.message : String(error) }, '周期对账失败'))
    }, config.reconcileSec * 1_000)
    reconcileTimer.unref?.()
  }

  // ── 7. 优雅退出（不删容器） ────────────────────────────────────────────
  let shuttingDown = false
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info({ event: 'shutdown', signal }, '收到退出信号：停心跳 → 按归属删注册 → 关服务（**不删容器**）')
    heartbeat?.stop()
    if (reconcileTimer !== undefined) clearInterval(reconcileTimer)
    workspaceWatcher.stop()
    // §8.2 / §8.3：优雅停机先 flush 冷备再退（计划内停机 RPO = 0）
    try {
      const flushed = await workspaceBackup.flush()
      logger.info({ event: 'workspace-flush', ...flushed }, '退出前冷备 flush 完成')
    } catch (error) {
      logger.warn({ event: 'workspace-flush-failed', detail: error instanceof Error ? error.message : String(error) }, '退出前冷备 flush 失败（本地 .blobs 仍在）')
    }
    if (redis !== undefined) {
      try {
        const released = await releaseSandboxHost({ redis, registration })
        logger.info({ event: 'registration-released', released }, released ? 'sandbox:host 已删除' : '没有删（值已被接管 / 地址不符）')
      } catch (error) {
        logger.warn({ event: 'registration-release-failed', detail: error instanceof Error ? error.message : String(error) }, '删注册失败（TTL 会兜底）')
      }
    }
    await server.close()
    redisClient?.close()
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      void shutdown(signal).finally(() => process.exit(0))
    })
  }
}

/** 注册值的 `capacity` 用**账本快照**覆盖（`slotsTotal` 仍以配置为准；账本构造时已经夹过 `>= 1`） */
function withCapacity(registration: SandboxHostRegistration, snapshot: CapacitySnapshot): SandboxHostRegistration {
  return newSandboxHostRegistration({
    hostId: registration.hostId,
    hostApiUrl: registration.hostApiUrl,
    capacity: { slotsUsed: snapshot.slotsUsed, slotsTotal: snapshot.slotsTotal, queueDepth: snapshot.queueDepth },
    runtimes: registration.runtimes,
    toolbox: registration.toolbox,
    agent: registration.agent,
    ready: registration.ready,
    ...(registration.detail === undefined ? {} : { detail: registration.detail }),
    hostPlatform: registration.hostPlatform,
    ...(registration.builderProfiles === undefined ? {} : { builderProfiles: registration.builderProfiles }),
    heartbeatAt: registration.heartbeatAt,
  })
}

startHostProcess(main)
