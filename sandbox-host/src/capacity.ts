/**
 * 容量 / 队列（P1-25b-3；设计稿 §3.3「capacity：acquire / release / queue position / cancel / heartbeat；
 * 名额与队列同源，host 崩溃后自愈」＋ §四「`sandbox:host` 的 `capacity` 一格」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三条设计决定（改任何一条都要先回看设计稿）
 * ─────────────────────────────────────────────────────────────────────
 *   ① **进程内、按会话记名**：与 v1 `backend/src/sandbox/registry.ts` 同一推理 —— 容器是**本机的**，
 *      名额也只有本机知道。用 Redis 记名额的话，host 崩了没人去释放（"明明没人用却在排队"），
 *      而进程内计数**崩了天然归零**，重启对账（{@link CapacityLedger.reconcile}）再把真实容器灌回来。
 *   ② **名额与队列同一把锁**：`acquire` 的"满了 ⇒ 入队"与 `release` 的"空出来了 ⇒ 从队头提升"是
 *      同一个状态的两次转移。写成两个函数各改一半，就会出现"释放了名额但队头没被提升"的空转
 *      （症状：有人在排队、名额却是空的）。⇒ 本类里**每一个转移都是原子的**（无 await ⇒ Node 单线程下不可打断），
 *      并且状态只有 {@link CapacityLedger.acquire} / {@link CapacityLedger.release} /
 *      {@link CapacityLedger.reconcile} / {@link CapacityLedger.sweep} 四个入口。
 *   ③ **`queued` 不是"占着名额"**：排队项只占队列，不占名额。`slotsUsed` 只数"已拿到名额的会话"，
 *      所以控制面按它做初选不会把排队者算成负载。
 *
 * ★ 队列项有 **TTL**（同 v1 `queue.ts` 的推理）：一个排队项代表"某台控制面正在等名额"。控制面崩了
 *   ⇒ 这个等待者已经不在 ⇒ 不清理的话它会一直欺骗后面的人"前面还有人"，`position` 永远 ≥ 2。
 *   TTL 到点由 {@link CapacityLedger.sweep} 清掉（heartbeat 每拍调一次），**同一时刻也是等待预算**。
 *
 * ⚠️ 本文件**零 IO**：不碰 docker / Redis / FS（纯状态机）。真容器由 `docker/registry.ts` 提供，
 *   两者的对齐由 `docker/lifecycle.ts` 在 create / reconcile 时完成 —— 好让回归能直接构造状态断言。
 */

import { randomBytes } from 'node:crypto'

/** 默认队列项 TTL（毫秒）＝等待预算：排这么久还没名额，调用方早该放弃了（v1 同款 10 分钟量级） */
export const DEFAULT_QUEUE_TTL_MS = 600_000

/** 一条排队项 */
export interface QueueEntry {
  /** 排队凭据（`q` + 16 hex；`hostCreateResultSchema.queued.ticket` 就是它） */
  ticket: string
  conversationId: string
  /** 入队时刻（位次排序键；`now` 由调用方注入 ⇒ 可测、不受本机时钟回拨影响排序的语义） */
  enqueuedAt: number
}

/** `GET /host/capacity` 的视图（与 `hostCapacitySchema` 同形，去掉 `contractVersion` 与 `sampledAt`） */
export interface CapacitySnapshot {
  slotsUsed: number
  slotsTotal: number
  queueDepth: number
}

/** 一次 acquire 的结论：拿到名额 / 已在名额里 / 在队里（带位次） */
export type CapacityAcquireResult =
  | { outcome: 'acquired' }
  | { outcome: 'already-held' }
  | { outcome: 'queued'; position: number; ticket: string }

export interface CapacityLedgerOptions {
  slotsTotal: number
  /** 队列项 TTL（毫秒）；`0` ⇒ 不清（只在回归里用，生产必须给正数） */
  queueTtlMs?: number
  /** 排队凭据生成（回归脚本注入确定性实现） */
  ticket?: () => string
}

/**
 * 名额 + 队列的**唯一状态机**（一个 host 进程一个实例）。
 *
 * ⚠️ 所有公开方法都**同步**（无 await）：Node 的单线程模型下这就等于"原子"。把 docker 调用写进来
 *   （哪怕 `await` 一秒）就会在"查有没有容量"和"登记占用"之间留下窗口，两个并发 create 同时过。
 */
