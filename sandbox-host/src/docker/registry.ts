/**
 * 容器登记册（P1-25b-3）：本进程**已知的容器 → 会话**映射 + "谁正在建"的并发闸 + 重启对账。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么要一个进程内的登记册，而不是每次都 `docker ps`
 * ─────────────────────────────────────────────────────────────────────
 *   · `create` 的幂等判据要**先按会话查容器**（§3.3 的顺序：`sandbox:owner` + label ⇒ 命中且四维匹配即复用）。
 *     `docker ps` 一次几十毫秒，而每个 `create` 都要查 —— 更要命的是它**读不到"正在建"的中间态**：
 *     第一个请求已经 `docker create` 完、第二个请求进来时 `ps` 里确实有它，但 label 还没被 `lifecycle`
 *     记成"可复用"（四维比对要 inspect）。两次 `create` 会各建一套（正是 §十二 点名的风险）。
 *   · ⇒ 登记册记两种东西：**已建好的**（按会话 + 四维）与**正在建的**（按会话）。后者让第二个请求
 *     **等**第一个（`/host/containers/create` 是 HTTP 请求，可以等），而不是并发再建一套。
 *
 * ★ **重启不删容器**（§8.3）：登记册是内存的，进程重启就空了。`reconcile` 用 `docker ps -a` 的 label
 *   把真实容器**灌回来**（{@link ContainerRegistry.reconcile}），于是重启后第一次 `create` 就能命中
 *   `reused` —— 而**不是**先删一套再建一套。这是 b-3 的出口判据（`capacity:regression` 的
 *   "host 重启 → attach 旧容器" 用例）。
 *
 * ★ 重启**不保留** pending 表：一个 `create` 请求的生命周期是秒级，进程重启后那些请求早断了；
 *   它们留下的半成品容器（`created` 但没 start）由容器存活对账按 label 复用或按四维不匹配回收，
 *   不靠 pending 表猜。
 */

import {
  readSandboxSpecLabels,
  sandboxSpecReusable,
  sandboxSpecReuseLabels,
  type HostContainerStates,
  type SandboxReuseLabels,
  type SandboxSpec,
} from '@doubulea/shared'

/** 登记册里的一条（= 契约的 `HostContainerSummary` 形状，少 `contractVersion`） */
export interface RegisteredContainer {
  containerId: string
  conversationId: string | null
  state: HostContainerStates
  labels: Record<string, string>
  imageDigest: string | null
  createdAt: number | null
  /** 四维复用判据（label 读不全 ⇒ `undefined`：**不复用**，按"重建"处理） */
  reuse: SandboxReuseLabels | undefined
}

/** `create` 的一次原子结论（`reused` 与 `created` 的取舍**只在这里**） */
export type ClaimOutcome =
  | { outcome: 'reuse'; container: RegisteredContainer }
  | { outcome: 'stale'; container: RegisteredContainer }
  | { outcome: 'no-container' }

/**
 * 容器登记册。
 *
 * 线程模型：host 是单进程 Node ⇒ 本类的每个方法都是同步的（无 await）⇒ 方法内部即原子。
 * `create` 的**跨请求**串行化由 {@link withCreateLock} 提供（同一个会话同一时刻只有一次 create）。
 */
export class ContainerRegistry {
  /** 会话 → 容器（一个会话最多一个容器；替换时会被覆盖） */
  private readonly byConversation = new Map<string, RegisteredContainer>()
  /** 容器 id → 登记项（`remove` / `stop` 按 id 找；同一份对象的两个索引） */
  private readonly byId = new Map<string, RegisteredContainer>()
  /** 正在 create 的会话（键 = conversationId） */
  private readonly pending = new Map<string, Promise<unknown>>()

  /** 列表（顺序 = 登记顺序；`server` 的 `list` 与 `containerCount` 都用它） */
  list(): RegisteredContainer[] {
    return [...this.byId.values()]
  }

  get size(): number {
    return this.byId.size
  }

