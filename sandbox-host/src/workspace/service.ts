/**
 * workspace 数据面（P1-25d-1；设计稿 §8.1 / §8.2 / §8.3）
 *
 * ─────────────────────────────────────────────────────────────────────
 * 这一层做什么
 * ─────────────────────────────────────────────────────────────────────
 *   · read / write / edit（**CAS**：`baseVersion` 与当前内容版本逐字比较）；
 *   · list（含全量递归枚举）/ stat（含文件内容嗅探）；
 *   · zip（目录打包，stored）/ archive（显式归档当前字节）/ preview（原始字节，含归档 hash）；
 *   · quota（`{files, rows, bytes}` 快照；跨会话扫描只在这里做）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三个必须记住的边界
 * ─────────────────────────────────────────────────────────────────────
 *   ① **host 不碰 PG / Redis / 控制面业务表**（§3.2）；归属 / 配额策略 / 审计都在控制面。
 *   ② **字节只有一个落点**：`{WORKSPACE_ROOT}/{workspaceId}`（宿主 bind 目录，不是 Docker 卷）；
 *      历史字节在 `{WORKSPACE_ROOT}/.blobs/{workspaceId}/{sha256}`（内容寻址）。
 *   ③ **写入先写临时文件再 rename**：读侧要么看到旧整份、要么看到新整份，绝不看到半截；
 *      临时文件以 `WORKSPACE_TMP_PREFIX` 开头，列举 / 配额 / zip 一律排除。
 *
 * ⚠️ 外部写入（agent `bash`）**不经过这里**，因此 CAS 的"检查 → rename"之间仍有一个窄窗口；
 *    捕获与对账由 d-2 的 watcher 负责（host 是当前版本的权威，控制面以 host 读回为准，§8.3）。
 */

import { chown, lstat, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'

import {
  HOST_API_CONTRACT_VERSION,
  SANDBOX_SPEC_AGENT_UID,
  WORKSPACE_TMP_PREFIX,
  applyWorkspaceEdits,
  isWorkspaceDependencyDirName,
  isWorkspaceDependencyPath,
  isWorkspaceHiddenPath,
  looksBinaryWorkspaceContent,
  workspaceMimeOf,
  type HostWorkspaceKind,
  type HostWorkspaceListEntry,
  type HostWorkspaceQuota,
  type HostWorkspaceReadResult,
  type HostWorkspaceStatResult,
  type HostWorkspaceWriteResult,
  type HostWorkspaceEditResult,
  type HostWorkspaceArchiveResult,
  type HostWorkspaceBackupRequest,
  type HostWorkspaceBackupResult,
  type HostWorkspaceFlushResult,
  type HostWorkspaceGcPlan,
  type HostWorkspaceGcResult,
  type HostWorkspaceRestoreRequest,
  type HostWorkspaceRestoreResult,
  type HostWorkspaceRootResult,
  type HostSkillProbeEntry,
  type HostSkillProbeResult,
  type HostSkillOperationInput,
} from '@doubulea/shared'

import { WorkspacePathError, assertConversationId, assertWorkspaceId, resolveWorkspacePath, workspaceDirOf } from './paths.js'
import { countWorkspaceBlobs, putWorkspaceBlob, readWorkspaceBlob, workspaceBlobExists } from './blobs.js'
import { buildZip, type ZipEntry } from './zip.js'
import type { WorkspaceBackup } from './backup.js'
import type { WorkspaceGc } from './gc.js'
import { hashOfWorkspaceVersion, sha256Hex, workspaceVersionOf } from './version.js'

const WORKSPACE_DIR_MODE = 0o755
const WORKSPACE_FILE_MODE = 0o644

export class WorkspaceError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'WorkspaceError'
  }
}

export interface WorkspaceLimits {
  /** 单次 HTTP 请求体（JSON）上限（server.ts 的 readBody 用） */
  bodyMaxBytes: number
  /** preview / read 单次返回的最大字节 */
  rawMaxBytes: number
  /** zip 最多打包多少个文件 */
  zipMaxFiles: number
  /** zip 整包最大字节 */
  zipMaxBytes: number
  /** list 默认 / 上限的返回条数 */
  listMaxEntries: number
}

export interface WorkspaceServiceOptions {
  root: string
  /** Skill 宿主副本根（缺省 `{root}/../skills`；main.ts 必填） */
  skillRoot?: string
  limits: WorkspaceLimits
  /** 冷备队列（缺省 ⇒ flush / backup / restore 回 503） */
  backup?: WorkspaceBackup
  /** 清理执行面（缺省 ⇒ gc 回 503） */
  gc?: WorkspaceGc
}

export interface WorkspaceListResult {
  path: string
  entries: HostWorkspaceListEntry[]
  truncated: boolean
}

export interface WorkspaceZipResult {
  fileName: string
  body: Buffer
  entries: number
}

export interface WorkspacePreviewResult {
  body: Buffer
  contentType: string
  version: string
  binary: boolean
  size: number
  path: string | undefined
}

interface WalkEntry {
  relative: string
  absolute: string
  name: string
  kind: HostWorkspaceKind
  size: number | null
  mtimeMs: number | null
}

interface WalkOptions {
  recursive: boolean
  skipDependencies: boolean
  /** 收集到这么多条就停（调用方用 `max + 1` 判截断） */
  maxEntries: number
  /** 只按**普通文件**计数提前停（zip 的"最多打几个文件"用它；目录 / 链接不计入） */
  maxFiles?: number
}

