/**
 * `sandbox:host:{hostId}` 的**写入**（P1-25b-2；设计稿 §四「`sandbox:host` 的值 / 写入方 = host 心跳 /
 * `3×` 心跳 TTL」+ §3.3「host 以 `ready=false` 注册，控制面对所有已注册 host（含未就绪）下发策略」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么这里手写了一个极小的 RESP 客户端，而不是用 `ioredis`
 * ─────────────────────────────────────────────────────────────────────
 *   · 设计稿 §3.2 / §六 依赖规则：**host 不连 PG、不跑 Prisma、不 import backend**；
 *   · host 对 Redis 的**全部**需求只有三条命令：`SET key value PX ttl XX|NX`（心跳）、
 *     `GET key`（启动时看有没有同 id 的活 host）、`DEL key`（优雅退出）。为这三条引一个大客户端
 *     （连同它的重连/集群/脚本能力）会让执行面的依赖面变宽 —— 而 v2 的纪律正是"执行面越薄越好"。
 *   · 测试性：`RedisConnection` 是接口，回归脚本给它一个内存实现，**不需要真 Redis** 就能验
 *     "抢注 / 冲突拒启 / 心跳续期 / 按归属删"这几条判据（真 Redis 的那一组在 `identity:regression`）。
 *
 * ⚠️ 本文件只写 `sandbox:host` —— **不碰** `sandbox:owner` / `workspace:owner`（设计稿 §4：
 *    "`sandbox:owner` / `workspace:owner` 只供控制面路由到 host"）与 `chat.active`（host 不读它）。
 */

import { connect as netConnect, type Socket } from 'node:net'

import {
  identityClaimVerdict,
  newSandboxHostRegistration,
  registrationTtlSec,
  SANDBOX_HOST_KEY_PREFIX,
  sandboxHostKey,
  parseSandboxHostRegistration,
  type IdentityClaimVerdict,
  type SandboxHostRegistration,
} from '@doubulea/shared'

/** 三条命令的子集（**故意不做通用客户端**：多一条命令就多一个调用方猜 `ioredis` 语义的机会） */
export interface RedisConnection {
  /** `SET key value PX ttlMs XX` / `SET key value PX ttlMs NX`；返 `true` = 写了 */
  set(input: { key: string; value: string; ttlMs: number; mode: 'NX' | 'XX' }): Promise<boolean>
  get(key: string): Promise<string | null>
  del(key: string): Promise<boolean>
  ping(): Promise<void>
}

// ═════════════════════════════ RESP 客户端（最小实现） ═════════════════════════════

/**
 * 极简 RESP2 客户端：一条连接、命令串行、按 `*N\r\n$len\r\n…` 解析回复。
 *
 * 覆盖的回复类型：`+OK` / `-ERR` / `:N` / `$-1`(nil) / `$len` / `*`（本文件只用前四种）。
 * ∎ 不实现 **订阅 / 事务 / 集群 / SASL** —— 只要 RESP 数组里有它不认识的东西就抛（显式失败，
 *    同"宁可红也别静默"的一贯口径）。
 */
export class ResplRedis implements RedisConnection {
  private readonly socket: Socket
  private buffer = Buffer.alloc(0)
  private readonly pending: { resolve: (value: RedisReply) => void; reject: (error: Error) => void }[] = []
  private closed: Error | undefined