  /** 本机此刻应当占名额的会话（= 有容器的那些；含 `exited` —— 占位与否只由"容器在不在"决定） */
  conversations(): string[] {
    const out: string[] = []
    for (const container of this.byId.values()) {
      const id = container.conversationId
      if (id !== null && !out.includes(id)) out.push(id)
    }
    return out
  }

  forConversation(conversationId: string): RegisteredContainer | undefined {
    return this.byConversation.get(conversationId)
  }

  forId(containerId: string): RegisteredContainer | undefined {
    return this.byId.get(containerId)
  }

  /** 记一个容器（按 id 去重；**旧的同会话容器会被顶掉** —— 替换后旧的那个由调用方先删） */
  put(container: RegisteredContainer): void {
    const previous = this.byId.get(container.containerId)
    if (previous !== undefined) this.dropId(previous.containerId)
    this.byId.set(container.containerId, container)
    if (container.conversationId !== null) this.byConversation.set(container.conversationId, container)
    // 换会话时（不该发生，但登记册不该因此出现两个指向）清掉旧会话的旧指向
    for (const [conversationId, candidate] of this.byConversation) {
      if (candidate.containerId === container.containerId && conversationId !== container.conversationId) {
        this.byConversation.delete(conversationId)
      }
    }
  }

  /** 改状态（`start` / `stop` 之后；找不到 ⇒ `undefined`） */
  setState(containerId: string, state: HostContainerStates): RegisteredContainer | undefined {
    const container = this.byId.get(containerId)
    if (container === undefined) return undefined
    const next: RegisteredContainer = { ...container, state }
    this.byId.set(containerId, next)
    if (next.conversationId !== null) this.byConversation.set(next.conversationId, next)
    return next
  }

  /** 删登记（容器已被删 / 回收）；返回被删的那条（给调用方释放名额） */
  drop(containerId: string): RegisteredContainer | undefined {
    const container = this.byId.get(containerId)
    if (container === undefined) return undefined
    this.dropId(containerId)
    return container
  }

  /**
   * `create` 的幂等判据（**纯查表**，§3.3 的顺序）：先按会话找，再看四维。
   *
   * @returns `reuse` = 四维全匹配（**必须返回同一个 containerId**）；`stale` = 有容器但配置变了（**先删后建**）；
   *          `no-container` = 没有
   */
  claim(spec: SandboxSpec): ClaimOutcome {
    const container = this.byConversation.get(spec.conversationId)
    if (container === undefined) return { outcome: 'no-container' }
    if (sandboxSpecReusable(container.labels, spec)) return { outcome: 'reuse', container }
    return { outcome: 'stale', container }
  }

  /**
   * 用"真实容器清单"重建登记册（host 启动 / 周期对账）。
   *
   * 语义：**以传入的清单为准**（清单是 `docker ps -a` 的产物，即"本机真的有什么"）：
   *   · 清单里有的 ⇒ 登记（或更新状态 / label）；
   *   · 登记册里有、清单里没有的 ⇒ 删掉（容器被人在外部删了 —— 名额要跟着放掉）。
   *
   * ⚠️ 清单**只含沙箱容器**（调用方已按 `doubulea.role=sandbox` 过滤）—— 否则会把宿主的其它容器登记进来，
   *   然后在 `create` 时把它们当成"可复用的旧容器"。
   */
  reconcile(containers: readonly RegisteredContainer[]): { added: number; updated: number; removed: string[] } {
    const seen = new Set<string>()
    let added = 0
    let updated = 0
    for (const container of containers) {
      seen.add(container.containerId)
      const previous = this.byId.get(container.containerId)
      if (previous === undefined) added += 1
      else if (previous.state !== container.state || previous.conversationId !== container.conversationId) updated += 1
      this.put(container)
    }
    const removed: string[] = []
    for (const containerId of [...this.byId.keys()]) {
      if (seen.has(containerId)) continue
      this.dropId(containerId)
      removed.push(containerId)
    }
    return { added, updated, removed }
  }