/** 单进程内的同路径写串行（CAS 的"检查 → rename"不能被同进程的另一次写插进来） */
class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>()

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const current = previous.then(fn, fn)
    const settled = current.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(key, settled)
    try {
      return await current
    } finally {
      if (this.tails.get(key) === settled) this.tails.delete(key)
    }
  }
}

export class WorkspaceService {
  private readonly root: string
  private readonly skillRoot: string
  readonly limits: WorkspaceLimits
  private readonly locks = new KeyedLock()
  private readonly backup: WorkspaceBackup | undefined
  private readonly gc: WorkspaceGc | undefined

  constructor(options: WorkspaceServiceOptions) {
    this.root = options.root
    this.skillRoot = options.skillRoot ?? join(dirname(options.root), 'skills')
    this.limits = options.limits
    this.backup = options.backup
    this.gc = options.gc
  }

  /** 冷备是否配置（停容器 / 退出路径用它决定要不要 flush；不抛） */
  backupConfigured(): boolean {
    return this.backup?.configured === true
  }

  /** 停容器 / 优雅退出：尽力排空（未配置 ⇒ 直接跳过） */
  async flushForShutdown(): Promise<void> {
    if (this.backup?.configured !== true) return
    await this.backup.flush()
  }

  /** `{WORKSPACE_ROOT}`（d-2 的冷备 / GC 与 d-3 的配置共用） */
  workspaceRoot(): string {
    return this.root
  }

  workspaceDir(workspaceId: string): string {
    return workspaceDirOf(this.root, workspaceId)
  }

  async ensureWorkspaceDir(workspaceId: string): Promise<string> {
    const dir = this.workspaceDir(workspaceId)
    await mkdir(dir, { recursive: true, mode: WORKSPACE_DIR_MODE })
    await alignAgentOwnership(dir)
    return dir
  }

