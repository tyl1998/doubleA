/**
 * `sandbox:owner:{conversationId}` 的**抢占与释放**（P1-25b-3；设计稿 §3.3「`sandbox:owner` 写入：**先写目录
 * 再 create**」＋ §四 键表）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么 host 要碰 host 的 own 键（但**不写**它）
 * ─────────────────────────────────────────────────────────────────────
 * §4 原文：「`sandbox:owner` / `workspace:owner` 只供控制面路由到 host；**写入方 = 控制面**」。
 * 但 §3.3 同时要求 host 侧的 `create` 满足："**先抢注再 create**，抢不到说明别的副本已在建 ⇒ 不建容器；
 * create 成功后由**控制面**把 TTL 续到 ≥ 容器空闲 TTL；create 失败要释放（CAS 删除自己的值）"。
 *
 * ⇒ 本文件把这条拆成两个**纯函数式**的动作，且**默认关闭**：
 *   · {@link acquireOwnerClaim}：`SET NX`（抢注期 = create 超时），**只**在 `HOST_OWNER_CLAIM=host` 时用；
 *   · {@link releaseOwnerClaim}：CAS 删除（值里的 `instanceId` 就是自己才删）。
 *
 * ★ 默认关闭的理由（比"照抄 §3.3"更重要）：**b-3 还没有控制面侧的 `hostClient`（b-6）**。此刻若 host 自己去抢
 *   这把**带 `conversationId` 归属语义**的键，而 v1 的控制面仍按 `sandbox:instance:*` 跑，两边对同一把键
 *   的理解不同 ⇒ 控制面"读不到 owner"会**自己再建一套容器**（正是 §十二 的"两套容器"）。所以：
 *     · 默认（`off`）：host 的幂等**只**靠 §3.3 的第一判据（容器 label），并发靠
 *       `ContainerRegistry#withCreateLock` + 容器名冲突（docker 是最终仲裁者）；
 *     · 打开（`host`）：b-6 接入时用，控制面知道"host 也写这把键"，抢注语义与 §3.3 逐字一致。
 *
 * ⚠️ 值格式**沿用 v1**（`{instanceId, at}`，`backend/src/sandbox/owner.ts#OwnerRecord`）而不是新造一个：
 *   这把键的读者（网关 / 控制面）是 v1 的，换形状等于让它们在 b-6 之前突然读不到。
 */

import { workspaceOwnerKey } from '@doubulea/shared'

/** `sandbox:owner` 的键前缀（v1 `backend/src/sandbox/owner.ts#sandboxOwnerKey` 同值；这里**不改**它） */
export const SANDBOX_OWNER_KEY_PREFIX = 'sandbox:owner'

export interface OwnerClaimRedis {
  set(input: { key: string; value: string; ttlMs: number; mode: 'NX' | 'XX' }): Promise<boolean>
  get(key: string): Promise<string | null>
  del(key: string): Promise<boolean>
}

/** `sandbox:owner:{conversationId}` 的值（**与 v1 `OwnerRecord` 同形**；`idField` 名沿用 `instanceId`） */
export interface OwnerRecord {
  instanceId: string
  at: number
}

/** 抢注结论：抢到 / 已有别人（带它的 id）/ Redis 不可用 */
export type OwnerClaimOutcome =
  | { outcome: 'claimed' }
  | { outcome: 'held'; by: string | undefined; raw: string | null }
  | { outcome: 'unavailable'; detail: string }

/** `sandbox:owner` 的键（前缀与 v1 逐字相同；`workspace:owner` 前缀不同，不要混用） */
export function sandboxOwnerKey(conversationId: string): string {
  return `${SANDBOX_OWNER_KEY_PREFIX}:${conversationId}`
}

/** 读 `sandbox:owner` 的值（坏值 ⇒ `undefined`；**与 v1 同一解析**） */
export function parseOwnerRecord(raw: string | null | undefined): OwnerRecord | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof decoded !== 'object' || decoded === null) return undefined
  const record = decoded as Partial<OwnerRecord>
  if (typeof record.instanceId !== 'string' || record.instanceId.trim() === '') return undefined
  return { instanceId: record.instanceId, at: typeof record.at === 'number' ? record.at : 0 }
}

/**
 * 抢注（`SET key value PX ttl NX`）。
 *
 * @param input.ttlMs **抢注期**（= create 超时量级，不是容器 TTL）—— §3.3："抢注时设短 TTL（覆盖整段 create 时间）"
 */
export async function acquireOwnerClaim(input: {
  redis: OwnerClaimRedis
  conversationId: string
  hostId: string
  ttlMs: number
  now: number
}): Promise<OwnerClaimOutcome> {
  const key = sandboxOwnerKey(input.conversationId)
  const value = JSON.stringify({ instanceId: input.hostId, at: input.now } satisfies OwnerRecord)
  try {
    const claimed = await input.redis.set({ key, value, ttlMs: Math.max(1, Math.round(input.ttlMs)), mode: 'NX' })
    if (claimed) return { outcome: 'claimed' }
    const raw = await input.redis.get(key)
    return { outcome: 'held', by: parseOwnerRecord(raw)?.instanceId, raw }
  } catch (error) {
    return { outcome: 'unavailable', detail: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 释放（**CAS**：值里的 `instanceId` 就是自己才删）。
 *
 * `RedisConnection` 没有 Lua ⇒ 只能"先 GET 比对再 DEL"，两步之间被别人接管时删掉的会是**别人的**值；
 * 这里的取舍与 `registration.ts#releaseSandboxHost` 一致：比较 `instanceId` 已经足够（同一会话的抢注
 * 只有"自己"与"别人"两种），窗口内的误删由"下一个人重新抢注"兜底，而**不删**（漏删）的后果是"永远在建"
 * 的空洞 —— 后者更糟，所以宁可在极小窗口里误删一次。
 */
export async function releaseOwnerClaim(input: { redis: OwnerClaimRedis; conversationId: string; hostId: string }): Promise<boolean> {
  const key = sandboxOwnerKey(input.conversationId)
  try {
    const existing = parseOwnerRecord(await input.redis.get(key))
    if (existing === undefined || existing.instanceId !== input.hostId) return false
    return await input.redis.del(key)
  } catch {
    return false
  }
}

/** 工作区归属的键（**只读**：b-3 不写它，d 阶段才由 host 接管 workspace 时写） */
export function workspaceOwnerKeyFor(conversationId: string): string {
  return workspaceOwnerKey(conversationId)
}