  /** 会话是否正在 create（诊断用） */
  isPending(conversationId: string): boolean {
    return this.pending.has(conversationId)
  }

  /**
   * 同一个会话的 create 串行化：第二个请求**等**第一个结束（成功或失败都算结束），然后自己再走一遍
   * `claim`（那时通常已经能命中 `reuse`）。
   *
   * ⚠️ 锁的键是 `conversationId`（§3.3：归属只看会话）；`requestId` 是"同一次请求的重试"，在
   *   `lifecycle` 的 requestId 缓存里单独去重。
   */
  async withCreateLock<T>(conversationId: string, run: () => Promise<T>): Promise<{ value: T; waited: boolean }> {
    const previous = this.pending.get(conversationId)
    const waited = previous !== undefined
    // ⚠️ `run()` **必须**等上一个结束之后再开始：先起 `run()` 再 `await previous` 等于没有锁 ——
    //    五个并发请求会同时进入 `createUnlocked`，各查一次 claim 都看到"没有容器"，然后各建一套
    //    （`capacity:regression` D10/D11 就是这条用例）。
    const gate = (async () => {
      if (previous !== undefined) await previous.catch(() => undefined)
      return run()
    })()
    this.pending.set(conversationId, gate)
    try {
      return { value: await gate, waited }
    } finally {
      // 只有"当前那把还是自己"时才清（不应该出现别人顶掉自己的情况，但清错会永久卡住会话）
      if (this.pending.get(conversationId) === gate) this.pending.delete(conversationId)
    }
  }

  private dropId(containerId: string): void {
    const container = this.byId.get(containerId)
    if (container === undefined) return
    this.byId.delete(containerId)
    if (container.conversationId !== null && this.byConversation.get(container.conversationId)?.containerId === containerId) {
      this.byConversation.delete(container.conversationId)
    }
  }
}

/**
 * `docker ps` 的一行 + （可选）`inspect` 的结果 → 登记项。
 *
 * `inspect` 缺失时（`ps` 没给 `RepoDigests`）：`imageDigest` 为 `null`、`labels` 用 `ps` 的平铺 label 解析
 *   ——**四维判据照样能算**（label 是 `ps` 就有的，`imageDigest` 只是排障信息）。
 */
export function registeredFrom(input: {
  containerId: string
  state: HostContainerStates
  labels: Record<string, string>
  createdAt: number | null
  imageDigest?: string | null
}): RegisteredContainer {
  const parsed = readSandboxSpecLabels(input.labels)
  return {
    containerId: input.containerId,
    conversationId: parsed?.conversationId ?? null,
    state: input.state,
    labels: input.labels,
    imageDigest: input.imageDigest ?? null,
    createdAt: input.createdAt,
    reuse: parsed?.reuse,
  }
}

/** 判断一个登记项能不能复用（**唯一判据**：委托 `shared#sandboxSpecReusable`，不在 host 重写一遍比对） */
export function containerReusableBy(container: RegisteredContainer, spec: SandboxSpec): boolean {
  return sandboxSpecReusable(container.labels, spec)
}

/**
 * 各维的"差异描述"（日志用：只说哪一维不一样，**不回显** label 全表 —— 值里可能有模型 id 等）
 */
export function reuseMismatch(container: RegisteredContainer, spec: SandboxSpec): string[] {
  const wanted = sandboxSpecReuseLabels(spec)
  const existing = container.reuse
  if (existing === undefined) return ['labels']
  const out: string[] = []
  if (existing.runtime !== wanted.runtime) out.push('runtime')
  if (existing.imageDigest !== wanted.imageDigest) out.push('image')
  if (existing.toolboxDigest !== wanted.toolboxDigest) out.push('toolbox')
  if (existing.agentDigest !== wanted.agentDigest) out.push('agent')
  if (existing.modelId !== wanted.modelId) out.push('model')
  return out
}