  /**
   * `POST /host/workspace/root`（P1-25d-3）：宿主根 / 本工作区目录 / 是否为空。
   *
   * `kind=workspace` 用 `workspaceId`；`kind=skill` 仍按**会话**用 `conversationId`（P1-26b 定案）。
   * `empty` 的判据与 v1 `workspaceDirIsEmpty` 同口径（缺失或只有临时文件）；控制面据此决定要不要
   * 下发冷备恢复计划。查询本身会建目录（bind 源必须先存在，否则 Docker 会静默建 root:root 目录）。
   */
  async rootInfo(input: {
    workspaceId?: string | undefined
    conversationId?: string | undefined
    kind: 'workspace' | 'skill'
  }): Promise<HostWorkspaceRootResult> {
    const rootPath = input.kind === 'skill' ? this.skillRoot : this.root
    const id =
      input.kind === 'skill'
        ? assertConversationId(input.conversationId ?? '')
        : assertWorkspaceId(input.workspaceId ?? '')
    await mkdir(rootPath, { recursive: true, mode: WORKSPACE_DIR_MODE })
    await alignAgentOwnership(rootPath)
    const targetRoot = workspaceDirOf(rootPath, id)
    const entries = await readdirOrEmpty(targetRoot)
    const empty = entries.every((name) => name.startsWith(WORKSPACE_TMP_PREFIX))
    await mkdir(targetRoot, { recursive: true, mode: WORKSPACE_DIR_MODE })
    await alignAgentOwnership(targetRoot)
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      kind: input.kind,
      ...(input.kind === 'skill' ? { conversationId: id } : { workspaceId: id }),
      rootPath,
      targetRoot,
      empty,
    }
  }

  async read(input: { workspaceId: string; path: string }): Promise<HostWorkspaceReadResult> {
    const dir = await this.ensureWorkspaceDir(input.workspaceId)
    const { relative, absolute } = resolveWorkspacePath(dir, input.path)
    const bytes = await readRegularFile(absolute, `工作区文件不存在：${relative}`)
    if (bytes.byteLength > this.limits.rawMaxBytes) {
      throw new WorkspaceError(413, 'file-too-large', `文件 ${relative} 超过内联读取上限（${String(this.limits.rawMaxBytes)} 字节）`, {
        size: bytes.byteLength,
      })
    }
    if (looksBinaryWorkspaceContent(bytes)) {
      throw new WorkspaceError(415, 'binary-file', `文件 ${relative} 是二进制内容，只能走 preview / zip 字节出口`)
    }
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      path: relative,
      content: bytes.toString('utf8'),
      version: workspaceVersionOf(bytes),
      size: bytes.byteLength,
      mime: workspaceMimeOf(relative),
      binary: false,
    }
  }

  async write(input: {
    workspaceId: string
    path: string
    content: string
    baseVersion: string | null
  }): Promise<HostWorkspaceWriteResult> {
    const dir = await this.ensureWorkspaceDir(input.workspaceId)
    const { relative, absolute } = resolveWorkspacePath(dir, input.path)
    assertWritablePath(relative)
    const bytes = Buffer.from(input.content, 'utf8')
    return await this.locks.run(absolute, async () => {
      const current = await readFileOrNull(absolute)
      const currentVersion = current === null ? null : workspaceVersionOf(current)
      const conflict = casConflict(input.baseVersion, currentVersion)
      if (conflict !== undefined) return { outcome: 'conflict' as const, currentVersion: conflict }

      const archived = current === null ? null : await this.archiveBytes(input.workspaceId, current)
      await atomicWrite(absolute, bytes, current !== null)
      this.scheduleBackup(input.workspaceId, bytes)
      return {
        outcome: 'ok' as const,
        path: relative,
        version: workspaceVersionOf(bytes),
        size: bytes.byteLength,
        mime: workspaceMimeOf(relative),
        archivedHash: archived?.hash ?? null,
        archivedVersion: archived?.version ?? null,
      }
    })
  }

  /** `POST /host/workspace/write-bytes`（d-3）：二进制 / 上传入口，CAS 与文本 `write` 同口径 */
  async writeBytes(input: {
    workspaceId: string
    path: string
    contentBase64: string
    baseVersion: string | null
    overwrite?: boolean | undefined
  }): Promise<HostWorkspaceWriteResult> {
    const dir = await this.ensureWorkspaceDir(input.workspaceId)
    const { relative, absolute } = resolveWorkspacePath(dir, input.path)
    assertWritablePath(relative)
    const bytes = Buffer.from(input.contentBase64, 'base64')
    this.assertRawLimit(bytes.byteLength)
    return await this.locks.run(absolute, async () => {
      const current = await readFileOrNull(absolute)
      const currentVersion = current === null ? null : workspaceVersionOf(current)
      if (input.overwrite !== true) {
        const conflict = casConflict(input.baseVersion, currentVersion)
        if (conflict !== undefined) return { outcome: 'conflict' as const, currentVersion: conflict }
      }
      const archived = current === null ? null : await this.archiveBytes(input.workspaceId, current)
      await atomicWrite(absolute, bytes, current !== null)
      this.scheduleBackup(input.workspaceId, bytes)
      return {
        outcome: 'ok' as const,
        path: relative,
        version: workspaceVersionOf(bytes),
        size: bytes.byteLength,
        mime: workspaceMimeOf(relative),
        archivedHash: archived?.hash ?? null,
        archivedVersion: archived?.version ?? null,
      }
    })
  }

  /**
   * `POST /host/workspace/delete`（d-3）：删前把**文件**（目录则是其下每个非依赖文件）归档进 `.blobs`。
   * 删除本身是幂等的（不存在 ⇒ `kind='missing'`, `deleted=false`）。
   */
  async remove(input: { workspaceId: string; path: string; recursive?: boolean | undefined }): Promise<{
    contractVersion: typeof HOST_API_CONTRACT_VERSION
    path: string
    kind: 'file' | 'dir' | 'missing'
    deleted: boolean
  }> {
    const dir = await this.ensureWorkspaceDir(input.workspaceId)
    const { relative, absolute } = resolveWorkspacePath(dir, input.path)
    const info = await lstatOrNull(absolute)
    if (info === null) {
      return { contractVersion: HOST_API_CONTRACT_VERSION, path: relative, kind: 'missing', deleted: false }
    }
    if (info.isDirectory()) {
      if (input.recursive !== true) {
        throw new WorkspaceError(400, 'directory-not-empty', `${relative} 是目录；删除目录必须显式 recursive=true`)
      }
      const walked = await walkWorkspace(absolute, '', { recursive: true, skipDependencies: true, maxEntries: Number.POSITIVE_INFINITY })
      for (const entry of walked) {
        if (entry.kind !== 'file') continue
        const bytes = await readFileOrNull(entry.absolute)
        if (bytes !== null) await this.archiveBytes(input.workspaceId, bytes)
      }
      await rm(absolute, { recursive: true, force: true })
      return { contractVersion: HOST_API_CONTRACT_VERSION, path: relative, kind: 'dir', deleted: true }
    }
    const bytes = await readFileOrNull(absolute)
    if (bytes !== null) await this.archiveBytes(input.workspaceId, bytes)
    await rm(absolute, { force: true })
    return { contractVersion: HOST_API_CONTRACT_VERSION, path: relative, kind: 'file', deleted: true }
  }

  /** `POST /host/workspace/move`（d-3）：改名 / 移动（目标已存在 ⇒ 409；不隐式覆盖） */
  async move(input: { workspaceId: string; from: string; to: string }): Promise<{
    contractVersion: typeof HOST_API_CONTRACT_VERSION
    from: string
    to: string
    size: number
    version: string
  }> {
    const dir = await this.ensureWorkspaceDir(input.workspaceId)
    const from = resolveWorkspacePath(dir, input.from)
    const to = resolveWorkspacePath(dir, input.to)
    assertWritablePath(to.relative)
    if (from.relative === to.relative) throw new WorkspaceError(400, 'same-path', '源与目标是同一个路径')
    const info = await lstatOrNull(from.absolute)
    if (info === null) throw new WorkspaceError(404, 'not-found', `工作区文件不存在：${from.relative}`)
    if (info.isDirectory()) throw new WorkspaceError(400, 'not-a-file', '目录移动不在本端点支持范围内')
    if ((await lstatOrNull(to.absolute)) !== null) throw new WorkspaceError(409, 'target-exists', `目标已存在：${to.relative}`)
    const bytes = await readRegularFile(from.absolute, `工作区文件不存在：${from.relative}`)
    await mkdir(dirname(to.absolute), { recursive: true, mode: WORKSPACE_DIR_MODE })
    await rename(from.absolute, to.absolute)
    await alignAgentOwnership(to.absolute)
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      from: from.relative,
      to: to.relative,
      size: bytes.byteLength,
      version: workspaceVersionOf(bytes),
    }
  }

  // ───────────────────────── Skill 宿主副本（d-3） ─────────────────────────

  private skillConversationRoot(conversationId: string): string {
    return workspaceDirOf(this.skillRoot, conversationId)
  }

  /** `POST /host/skills/probe`：按控制面给的路径 `lstat` + 读 manifest 原文（不递归、不跟随链接） */
  async skillProbe(input: {
    conversationId: string
    paths: readonly string[]
    includeManifest?: boolean | undefined
    listPaths?: readonly string[] | undefined
  }): Promise<HostSkillProbeResult> {
    assertConversationId(input.conversationId)
    await mkdir(this.skillRoot, { recursive: true, mode: WORKSPACE_DIR_MODE })
    const conversationRoot = this.skillConversationRoot(input.conversationId)
    await mkdir(conversationRoot, { recursive: true, mode: WORKSPACE_DIR_MODE })
    await alignAgentOwnership(conversationRoot)
    const entries: HostSkillProbeEntry[] = []
    for (const raw of input.paths) {
      const { relative, absolute } = resolveWorkspacePath(conversationRoot, raw, true)
      const info = await lstatOrNull(absolute)
      if (info === null) {
        entries.push({ path: relative, kind: 'missing', size: null, mtimeMs: null, linkTarget: null })
        continue
      }
      const kind = info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'dir' : 'file'
      let linkTarget: string | null = null
      if (kind === 'symlink') {
        try {
          linkTarget = await readlink(absolute)
        } catch {
          linkTarget = null
        }
      }
      entries.push({ path: relative, kind, size: info.size, mtimeMs: info.mtimeMs, linkTarget })
    }
    let manifest: string | null = null
    if (input.includeManifest === true) {
      try {
        manifest = await readFile(join(conversationRoot, 'manifest.json'), 'utf8')
      } catch {
        manifest = null
      }
    }
    const dirEntries: Record<string, string[]> = {}
    for (const raw of input.listPaths ?? []) {
      const { relative, absolute } = resolveWorkspacePath(conversationRoot, raw, true)
      dirEntries[relative] = await readdirOrEmpty(absolute)
    }
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      conversationId: input.conversationId,
      rootPath: this.skillRoot,
      conversationRoot,
      entries,
      manifest,
      rootEntries: await readdirOrEmpty(conversationRoot),
      dirEntries,
    }
  }

  /** `POST /host/skills/apply`：有序批量写（每一步的路径判据与属主对齐都在 host） */
  async skillApply(input: { conversationId: string; operations: readonly HostSkillOperationInput[] }): Promise<{
    contractVersion: typeof HOST_API_CONTRACT_VERSION
    conversationId: string
    applied: number
    failedAt: number | null
    error: string | null
    rootPath: string
    conversationRoot: string
  }> {
    assertConversationId(input.conversationId)
    await mkdir(this.skillRoot, { recursive: true, mode: WORKSPACE_DIR_MODE })
    let conversationRoot = this.skillConversationRoot(input.conversationId)
    await mkdir(conversationRoot, { recursive: true, mode: WORKSPACE_DIR_MODE })
    let applied = 0
    let failedAt: number | null = null
    let error: string | null = null
    for (const [index, operation] of input.operations.entries()) {
      try {
        if (operation.op === 'purge') {
          await rm(conversationRoot, { recursive: true, force: true })
          await mkdir(conversationRoot, { recursive: true, mode: WORKSPACE_DIR_MODE })
          await alignAgentOwnership(conversationRoot)
        } else if (operation.op === 'mkdir') {
          const { absolute } = resolveWorkspacePath(conversationRoot, operation.path)
          await mkdir(absolute, { recursive: true, mode: operation.mode ?? WORKSPACE_DIR_MODE })
          await alignAgentOwnership(absolute)
        } else if (operation.op === 'write') {
          const { absolute } = resolveWorkspacePath(conversationRoot, operation.path)
          await mkdir(dirname(absolute), { recursive: true, mode: WORKSPACE_DIR_MODE })
          await writeFile(absolute, Buffer.from(operation.contentBase64, 'base64'), { mode: operation.mode ?? WORKSPACE_FILE_MODE })
          await alignAgentOwnership(absolute)
        } else if (operation.op === 'remove') {
          const { absolute, relative } = resolveWorkspacePath(conversationRoot, operation.path, true)
          if (relative === '' && operation.recursive !== true) {
            throw new WorkspaceError(400, 'directory-not-empty', '删除 Skill 根必须显式 recursive=true')
          }
          await rm(absolute, { recursive: operation.recursive === true, force: true })
        } else if (operation.op === 'symlink') {
          const { absolute } = resolveWorkspacePath(conversationRoot, operation.path)
          await mkdir(dirname(absolute), { recursive: true, mode: WORKSPACE_DIR_MODE })
          await rm(absolute, { force: true })
          await symlink(operation.target, absolute)
        } else {
          const from = resolveWorkspacePath(conversationRoot, operation.from)
          const to = resolveWorkspacePath(conversationRoot, operation.to)
          await mkdir(dirname(to.absolute), { recursive: true, mode: WORKSPACE_DIR_MODE })
          await rename(from.absolute, to.absolute)
          await alignAgentOwnership(to.absolute)
        }
        applied += 1
      } catch (caught) {
        failedAt = index
        error = caught instanceof Error ? caught.message : String(caught)
        break
      }
    }
    conversationRoot = this.skillConversationRoot(input.conversationId)
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      conversationId: input.conversationId,
      applied,
      failedAt,
      error,
      rootPath: this.skillRoot,
      conversationRoot,
    }
  }

  async edit(input: {
    workspaceId: string
    path: string
    baseVersion: string
    edits: readonly { oldText: string; newText: string }[]
  }): Promise<HostWorkspaceEditResult> {
    const dir = await this.ensureWorkspaceDir(input.workspaceId)
    const { relative, absolute } = resolveWorkspacePath(dir, input.path)
    assertWritablePath(relative)
    return await this.locks.run(absolute, async () => {
      const current = await readFileOrNull(absolute)
      if (current === null) return { outcome: 'conflict' as const, currentVersion: null }
      if (looksBinaryWorkspaceContent(current)) {
        return { outcome: 'invalid' as const, reason: `${relative} 是二进制内容，不能按文本编辑` }
      }
      const currentVersion = workspaceVersionOf(current)
      if (currentVersion !== input.baseVersion) return { outcome: 'conflict' as const, currentVersion }

      const applied = applyWorkspaceEdits(current.toString('utf8'), input.edits)
      if (!applied.ok) return { outcome: 'invalid' as const, reason: applied.reason }

      const bytes = Buffer.from(applied.text, 'utf8')
      const archived = await this.archiveBytes(input.workspaceId, current)
      await atomicWrite(absolute, bytes, true)
      this.scheduleBackup(input.workspaceId, bytes)
      return {
        outcome: 'ok' as const,
        path: relative,
        version: workspaceVersionOf(bytes),
        size: bytes.byteLength,
        mime: workspaceMimeOf(relative),
        archivedHash: archived?.hash ?? null,
        archivedVersion: archived?.version ?? null,
      }
    })
  }

  async list(input: {
    workspaceId: string
    path?: string | undefined
    recursive?: boolean | undefined
    includeVersions?: boolean | undefined
    maxEntries?: number | undefined
  }): Promise<WorkspaceListResult> {
    const dir = await this.ensureWorkspaceDir(input.workspaceId)
    const { relative, absolute } = resolveWorkspacePath(dir, input.path ?? '', true)
    if (relative !== '') {
      const info = await lstatOrNull(absolute)
      if (info === null) throw new WorkspaceError(404, 'not-found', `工作区目录不存在：${relative}`)
      if (!info.isDirectory()) throw new WorkspaceError(400, 'not-a-directory', `${relative} 不是目录`)
    }
    const max = Math.min(input.maxEntries ?? this.limits.listMaxEntries, this.limits.listMaxEntries)
    const walked = await walkWorkspace(absolute, relative, {
      recursive: input.recursive === true,
      skipDependencies: true,
      maxEntries: max + 1,
    })
    const truncated = walked.length > max
    const entries: HostWorkspaceListEntry[] = []
    for (const entry of walked.slice(0, max)) {
      let version: string | null = null
      if (input.includeVersions === true && entry.kind === 'file') {
        const bytes = await readFileOrNull(entry.absolute)
        version = bytes === null ? null : workspaceVersionOf(bytes)
      }
      entries.push({
        path: entry.relative,
        name: entry.name,
        kind: entry.kind,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        version,
        hidden: isWorkspaceHiddenPath(entry.relative),
      })
    }
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    return { path: relative, entries, truncated }
  }

  async stat(input: { workspaceId: string; path: string }): Promise<HostWorkspaceStatResult> {
    const dir = await this.ensureWorkspaceDir(input.workspaceId)
    const { relative, absolute } = resolveWorkspacePath(dir, input.path)
    const info = await lstatOrNull(absolute)
    if (info === null) throw new WorkspaceError(404, 'not-found', `工作区路径不存在：${relative}`)
    const kind: HostWorkspaceKind = info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'dir' : 'file'
    if (kind !== 'file') {
      return {
        contractVersion: HOST_API_CONTRACT_VERSION,
        path: relative,
        kind,
        size: kind === 'symlink' ? info.size : null,
        mtimeMs: info.mtimeMs,
        version: null,
        mime: kind === 'dir' ? null : 'application/octet-stream',
        binary: null,
        hidden: isWorkspaceHiddenPath(relative),
      }
    }
    const bytes = await readReadableFile(absolute, relative)
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      path: relative,
      kind,
      size: bytes.byteLength,
      mtimeMs: info.mtimeMs,
      version: workspaceVersionOf(bytes),
      mime: workspaceMimeOf(relative),
      binary: looksBinaryWorkspaceContent(bytes),
      hidden: isWorkspaceHiddenPath(relative),
    }
  }

  async zip(input: { workspaceId: string; path?: string | undefined }): Promise<WorkspaceZipResult> {
    const dir = await this.ensureWorkspaceDir(input.workspaceId)
    const { relative, absolute } = resolveWorkspacePath(dir, input.path ?? '', true)
    if (relative !== '') {
      const info = await lstatOrNull(absolute)
      if (info === null) throw new WorkspaceError(404, 'not-found', `工作区目录不存在：${relative}`)
      if (!info.isDirectory()) throw new WorkspaceError(400, 'not-a-directory', `${relative} 不是目录`)
    }
    const walked = await walkWorkspace(absolute, relative, {
      recursive: true,
      skipDependencies: true,
      maxEntries: Number.POSITIVE_INFINITY,
      maxFiles: this.limits.zipMaxFiles + 1,
    })
    if (walked.filter((entry) => entry.kind === 'file').length > this.limits.zipMaxFiles) {
      throw new WorkspaceError(413, 'zip-too-many-files', `目录内文件数超过 zip 上限（${String(this.limits.zipMaxFiles)}）`)
    }
    const entries: ZipEntry[] = []
    let total = 0
    for (const entry of walked) {
      if (entry.kind !== 'file') continue
      const bytes = await readFileOrNull(entry.absolute)
      if (bytes === null) continue
      total += bytes.byteLength
      if (total > this.limits.zipMaxBytes) {
        throw new WorkspaceError(413, 'zip-too-large', `zip 整包超过上限（${String(this.limits.zipMaxBytes)} 字节）`)
      }
      entries.push({ name: entry.relative, data: bytes })
    }
    const baseName = relative === '' ? 'workspace' : (relative.split('/').pop() ?? relative)
    return { fileName: `${baseName}.zip`, body: buildZip(entries), entries: entries.length }
  }

  async archive(input: { workspaceId: string; path: string }): Promise<HostWorkspaceArchiveResult> {
    const dir = await this.ensureWorkspaceDir(input.workspaceId)
    const { relative, absolute } = resolveWorkspacePath(dir, input.path)
    const bytes = await readRegularFile(absolute, `工作区文件不存在：${relative}`)
    const hash = sha256Hex(bytes)
    const created = await putWorkspaceBlob(this.root, input.workspaceId, hash, bytes)
    this.scheduleBackup(input.workspaceId, bytes)
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      path: relative,
      version: workspaceVersionOf(bytes),
      hash,
      bytes: bytes.byteLength,
      created,
    }
  }

  async preview(input: {
    workspaceId: string
    path?: string | undefined
    hash?: string | undefined
  }): Promise<WorkspacePreviewResult> {
    assertConversationId(input.workspaceId)
    if ((input.path === undefined) === (input.hash === undefined)) {
      throw new WorkspaceError(400, 'invalid-request', 'preview 必须恰好给 path / hash 之一')
    }
    if (input.hash !== undefined) {
      const bytes = await readWorkspaceBlob(this.root, input.workspaceId, input.hash)
      if (bytes === null) throw new WorkspaceError(404, 'archived-not-found', `历史字节不存在：${input.hash}`)
      this.assertRawLimit(bytes.byteLength)
      return {
        body: bytes,
        contentType: 'application/octet-stream',
        version: `sha256:${input.hash}`,
        binary: looksBinaryWorkspaceContent(bytes),
        size: bytes.byteLength,
        path: undefined,
      }
    }
    const dir = await this.ensureWorkspaceDir(input.workspaceId)
    const { relative, absolute } = resolveWorkspacePath(dir, input.path)
    const bytes = await readRegularFile(absolute, `工作区文件不存在：${relative}`)
    this.assertRawLimit(bytes.byteLength)
    return {
      body: bytes,
      contentType: workspaceMimeOf(relative),
      version: workspaceVersionOf(bytes),
      binary: looksBinaryWorkspaceContent(bytes),
      size: bytes.byteLength,
      path: relative,
    }
  }

  /** 跨工作区扫描（设计稿 §8.2「跨工作区扫描只在 host 做，控制面不碰 FS」） */
  async quota(input: { workspaceId?: string | undefined }): Promise<HostWorkspaceQuota> {
    if (input.workspaceId !== undefined) {
      const dir = await this.ensureWorkspaceDir(input.workspaceId)
      const snapshot = await this.scanWorkspace(input.workspaceId, dir)
      return {
        contractVersion: HOST_API_CONTRACT_VERSION,
        files: snapshot.files,
        bytes: snapshot.bytes,
        archivedFiles: snapshot.archivedFiles,
        rows: snapshot.files + snapshot.archivedFiles,
        workspaces: 1,
      }
    }

    await mkdir(this.root, { recursive: true, mode: WORKSPACE_DIR_MODE })
    let names: Dirent[]
    try {
      names = await readdir(this.root, { withFileTypes: true })
    } catch {
      names = []
    }
    let files = 0
    let bytes = 0
    let archivedFiles = 0
    let workspaces = 0
    for (const entry of names) {
      if (!entry.isDirectory()) continue
      if (entry.name === '.blobs' || entry.name.startsWith(WORKSPACE_TMP_PREFIX)) continue
      try {
        assertWorkspaceId(entry.name)
      } catch {
        continue
      }
      const dir = join(this.root, entry.name)
      const snapshot = await this.scanWorkspace(entry.name, dir)
      files += snapshot.files
      bytes += snapshot.bytes
      archivedFiles += snapshot.archivedFiles
      workspaces += 1
    }
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      files,
      bytes,
      archivedFiles,
      rows: files + archivedFiles,
      workspaces,
    }
  }

  /** `POST /host/workspace/flush`（§8.2）：把去抖窗口里的冷备上行立即做完 */
  async flush(input: { workspaceId?: string | undefined }): Promise<HostWorkspaceFlushResult> {
    const backup = this.backup
    if (backup === undefined || !backup.configured) {
      throw new WorkspaceError(503, 'backup-not-configured', '本 host 未配置 S3：冷备 flush 不可用')
    }
    const outcome = await backup.flush(input.workspaceId)
    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      attempted: outcome.attempted,
      uploaded: outcome.uploaded,
      skipped: outcome.skipped,
      failed: outcome.failed,
      pending: outcome.pending,
    }
  }

  /** `POST /host/workspace/backup`：按控制面计划上传本地 `.blobs`（内容寻址） */
  async backupPlan(input: HostWorkspaceBackupRequest): Promise<HostWorkspaceBackupResult> {
    const backup = this.backup
    if (backup === undefined || !backup.configured) {
      throw new WorkspaceError(503, 'backup-not-configured', '本 host 未配置 S3：冷备上传不可用')
    }
    return await backup.uploadPlan(input)
  }

  /** `POST /host/workspace/restore`：按控制面计划从 S3 拉回（换机 / 目录被清） */
  async restorePlan(input: HostWorkspaceRestoreRequest): Promise<HostWorkspaceRestoreResult> {
    const backup = this.backup
    if (backup === undefined || !backup.configured) {
      throw new WorkspaceError(503, 'backup-not-configured', '本 host 未配置 S3：冷备恢复不可用')
    }
    return await backup.restorePlan(input)
  }

  /** `POST /host/workspace/gc`：执行控制面的清理计划（本地 + `.blobs` + S3），回执 */
  async collectGc(plans: readonly HostWorkspaceGcPlan[]): Promise<HostWorkspaceGcResult> {
    const gc = this.gc
    if (gc === undefined) {
      throw new WorkspaceError(503, 'gc-not-configured', '本 host 未配置清理执行面')
    }
    return await gc.collect(plans)
  }

  private async scanWorkspace(workspaceId: string, dir: string): Promise<{ files: number; bytes: number; archivedFiles: number }> {
    const walked = await walkWorkspace(dir, '', { recursive: true, skipDependencies: true, maxEntries: Number.POSITIVE_INFINITY })
    let files = 0
    let bytes = 0
    for (const entry of walked) {
      if (entry.kind !== 'file') continue
      files += 1
      bytes += entry.size ?? 0
    }
    return { files, bytes, archivedFiles: await countWorkspaceBlobs(this.root, workspaceId) }
  }

  private async archiveBytes(workspaceId: string, bytes: Buffer): Promise<{ hash: string; version: string } | null> {
    const hash = sha256Hex(bytes)
    if (await workspaceBlobExists(this.root, workspaceId, hash)) {
      this.scheduleBackup(workspaceId, bytes)
      return { hash, version: `sha256:${hash}` }
    }
    await putWorkspaceBlob(this.root, workspaceId, hash, bytes)
    this.scheduleBackup(workspaceId, bytes)
    return { hash, version: `sha256:${hash}` }
  }

  /** 每次内容落盘 / 归档后排队冷备（内容寻址 ⇒ 同内容只上行一次） */
  private scheduleBackup(workspaceId: string, bytes: Buffer): void {
    const hash = sha256Hex(bytes)
    this.backup?.schedule(workspaceId, hash, bytes)
  }

  private assertRawLimit(size: number): void {
    if (size > this.limits.rawMaxBytes) {
      throw new WorkspaceError(413, 'file-too-large', `内容超过字节出口上限（${String(this.limits.rawMaxBytes)} 字节）`, { size })
    }
  }
}

