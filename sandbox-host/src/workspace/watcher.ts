/**
 * workspace watcher（P1-25d-2）—— 捕获 agent `bash` / 宿主手改，经**host 签名回调**交给控制面
 *
 * 依据：设计稿 §8.2「watcher：host 捕获 agent `bash` / 宿主手改后，经 host 签名回调
 *      （`sandbox-host/callback`）把事件发给控制面；控制面 `emitWorkspaceEvent` 落
 *      `workspace_events` + 递增 `headVersion`，再由 `workspace/broadcast.ts` 发 Redis 广播」、
 *      §8.3（host 是字节与当前 version 的权威）。实施计划 P1-25d-2。
 *
 * ─────────────────────────────────────────────────────────────────────
 * host **只观察 + 回调**，不写 Redis / DB（单一写入路径）
 * ─────────────────────────────────────────────────────────────────────
 *   · 扫描判据与 v1 watcher 相同：**内容 sha256** 决定是否变化（mtime / size 只是少读几份文件的闸门）；
 *   · 新内容先落 `.blobs`（内容寻址）并排进冷备队列，再把 `{path,type,hash,size}` 回调给控制面；
 *   · 控制面负责 created / updated 的最终归类（按 DB 当前行）与版本号递增。
 *
 * ⚠️ 失败不丢：回调失败时事件留在 `pending`，下一拍重试；成功后才清。
 * ⚠️ 首轮是**基线**：只建立快照（同时补 `.blobs` / 冷备），不为存量文件发事件 —— 否则 host 重启会
 *    把整个工作区刷成 created。
 */

import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import type { Dirent, Stats } from 'node:fs'
import { join } from 'node:path'

import {
  HOST_API_CONTRACT_VERSION,
  WORKSPACE_TMP_PREFIX,
  isWorkspaceDependencyDirName,
  type HostWorkspaceWatcherBatch,
  type HostWorkspaceWatcherEvent,
} from '@doubulea/shared'

import { putWorkspaceBlob } from './blobs.js'
import { assertConversationId, workspaceDirOf } from './paths.js'
import type { WorkspaceBackup } from './backup.js'

const HASH_PATTERN = /^[0-9a-f]{64}$/u

interface SnapshotEntry {
  hash: string
  size: number
  mtimeMs: number
}

export interface WorkspaceWatcherLog {
  debug?: (fields: Record<string, unknown>, message: string) => void
  warn?: (fields: Record<string, unknown>, message: string) => void
}

export interface WorkspaceWatcherOptions {
  root: string
  /** 扫描周期（毫秒；`0` = 不启动） */
  intervalMs: number
  hostId: string
  backup?: WorkspaceBackup
  /** 投递一批事件（生产 = host 签名回调；回归注入内存实现） */
  deliver: (batch: HostWorkspaceWatcherBatch) => Promise<{ ok: boolean; status: number; message?: string }>
  log?: WorkspaceWatcherLog
}

export interface WorkspaceWatcherScanReport {
  conversations: number
  /** 本轮新产生的变化数（不含重试的 pending） */
  changed: number
  /** 本轮成功投递的事件数 */
  delivered: number
  /** 投递失败、留在队列里的会话数 */
  failed: number
}

export class WorkspaceWatcher {
  private readonly root: string
  private readonly intervalMs: number
  private readonly hostId: string
  private readonly backup: WorkspaceBackup | undefined
  private readonly deliver: WorkspaceWatcherOptions['deliver']
  private readonly log: WorkspaceWatcherLog
  private readonly snapshots = new Map<string, Map<string, SnapshotEntry>>()
  private readonly pending = new Map<string, Map<string, HostWorkspaceWatcherEvent>>()
  private timer: NodeJS.Timeout | undefined
  private scanning: Promise<WorkspaceWatcherScanReport> | undefined

  constructor(options: WorkspaceWatcherOptions) {
    this.root = options.root
    this.intervalMs = options.intervalMs
    this.hostId = options.hostId
    this.backup = options.backup
    this.deliver = options.deliver
    this.log = options.log ?? {}
  }

  /** 已建立快照的会话数（观测） */
  watchedCount(): number {
    return this.snapshots.size
  }

