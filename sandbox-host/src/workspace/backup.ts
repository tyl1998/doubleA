/**
 * workspace S3 冷备（P1-25d-2）—— 内容寻址、去抖上行、flush、恢复计划
 *
 * 依据：设计稿 §8.1（S3 冷备对象归 S3；**host 直接上传 / 恢复**，控制面记录 key）、
 *      §8.2（冷备：控制面下发 `conversationId + hash + key`，host 内容寻址上传并回传结果；恢复由
 *      控制面下发 plan）、§8.3（**turn 结束 / 停容器 / drain / 优雅停机必须 flush**；日常写可去抖
 *      `WORKSPACE_BACKUP_DEBOUNCE_MS`）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 这一层只碰「本地 `.blobs` + S3」，不碰 DB / Redis（§3.2）
 * ─────────────────────────────────────────────────────────────────────
 *   · 本地历史字节由 `service.ts` / watcher 先落进 `.blobs`（内容寻址），这里只把同一份字节镜像到
 *     `workspaces/{conversationId}/blobs/{sha256}`；
 *   · 去重靠内容寻址：同一 key 上传过一次就记在 `backedUp`，后续写同一内容零请求；
 *   · **失败不抛、只 warn 并留在队列**：下一次写同一内容 / 下一次 flush 再试（§8.3「冷备失败不阻断
 *     主路径，但必须可观测、可重试」）。
 */

import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'

import {
  HOST_API_CONTRACT_VERSION,
  WORKSPACE_TMP_PREFIX,
  workspaceColdKey,
  workspaceColdPrefix,
  type HostWorkspaceBackupRequest,
  type HostWorkspaceBackupResult,
  type HostWorkspaceFlushResult,
  type HostWorkspaceRestoreRequest,
  type HostWorkspaceRestoreResult,
} from '@doubulea/shared'

import { putWorkspaceBlob, readWorkspaceBlob } from './blobs.js'
import { resolveWorkspacePath, workspaceDirOf } from './paths.js'
import type { WorkspaceObjectStore } from './s3.js'

const HASH_PATTERN = /^[0-9a-f]{64}$/u
const FILE_MODE = 0o644

export interface WorkspaceBackupLog {
  debug?: (fields: Record<string, unknown>, message: string) => void
  warn?: (fields: Record<string, unknown>, message: string) => void
}

export interface WorkspaceBackupOptions {
  root: string
  store: WorkspaceObjectStore | undefined
  debounceMs: number
  log?: WorkspaceBackupLog
  now?: () => number
}

interface PendingBackup {
  conversationId: string
  hash: string
  data: Buffer
}

export interface WorkspaceBackupFlushOutcome extends HostWorkspaceFlushResult {
  configured: boolean
}

/** 冷备队列 + 内容寻址上传（模块级单例由 `main.ts` 持有；service / watcher / GC 共用同一份） */
export class WorkspaceBackup {
  private readonly root: string
  private readonly store: WorkspaceObjectStore | undefined
  private readonly debounceMs: number
  private readonly log: WorkspaceBackupLog
  private readonly pending = new Map<string, PendingBackup>()
  private readonly backedUp = new Set<string>()
  private timer: NodeJS.Timeout | undefined
  private flushing: Promise<WorkspaceBackupFlushOutcome> | undefined

  constructor(options: WorkspaceBackupOptions) {
    this.root = options.root
    this.store = options.store
    this.debounceMs = options.debounceMs
    this.log = options.log ?? {}
  }

  get configured(): boolean {
    return this.store !== undefined
  }

  /** 排队一份内容（**同步返回**，不阻塞热路径；同 key 后写覆盖旧值，字节相同） */
  schedule(conversationId: string, hash: string, data: Buffer): void {
    if (this.store === undefined || !HASH_PATTERN.test(hash)) return
    const key = workspaceColdKey(conversationId, hash)
    if (this.backedUp.has(key)) return
    this.pending.set(key, { conversationId, hash, data })
    if (this.debounceMs <= 0) {
      void this.flush(conversationId)
      return
    }
    this.armTimer()
  }

  pendingCount(conversationId?: string): number {
    if (conversationId === undefined) return this.pending.size
    const prefix = workspaceColdPrefix(conversationId)
    return [...this.pending.keys()].filter((key) => key.startsWith(prefix)).length
  }

  /** 立即排空队列（turn 结束 / 停容器 / drain / 进程退出） */
  async flush(conversationId?: string): Promise<WorkspaceBackupFlushOutcome> {
    if (this.flushing !== undefined) await this.flushing
    const run = this.doFlush(conversationId)
    this.flushing = run
    try {
      return await run
    } finally {
      this.flushing = undefined
    }
  }