// ═════════════════════════════ CAS / 写盘 ═════════════════════════════

/**
 * CAS 判据：`baseVersion=null` 要求文件不存在；否则必须逐字等于当前版本。
 * @returns `undefined` = 放行；否则是回给控制面的 `currentVersion`
 */
function casConflict(baseVersion: string | null, currentVersion: string | null): string | null | undefined {
  if (baseVersion === null) return currentVersion === null ? undefined : currentVersion
  if (currentVersion === null) return null
  return currentVersion === baseVersion ? undefined : currentVersion
}

/** 依赖目录 / 临时前缀里的路径不允许经中介写（与 backend 写闸门同口径） */
function assertWritablePath(relative: string): void {
  if (relative.split('/').some((segment) => segment.startsWith(WORKSPACE_TMP_PREFIX))) {
    throw new WorkspaceError(403, 'reserved-path', `不能写临时前缀路径：${relative}`)
  }
  if (isWorkspaceDependencyPath(relative)) {
    throw new WorkspaceError(403, 'dependency-path', `${relative} 落在依赖 / 构建目录里，不能经工作区 API 写入`)
  }
}

async function atomicWrite(absolute: string, bytes: Buffer, preserveMode: boolean): Promise<void> {
  await mkdir(dirname(absolute), { recursive: true, mode: WORKSPACE_DIR_MODE })
  const targetMode = preserveMode ? ((await lstatOrNull(absolute))?.mode ?? WORKSPACE_FILE_MODE) & 0o777 : WORKSPACE_FILE_MODE
  const tmp = join(dirname(absolute), `${WORKSPACE_TMP_PREFIX}${randomBytes(8).toString('hex')}`)
  try {
    await writeFile(tmp, bytes, { mode: targetMode === 0 ? WORKSPACE_FILE_MODE : targetMode })
    await rename(tmp, absolute)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
  await alignAgentOwnership(absolute)
}

/** 尽力把属主对齐到容器内 agent 的 uid（只在以 root 运行时尝试；失败不抛错） */
async function alignAgentOwnership(target: string): Promise<void> {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return
  try {
    await chown(target, SANDBOX_SPEC_AGENT_UID, SANDBOX_SPEC_AGENT_UID)
  } catch {
    // 属主是部署形态问题：不该让一次正常写盘失败
  }
}

// ═════════════════════════════ FS 小工具 ═════════════════════════════

async function readdirOrEmpty(path: string): Promise<string[]> {
  try {
    return await readdir(path)
  } catch {
    return []
  }
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path)
  } catch {
    return null
  }
}