  start(): void {
    if (this.intervalMs <= 0 || this.timer !== undefined) return
    this.timer = setInterval(() => {
      void this.scanOnce().catch((error: unknown) => {
        this.log.warn?.({ err: error }, 'workspace watcher 扫描失败（下一拍重试）')
      })
    }, this.intervalMs)
    this.timer.unref?.()
    void this.scanOnce().catch((error: unknown) => {
      this.log.warn?.({ err: error }, 'workspace watcher 首轮扫描失败（下一拍重试）')
    })
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  /** 一个会话的目录已经不在（GC / 删除）：忘掉快照与待发事件 */
  forget(conversationId: string): void {
    this.snapshots.delete(conversationId)
    this.pending.delete(conversationId)
  }

  /** 扫描一轮（幂等；并发调用复用同一份在飞 Promise） */
  scanOnce(): Promise<WorkspaceWatcherScanReport> {
    if (this.scanning !== undefined) return this.scanning
    const run = this.doScan().finally(() => {
      this.scanning = undefined
    })
    this.scanning = run
    return run
  }

  private async doScan(): Promise<WorkspaceWatcherScanReport> {
    const report: WorkspaceWatcherScanReport = { conversations: 0, changed: 0, delivered: 0, failed: 0 }
    let entries: Dirent[]
    try {
      entries = await readdir(this.root, { withFileTypes: true })
    } catch {
      return report
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      try {
        assertConversationId(entry.name)
      } catch {
        continue
      }
      report.conversations += 1
      try {
        await this.scanConversation(entry.name, report)
      } catch (error) {
        this.log.warn?.({ err: error, conversationId: entry.name }, 'workspace watcher 单会话扫描失败（下一拍重试）')
      }
    }
    return report
  }

  private async scanConversation(conversationId: string, report: WorkspaceWatcherScanReport): Promise<void> {
    const dir = workspaceDirOf(this.root, conversationId)
    const previous = this.snapshots.get(conversationId)
    const baseline = previous === undefined
    const next = new Map<string, SnapshotEntry>()
    const pending = this.pending.get(conversationId) ?? new Map<string, HostWorkspaceWatcherEvent>()

    await walk(dir, '', async (relative, absolute, size, mtimeMs) => {
      const prior = previous?.get(relative)
      if (prior !== undefined && prior.size === size && prior.mtimeMs === mtimeMs && HASH_PATTERN.test(prior.hash)) {
        next.set(relative, prior)
        return
      }
      let bytes: Buffer
      try {
        bytes = await readFile(absolute)
      } catch {
        return
      }
      const hash = createHash('sha256').update(bytes).digest('hex')
      next.set(relative, { hash, size: bytes.byteLength, mtimeMs })
      if (prior !== undefined && prior.hash === hash && prior.size === bytes.byteLength) return

      // 新内容先落本地历史字节并排入冷备（watcher 看到的内容也必须有远端副本）
      try {
        await putWorkspaceBlob(this.root, conversationId, hash, bytes)
        this.backup?.schedule(conversationId, hash, bytes)
      } catch (error) {
        this.log.warn?.({ err: error, conversationId, path: relative }, 'workspace watcher 归档新内容失败（事件照发）')
      }

      if (baseline) return
      pending.set(relative, {
        type: prior === undefined ? 'created' : 'updated',
        path: relative,
        hash,
        size: bytes.byteLength,
        mtimeMs,
      })
      report.changed += 1
    })

    // 盘上没了 ⇒ deleted（同上：首轮基线不为存量发事件，但缺文件也不可能出现在首轮）
    if (previous !== undefined) {
      for (const relative of previous.keys()) {
        if (next.has(relative)) continue
        pending.set(relative, { type: 'deleted', path: relative, hash: null, size: null, mtimeMs: null })
        report.changed += 1
      }
    }

    this.snapshots.set(conversationId, next)
    if (pending.size === 0) {
      this.pending.delete(conversationId)
      return
    }
    this.pending.set(conversationId, pending)

    const batch: HostWorkspaceWatcherBatch = {
      contractVersion: HOST_API_CONTRACT_VERSION,
      hostId: this.hostId,
      conversationId,
      rootPath: dir,
      batchId: `ws-${conversationId}-${String((this.nowMillis()))}-${randomSuffix()}`,
      events: [...pending.values()],
    }
    const delivered = await this.deliver(batch).catch((error: unknown) => ({
      ok: false,
      status: 0,
      message: error instanceof Error ? error.message : String(error),
    }))
    if (delivered.ok) {
      this.pending.delete(conversationId)
      report.delivered += batch.events.length
    } else {
      report.failed += 1
      this.log.warn?.({ conversationId, status: delivered.status, message: delivered.message }, 'workspace watcher 事件回调失败（留在队列，下一拍重试）')
    }
  }

  private nowMillis(): number {
    return Date.now()
  }
}

/** 递归枚举普通文件（不跟随符号链接；临时文件 / 依赖目录不进索引，与 quota / zip 同口径） */
async function walk(
  dirAbsolute: string,
  prefix: string,
  visit: (relative: string, absolute: string, size: number, mtimeMs: number) => Promise<void>,
): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await readdir(dirAbsolute, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name.startsWith(WORKSPACE_TMP_PREFIX)) continue
    if (entry.isSymbolicLink()) continue
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const absolute = join(dirAbsolute, entry.name)
    if (entry.isDirectory()) {
      if (isWorkspaceDependencyDirName(entry.name)) continue
      await walk(absolute, relative, visit)
      continue
    }
    if (!entry.isFile()) continue
    let info: Stats
    try {
      info = await lstat(absolute)
    } catch {
      continue
    }
    await visit(relative, absolute, info.size, info.mtimeMs)
  }
}

function randomSuffix(): string {
  return Math.random().toString(16).slice(2, 10)
}