export class CapacityLedger {
  private readonly capacity: number
  private readonly queueTtlMs: number
  private readonly ticketFactory: () => string
  /** 已占用名额的会话（插入顺序 = 占用先后，只是给人看日志用） */
  private readonly held = new Set<string>()
  /** 队列（数组 = 并发安全的前提下最简单的有序结构；队头 = 最早入队） */
  private queue: QueueEntry[] = []
  /** 会话 → 排队凭据（同一会话重复 `acquire` 时**保留原 queue 项**、位次不变） */
  private readonly ticketByConversation = new Map<string, string>()

  constructor(options: CapacityLedgerOptions) {
    // `< 1` 抬到 1：`0` 会让所有任务永远排队（一个永远打不开的功能），"一台沙箱都不许跑"应该停机，
    // 不是把名额设成 0 —— 与 v1 `createSlotRegistry` 同一取舍。
    this.capacity = Math.max(1, Math.floor(options.slotsTotal))
    this.queueTtlMs = Math.max(0, Math.floor(options.queueTtlMs ?? DEFAULT_QUEUE_TTL_MS))
    this.ticketFactory = options.ticket ?? defaultTicket
  }

  get slotsTotal(): number {
    return this.capacity
  }

  get slotsUsed(): number {
    return this.held.size
  }

  get queueDepth(): number {
    return this.queue.length
  }

  /** 这个会话此刻是否占着名额 */
  has(conversationId: string): boolean {
    return this.held.has(conversationId)
  }

  /** 这个会话此刻的排队凭据（不在队里 ⇒ `undefined`） */
  ticketFor(conversationId: string): string | undefined {
    return this.ticketByConversation.get(conversationId)
  }

  /** 队列快照（位次从 1 开始；副本，外部改不到内部） */
  queueSnapshot(): QueueEntry[] {
    return this.queue.map((entry) => ({ ...entry }))
  }

  snapshot(): CapacitySnapshot {
    return { slotsUsed: this.held.size, slotsTotal: this.capacity, queueDepth: this.queue.length }
  }

  /**
   * 抢一个名额。三种结局**互斥**：
   *   · 已在名额里 ⇒ `already-held`（**幂等**：同一会话的第二轮不该占第二个名额）；
   *   · 有名额 ⇒ `acquired`（该会话若正在排队，排队项**被撤掉** —— 它已经拿到名额了）；
   *   · 满了 ⇒ `queued` + 位次（该会话已在队里 ⇒ **位次不变**，不因重试被挤到队尾）。
   *
   * ★ **不许插队**：队列非空时，新来的即使看到一个空名额也要**排在队尾**。理由：`release` 在释放的
   *   同一拍就会提升队头，中间没有 await ⇒ "名额空着但队里有人"只可能出现在 `release` 之后、
   *   队头项已过期被跳过的情形。若允许插队，那个被跳过的人下次重试又会被新来的挤到后面，
   *   在持续负载下**永远拿不到名额**（饥饿）。
   */
  acquire(input: { conversationId: string; now: number }): CapacityAcquireResult {

    if (this.held.has(input.conversationId)) return { outcome: 'already-held' }
    if (this.queue.length === 0 && this.held.size < this.capacity) {
      this.held.add(input.conversationId)
      return { outcome: 'acquired' }
    }
    const existing = this.ticketByConversation.get(input.conversationId)
    if (existing !== undefined) {
      const position = this.positionOf(input.conversationId)
      if (position !== null) return { outcome: 'queued', position, ticket: existing }
    }
    const entry: QueueEntry = { ticket: this.ticketFactory(), conversationId: input.conversationId, enqueuedAt: input.now }
    this.queue.push(entry)
    this.ticketByConversation.set(input.conversationId, entry.ticket)
    return { outcome: 'queued', position: this.queue.length, ticket: entry.ticket }
  }

  /** 位次（1 = 下一个）；不在队里 ⇒ `null` */
  positionOf(conversationId: string): number | null {
    const index = this.queue.findIndex((entry) => entry.conversationId === conversationId)
    return index < 0 ? null : index + 1
  }

  /** 按凭据查位次（取消时用；凭据过期 / 不对 ⇒ `null`） */
  positionOfTicket(ticket: string): number | null {
    const index = this.queue.findIndex((entry) => entry.ticket === ticket)
    return index < 0 ? null : index + 1
  }