async function readFileOrNull(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch {
    return null
  }
}

async function readRegularFile(absolute: string, notFoundMessage: string): Promise<Buffer> {
  const info = await lstatOrNull(absolute)
  if (info === null) throw new WorkspaceError(404, 'not-found', notFoundMessage)
  if (info.isSymbolicLink()) {
    // realpath 已判过"不逃逸"；跟随到根内的链接是允许的（与 backend 读路径一致）
    const followed = await statOrNull(absolute)
    if (followed === null || !followed.isFile()) throw new WorkspaceError(400, 'not-a-file', notFoundMessage)
  } else if (!info.isFile()) {
    throw new WorkspaceError(400, 'not-a-file', notFoundMessage)
  }
  return await readFile(absolute)
}

async function readReadableFile(absolute: string, relative: string): Promise<Buffer> {
  return await readRegularFile(absolute, `工作区文件不可读：${relative}`)
}

async function statOrNull(path: string) {
  try {
    return await stat(path)
  } catch {
    return null
  }
}

/**
 * 递归 / 单层枚举工作区。
 *
 * 排除项与 backend `scanWorkspaceTree` 同口径：临时文件、依赖目录（可选）、符号链接（不跟随）。
 * `maxEntries` 到达即停（调用方用 `max+1` 判截断），避免一个大目录把 host 内存打满。
 */
