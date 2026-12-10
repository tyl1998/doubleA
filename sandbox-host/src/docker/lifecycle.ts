/**
 * Docker 生命周期（P1-25b-3；设计稿 §3.3「create / start / stop / remove 幂等；create 原子 acquire 名额；
 * 先按 `conversationId` 查 `sandbox:owner` + 容器 label ⇒ 命中且四维匹配即复用并回同一 `containerId`」
 * ＋ §8.3「host 重启不删容器，向控制面上报容器清单」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * `create` 的判据顺序（**唯一口径**，改顺序要先改设计稿）
 * ─────────────────────────────────────────────────────────────────────
 *   0. `requestId` 去重：同一次请求的重试 ⇒ 直接回上次的结局（**不参与归属判定**）；
 *   1. **会话串行化**（`ContainerRegistry#withCreateLock`）：同一会话的并发 create 一个接一个；
 *   2. **容器 label**（§3.3 的第一判据）：四维全匹配 ⇒ `reused`（**同一个 containerId**）；
 *      有容器但四维不匹配 ⇒ **先删**（回收）再走 3 —— 不匹配的容器留着只会占名额、占磁盘；
 *   3. **名额**（`CapacityLedger.acquire`）：满了 ⇒ `queued` + 位次 + `ticket`（**不建容器**）；
 *   4. **抢注 `sandbox:owner`**（可选，`ownerClaim=host`）：抢不到 ⇒ 别的副本在建 ⇒ 不建（`conflict`）；
 *   5. `docker create` → `docker start` → 登记 →（抢注时）**不续期**（§3.3：续期归控制面）。
 *
 * ★ 为什么 5 之后不 "续期"：§3.3 明写"create 成功后由**控制面**把 TTL 续到 ≥ 容器空闲 TTL"。host 只负责
 *   "抢注（短 TTL）+ 失败释放"这两段 —— 控制面知道容器空闲 TTL，host 不知道（那是调度策略）。
 *
 * ★ `start` 失败时**回滚**：删容器 + 放名额 + 释放抢注。半成品（`created` 但没起来）如果不回滚，下一轮
 *   `create` 会把它当成"可复用"并 `start` 一次 —— 那也许能修，但更可能是同一个错误反复；而回滚后
 *   控制面**明确收到失败**，重试是它的决定（不是我们偷偷重试）。
 *
 * ★ `remove` 幂等：容器不存在 ⇒ 也算成功（`docker/client.ts#isNoSuchContainer`）；且**先删容器、再放名额**
 *   （反过来会出现"名额空了但容器还在"的窗口，下一个人拿到名额后两个容器抢同一份工作区）。
 *
 * ★ 不落任何秘密：`spec.env` 只在 `docker create` 的 argv 里出现一次，本文件的日志只记 key 数量与 label 维。
 */

import {
  HOST_API_CONTRACT_VERSION,
  SANDBOX_SPEC_LABEL,
  sandboxSpecReusable,
  sandboxSpecToLabels,
  type HostCapacity,
  type HostContainerSummary,
  type HostCreateResult,
  type SandboxSpec,
} from '@doubulea/shared'

import { CapacityLedger, type CapacitySnapshot } from '../capacity.js'
import type { CommandRunner } from '../exec.js'
import { DockerClient, firstDigest, mapContainerState, summaryFromInspect } from './client.js'
import { ensureInternalNetwork, networkRun } from './network.js'
import { acquireOwnerClaim, releaseOwnerClaim, type OwnerClaimRedis } from './owner.js'
import { ContainerRegistry, registeredFrom, reuseMismatch, type RegisteredContainer } from './registry.js'
import { containerNameFor, sandboxCreateArgv, sandboxImageRef } from './spec.js'

/** 生命周期失败的原因（直接进 HTTP 状态与 `reason`；**不扩 `shared#ERROR_CODES`**） */
export type LifecycleFailureReason =
  | 'invalid-request'
  | 'owner-held'
  | 'docker-unavailable'
  | 'docker-failed'
  | 'network-not-internal'
  | 'artifact-missing'
  | 'unknown-container'

export interface LifecycleFailure {
  status: number
  reason: LifecycleFailureReason
  message: string
  /** 附加给控制面的数据（如 `ownerId` / 排队的 `ticket`） */
  data?: Record<string, unknown>
}

