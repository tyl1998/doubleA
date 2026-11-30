/**
 * 工作区 watcher（P1-25e-4 起控制面**不再扫描本机目录**）
 *
 * v2 的字节在 `sandbox-host`：host 的 watcher 捕获 agent `bash` / 宿主手改后，经签名回调
 * `/internal/workspace/events` 把事件交给控制面（`routes/sandboxInternal.ts` 落库 + 广播）。
 * 控制面这台机器上没有工作区目录，再起本机 watcher 只会看到空目录 ⇒ 误把索引全删成墓碑。
 *
 * 本模块保留同名导出，是为了让编排层的调用点（派活前后 `reconcileWorkspaceOnce`）与进程入口的
 * stop 逻辑**不需要分支**；它们现在都是 no-op。
 */

/** {@link reconcileWorkspaceOnce} 的结果计数（保留形状；v2 恒为 0） */
export interface WorkspaceReconcileReport {
  conversationId: string
  scanned: number
  changed: number
  dependencyBytes: number
}

/** 兼容字段（进程入口 / 诊断用） */
export const WORKSPACE_WATCH_POLL_MS = 1_000

/**
 * v2 的对账由 host 完成（签名回调），控制面不再扫盘。
 */
export async function reconcileWorkspaceOnce(
  conversationId: string,
  _author: { actor: string; actorId?: string | null } = { actor: 'SYSTEM' },
): Promise<WorkspaceReconcileReport> {
  return { conversationId, scanned: 0, changed: 0, dependencyBytes: 0 }
}

export function isWatchingWorkspace(_conversationId: string): boolean {
  return false
}

export function workspaceWatcherCount(): number {
  return 0
}

export function startWorkspaceWatcher(_conversationId: string): void {
  // no-op：host 拥有 watcher
}

export function stopWorkspaceWatcher(_conversationId: string): void {
  // no-op
}

export function stopAllWorkspaceWatchers(): void {
  // no-op
}