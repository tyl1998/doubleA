/**
 * 重放防护（P1-25b-2；设计稿 §9「host 请求带 `hostId + timestamp + nonce + requestId`，控制面按 hostId
 * 验签并**拒绝重放**」/ §十二「timestamp/nonce/requestId 防重放」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三件事，按顺序判（顺序是契约的一部分）
 * ─────────────────────────────────────────────────────────────────────
 *   ① **时钟窗口**：`|now - timestamp| > window` ⇒ 拒（`timestamp-out-of-window`）。
 *      先判它，是因为窗口外的请求连"要不要记 nonce"都不该问 —— 否则一张表会被历史 nonce 塞满；
 *   ② **nonce 去重**：窗口内的 nonce 只接受一次（`replayed-nonce`）。`LRU` 上限
 *      `HOST_NONCE_CACHE_SIZE`；超出后最旧的被挤掉 —— 挤掉之后它仍受①的窗口约束，
 *      所以"被挤掉 = 可重放"这件事最多只发生在窗口内，且需要攻击者灌满 20000 条。
 *   ③ `requestId` **不参与**这里：它是"同一次请求的重试去重"（设计稿 §3.3），归各端点自己做。
 *
 * ⚠️ 线程模型：host 是单进程 Node ⇒ 这张表**不需要锁**（同 `backend` 的 `inFlight` Map 纪律）。
 */

import { HOST_NONCE_CACHE_SIZE, HOST_SIGNATURE_CLOCK_WINDOW_MS } from '@doubulea/shared'

export type HostReplayVerdict =
  | { ok: true }
  | { ok: false; reason: 'timestamp-invalid' | 'timestamp-out-of-window' | 'replayed-nonce' }

/**
 * 一个 host 进程一个实例（`server.ts` 持有）。
 *
 * @param windowMs 时钟窗口（缺省 `HOST_SIGNATURE_CLOCK_WINDOW_MS` = 5 分钟）
 * @param cacheSize nonce 表容量（缺省 20000）
 * @param now 时钟注入（回归脚本用它把"时间"拨到窗口外，不必真的等 5 分钟）
 */
export class ReplayGuard {
  readonly windowMs: number
  readonly cacheSize: number
  private readonly now: () => number
  private readonly seen = new Map<string, number>()

  constructor(input: { windowMs?: number; cacheSize?: number; now?: () => number } = {}) {
    this.windowMs = input.windowMs ?? HOST_SIGNATURE_CLOCK_WINDOW_MS
    this.cacheSize = input.cacheSize ?? HOST_NONCE_CACHE_SIZE
    this.now = input.now ?? Date.now
  }

  /**
   * 判定并**记账**（`ok:true` 时 nonce 已被写入 —— 调用方不要再写一次）。
   *
   * ⚠️ 只应在**验签通过之后**调用：否则攻击者可以用伪造签名的请求灌满 nonce 表，
   *    把合法请求挤成"重放"（这是一个真实存在的拒绝服务面，不是假想）。
   */
  check(input: { nonce: string; timestamp: string }): HostReplayVerdict {
    const timestamp = Number(input.timestamp)
    if (!Number.isFinite(timestamp) || timestamp <= 0) return { ok: false, reason: 'timestamp-invalid' }
    const now = this.now()
    if (Math.abs(now - timestamp) > this.windowMs) return { ok: false, reason: 'timestamp-out-of-window' }
    if (this.seen.has(input.nonce)) return { ok: false, reason: 'replayed-nonce' }
    this.remember(input.nonce, now)
    return { ok: true }
  }

  /** 当前表里的条数（回归断言 + 管理页观察用） */
  get size(): number {
    return this.seen.size
  }

  private remember(nonce: string, at: number): void {
    this.seen.set(nonce, at)
    while (this.seen.size > this.cacheSize) {
      const oldest = this.seen.keys().next()
      if (oldest.done === true) break
      this.seen.delete(oldest.value)
    }
  }
}
