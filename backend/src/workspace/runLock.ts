/**
 * 工作区运行锁（P1-26d）—— `workspace.run:{workspaceId}` 的 Redis 侧实现
 *
 * 依据：`docs/子方案/连续工作空间延长.md` §三 P3/P8、§4.2「运行生命周期」、§4.5「并发与观察」；
 *      `docs/06` P1-26d。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三条口径（与 `orchestrator/sse.ts#acquireConversationLock` 对照着看）
 * ─────────────────────────────────────────────────────────────────────
 *   ① **粒度是工作区**：连续工作空间可以被多个会话使用（项目工作区），同一时刻只允许一轮
 *      在写（安装依赖 / 改文件 / 跑任务）。前台会话与定时运行**共用这把锁**。
 *   ② **顺序固定**：工作区锁 → 会话锁（`chat.active:{conversationId}`）。任一调用点都不得
 *      反过来先拿会话锁再等工作区锁，否则两条流会交叉持锁。
 *   ③ **`SET NX PX` + 心跳续期 + 按归属释放**：值与 TTL 的纯判据在 `runLockModel.ts`
 *      （续期 / 释放都拿整串值与 Redis 里的值逐字比较 —— 记录写入后就不改）。
 *
 * ⚠️ 抢不到**不排队**（首版）：调用方如实回 `BUSY`（前台）或把本轮记为失败（定时），
 *    绝不静默并发。排队 / 共享 FS 留后续。
 */

import { randomUUID } from 'node:crypto'

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { ensureRedisConnected, workspaceRunKey } from '../infra/redis.js'
import {
  parseWorkspaceRunLock,
  workspaceRunLockPayload,
  workspaceRunLockTtlMs,
  type WorkspaceRunLockRecord,
  type WorkspaceRunSource,
} from './runLockModel.js'

/** 一次持有的句柄：调用方只拿它续期 / 释放，不需要知道键与值 */
export interface WorkspaceRunLease {
  workspaceId: string
  /** 稳定的整串锁值（`workspaceRunLockPayload` 的产物）—— 续期 / 释放的比较依据 */
  payload: string
  record: WorkspaceRunLockRecord
}

/** 当前锁的 TTL（毫秒），见 `workspaceRunLockTtlMs` */
function ttlMs(): number {
  return workspaceRunLockTtlMs(config.limits.ssePingIntervalSec)
}

/**
 * 抢工作区锁（`SET NX PX`）。
 *
 * @returns 拿到 ⇒ 句柄；已被别人持有 ⇒ `null`（调用方按 BUSY / FAILED 处理，**不重试、不排队**）
 */
export async function acquireWorkspaceRunLease(
  workspaceId: string,
  source: WorkspaceRunSource,
): Promise<WorkspaceRunLease | null> {
  const redis = await ensureRedisConnected()
  const record: WorkspaceRunLockRecord = {
    token: randomUUID(),
    workspaceId,
    source,
    startedAt: new Date().toISOString(),
    controlPlaneId: config.sandbox.controlPlaneId,
  }
  const payload = workspaceRunLockPayload(record)
  const acquired = await redis.set(workspaceRunKey(workspaceId), payload, 'PX', ttlMs(), 'NX')
  if (acquired === null) return null
  return { workspaceId, payload, record }
}

/**
 * 续期（比较整串值后 `PEXPIRE`）。
 *
 * @returns `false` = 锁已不在我们手上（过期 / 被清理 / 被别人拿走）⇒ 调用方必须中断本轮，
 *   否则就是"没有锁还继续写"，与 `sse.ts` 的 `lock-lost` 同一条纪律。
 */
export async function renewWorkspaceRunLease(lease: WorkspaceRunLease): Promise<boolean> {
  const redis = await ensureRedisConnected()
  const renewed = await redis.eval(
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
    1,
    workspaceRunKey(lease.workspaceId),
    lease.payload,
    String(ttlMs()),
  )
  return Number(renewed) === 1
}

/**
 * 释放（比较整串值后 `DEL`）。失败只告警：键有 TTL，最坏 3 个心跳周期后自愈。
 *
 * @returns `true` = 确实删掉了自己的那一把
 */
export async function releaseWorkspaceRunLease(lease: WorkspaceRunLease): Promise<boolean> {
  const redis = await ensureRedisConnected()
  const released = await redis.eval(
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
    1,
    workspaceRunKey(lease.workspaceId),
    lease.payload,
  )
  return Number(released) === 1
}

/**
 * 读当前持有者（排障 / BUSY 日志用；值坏 / 不存在一律 `undefined`）。
 *
 * ⚠️ 只读、不参与判定：抢锁的唯一判据是 `SET NX` 的返回值，读到什么都不能用来"预判"。
 */
export async function readWorkspaceRunLease(
  workspaceId: string,
): Promise<WorkspaceRunLockRecord | undefined> {
  try {
    const redis = await ensureRedisConnected()
    const raw = await redis.get(workspaceRunKey(workspaceId))
    return parseWorkspaceRunLock(raw)
  } catch (error) {
    getLogger().debug({ err: error, workspaceId }, '读取工作区运行锁失败（按无人持有处理）')
    return undefined
  }
}