async function walkWorkspace(dirAbsolute: string, prefix: string, options: WalkOptions): Promise<WalkEntry[]> {
  const out: WalkEntry[] = []
  if (!options.recursive) {
    let entries: Dirent[]
    try {
      entries = await readdir(dirAbsolute, { withFileTypes: true })
    } catch {
      return out
    }
    for (const entry of entries) {
      if (out.length >= options.maxEntries) break
      if (entry.isDirectory() && options.skipDependencies && isWorkspaceDependencyDirName(entry.name)) continue
      const item = await describeEntry(dirAbsolute, prefix, entry)
      if (item !== null) out.push(item)
    }
    return out
  }

  let fileCount = 0
  async function visit(currentAbsolute: string, currentPrefix: string): Promise<void> {
    if (out.length >= options.maxEntries) return
    if (options.maxFiles !== undefined && fileCount >= options.maxFiles) return
    let entries: Dirent[]
    try {
      entries = await readdir(currentAbsolute, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= options.maxEntries) return
      if (options.maxFiles !== undefined && fileCount >= options.maxFiles) return
      if (entry.name.startsWith(WORKSPACE_TMP_PREFIX)) continue
      if (entry.isDirectory() && options.skipDependencies && isWorkspaceDependencyDirName(entry.name)) continue
      const item = await describeEntry(currentAbsolute, currentPrefix, entry)
      if (item === null) continue
      out.push(item)
      if (item.kind === 'file') fileCount += 1
      if (item.kind === 'dir') await visit(item.absolute, item.relative)
    }
  }

  await visit(dirAbsolute, prefix)
  return out
}

