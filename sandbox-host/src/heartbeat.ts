/**
 * 心跳循环（P1-25b-2；设计稿 §四「`sandbox:host` 的写入方 = host 心跳 / TTL = 3× 心跳」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三件事，每一件都有对应的"不做会怎样"
 * ─────────────────────────────────────────────────────────────────────
 *   ① **续期**：`SET … XX`，每 `heartbeatSec` 一次。TTL = `3 × heartbeatSec` ⇒ 允许连续掉 2 次心跳；
 *   ② **键没了 = 被别人接管 / TTL 过期**：`XX` 不写 ⇒ 本进程**重新抢注**（`NX`）。
 *      ⚠️ 重新抢注也可能失败（同 id 的另一个进程活着）⇒ 那是 `conflict`：打一条 error，
 *      **继续用旧值续期不成立**（键被别人持有）⇒ 本轮跳过，下轮再试。**不退出**：
 *      host 退出会把在跑容器的 attach 断掉，而"注册表里没有我"只是"控制面不派新活"（§8.3）。
 *   ③ **`ready=false` 的 host 也续期**：控制面要给**所有已注册 host（含未就绪）**下发 egress 策略
 *      （§3.3 冷启动第 2 步），所以未就绪 ≠ 不注册。
 */

import { newSandboxHostRegistration, type SandboxHostRegistration } from '@doubulea/shared'

import { claimSandboxHost, refreshSandboxHost, type RedisConnection } from './registration.js'

export interface HeartbeatOptions {
  redis: () => Promise<RedisConnection>
  registration: () => SandboxHostRegistration
  heartbeatSec: number
  /** 每次心跳前刷新注册值（catalog / 容量 / ready 会变）；缺省原样返回 */
  refresh?: (previous: SandboxHostRegistration) => Promise<SandboxHostRegistration>
  onEvent?: (event: { type: 'refreshed' | 'reclaimed' | 'conflict' | 'error'; detail: string }) => void
  now?: () => number
  /** 定时器注入（回归脚本用 `tick()` 手动驱动，不需要等真实时间） */
  schedule?: (fn: () => void, ms: number) => { cancel: () => void }
}

export interface HeartbeatLoop {
  tick(): Promise<void>
  start(): void
  stop(): void
  /** 当前注册值（`ready` / `detail` 会随刷新变） */
  current(): SandboxHostRegistration
}

/** 默认定时器（`unref` ⇒ 不会拖住进程退出；`stop()` 会清掉） */
function defaultSchedule(fn: () => void, ms: number): { cancel: () => void } {
  const handle = setTimeout(fn, ms)
  handle.unref?.()
  return { cancel: () => clearTimeout(handle) }
}

/** 造一个心跳循环（**不自动 start**：由 `main.ts` 在 listen 之后调 `start()`） */
export function createHeartbeat(options: HeartbeatOptions): HeartbeatLoop {
  const now = options.now ?? Date.now
  const schedule = options.schedule ?? defaultSchedule
  let registration = options.registration()
  let timer: { cancel: () => void } | undefined
  let stopped = false

  async function tick(): Promise<void> {
    if (stopped) return
    // ⚠️ **每拍重新取一次**持有者的注册值：`main.ts` 在 bootstrap 完成后会整体替换 `registration`
    //    （补齐 catalog / ready / detail）。只在构造时取一次的话，心跳会永远续期
    //    "bootstrapping / toolbox absent / 运行时 []" 的占位值 —— 管理页因此一直看不到真实制品
    //    （2026-11-25 实测）。
    registration = options.registration()
    if (options.refresh !== undefined) {
      try {
        registration = await options.refresh(registration)
      } catch (error) {
        options.onEvent?.({ type: 'error', detail: `刷新注册值失败：${error instanceof Error ? error.message : String(error)}` })
      }
    }
    try {
      const redis = await options.redis()
      const written = await refreshSandboxHost({ redis, registration, heartbeatSec: options.heartbeatSec, now: now() })
      if (written) {
        options.onEvent?.({ type: 'refreshed', detail: `heartbeatAt=${String(now())}` })
        return
      }
      // 键不在了：重新抢注（判据同启动）
      const claim = await claimSandboxHost({
        redis,
        registration: { ...registration, heartbeatAt: now() },
        heartbeatSec: options.heartbeatSec,
        selfHost: registration.hostApiUrl,
      })
      if (claim.verdict === 'conflict') {
        options.onEvent?.({ type: 'conflict', detail: `sandbox:host:${registration.hostId} 已被另一台 host 持有：${claim.existing ?? '?'}` })
      } else {
        options.onEvent?.({ type: 'reclaimed', detail: claim.verdict })
      }
    } catch (error) {
      // Redis 不可达**不退出**（同 v1 纪律）：控制面按 TTL 判离线，恢复后下一次心跳就回来
      options.onEvent?.({ type: 'error', detail: `心跳失败：${error instanceof Error ? error.message : String(error)}` })
    }
  }

  function scheduleNext(): void {
    if (stopped) return
    timer = schedule(() => {
      void tick().finally(() => {
        scheduleNext()
      })
    }, options.heartbeatSec * 1_000)
  }

  return {
    tick,
    start() {
      if (timer !== undefined) return
      // 先立刻写一次（启动时 `claim` 已经写过一条，这次只是把 `heartbeatAt` 推进到"现在"）
      void tick().finally(() => {
        scheduleNext()
      })
    },
    stop() {
      stopped = true
      timer?.cancel()
      timer = undefined
    },
    current() {
      return registration
    },
  }
}

/** 只改 `ready` / `detail` 的注册值刷新（`bootstrap` 结局变了以后用它） */
export function withReadiness(registration: SandboxHostRegistration, ready: boolean, detail: string | undefined): SandboxHostRegistration {
  return newSandboxHostRegistration({
    hostId: registration.hostId,
    hostApiUrl: registration.hostApiUrl,
    capacity: registration.capacity,
    runtimes: registration.runtimes,
    toolbox: registration.toolbox,
    agent: registration.agent,
    ready,
    ...(detail === undefined ? {} : { detail }),
    hostPlatform: registration.hostPlatform,
    ...(registration.builderProfiles === undefined ? {} : { builderProfiles: registration.builderProfiles }),
    heartbeatAt: registration.heartbeatAt,
  })
}
