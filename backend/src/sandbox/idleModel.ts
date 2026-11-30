/**
 * 空闲沙箱回收（纯函数，P1-25e-4 缺口修复）
 *
 * 背景：v1 的 `reapIdleSandboxes()` 随 `P1-25e-4` 一起退役，"容器与容量归 sandbox-host"。
 * 但 host 的空闲回收**只收已停止的容器**（`lifecycle.reclaimIdle`：`running` 跳过，因为 host
 * 不知道"这一轮说完了没有"）—— 于是"建出来 30 分钟没交互"的 **running** 容器没有任何人收，
 * `SANDBOX_IDLE_TTL_MIN` 变成了死配置。判据回到控制面：库里的 `sandboxes.last_active_at`
 * （最后一次**引擎事件**的时间）+ `chat.active:{id}`（有流在跑就不收）。
 *
 * 这里只放纯判据（不读 config / DB），回归脚本可以不起库直接断言。
 */

/**
 * 空闲判定的截止时刻：`now - idleTtlMin` 分钟。
 *
 * `idleTtlMin <= 0` 表示关闭空闲回收（返回 `undefined`）—— v1 的语义是"显式配置才开启"，
 * 与 `SANDBOX_HOST_IDLE_TTL_SEC` 的空值处理同款。
 */
export function sandboxIdleCutoff(nowMs: number, idleTtlMin: number): Date | undefined {
  if (!Number.isFinite(idleTtlMin) || idleTtlMin <= 0) return undefined
  return new Date(nowMs - idleTtlMin * 60_000)
}

/**
 * 这一行沙箱是否已经空闲超过 TTL。
 *
 * ⚠️ 判据是 **`lastActiveAt`**（最后一次**引擎事件**），不是 `createdAt`、不是 CPU：
 * 一个连续输出的事件流不会被收（每个事件都会 `touchSandbox()`）；建出来就没动静的才会。
 */
export function isSandboxIdle(input: { lastActiveAt: Date; nowMs: number; idleTtlMin: number }): boolean {
  const cutoff = sandboxIdleCutoff(input.nowMs, input.idleTtlMin)
  if (cutoff === undefined) return false
  return input.lastActiveAt.getTime() < cutoff.getTime()
}