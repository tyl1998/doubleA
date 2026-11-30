/**
 * 周期清理器（P1-25e-4 之后控制面唯一的"周期清理"职责）
 *
 * v1 的沙箱启动对账 / 孤儿回收随 `P1-25e-4` 退役（容器与容量归 `sandbox-host`，
 * 控制面不再持有 docker.sock）。留在控制面的周期职责只剩两件：
 *
 *   ① 产物保留期清理（只看 `artifacts.created_at` 与 S3，与 Docker 无关）；
 *   ② **空闲沙箱回收**（`SANDBOX_IDLE_TTL_MIN`）—— host 的空闲回收只收**已停止**的容器
 *      （它不知道"这一轮说完了没有"，见 `lifecycle.reclaimIdle`），所以 running 容器必须由
 *      控制面按 `sandboxes.last_active_at` 收；回收动作仍走 host API（`recycleSandbox`），
 *      控制面不碰 Docker。
 */

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { getPrisma } from '../infra/prisma.js'
import { chatActiveKey, getRedis } from '../infra/redis.js'
import { reapExpiredArtifacts } from './artifacts.js'
import { sandboxIdleCutoff } from './idleModel.js'
import { recycleSandbox } from './manager.js'

export interface ArtifactReaperStats {
  running: boolean
  intervalSec: number
  lastRunAt?: number
}

export interface IdleSandboxReapStats {
  candidates: number
  reaped: number
  /** 有活跃流（`chat.active:{id}` 在）而跳过的条数 */
  skippedActive: number
}

let timer: NodeJS.Timeout | undefined
let ticking: Promise<void> | undefined
let lastRunAt: number | undefined

/**
 * 启动周期清理器（**在 `listen` 成功之后**调，与流水线 worker 同款纪律：
 * 进程级后台组件不放进 `buildApp()`，否则所有 `app.inject` 式的契约验收都会顺带连 S3）。
 *
 * @returns 真的启动了吗
 */
export function startArtifactReaper(): boolean {
  if (timer !== undefined) return false
  const intervalMs = config.sandbox.reapIntervalSec * 1000
  timer = setInterval(runTick, intervalMs)
  timer.unref()
  getLogger().info(
    { intervalSec: config.sandbox.reapIntervalSec, idleTtlMin: config.sandbox.idleTtlMin },
    '产物保留期 + 空闲沙箱清理器已启动',
  )
  return true
}

/** 停清理器，并等在飞的那一轮收尾 */
export async function stopArtifactReaper(): Promise<void> {
  if (timer !== undefined) {
    clearInterval(timer)
    timer = undefined
  }
  const pending = ticking
  if (pending !== undefined) {
    try {
      await pending
    } catch (error) {
      getLogger().debug({ err: error }, '等待在飞的产物清理轮次时出错（进程正在退出，已忽略）')
    }
  }
}

/** 运行态（日志/排障用） */
export function getArtifactReaperStats(): ArtifactReaperStats {
  return { running: timer !== undefined, intervalSec: config.sandbox.reapIntervalSec, lastRunAt }
}

/**
 * 空闲沙箱回收：`status=RUNNING` 且 `last_active_at` 超过 `SANDBOX_IDLE_TTL_MIN` 的会话收掉。
 *
 * 两条纪律：
 *   · **有活跃流就不收**：`chat.active:{id}` 在 ⇒ 这一轮还在跑（可能正卡在长时间工具调用、
 *     期间没有引擎事件），`last_active_at` 看起来很旧也不能动；
 *   · **回收动作只走 host**：`recycleSandbox` 让持有容器的 host remove，并按需撤令牌 / 清别名；
 *     host 离线时保留账本，下一轮重试（不删别人的容器）。
 *
 * @returns 本轮候选 / 实际回收 / 因活跃跳过 的计数
 */
export async function reapIdleSandboxes(nowMs: number = Date.now()): Promise<IdleSandboxReapStats> {
  const idleTtlMin = config.sandbox.idleTtlMin
  const cutoff = sandboxIdleCutoff(nowMs, idleTtlMin)
  if (cutoff === undefined) return { candidates: 0, reaped: 0, skippedActive: 0 }

  const stale = await getPrisma().sandbox.findMany({
    where: { status: 'RUNNING', lastActiveAt: { lt: cutoff } },
    select: { conversationId: true },
    orderBy: { lastActiveAt: 'asc' },
  })
  if (stale.length === 0) return { candidates: 0, reaped: 0, skippedActive: 0 }

  let reaped = 0
  let skippedActive = 0
  for (const row of stale) {
    // ⚠️ 先判"有没有流在跑"再回收：`chat.active:{id}` 是会话互斥锁 + 活跃流状态（唯一判据）
    const streaming = await getRedis().exists(chatActiveKey(row.conversationId))
    if (streaming > 0) {
      skippedActive += 1
      continue
    }
    if (await recycleSandbox(row.conversationId, 'idle')) reaped += 1
  }

  if (reaped > 0 || skippedActive > 0) {
    getLogger().info(
      { candidates: stale.length, reaped, skippedActive, idleTtlMin },
      '空闲沙箱回收完成',
    )
  }
  return { candidates: stale.length, reaped, skippedActive }
}

function runTick(): void {
  if (ticking !== undefined) return
  ticking = (async () => {
    lastRunAt = Date.now()
    try {
      await reapExpiredArtifacts()
    } catch (error) {
      // 一轮炸了不该让清理器停摆（下一轮继续）；但必须留 error 级痕迹
      getLogger().error({ err: error }, '产物保留期清理出错（下一轮继续）')
    }
    try {
      await reapIdleSandboxes()
    } catch (error) {
      getLogger().error({ err: error }, '空闲沙箱回收出错（下一轮继续）')
    } finally {
      ticking = undefined
    }
  })()
}