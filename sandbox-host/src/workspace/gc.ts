/**
 * workspace 清理执行面（P1-25d-2）—— 控制面下发清理计划，host 删字节 + S3 并回执
 *
 * 依据：设计稿 §8.1（「清理决策」归控制面；host 执行删除并回执）、§8.2（删除 / GC：控制面先标记
 *      并下发清理计划，host 枚举 / 删除字节与 S3，回执后控制面删 DB 行）、§8.3（删除必须幂等）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 顺序：本地目录与 `.blobs` 先删，再删 S3
 * ─────────────────────────────────────────────────────────────────────
 * 与 backend `reaper.purgeWorkspace` 同一条纪律：本地删失败就**保留 S3**（远端还能恢复），
 * 本地删成功而 S3 删失败 ⇒ 回执 `failed=true`，控制面**保留 DB 行**、下一轮重试（幂等）。
 *
 * ⚠️ host 不判断「该不该删」：保留期 / 会话是否还在都在控制面；这里只回答「这一份计划执行结果」。
 */

import { rm } from 'node:fs/promises'
import {
  HOST_API_CONTRACT_VERSION,
  workspaceColdPrefix,
  type HostWorkspaceGcPlan,
  type HostWorkspaceGcReceipt,
  type HostWorkspaceGcResult,
} from '@doubulea/shared'

import { workspaceBlobDirOf } from './blobs.js'
import { workspaceDirOf } from './paths.js'
import type { WorkspaceObjectStore } from './s3.js'

export interface WorkspaceGcOptions {
  root: string
  store: WorkspaceObjectStore | undefined
  /** 每个会话删本地之前调（watcher 忘记快照、backup 丢弃去抖队列） */
  beforeRemove?: (conversationId: string) => void
  log?: { warn?: (fields: Record<string, unknown>, message: string) => void }
}

export class WorkspaceGc {
  private readonly root: string
  private readonly store: WorkspaceObjectStore | undefined
  private readonly beforeRemove: ((conversationId: string) => void) | undefined
  private readonly log: WorkspaceGcOptions['log']

  constructor(options: WorkspaceGcOptions) {
    this.root = options.root
    this.store = options.store
    this.beforeRemove = options.beforeRemove
    this.log = options.log
  }

  /** 执行一份清理计划（幂等；每个会话一条回执） */
  async collect(plans: readonly HostWorkspaceGcPlan[]): Promise<HostWorkspaceGcResult> {
    const items: HostWorkspaceGcReceipt[] = []
    let failed = 0
    for (const plan of plans) {
      const receipt = await this.removeConversation(plan)
      items.push(receipt)
      if (receipt.failed) failed += 1
    }
    return { contractVersion: HOST_API_CONTRACT_VERSION, items, failed }
  }

  private async removeConversation(plan: HostWorkspaceGcPlan): Promise<HostWorkspaceGcReceipt> {
    const receipt: HostWorkspaceGcReceipt = {
      conversationId: plan.conversationId,
      localRemoved: true,
      blobsRemoved: true,
      coldRemoved: 0,
      failed: false,
    }
    this.beforeRemove?.(plan.conversationId)

    if (plan.deleteLocal) {
      try {
        await rm(workspaceDirOf(this.root, plan.conversationId), { recursive: true, force: true })
      } catch (error) {
        receipt.localRemoved = false
        receipt.failed = true
        receipt.message = `本地工作区目录删除失败：${error instanceof Error ? error.message : String(error)}`
      }
    }
    if (plan.deleteBlobs) {
      try {
        await rm(workspaceBlobDirOf(this.root, plan.conversationId), { recursive: true, force: true })
      } catch (error) {
        receipt.blobsRemoved = false
        receipt.failed = true
        receipt.message = `本地 .blobs 删除失败：${error instanceof Error ? error.message : String(error)}`
      }
    }

    // 本地没删干净 ⇒ 不动 S3（远端是最后一份可恢复副本）
    if (receipt.failed || !plan.deleteCold) return receipt

    if (this.store === undefined) {
      receipt.failed = true
      receipt.message = '本 host 未配置 S3：冷备对象未删除'
      return receipt
    }
    try {
      const prefix = workspaceColdPrefix(plan.conversationId)
      const keys = await this.store.list(prefix)
      const removed = await this.store.remove(keys)
      receipt.coldRemoved = removed.removed
      if (removed.failed > 0) {
        receipt.failed = true
        receipt.message = `冷备对象有 ${String(removed.failed)} 个未删除`
        this.log?.warn?.({ conversationId: plan.conversationId, failed: removed.failed }, '工作区 GC：部分冷备对象删除失败（控制面保留行，下一轮重试）')
      }
    } catch (error) {
      receipt.failed = true
      receipt.message = `冷备清理失败：${error instanceof Error ? error.message : String(error)}`
      this.log?.warn?.({ err: error, conversationId: plan.conversationId }, '工作区 GC：冷备清理失败（控制面保留行）')
    }
    return receipt
  }
}