  private async doFlush(conversationId?: string): Promise<WorkspaceBackupFlushOutcome> {
    if (this.timer !== undefined && conversationId === undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.store === undefined) {
      return { contractVersion: HOST_API_CONTRACT_VERSION, attempted: 0, uploaded: 0, skipped: 0, failed: 0, pending: this.pending.size, configured: false }
    }
    const prefix = conversationId === undefined ? undefined : workspaceColdPrefix(conversationId)
    const batch = [...this.pending.entries()].filter(([key]) => prefix === undefined || key.startsWith(prefix))
    for (const [key] of batch) this.pending.delete(key)
    let uploaded = 0
    let skipped = 0
    let failed = 0
    for (const [key, item] of batch) {
      const outcome = await this.upload(key, item)
      if (outcome === 'uploaded') uploaded += 1
      else if (outcome === 'existing') skipped += 1
      else {
        failed += 1
        this.pending.set(key, item)
      }
    }
    if (this.pending.size > 0) this.armTimer()
    else if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      attempted: batch.length,
      uploaded,
      skipped,
      failed,
      pending: this.pending.size,
      configured: true,
    }
  }

  /** 失败项留在队列 ⇒ 下一拍自动重试（去抖窗口就是重试间隔；不引入第二个配置） */
  private armTimer(): void {
    if (this.timer !== undefined || this.debounceMs <= 0) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flush()
    }, this.debounceMs)
    this.timer.unref?.()
  }

  /** 控制面下发的上传计划：只读本地 `.blobs`，按内容寻址上传 */
  async uploadPlan(request: HostWorkspaceBackupRequest): Promise<HostWorkspaceBackupResult> {
    const store = this.store
    const items: HostWorkspaceBackupResult['items'] = []
    let uploaded = 0
    let skipped = 0
    let failed = 0
    for (const item of request.items) {
      if (!HASH_PATTERN.test(item.hash) || item.key !== workspaceColdKey(request.conversationId, item.hash)) {
        failed += 1
        items.push({ hash: item.hash, status: 'failed', message: '内容寻址键与会话 / hash 不匹配' })
        continue
      }
      if (store === undefined) {
        failed += 1
        items.push({ hash: item.hash, status: 'failed', message: '本 host 未配置 S3' })
        continue
      }
      if (this.backedUp.has(item.key) || (await store.stat(item.key).catch(() => false))) {
        this.backedUp.add(item.key)
        skipped += 1
        items.push({ hash: item.hash, status: 'existing' })
        continue
      }
      const bytes = await readWorkspaceBlob(this.root, request.conversationId, item.hash)
      if (bytes === null) {
        failed += 1
        items.push({ hash: item.hash, status: 'missing', message: '本地 .blobs 没有这份历史字节' })
        continue
      }
      try {
        await store.put(item.key, bytes)
        this.backedUp.add(item.key)
        uploaded += 1
        items.push({ hash: item.hash, status: 'uploaded' })
      } catch (error) {
        failed += 1
        items.push({ hash: item.hash, status: 'failed', message: error instanceof Error ? error.message : String(error) })
      }
    }
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      conversationId: request.conversationId,
      attempted: request.items.length,
      uploaded,
      skipped,
      failed,
      items,
    }
  }

  /** 恢复计划：S3 → 本地 `.blobs` + 活文件（只在目录缺失 / 换机时由控制面下发） */
  async restorePlan(request: HostWorkspaceRestoreRequest): Promise<HostWorkspaceRestoreResult> {
    const store = this.store
    const result: HostWorkspaceRestoreResult = {
      contractVersion: HOST_API_CONTRACT_VERSION,
      conversationId: request.conversationId,
      restored: 0,
      missing: 0,
      failed: 0,
    }
    if (store === undefined) {
      result.failed = request.items.length
      return result
    }
    const conversationRoot = workspaceDirOf(this.root, request.conversationId)
    await mkdir(conversationRoot, { recursive: true })
    for (const item of request.items) {
      const key = workspaceColdKey(request.conversationId, item.hash)
      try {
        const bytes = await store.get(key)
        if (bytes === null) {
          result.missing += 1
          continue
        }
        await putWorkspaceBlob(this.root, request.conversationId, item.hash, bytes)
        const { absolute } = resolveWorkspacePath(conversationRoot, item.path)
        await writeBytesAtomic(absolute, bytes)
        result.restored += 1
      } catch (error) {
        result.failed += 1
        this.log.warn?.({ err: error, conversationId: request.conversationId, path: item.path }, '工作区冷备恢复：文件还原失败（继续其余）')
      }
    }
    return result
  }

  /** 丢掉一个会话仍在去抖窗口里的上行与「已上传」记忆（GC / 删除工作区后调用） */
  dropConversation(conversationId: string): void {
    const prefix = workspaceColdPrefix(conversationId)
    for (const key of [...this.pending.keys()]) {
      if (key.startsWith(prefix)) this.pending.delete(key)
    }
    for (const key of [...this.backedUp]) {
      if (key.startsWith(prefix)) this.backedUp.delete(key)
    }
  }

  private async upload(key: string, item: PendingBackup): Promise<'uploaded' | 'existing' | 'failed'> {
    const store = this.store
    if (store === undefined) return 'failed'
    try {
      if (this.backedUp.has(key) || (await store.stat(key))) {
        this.backedUp.add(key)
        return 'existing'
      }
      await store.put(key, item.data)
      this.backedUp.add(key)
      return 'uploaded'
    } catch (error) {
      this.log.warn?.({ err: error, conversationId: item.conversationId, hash: item.hash }, '工作区冷备上行失败（留在队列，下次再试）')
      return 'failed'
    }
  }
}

/** 原子写活文件（临时前缀与 service.ts 同口径；恢复只在目录缺失时发生） */
async function writeBytesAtomic(absolute: string, bytes: Buffer): Promise<void> {
  await mkdir(dirname(absolute), { recursive: true })
  const tmp = join(dirname(absolute), `${WORKSPACE_TMP_PREFIX}${randomBytes(8).toString('hex')}`)
  try {
    await writeFile(tmp, bytes, { mode: FILE_MODE })
    await rename(tmp, absolute)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}