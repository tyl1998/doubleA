/**
 * builder 侧的重放防护（P1-25c-1；与 `sandbox-host/src/replayGuard.ts` 同一口径）。
 *
 * 构建入口是**用户可间接触发的懒加载高权限面**（设计稿 §7.3 / §十二「builder 是高权限入口」）：
 * 一条被重放的 `POST /builder/build/runtime` 会多花一次 apt/pip/npm 全量构建。因此信封与 host
 * 完全一致：时钟窗口 → nonce 去重，且**只在验签通过之后**记账（否则伪造签名可以灌满表）。
 *
 * ⚠️ 与 host 一样是单进程 Node ⇒ 这张表不需要锁；builder 是独立包、不 import `sandbox-host`
 *   （设计稿 §六 依赖规则），所以这里是一份刻意的小副本，而不是共享运行时代码。
 */

import { HOST_NONCE_CACHE_SIZE, HOST_SIGNATURE_CLOCK_WINDOW_MS } from '@doubulea/shared'

export type BuilderReplayVerdict =
  | { ok: true }
  | { ok: false; reason: 'timestamp-invalid' | 'timestamp-out-of-window' | 'replayed-nonce' }

export class BuilderReplayGuard {
  readonly windowMs: number
  readonly cacheSize: number
  private readonly now: () => number
  private readonly seen = new Map<string, number>()

  constructor(input: { windowMs?: number; cacheSize?: number; now?: () => number } = {}) {
    this.windowMs = input.windowMs ?? HOST_SIGNATURE_CLOCK_WINDOW_MS
    this.cacheSize = input.cacheSize ?? HOST_NONCE_CACHE_SIZE
    this.now = input.now ?? Date.now
  }

  check(input: { nonce: string; timestamp: string }): BuilderReplayVerdict {
    const timestamp = Number(input.timestamp)
    if (!Number.isFinite(timestamp) || timestamp <= 0) return { ok: false, reason: 'timestamp-invalid' }
    const now = this.now()
    if (Math.abs(now - timestamp) > this.windowMs) return { ok: false, reason: 'timestamp-out-of-window' }
    if (this.seen.has(input.nonce)) return { ok: false, reason: 'replayed-nonce' }
    this.remember(input.nonce)
    return { ok: true }
  }

  get size(): number {
    return this.seen.size
  }

  private remember(nonce: string): void {
    this.seen.set(nonce, this.now())
    while (this.seen.size > this.cacheSize) {
      const oldest = this.seen.keys().next()
      if (oldest.done === true) break
      this.seen.delete(oldest.value)
    }
  }
}