  private constructor(socket: Socket) {
    this.socket = socket
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      this.drain()
    })
    socket.on('error', (error) => {
      this.closed = error
      this.failPending(error)
    })
    socket.on('close', () => {
      this.closed ??= new Error('redis connection closed')
      this.failPending(this.closed)
    })
  }

  /**
   * 连上 Redis（`url` = `redis://[:password@]host:port[/db]`）。
   *
   * ⚠️ **不做重连**：host 的心跳循环会在失败后自行退避重试（`heartbeat.ts`），
   *    而"悄悄重连"会让 `SET NX` 抢注的语义（同一个连接上才有的公平性假设）变得难以推理。
   */
  static async open(url: string, timeoutMs = 5_000): Promise<ResplRedis> {
    const parsed = parseRedisUrl(url)
    const socket = netConnect({ host: parsed.host, port: parsed.port })
    const client = new ResplRedis(socket)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`redis connect timeout after ${String(timeoutMs)}ms`)), timeoutMs)
      timer.unref?.()
      socket.once('connect', () => {
        clearTimeout(timer)
        socket.setNoDelay(true)
        resolve()
      })
      socket.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    if (parsed.password !== undefined) await client.command('AUTH', parsed.password)
    if (parsed.db !== undefined) await client.command('SELECT', String(parsed.db))
    return client
  }

  async ping(): Promise<void> {
    await this.command('PING')
  }

  async set(input: { key: string; value: string; ttlMs: number; mode: 'NX' | 'XX' }): Promise<boolean> {
    const reply = await this.command('SET', input.key, input.value, 'PX', String(Math.max(1, Math.round(input.ttlMs))), input.mode)
    // `SET … NX` 未写 ⇒ nil；`XX` 未写 ⇒ nil；写成功 ⇒ `+OK`
    return reply === 'OK'
  }

  async get(key: string): Promise<string | null> {
    const reply = await this.command('GET', key)
    return reply === null ? null : String(reply)
  }

  async del(key: string): Promise<boolean> {
    const reply = await this.command('DEL', key)
    return reply === 1
  }

  /** 关连接（`stop` 时调；不抛） */
  close(): void {
    this.socket.destroy()
  }

  private command(...parts: string[]): Promise<RedisReply> {
    if (this.closed !== undefined) return Promise.reject(this.closed)
    const payload = [`*${String(parts.length)}\r\n`]
    for (const part of parts) payload.push(`$${String(Buffer.byteLength(part))}\r\n${part}\r\n`)
    return new Promise<RedisReply>((resolve, reject) => {
      this.pending.push({ resolve, reject })
      this.socket.write(payload.join(''))
    })
  }

  private drain(): void {
    for (;;) {
      const parsed = parseReply(this.buffer)
      if (parsed === undefined) return
      this.buffer = this.buffer.subarray(parsed.consumed)
      const next = this.pending.shift()
      if (next === undefined) continue
      if (parsed.error !== undefined) next.reject(new Error(parsed.error))
      else next.resolve(parsed.value)
    }
  }

  private failPending(error: Error): void {
    for (const item of this.pending.splice(0)) item.reject(error)
  }
}

type RedisReply = string | number | null

/** 解析一条 RESP 回复（`undefined` = 还不完整） */
export function parseReply(buffer: Buffer): { value: RedisReply; consumed: number; error?: undefined } | { value?: undefined; consumed: number; error: string } | undefined {
  if (buffer.length < 1) return undefined
  const marker = buffer[0]
  const lineEnd = buffer.indexOf('\r\n')
  if (lineEnd < 0) return undefined
  const head = buffer.subarray(1, lineEnd).toString('utf8')
  const consumed = lineEnd + 2
  switch (marker) {
    case 0x2b: // +
      return { value: head, consumed }
    case 0x2d: // -
      return { consumed, error: head }
    case 0x3a: // :
      return { value: Number(head), consumed }
    case 0x24: {
      // $
      const length = Number(head)
      if (length < 0) return { value: null, consumed }
      const total = consumed + length + 2
      if (buffer.length < total) return undefined
      return { value: buffer.subarray(consumed, consumed + length).toString('utf8'), consumed: total }
    }
    default:
      return { consumed, error: `unsupported RESP marker ${String(marker)}` }
  }
}