/** `start` / `stop` / `remove` 的结局（`data` 是契约形状；`state` 给人看） */
export interface LifecycleActionResult {
  containerId: string
  state: RegisteredContainer['state']
  /** 幂等分支：什么都没做（容器已经 running / 已经没了） */
  noop: boolean
}

export type LifecycleResult<T> = { ok: true; value: T } | { ok: false; error: LifecycleFailure }

export interface LifecycleOptions {
  dockerBin: string
  runner: CommandRunner
  /** 网络名（`config.network`） */
  network: string
  ledger: CapacityLedger
  /** `sandbox:owner` 抢注（`undefined` = `ownerClaim=off`）；只在 `ownerClaim=host` 时传 */
  owner?: { redis: OwnerClaimRedis; ttlMs: number }
  hostId: string
  /** toolbox / agent 的物化目录（挂进容器；缺了就不挂 —— 容器仍能起来，但 git 助手与生成器不可用） */
  materialized?: () => { toolbox?: string; agentSeed?: string; agentTools?: string }
  /**
   * manifest 的 repo 解析（`build.repos['runtime:<variant>']`，由 `ArtifactManager#repoFor` 提供）。
   * `docker create` 只认 `{repo}@{digest}`（2026-11-27 实测：裸 top digest ⇒ `No such image`），
   * 缺它是配置错误，**必须明确失败**，不能退回裸 digest。
   */
  repoFor?: (kind: 'runtime', variant: string) => string | undefined
  stopTimeoutSec?: number
  /** 空闲 TTL（毫秒；`0` = 不做空闲回收） */
  idleTtlMs?: number
  now?: () => number
  onEvent?: (event: { type: 'create' | 'reuse' | 'replaced' | 'queued' | 'removed' | 'started' | 'stopped' | 'reconciled' | 'error'; detail: Record<string, unknown> }) => void
}

export interface LifecycleRequestCacheEntry {
  requestId: string
  /** 同一 requestId 的结局（`queued` 不缓存：它依赖当时的位次） */
  result: HostCreateResult
  at: number
}

/**
 * 生命周期门面（一个 host 进程一个实例；`main.ts` 建，`server.ts` 调）。
 *
 * ⚠️ 本类的每个方法都**不抛**：docker 的失败统一变成 `LifecycleFailure`（`server.ts` 直接映射成 HTTP）。
 */
export class DockerLifecycle {
  private readonly docker: DockerClient
  private readonly runner: CommandRunner
  private readonly dockerBin: string
  private readonly options: LifecycleOptions
  private readonly registry = new ContainerRegistry()
  private readonly ledger: CapacityLedger
  private readonly now: () => number
  private readonly requestCache = new Map<string, LifecycleRequestCacheEntry>()
  private lastTouched = new Map<string, number>()
  private networkReady: { ok: true; created: boolean } | undefined

  constructor(options: LifecycleOptions) {
    this.options = options
    this.dockerBin = options.dockerBin
    this.runner = options.runner
    this.docker = new DockerClient({ runner: options.runner, dockerBin: options.dockerBin })
    this.ledger = options.ledger
    this.now = options.now ?? Date.now
  }

  // ───────────────────────────── 只读视图 ─────────────────────────────