  /**
   * 释放名额（`POST /host/capacity/release` 与容器回收共用）。
   *
   * 顺序是**契约**：先释放自己，再**从队头提升一个**。提升只发生一次 —— 队列里可能有已过期的项，
   * 所以会跳过它们（见 {@link promoteNext}）。
   *
   * @param input.ticket 给了就**只取消它的排队项**（控制面取消一次等待），不给则同时释放名额
   * @returns `released` = 这次调用真的改了状态；`freed` = 调用结束后该会话**不再**占着名额
   */
  release(input: { conversationId: string; ticket?: string; now?: number }): { released: boolean; freed: boolean; promoted?: string } {

    let released = false
    if (input.ticket !== undefined) {
      released = this.cancelTicket(input.ticket) || released
    }
    if (this.held.delete(input.conversationId)) released = true
    if (this.ticketByConversation.get(input.conversationId) !== undefined) {
      released = this.dropQueued(input.conversationId) || released
    }
    const promoted = this.held.size < this.capacity ? this.promoteNext(Math.max(0, input.now ?? 0), input.conversationId) : undefined
    return {
      released: released || promoted !== undefined,
      freed: !this.held.has(input.conversationId),
      ...(promoted === undefined ? {} : { promoted }),
    }
  }

  /** 取消一条排队项（按凭据）；成功 ⇒ `true` */
  cancel(ticket: string): boolean {
    return this.cancelTicket(ticket)
  }

  /**
   * 清理过期排队项（heartbeat 每拍调一次）。**只动队列，不动名额**：名额由容器真实存活决定。
   * @returns 被清掉的条数
   */
  sweep(now: number): number {
    if (this.queueTtlMs <= 0) return 0
    const cutoff = now - this.queueTtlMs
    const expired = this.queue.filter((entry) => entry.enqueuedAt <= cutoff)
    for (const entry of expired) this.cancelTicket(entry.ticket)
    return expired.length
  }

  /**
   * 用**真实容器**对齐账本（host 启动 / 定时对账时调）。
   *
   * 语义：`keep` 是"本机此刻应当占名额的会话"（= 带 label 的容器所在会话 + 还在进行的 create）。
   *   · 账本里有、`keep` 里没有 ⇒ 名额放掉（容器已被人在外部删掉 / 已退出并被回收）；
   *   · `keep` 里有、账本里没有 ⇒ **补记**占用（host 重启后账本清零，容器还在 —— §8.3 的关键一步：
   *     不补记就会把这批容器"当成不存在"，然后新建一套，容量被重复占用）；
   *   · 超出 `slotsTotal` 的部分**仍然记上**（真实容器比名额多 ⇒ 账面必须如实反映，否则下一个人
   *     会以为还有空位；`capacity.slotsUsed > slotsTotal` 是管理页该看到的信号）。
   *
   * ⚠️ 幂等：同样的输入跑两次结果相同（定时对账会反复跑）。
   */
  reconcile(keep: readonly string[]): { added: string[]; removed: string[] } {
    const wanted = new Set(keep)
    const added: string[] = []
    const removed: string[] = []
    for (const conversationId of [...this.held]) {
      if (!wanted.has(conversationId)) {
        this.held.delete(conversationId)
        removed.push(conversationId)
      }
    }
    for (const conversationId of wanted) {
      if (this.held.has(conversationId)) continue
      this.held.add(conversationId)
      added.push(conversationId)
    }
    // 对账后队头可能可以提升（例如某容器被外部删掉、名额空出来了）
    while (this.held.size < this.capacity) {
      if (this.promoteNext(0) === undefined) break
    }
    return { added, removed }
  }

  // ───────────────────────────── 内部 ─────────────────────────────

  /** 从队头提升一个（跳过过期项）：`now` 为 0 表示"不看过期"（对账后补提升用） */
  private promoteNext(now: number, exclude?: string): string | undefined {
    const cutoff = now > 0 && this.queueTtlMs > 0 ? now - this.queueTtlMs : undefined
    while (this.queue.length > 0) {
      const head = this.queue[0]
      if (head === undefined) return undefined
      if (cutoff !== undefined && head.enqueuedAt <= cutoff) {
        this.cancelTicket(head.ticket)
        continue
      }
      if (head.conversationId === exclude) return undefined
      this.queue.shift()
      this.ticketByConversation.delete(head.conversationId)
      this.held.add(head.conversationId)
      return head.conversationId
    }
    return undefined
  }

  private cancelTicket(ticket: string): boolean {
    const index = this.queue.findIndex((entry) => entry.ticket === ticket)
    if (index < 0) return false
    const [entry] = this.queue.splice(index, 1)
    if (entry !== undefined) this.ticketByConversation.delete(entry.conversationId)
    return true
  }

  private dropQueued(conversationId: string): boolean {
    const ticket = this.ticketByConversation.get(conversationId)
    if (ticket === undefined) return false
    return this.cancelTicket(ticket)
  }
}

/** 默认排队凭据：`q` + 16 hex（`HOST_QUEUE_TICKET_PATTERN` 的同一形状） */
export function defaultTicket(): string {
  return `q${randomBytes(8).toString('hex')}`
}