/** `redis://[:password@]host:port[/db]` → 连接参数（不支持的 scheme 直接抛） */
export function parseRedisUrl(raw: string): { host: string; port: number; password: string | undefined; db: number | undefined } {
  const url = new URL(raw)
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') throw new Error(`unsupported redis url scheme: ${url.protocol}`)
  const dbPath = url.pathname.replace(/^\//u, '')
  return {
    host: url.hostname === '' ? '127.0.0.1' : url.hostname,
    port: url.port === '' ? 6379 : Number(url.port),
    password: url.password === '' ? undefined : decodeURIComponent(url.password),
    db: dbPath === '' ? undefined : Number(dbPath),
  }
}

// ═════════════════════════════ 抢注与续期 ═════════════════════════════

export interface SandboxHostRegistrationState {
  /** 每次续期都刷新（注册值的 `heartbeatAt`） */
  registration: SandboxHostRegistration
  /** 抢注结论（启动时定一次） */
  claim: IdentityClaimVerdict
}

/**
 * 启动抢注：`SET sandbox:host:{id} value PX ttl NX`。
 *
 * 判据复用 `shared#identityClaimVerdict`（与 v1 实例抢注 / `cp:instance` 同一份）：
 *   · 抢到 ⇒ `claimed`；
 *   · 没抢到但**同宿主**（`host` 字段相等）⇒ `takeover`（旧进程已不在 / 容器里 pid 复用），改写；
 *   · 没抢到且**异宿主** ⇒ `conflict`（调用方拒启，并打印冲突原值 —— 设计稿 §4）。
 */
export async function claimSandboxHost(input: {
  redis: RedisConnection
  registration: SandboxHostRegistration
  heartbeatSec: number
  selfHost: string
  now?: number
}): Promise<{ verdict: IdentityClaimVerdict; existing: string | null }> {
  const key = sandboxHostKey(input.registration.hostId)
  const ttlMs = registrationTtlSec(input.heartbeatSec) * 1_000
  const value = JSON.stringify(input.registration)
  const claimed = await input.redis.set({ key, value, ttlMs, mode: 'NX' })
  if (claimed) return { verdict: 'claimed', existing: null }

  const existing = await input.redis.get(key)
  // 判据的 existingHost 用**注册值里的 `hostApiUrl`**（identity.ts 的判据就是比这一格 ——
  //   `config.ts` 里 `selfHost` 也传 `hostApiUrl`，两侧同口径；比 hostname 会让"同机不同端口"被误判为接管）
  const parsed = parseSandboxHostRegistration(existing)
  const verdict = identityClaimVerdict({
    claimed: false,
    existingHost: parsed?.hostApiUrl,
    selfHost: input.selfHost,
  })
  if (verdict === 'takeover') {
    const written = await input.redis.set({ key, value, ttlMs, mode: 'XX' })
    // `XX` 没写 = 值在这两条命令之间过期了 ⇒ 再 `NX` 一次（两个副本同时抢同一 id 的收敛点）
    if (!written) await input.redis.set({ key, value, ttlMs, mode: 'NX' })
  }
  return { verdict, existing }
}

/** 心跳一次（`SET … XX`：键已不在 ⇒ **不**悄悄重建，交给调用方决定"重新抢注还是退出"） */
export async function refreshSandboxHost(input: {
  redis: RedisConnection
  registration: SandboxHostRegistration
  heartbeatSec: number
  now: number
}): Promise<boolean> {
  const key = sandboxHostKey(input.registration.hostId)
  const ttlMs = registrationTtlSec(input.heartbeatSec) * 1_000
  const value = JSON.stringify(withHeartbeat(input.registration, input.now))
  return input.redis.set({ key, value, ttlMs, mode: 'XX' })
}

/**
 * 优雅退出：**按归属删**（只删值里 `hostId` 就是自己的那一条）。
 *
 * `RedisConnection` 只有三条命令、没有 `Lua` ⇒ 用"先 GET 比对再 DEL"的两步。
 * 并发窗口（GET 与 DEL 之间被别人接管）的后果是**删掉别人的注册**，所以比较必须包含
 * `hostApiUrl`（同一 hostId 的接管来自同宿主 —— 那种情况下删掉的也只是"同 id、同地址"的一条，
 * 下次心跳会重建）。这条取舍写在 `registration:regression` 的用例里。
 */
export async function releaseSandboxHost(input: { redis: RedisConnection; registration: SandboxHostRegistration }): Promise<boolean> {
  const key = sandboxHostKey(input.registration.hostId)
  const existing = parseSandboxHostRegistration(await input.redis.get(key))
  if (existing === undefined) return false
  if (existing.hostApiUrl !== input.registration.hostApiUrl) return false
  return input.redis.del(key)
}

/** 注册值的键（给日志 / 回归断言） */
export function registrationKeyFor(hostId: string): string {
  return `${SANDBOX_HOST_KEY_PREFIX}:${hostId}`
}

/** 造一份带心跳时刻的注册值（`bootstrapRegistration` 的薄包装；心跳侧只需要 `heartbeatAt` 变化） */
export function withHeartbeat(registration: SandboxHostRegistration, now: number): SandboxHostRegistration {
  return newSandboxHostRegistration({
    hostId: registration.hostId,
    hostApiUrl: registration.hostApiUrl,
    capacity: registration.capacity,
    runtimes: registration.runtimes,
    toolbox: registration.toolbox,
    agent: registration.agent,
    ready: registration.ready,
    ...(registration.detail === undefined ? {} : { detail: registration.detail }),
    hostPlatform: registration.hostPlatform,
    ...(registration.builderProfiles === undefined ? {} : { builderProfiles: registration.builderProfiles }),
    heartbeatAt: now,
  })
}

export { sandboxHostKey }