  /** `GET /host/capacity`（名额与队列**同源**：`CapacityLedger` 一份状态） */
  capacity(): HostCapacity {
    const snapshot = this.ledger.snapshot()
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      slotsUsed: snapshot.slotsUsed,
      slotsTotal: snapshot.slotsTotal,
      queueDepth: snapshot.queueDepth,
      sampledAt: this.now(),
    }
  }

  capacitySnapshot(): CapacitySnapshot {
    return this.ledger.snapshot()
  }

  /** `/host/health.containerCount`（本机带 label 的容器数） */
  containerCount(): number {
    return this.registry.size
  }

  /**
   * `GET /host/containers/list`：**只列本机**容器（`conversationId` 给了就只列那个会话的）。
   *
   * 需要 `RepoDigests` 的那几条才 `inspect`：清单动辄几十条，逐条 inspect 会让"向控制面上报"变成
   * 一次几百毫秒的串行调用。`ps` 已经给了 label / 状态 ⇒ 只有"没有 `imageDigest`"时才补一次。
   */
  async listContainers(input: { conversationId?: string } = {}): Promise<LifecycleResult<{ containers: HostContainerSummary[] }>> {
    const listed = await this.docker.listSandboxContainers()
    if (!listed.ok) return { ok: false, error: dockerFailure(listed) }
    const wanted = listed.value.filter((row) => input.conversationId === undefined || row.labels[SANDBOX_SPEC_LABEL.conversation] === input.conversationId)
    const containers: HostContainerSummary[] = []
    for (const row of wanted) {
      const registered = this.registry.forId(row.containerId)
      let inspect = undefined
      if (registered?.imageDigest === null || registered === undefined) {
        const inspected = await this.docker.inspect(row.containerId)
        inspect = inspected.ok ? inspected.value : undefined
      }
      const summary = summaryFromInspect({
        id: row.containerId,
        inspect,
        labels: row.labels,
        state: row.state,
        createdAt: row.createdAt,
      })
      containers.push(summary)
    }
    return { ok: true, value: { containers } }
  }

  /**
   * 容器的存在性 + 是否在跑（attach 的前置判据，b-4）。
   *
   * ⚠️ 优先问**登记册**（`create` / `reconcile` 已经拿到的状态），没有才 `docker inspect`：
   *    attach 是长连接的入口，每次重连都付一次 docker 往返没有意义；而登记册里的状态本身就是
   *    "本机对它最后一次观测的结果"，与 `start/stop` 的幂等分支用的是同一份。
   */
  async containerState(containerId: string): Promise<{ exists: boolean; running: boolean; detail?: string }> {
    const registered = this.registry.forId(containerId)
    if (registered !== undefined) {
      return registered.state === 'running'
        ? { exists: true, running: true }
        : { exists: true, running: false, detail: `容器状态 ${registered.state}（先 start 再 attach）` }
    }
    const inspected = await this.docker.inspect(containerId)
    if (!inspected.ok) {
      // `docker inspect` 的"不存在"在 client 里被归成 `unexpected-output`（文案带 `No such container`）
      const missing = /no such (container|object)/iu.test(inspected.detail)
      return missing ? { exists: false, running: false } : { exists: true, running: false, detail: inspected.detail }
    }
    if (inspected.value.running) return { exists: true, running: true }
    return { exists: true, running: false, detail: `容器状态 ${inspected.value.status}（先 start 再 attach）` }
  }

  /** 本机容器清单（`registeredFrom` 的产物；`reconcile` 与回归都用它） */
  async scan(): Promise<LifecycleResult<RegisteredContainer[]>> {
    const listed = await this.docker.listSandboxContainers()
    if (!listed.ok) return { ok: false, error: dockerFailure(listed) }
    const out: RegisteredContainer[] = []
    for (const row of listed.value) {
      const inspected = await this.docker.inspect(row.containerId)
      const inspect = inspected.ok ? inspected.value : undefined
      out.push(
        registeredFrom({
          containerId: row.containerId,
          state: inspect === undefined ? row.state : mapContainerState({ running: inspect.running, status: inspect.status, exitCode: inspect.exitCode }),
          labels: inspect?.labels ?? row.labels,
          createdAt: row.createdAt,
          imageDigest: inspect === undefined ? null : firstDigest(inspect.repoDigests),
        }),
      )
    }
    return { ok: true, value: out }
  }

  // ───────────────────────────── 对账（重启不删容器） ─────────────────────────────

  /**
   * 对齐本机账本（host 启动 + 周期调用）。
   *
   * §8.3：「启动对账**只对齐 host 本地账本（容量/队列）并向控制面上报带 label 的容器清单**；
   * `sandbox:owner` 与 DB 行由控制面按上报清单对账；**不删带 label 的容器**」。
   *
   * ⇒ 本方法**不删任何东西**。唯一的例外是**空闲回收**（{@link reclaimIdle}），它由
   *   `SANDBOX_HOST_IDLE_TTL_SEC` 显式开启（§8.3 末句"只有 drain / 版本不兼容 / 空闲回收才删"）。
   */
  async reconcile(): Promise<{ containers: number; added: number; removed: string[]; slotsUsed: number; idleRemoved: number }> {
    const scanned = await this.scan()
    if (!scanned.ok) {
      this.options.onEvent?.({ type: 'error', detail: { reason: 'reconcile-scan-failed', message: scanned.error.message } })
      return { containers: this.registry.size, added: 0, removed: [], slotsUsed: this.ledger.slotsUsed, idleRemoved: 0 }
    }
    const applied = this.registry.reconcile(scanned.value)
    // 名额跟着真实容器走（含"超过 slotsTotal 也要如实记上"）
    this.ledger.reconcile(this.registry.conversations())
    // ⚠️ 空闲计时的初值只在**第一次见到**这个容器时给，且优先用容器自己的创建时刻：
    //    每轮对账都刷成"现在"的话，`idleTtlMs` 永远跑不到（每次都被重置），空闲回收等于没开。
    for (const container of scanned.value) {
      if (this.lastTouched.has(container.containerId)) continue
      this.lastTouched.set(container.containerId, container.createdAt ?? this.now())
    }
    const idleRemoved = await this.reclaimIdle()
    this.options.onEvent?.({
      type: 'reconciled',
      detail: { containers: scanned.value.length, added: applied.added, removed: applied.removed.length, slotsUsed: this.ledger.slotsUsed, idleRemoved },
    })
    return { containers: scanned.value.length, added: applied.added, removed: applied.removed, slotsUsed: this.ledger.slotsUsed, idleRemoved }
  }

  /** 触达一个容器（create / start / attach / exec 都算"有人在用"—— 空闲回收的判据） */
  touch(containerId: string): void {
    this.lastTouched.set(containerId, this.now())
  }

  /**
   * 空闲回收：超过 `idleTtlMs` 没被触达的**已停止**容器先收；`running` 的容器**不收**
   * （回合可能很长，而 host 不知道"这一轮说完了没有"——那是控制面的事）。
   *
   * ⚠️ 只收 `exited` / `created` / `dead` / `unknown`：`running` 的容器由控制面按回合结束 / drain 决定，
   *   host 无权判断"它在闲置"。
   */
  private async reclaimIdle(): Promise<number> {
    const idleTtlMs = this.options.idleTtlMs ?? 0
    if (idleTtlMs <= 0) return 0
    const cutoff = this.now() - idleTtlMs
    let removed = 0
    for (const container of this.registry.list()) {
      if (container.state === 'running' || container.state === 'removing') continue
      const touched = this.lastTouched.get(container.containerId) ?? container.createdAt ?? this.now()
      if (touched > cutoff) continue
      const result = await this.removeContainer({ containerId: container.containerId, force: true })
      if (result.ok) removed += 1
    }
    return removed
  }

  // ───────────────────────────── create ─────────────────────────────

  /**
   * `POST /host/containers/create`。
   *
   * 所有分支都回**契约形状**（`created` / `reused` / `queued`）；失败回 {@link LifecycleFailure}。
   */
  async create(input: { spec: SandboxSpec; requestId: string }): Promise<LifecycleResult<HostCreateResult>> {
    const spec = input.spec
    // 0. 同一次请求的重试去重（`requestId` 不参与归属判定 —— §3.3）
    const cached = this.requestCache.get(input.requestId)
    if (cached !== undefined) return { ok: true, value: cached.result }

    const locked = await this.registry.withCreateLock(spec.conversationId, async () => this.createUnlocked(spec))
    const result = locked.value
    // ⚠️ `reused` 的结局**不进** requestId 缓存：后来者（同 requestId 的重试）应当**自己再走一遍**
    //    claim，"复用 → 直接返回缓存"会让"上一轮 created 的 id 在容器被别人删掉之后仍被回放"。
    //    只有 `created`（真正的状态变更）才缓存；`queued` 依赖当时的位次，更不能缓存。
    if (!result.ok) return result
    if (result.value.outcome === 'reused') {
      // 复用**不**放名额：容器还在本机，名额就该继续占着（"reused 不新增占用"）。
      // 唯一要放的情形是"名额已经被别人占用"（并发窗口）—— 由 `createUnlocked` 里的 `already-held` 分支处理。
      this.options.onEvent?.({ type: 'reuse', detail: { conversationId: spec.conversationId, containerId: result.value.containerId } })
    } else if (result.value.outcome === 'created') {
      this.remember(input.requestId, result.value)
      this.options.onEvent?.({ type: 'create', detail: { conversationId: spec.conversationId, containerId: result.value.containerId } })
    } else {
      this.options.onEvent?.({ type: 'queued', detail: { conversationId: spec.conversationId, position: result.value.position } })
    }
    return result
  }

  /** 拿到会话锁之后的真正逻辑（判据顺序见文件头） */
  private async createUnlocked(spec: SandboxSpec): Promise<LifecycleResult<HostCreateResult>> {
    // 2. 容器 label（第一判据）：四维全匹配 ⇒ 复用
    let claimed = this.registry.claim(spec)
    let stdinHeal = false
    if (claimed.outcome === 'reuse') {
      // ★ 复用前自愈：旧版 `docker create -i` 建出的容器 `StdinOnce=true` —— 我们这条 attach 一断开，
      //   容器 stdin 就被关，引擎读到 EOF 直接退（"停止即杀容器"的根因）。这里如实 inspect 一次判掉：
      //   命中就当成 stale 走"先删后建"（名额全程保留，不额外占用），把老容器换成 `StdinOnce=false` 的新容器。
      const probed = await this.docker.inspect(claimed.container.containerId)
      if (probed.ok && probed.value.stdinOnce) {
        stdinHeal = true
        claimed = { outcome: 'stale', container: claimed.container }
      } else {
        // 已存在的容器如果停着，**start 一次**（复用 = 让它可用；幂等）
        if (claimed.container.state !== 'running') await this.docker.start(claimed.container.containerId)
        this.touch(claimed.container.containerId)
        if (this.registry.forId(claimed.container.containerId) !== undefined) this.registry.setState(claimed.container.containerId, 'running')
        return { ok: true, value: { outcome: 'reused', containerId: claimed.container.containerId, capacityAcquired: false } }
      }
    }

    // 3. 名额（原子）：满了 ⇒ 排队，不建容器
    const acquire = this.ledger.acquire({ conversationId: spec.conversationId, now: this.now() })
    if (acquire.outcome === 'queued') {
      return { ok: true, value: { outcome: 'queued', position: acquire.position, ticket: acquire.ticket } }
    }
    // 走到这里：名额已在手（`acquired`，或 `already-held` = 替换旧容器的场景）。
    //
    // ⚠️ `already-held` 有两种来源，语义**相反**，必须靠 `claim` 的结论区分：
    //   · `claim=stale`（有容器但四维不匹配）⇒ 名额**就是那个旧容器占的**，替换时**保留**这个名额
    //     （删旧、建新，全程占 1 个），否则"替换"会瞬间多出一个空位让排队者插进来；
    //   · `claim=no-container`（账本里占着名额却没有容器）⇒ **账本空洞**（容器被人从外部删了），
    //     名额是虚的 ⇒ 先放掉，create 成功后再重新占上（否则"名额被幽灵占着"，别人永远排在队里）。
    if (acquire.outcome === 'already-held' && claimed.outcome !== 'stale') {
      this.ledger.release({ conversationId: spec.conversationId, now: this.now() })
      // 放掉后必须立刻重新抢（否则并发窗口里别的会话可能拿走这个名额，我们却继续往下建容器）
      const reacquired = this.ledger.acquire({ conversationId: spec.conversationId, now: this.now() })
      if (reacquired.outcome === 'queued') {
        return { ok: true, value: { outcome: 'queued', position: reacquired.position, ticket: reacquired.ticket } }
      }
    }

    // 四维不匹配的旧容器：**先删**（回收），再建
    if (claimed.outcome === 'stale') {
      this.options.onEvent?.({ type: 'replaced', detail: { conversationId: spec.conversationId, containerId: claimed.container.containerId, mismatch: stdinHeal ? ['stdin-once'] : reuseMismatch(claimed.container, spec) } })
      const removed = await this.docker.remove(claimed.container.containerId, { force: true })
      if (!removed.ok) {
        // ⚠️ 旧容器删不掉 ⇒ 连**名额**一起放掉（它的名额本来就是旧容器占的，我们不能既不删它又占着名额）
        this.releaseSlot(spec.conversationId)
        return { ok: false, error: dockerFailure(removed, '旧容器（四维不匹配）删不掉 —— 拒绝在它旁边再建一套') }
      }
      this.registry.drop(claimed.container.containerId)
      this.lastTouched.delete(claimed.container.containerId)
    }

    // 4. 抢注 sandbox:owner（可选）：抢不到 ⇒ 别的副本在建 ⇒ 不建
    const ownerReleased = await this.claimOwner(spec.conversationId)
    if (ownerReleased !== undefined && ownerReleased.ok === false) {
      this.releaseSlot(spec.conversationId)
      return { ok: false, error: ownerReleased.error }
    }

    // 网络（一次性）；不是 internal ⇒ 拒建
    const network = await this.ensureNetwork()
    if (!network.ok) {
      await this.releaseOwnerIfHeld(spec.conversationId)
      this.releaseSlot(spec.conversationId)
      return { ok: false, error: network.error }
    }

    // 5. docker create → start → 登记
    for (const artifact of ['toolbox', 'agent'] as const) {
      const path = artifact === 'toolbox' ? this.options.materialized?.().toolbox : this.options.materialized?.().agentSeed
      if (path === undefined) {
        // 不拒建：容器没有 toolbox/agent 也能起（只是 git 助手 / 生成器不可用）。但要**明确记一条**，
        // 否则"git clone 静默失败"会再一次落在没日志的地方。
        this.options.onEvent?.({ type: 'error', detail: { reason: 'artifact-missing', artifact, detail: 'not materialized' } })
      }
    }
    const materialized = this.options.materialized?.()
    // `docker create` 只认 `{repo}@{digest}` —— 裸 top digest 在 Docker / OrbStack 下恒
    // `No such image`（top digest 是 manifest list 摘要，不是镜像 ID）。repo 只能从 manifest 解析。
    const image = sandboxImageRef(this.options.repoFor?.('runtime', spec.runtime), spec.image.digest)
    if (image === undefined) {
      await this.releaseOwnerIfHeld(spec.conversationId)
      this.releaseSlot(spec.conversationId)
      return {
        ok: false,
        error: {
          status: 500,
          reason: 'docker-failed',
          message: `manifest 缺 runtime:${spec.runtime} 的 repo（拼不出 {repo}@{digest}；裸 top digest 不能 docker create）`,
        },
      }
    }
    const argv = sandboxCreateArgv({
      spec,
      image,
      ...(materialized?.toolbox === undefined ? {} : { toolboxPath: materialized.toolbox }),
      ...(materialized?.agentSeed === undefined ? {} : { agentSeedPath: materialized.agentSeed }),
      ...(materialized?.agentTools === undefined ? {} : { agentToolsPath: materialized.agentTools }),
    })
    const created = await this.docker.create(argv)
    if (!created.ok) {
      await this.releaseOwnerIfHeld(spec.conversationId)
      this.releaseSlot(spec.conversationId)
      return { ok: false, error: dockerFailure(created, 'docker create 失败') }
    }
    if (created.value.nameConflict) {
      // 名字冲突 = 同名容器已存在（另一个进程 / 上一次进程留下的）。按名字查回来，能复用就复用。
      const adopted = await this.adoptByName(spec)
      if (adopted !== undefined) {
        this.touch(adopted)
        return { ok: true, value: { outcome: 'reused', containerId: adopted, capacityAcquired: false } }
      }
      await this.releaseOwnerIfHeld(spec.conversationId)
      this.releaseSlot(spec.conversationId)
      return {
        ok: false,
        error: { status: 409, reason: 'docker-failed', message: `容器名 ${containerNameFor(spec.conversationId)} 已被占用，且它不是可复用的沙箱容器（请人工确认后删除）` },
      }
    }
    const containerId = created.value.id
    // `create()` 走的是 `docker run --detach`：建 + 起是原子的，失败已在 create 内回滚，这里不再单独 start。
    const inspected = await this.docker.inspect(containerId)
    const registered: RegisteredContainer = registeredFrom({
      containerId,
      state: 'running',
      labels: inspected.ok ? inspected.value.labels : specLabelsFor(spec),
      createdAt: this.now(),
      imageDigest: inspected.ok ? firstDigest(inspected.value.repoDigests) : spec.image.digest,
    })
    this.registry.put({ ...registered, conversationId: spec.conversationId })
    this.touch(containerId)
    // 控制面在 create 成功后把 owner TTL 续期（§3.3）⇒ host 不碰
    return { ok: true, value: { outcome: 'created', containerId, capacityAcquired: true } }
  }

  /** 名字冲突时按名字找回容器（能复用 ⇒ 返回 id；否则 `undefined`） */
  private async adoptByName(spec: SandboxSpec): Promise<string | undefined> {
    const name = containerNameFor(spec.conversationId)
    const inspected = await this.docker.inspect(name)
    if (!inspected.ok) return undefined
    if (!sandboxSpecReusable(inspected.value.labels, spec)) return undefined
    // 旧版 `docker create -i` 建出的容器 `StdinOnce=true`：绝不按名复用（否则又把"停止即杀容器"的坑复活）。
    // 这条通道只在"容器在 docker 里、却不在登记册"（比如另一进程留下的）时才会走到；常规路径由 claim 自愈。
    if (inspected.value.stdinOnce) return undefined
    const registered = registeredFrom({
      containerId: inspected.value.id,
      state: mapContainerState({ running: inspected.value.running, status: inspected.value.status, exitCode: inspected.value.exitCode }),
      labels: inspected.value.labels,
      createdAt: this.now(),
      imageDigest: firstDigest(inspected.value.repoDigests),
    })
    this.registry.put(registered)
    if (!inspected.value.running) {
      const started = await this.docker.start(inspected.value.id)
      if (started.ok) this.registry.setState(inspected.value.id, 'running')
    }
    return inspected.value.id
  }

  // ───────────────────────────── start / stop / remove ─────────────────────────────

  /** `POST /host/containers/start`（已经 running ⇒ `noop:true`） */
  async startContainer(input: { containerId: string }): Promise<LifecycleResult<LifecycleActionResult>> {
    const registered = this.registry.forId(input.containerId)
    if (registered?.state === 'running') {
      this.touch(input.containerId)
      return { ok: true, value: { containerId: input.containerId, state: 'running', noop: true } }
    }
    const exists = await this.docker.exists(input.containerId)
    if (exists.ok && !exists.value) {
      this.releaseByContainer(input.containerId)
      return { ok: false, error: { status: 404, reason: 'unknown-container', message: `容器不存在：${input.containerId}` } }
    }
    const started = await this.docker.start(input.containerId)
    if (!started.ok) {
      if (/No such container/iu.test(started.detail)) {
        this.releaseByContainer(input.containerId)
        return { ok: false, error: { status: 404, reason: 'unknown-container', message: `容器不存在：${input.containerId}` } }
      }
      return { ok: false, error: dockerFailure(started) }
    }
    this.registry.setState(input.containerId, 'running')
    this.touch(input.containerId)
    this.options.onEvent?.({ type: 'started', detail: { containerId: input.containerId } })
    return { ok: true, value: { containerId: input.containerId, state: 'running', noop: false } }
  }

  /** `POST /host/containers/stop`（不在 running / 已经没了 ⇒ `noop:true`；**容器保留**，可再 start） */
  async stopContainer(input: { containerId: string }): Promise<LifecycleResult<LifecycleActionResult>> {
    const stopped = await this.docker.stop(input.containerId, this.options.stopTimeoutSec)
    if (!stopped.ok) return { ok: false, error: dockerFailure(stopped) }
    if (stopped.value.noSuchContainer) {
      this.registry.drop(input.containerId)
      // 名额**不放**吗？容器没了就不该占名额 —— 放掉（`remove` 的那条推理同样成立）
      this.releaseByContainer(input.containerId)
      return { ok: true, value: { containerId: input.containerId, state: 'exited', noop: true } }
    }
    const updated = this.registry.setState(input.containerId, 'stopped')
    this.options.onEvent?.({ type: 'stopped', detail: { containerId: input.containerId } })
    return { ok: true, value: { containerId: input.containerId, state: updated?.state ?? 'stopped', noop: false } }
  }

  /**
   * `POST /host/containers/remove`（幂等：不存在也算成功）。
   *
   * 顺序：**先删容器，再放名额**（反过来会让下一个人拿到名额时旧容器还在）。
   */
  async removeContainer(input: { containerId: string; force?: boolean }): Promise<LifecycleResult<LifecycleActionResult>> {
    const removed = await this.docker.remove(input.containerId, { force: input.force === true })
    if (!removed.ok) return { ok: false, error: dockerFailure(removed) }
    const dropped = this.registry.drop(input.containerId)
    this.lastTouched.delete(input.containerId)
    this.releaseSlot(dropped?.conversationId ?? null)
    this.options.onEvent?.({ type: 'removed', detail: { containerId: input.containerId, alreadyGone: removed.value.alreadyGone } })
    return { ok: true, value: { containerId: input.containerId, state: 'removing', noop: removed.value.alreadyGone } }
  }

  /** `POST /host/capacity/release`：释放名额 / 取消排队（幂等） */
  releaseCapacity(input: { conversationId: string; ticket?: string }): { released: boolean; freed: boolean } {
    const outcome = this.ledger.release({ conversationId: input.conversationId, ...(input.ticket === undefined ? {} : { ticket: input.ticket }), now: this.now() })
    return { released: outcome.released, freed: outcome.freed }
  }

  /** 心跳每拍：清过期排队项（**不动名额**：名额由容器真实存活决定） */
  sweepQueue(): number {
    return this.ledger.sweep(this.now())
  }

  // ───────────────────────────── 内部 ─────────────────────────────

  private remember(requestId: string, result: HostCreateResult): void {
    // 只留最近 256 条（`requestId` 是"同一次请求的重试"，窗口很短；不设上限会随进程寿命涨）
    this.requestCache.set(requestId, { requestId, result, at: this.now() })
    if (this.requestCache.size > 256) {
      const oldest = [...this.requestCache.entries()].sort((left, right) => left[1].at - right[1].at)[0]
      if (oldest !== undefined) this.requestCache.delete(oldest[0])
    }
  }

  private releaseSlot(conversationId: string | null): void {
    if (conversationId === null) return
    this.ledger.release({ conversationId, now: this.now() })
  }

  private releaseByContainer(containerId: string): void {
    const conversationId = this.registry.forId(containerId)?.conversationId
    if (conversationId !== undefined && conversationId !== null) this.ledger.release({ conversationId, now: this.now() })
    this.registry.drop(containerId)
  }

  /** 抢注 `sandbox:owner`（未开启 ⇒ 返回 `undefined`，表示"不参与"） */
  private async claimOwner(conversationId: string): Promise<{ ok: true } | { ok: false; error: LifecycleFailure } | undefined> {
    const owner = this.options.owner
    if (owner === undefined) return undefined
    const claimed = await acquireOwnerClaim({ redis: owner.redis, conversationId, hostId: this.options.hostId, ttlMs: owner.ttlMs, now: this.now() })
    if (claimed.outcome === 'claimed') return { ok: true }
    if (claimed.outcome === 'unavailable') {
      // Redis 不可达 ⇒ 抢注无从谈起。**不拒建**：注册表离线只影响调度，不影响本机建容器（同 v1 纪律）。
      this.options.onEvent?.({ type: 'error', detail: { reason: 'owner-claim-unavailable', detail: claimed.detail } })
      return { ok: true }
    }
    if (claimed.by === this.options.hostId) return { ok: true }
    return {
      ok: false,
      error: {
        status: 409,
        reason: 'owner-held',
        message: `会话 ${conversationId} 的 sandbox:owner 已被 ${claimed.by ?? '（值不可读）'} 持有 —— 别的副本正在建容器，本机不建`,
        data: { ownerId: claimed.by ?? null },
      },
    }
  }

  private async releaseOwnerIfHeld(conversationId: string): Promise<void> {
    const owner = this.options.owner
    if (owner === undefined) return
    await releaseOwnerClaim({ redis: owner.redis, conversationId, hostId: this.options.hostId })
  }

  /** 确保网络存在且 internal（一次成功后缓存；失败**不缓存** —— 下一轮重试） */
  private async ensureNetwork(): Promise<{ ok: true } | { ok: false; error: LifecycleFailure }> {
    if (this.networkReady !== undefined) return { ok: true }
    const ready = await ensureInternalNetwork({
      name: this.options.network,
      run: networkRun({ dockerBin: this.dockerBin, run: this.runner }),
    })
    if (!ready.ok) {
      if (ready.reason === 'not-internal') {
        return { ok: false, error: { status: 409, reason: 'network-not-internal', message: ready.detail } }
      }
      return { ok: false, error: { status: 502, reason: 'docker-failed', message: `docker network 失败：${ready.detail}` } }
    }
    this.networkReady = { ok: true, created: ready.created }
    return { ok: true }
  }
}

// ───────────────────────────── 小工具 ─────────────────────────────

/**
 * label 表（`inspect` 读不到时的兜底：从规格推导）—— **只**走 `shared#sandboxSpecToLabels`，不在这里重复拼。
 */
function specLabelsFor(spec: SandboxSpec): Record<string, string> {
  return sandboxSpecToLabels(spec)
}

/** docker 的失败 → `LifecycleFailure`（**清洗 stderr**：docker 的报错不会回显 `-e` 的值，但仍截断） */
function dockerFailure(
  failure: { reason: string; detail: string; stderr?: string },
  prefix?: string,
): LifecycleFailure {
  const detail = failure.detail.trim().slice(0, 400)
  const status = failure.reason === 'docker-unavailable' ? 503 : 502
  return {
    status,
    reason: failure.reason === 'docker-unavailable' ? 'docker-unavailable' : 'docker-failed',
    message: `${prefix === undefined ? '' : `${prefix}：`}${detail === '' ? failure.reason : detail}`,
  }
}
