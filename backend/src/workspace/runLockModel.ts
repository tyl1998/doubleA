/**
 * 工作区运行锁的**纯判据**（P1-26d）—— 零 `config` / Redis / DB 依赖
 *
 * 依据：`docs/子方案/连续工作空间延长.md` §三 P8 / §4.2、`docs/06` P1-26d。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么单独一个文件（同 `reapModel.ts` / `coldModel.ts` 的理由）
 * ─────────────────────────────────────────────────────────────────────
 * `runLock.ts` 要连 Redis、要读 `config`；把"值的形状 / TTL / 解析"抽到这里，就能在
 * `workspace-regression` 里**无 env、无 Redis** 逐条核对 —— 其中"同一份记录序列化后逐字相同"
 * 尤其值得钉死：续期与释放都是**比较整串值**（见 `runLock.ts`），序列化不稳定就会变成
 * "自己的锁自己认不出来"。
 */

/** 谁持有这把工作区锁 —— 只用于排障与日志，**不参与判定** */
export const WORKSPACE_RUN_SOURCES = ['SCHEDULED', 'CONVERSATION'] as const
export type WorkspaceRunSource = (typeof WORKSPACE_RUN_SOURCES)[number]

/**
 * 锁值。**字段固定、序列化只走 {@link workspaceRunLockPayload}**。
 *
 * `token` 是本次持有的唯一标识（uuid）：续期 / 释放都拿"整串值"比较，
 * 所以记录一旦写入就**不许再改**（`at` 之类会变的字段不要放进来）。
 */
export interface WorkspaceRunLockRecord {
  /** 本次运行的唯一标识（uuid）；同一工作区连续两轮不会相同 */
  token: string
  /** 工作区 id（排障用：值里带键的一部分，避免"查到了锁却不知道是哪一份"） */
  workspaceId: string
  source: WorkspaceRunSource
  /** 开始时刻（ISO 8601） */
  startedAt: string
  /** 控制面副本 id（与 `chat.active.controlPlaneId` 同源；多副本时定位持有者） */
  controlPlaneId: string
}

/**
 * 锁 TTL（毫秒）：心跳周期的 3 倍，下限 30s。
 *
 * 与 `orchestrator/sse.ts#lockTtlSec` **同一条推理**：3 倍允许连丢两个心跳；下限保证心跳被
 * 注入成 1s（验收常用）时锁也不至于短到一次 GC 就掉。TTL 是"进程被杀后，这个工作区多久能
 * 重新开跑"的唯一上限（正常路径是 `finally` 主动释放）。
 */
export const WORKSPACE_RUN_LOCK_TTL_MIN_MS = 30_000

/** 见 {@link WORKSPACE_RUN_LOCK_TTL_MIN_MS} */
export function workspaceRunLockTtlMs(pingIntervalSec: number): number {
  return Math.max(WORKSPACE_RUN_LOCK_TTL_MIN_MS, pingIntervalSec * 1000 * 3)
}

/**
 * 稳定的锁值序列化（**唯一入口**）。
 *
 * 键序固定成字面量顺序：续期与释放都把整串值与 Redis 里的值逐字比较，
 * 依赖 `JSON.stringify` 的对象遍历顺序虽然今天也稳定，但把顺序写死才不依赖引擎细节。
 */
export function workspaceRunLockPayload(record: WorkspaceRunLockRecord): string {
  return JSON.stringify({
    token: record.token,
    workspaceId: record.workspaceId,
    source: record.source,
    startedAt: record.startedAt,
    controlPlaneId: record.controlPlaneId,
  })
}

/** 值坏 / 形状不符一律 `undefined`（调用方按"别人的锁"处理） */
export function parseWorkspaceRunLock(raw: string | null): WorkspaceRunLockRecord | undefined {
  if (raw === null) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const value = parsed as Partial<WorkspaceRunLockRecord>
    if (typeof value.token !== 'string' || value.token === '') return undefined
    if (typeof value.workspaceId !== 'string' || value.workspaceId === '') return undefined
    if (typeof value.startedAt !== 'string' || value.startedAt === '') return undefined
    if (typeof value.controlPlaneId !== 'string' || value.controlPlaneId === '') return undefined
    if (!WORKSPACE_RUN_SOURCES.includes(value.source as WorkspaceRunSource)) return undefined
    return {
      token: value.token,
      workspaceId: value.workspaceId,
      source: value.source as WorkspaceRunSource,
      startedAt: value.startedAt,
      controlPlaneId: value.controlPlaneId,
    }
  } catch {
    return undefined
  }
}