async function describeEntry(parentAbsolute: string, prefix: string, entry: Dirent): Promise<WalkEntry | null> {
  if (entry.name.startsWith(WORKSPACE_TMP_PREFIX)) return null
  const absolute = join(parentAbsolute, entry.name)
  const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
  if (entry.isSymbolicLink()) {
    let size: number | null = null
    let mtimeMs: number | null = null
    try {
      const info = await lstat(absolute)
      size = info.size
      mtimeMs = info.mtimeMs
    } catch {
      // 竞态：仍登记为 symlink（内容稍后读不到会回 404）
    }
    return { relative, absolute, name: entry.name, kind: 'symlink', size, mtimeMs }
  }
  if (entry.isDirectory()) {
    let mtimeMs: number | null = null
    try {
      mtimeMs = (await lstat(absolute)).mtimeMs
    } catch {
      // 竞态
    }
    return { relative, absolute, name: entry.name, kind: 'dir', size: null, mtimeMs }
  }
  if (!entry.isFile()) return null
  try {
    const info = await lstat(absolute)
    return { relative, absolute, name: entry.name, kind: 'file', size: info.size, mtimeMs: info.mtimeMs }
  } catch {
    return null
  }
}

/** 供 d-2 / 回归脚本复用的纯函数（版本 → 归档 hash） */
export { hashOfWorkspaceVersion }

/** 契约形状里 `contractVersion` 由 server 统一填（service 只回业务字段） */
export type WorkspaceServiceFailure = WorkspacePathError | WorkspaceError