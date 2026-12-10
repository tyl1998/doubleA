/**
 * 工作区**字节面**抽象（P1-25d-3 控制面切换）
 *
 * 依据：设计稿 §8.1（字节 / 历史字节归 `sandbox-host`）、§8.2（读写经 host API、控制面只留
 *      鉴权 / 元数据 / 审计 / SSE / 广播）、§8.3（host 是当前 version 的权威）；实施计划 P1-25d-3。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 这一层只做一件事：把「读 / 写 / 删 / 移 / 打包 / 历史字节 / 恢复」按开关分派到两条腿
 * ─────────────────────────────────────────────────────────────────────
 *   · `local` —— v1 行为（`store.ts` / `blob.ts` / `cold.ts`），阶段 e 之前是默认；
 *   · `host`  —— 全部经 `sandbox-host` 签名 API（`sandbox/hostClient.ts`），控制面**不碰 FS**。
 *
 * ★ **host 是当前 version 的权威**：host 的 version 是 `sha256:<hex>`（内容哈希），与 DB 的
 *   数字版本（`workspace_files.version`）是两套东西 —— 数字版本仍用于 UI / 事件 / CAS 语义，
 *   host version 只用于 host 侧 CAS。写之前先 `stat` 取当前 hash，写回时把它作为 `baseVersion`。
 *
 * ⚠️ host 模式下**不再**在本机写 `.blobs` / 排 S3 冷备：host 的写 / 删本身就会归档旧字节并排队
 *   冷备（d-1 / d-2）。这里再写一份会让两套冷备并存（回声与去重会分叉）。
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'

import {
  appMsg,
  AppError,
  normalizeWorkspacePath,
  type HostWorkspaceStatResult,
  type HostWorkspaceWriteResult,
  type HostWorkspaceListResult,
} from '@doubulea/shared'

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { getPrisma } from '../infra/prisma.js'
import { describeHostCallFailure, HostCallError, listHostTargetsSafe, listWorkspaceOnHost, previewWorkspaceOnHost, resolveHostTarget, statWorkspaceOnHost, type HostTarget } from '../sandbox/hostClient.js'
import {
  deleteWorkspaceOnHost,
  moveWorkspaceOnHost,
  restoreWorkspaceOnHost,
  workspaceRootOnHost,
  writeWorkspaceBytesOnHost,
  zipWorkspaceOnHost,
} from '../sandbox/hostClient.js'
import { readSandboxOwner } from '../sandbox/owner.js'
import { scheduleWorkspaceBlobBackup } from './cold.js'
import { planWorkspaceRestore } from './coldModel.js'
import { readWorkspaceBlob, putWorkspaceBlob } from './blob.js'
import { resolveWorkspacePath as resolveLocalPath } from './paths.js'
import {
  moveWorkspaceFile as localMove,
  readWorkspaceBytes as localRead,
  removeWorkspaceDir as localRemoveDir,
  removeWorkspaceFile as localRemoveFile,
  workspaceDirIsEmpty as localDirIsEmpty,
  workspaceFileSize as localFileSize,
  workspaceIsDirectory as localIsDirectory,
  writeWorkspaceBytes as localWrite,
} from './store.js'

/** 一个会话的字节面（两条腿共用；`host` 只在 host 模式存在） */
export interface WorkspaceBytePlane {
  mode: 'local' | 'host'
  conversationId: string
  /** 工作区**根**（本地 `WORKSPACE_ROOT` / host 报回来的根；历史字节一层用） */
  baseRootPath: string
  /** 本会话目录（= bind mount 的 `Source`；与 v1 `WorkspaceHandle.rootPath` 同义） */
  rootPath: string
  host?: HostTarget
}

export function workspaceDataPlaneMode(): 'host' {
  return 'host'
}

/**
 * 选一台能承载本会话工作区的 host。
 *
 * 顺序：显式传入 → `sandbox:owner`（hostId）→ `sandboxes` 行 → **唯一**一台就绪 host。
 * 多台 host 且没有归属时**不猜**（猜错会让字节落在 A、容器建在 B）—— 如实报不可用。
 */
export async function resolveWorkspaceHost(conversationId: string, explicit?: HostTarget): Promise<HostTarget> {
  if (explicit !== undefined) return explicit
  const owner = await readSandboxOwner(conversationId).catch(() => undefined)
  if (owner !== undefined) {
    const pinned = await resolveHostTarget(owner).catch(() => undefined)
    if (pinned !== undefined) return pinned
  }
  const row = await getPrisma().sandbox.findFirst({
    where: { conversationId, status: { in: ['CREATING', 'RUNNING'] } },
    orderBy: { createdAt: 'desc' },
    select: { instanceId: true },
  })
  if (row !== null) {
    const fromRow = await resolveHostTarget(row.instanceId).catch(() => undefined)
    if (fromRow !== undefined) return fromRow
  }
  const hosts = (await listHostTargetsSafe()).filter((host) => host.registration?.ready === true)
  if (hosts.length === 1) return hosts[0] as HostTarget
  throw AppError.upstreamError(appMsg('app.m358'), { hosts: hosts.map((host) => host.hostId) })
}

/** 打开一个会话的字节面（先向 host 要根并建目录） */
export async function openWorkspacePlane(conversationId: string, explicitHost?: HostTarget): Promise<WorkspaceBytePlane> {
  const host = await resolveWorkspaceHost(conversationId, explicitHost)
  const root = await workspaceRootOnHost({ host, conversationId, kind: 'workspace' }).catch((error: unknown) => {
    throw mapHostWorkspaceError(error, host.hostId)
  })
  return {
    mode: 'host',
    conversationId,
    baseRootPath: root.rootPath,
    rootPath: root.conversationRoot,
    host,
  }
}

/** host 模式下会话根是否为空（= 需要从冷备恢复）；local 模式等价判据 */
export async function planeIsEmpty(plane: WorkspaceBytePlane): Promise<boolean> {
  if (plane.mode === 'local') return await localDirIsEmpty(plane.rootPath)
  const root = await workspaceRootOnHost({ host: plane.host as HostTarget, conversationId: plane.conversationId, kind: 'workspace' })
  return root.empty
}

/**
 * 把任意入参解析成**会话内相对路径**。
 * local 走 `resolveWorkspacePath`（realpath 包含性）；host 只做归一化（host 自己再 realpath）。
 */
export function planeRelativeOf(plane: WorkspaceBytePlane, rawPath: unknown): string {
  if (plane.mode === 'host') {
    const relative = normalizeWorkspacePath(rawPath)
    // ⚠️ 不要复用 `app.m239`（"该路径是一个文件，请使用删除文件"）：那是**删除目录时的领域结论**。
    //    这里失败的原因只是"路径不是合法的会话内相对路径"（绝对路径 / `..` / 空 / NUL），
    //    复用会让调用方（尤其容器里的 read/write/edit）看到完全错误的提示。
    if (relative === null) throw AppError.validation(appMsg('app.m360'))
    return relative
  }
  return resolveLocalPath(plane.rootPath, rawPath).relative
}

/** 文件 / 目录存在性 + 大小（host 用 stat；本地用 lstat/readFileSize） */
export async function planeStat(
  plane: WorkspaceBytePlane,
  relative: string,
): Promise<{ kind: 'file' | 'dir' | 'symlink' | 'missing'; size: number | null }> {
  if (plane.mode === 'host') {
    try {
      const stat = await statWorkspaceOnHost({ host: plane.host as HostTarget, conversationId: plane.conversationId, path: relative })
      return { kind: stat.kind, size: stat.size }
    } catch (error) {
      if (error instanceof HostCallError && error.status === 404) return { kind: 'missing', size: null }
      throw mapHostWorkspaceError(error, plane.host?.hostId ?? '?')
    }
  }
  const absolute = join(plane.rootPath, relative)
  const size = await localFileSize(absolute)
  if (size !== undefined) return { kind: 'file', size }
  return { kind: (await localIsDirectory(absolute)) ? 'dir' : 'missing', size: null }
}

/** 读当前文件字节（host 用 preview 原始字节；本地 readFile） */
export async function planeReadBytes(plane: WorkspaceBytePlane, relative: string): Promise<Buffer> {
  if (plane.mode === 'host') {
    const preview = await previewWorkspaceOnHost({ host: plane.host as HostTarget, conversationId: plane.conversationId, path: relative, timeoutMs: 5 * 60_000 }).catch((error: unknown) => {
      throw mapHostWorkspaceError(error, plane.host?.hostId ?? '?')
    })
    return preview.body
  }
  return await localRead(join(plane.rootPath, relative))
}

/** 读历史字节（按 sha256；host 用 preview(hash)，本地读 `.blobs`） */
export async function planeReadHistory(plane: WorkspaceBytePlane, hash: string): Promise<Buffer | null> {
  if (plane.mode === 'host') {
    try {
      const preview = await previewWorkspaceOnHost({ host: plane.host as HostTarget, conversationId: plane.conversationId, hash, timeoutMs: 5 * 60_000 })
      return preview.body
    } catch (error) {
      if (error instanceof HostCallError && error.status === 404) return null
      throw mapHostWorkspaceError(error, plane.host?.hostId ?? '?')
    }
  }
  return await readWorkspaceBlob(plane.baseRootPath, plane.conversationId, hash)
}

/** 当前文件的 host version（`sha256:<hex>`；不存在 ⇒ `null`）。local 模式返回 `null`（CAS 用 DB 数字版本） */
export async function planeHostVersionOf(plane: WorkspaceBytePlane, relative: string): Promise<string | null> {
  if (plane.mode === 'local') return null
  try {
    const stat: HostWorkspaceStatResult = await statWorkspaceOnHost({ host: plane.host as HostTarget, conversationId: plane.conversationId, path: relative })
    return stat.version
  } catch (error) {
    if (error instanceof HostCallError && error.status === 404) return null
    throw mapHostWorkspaceError(error, plane.host?.hostId ?? '?')
  }
}

/** 写字节（host：CAS/覆盖在 host 侧；local：原子写） */
export async function planeWriteBytes(
  plane: WorkspaceBytePlane,
  relative: string,
  data: Buffer,
  options: { baseVersion?: string | null; overwrite?: boolean } = {},
): Promise<{ hostVersion: string | null; archivedHash: string | null; size: number }> {
  if (plane.mode === 'host') {
    const result: HostWorkspaceWriteResult = await writeWorkspaceBytesOnHost({
      host: plane.host as HostTarget,
      conversationId: plane.conversationId,
      path: relative,
      data,
      baseVersion: options.baseVersion ?? null,
      ...(options.overwrite === true ? { overwrite: true } : {}),
    }).catch((error: unknown) => {
      throw mapHostWorkspaceError(error, plane.host?.hostId ?? '?')
    })
    if (result.outcome === 'conflict') {
      throw AppError.conflict(appMsg('app.m238'), { path: relative, currentVersion: result.currentVersion })
    }
    return { hostVersion: result.version, archivedHash: result.archivedHash, size: result.size }
  }
  await localWrite(join(plane.rootPath, relative), data)
  return { hostVersion: null, archivedHash: null, size: data.byteLength }
}

/** 覆盖前归档当前内容（local 写 `.blobs`；host 的写 / 删已归档 ⇒ 这里 no-op） */
export async function planeStashCurrent(plane: WorkspaceBytePlane, relative: string): Promise<void> {
  if (plane.mode === 'host') return
  try {
    const bytes = await localRead(join(plane.rootPath, relative))
    const hash = sha256Of(bytes)
    await putWorkspaceBlob(plane.baseRootPath, plane.conversationId, hash, bytes)
    scheduleWorkspaceBlobBackup(plane.conversationId, hash, bytes)
  } catch {
    // 盘上没有（新建 / 已被外部删）——无需备份，静默
  }
}

/** 新内容入历史字节（local；host 由 host 写后自动归档 + 冷备） */
export async function planeStashNew(plane: WorkspaceBytePlane, data: Buffer): Promise<void> {
  if (plane.mode === 'host') return
  const hash = sha256Of(data)
  await putWorkspaceBlob(plane.baseRootPath, plane.conversationId, hash, data)
  scheduleWorkspaceBlobBackup(plane.conversationId, hash, data)
}

export async function planeRemove(plane: WorkspaceBytePlane, relative: string, recursive: boolean): Promise<boolean> {
  if (plane.mode === 'host') {
    const result = await deleteWorkspaceOnHost({
      host: plane.host as HostTarget,
      conversationId: plane.conversationId,
      path: relative,
      ...(recursive ? { recursive: true } : {}),
    }).catch((error: unknown) => {
      throw mapHostWorkspaceError(error, plane.host?.hostId ?? '?')
    })
    return result.deleted
  }
  return recursive ? await localRemoveDir(join(plane.rootPath, relative)) : await localRemoveFile(join(plane.rootPath, relative))
}

export async function planeMove(plane: WorkspaceBytePlane, from: string, to: string): Promise<{ size: number; hostVersion: string | null }> {
  if (plane.mode === 'host') {
    const result = await moveWorkspaceOnHost({
      host: plane.host as HostTarget,
      conversationId: plane.conversationId,
      from,
      to,
    }).catch((error: unknown) => {
      throw mapHostWorkspaceError(error, plane.host?.hostId ?? '?')
    })
    return { size: result.size, hostVersion: result.version }
  }
  await localMove(join(plane.rootPath, from), join(plane.rootPath, to))
  return { size: (await localRead(join(plane.rootPath, to))).byteLength, hostVersion: null }
}

/** 递归列出**文件**（本地 `scanWorkspaceFiles`；host `list recursive`）。依赖 / 临时 / 链接不返回 */
export async function planeListFiles(
  plane: WorkspaceBytePlane,
  relativeDir: string,
): Promise<{ relative: string; size: number }[]> {
  if (plane.mode === 'host') {
    const list: HostWorkspaceListResult = await listWorkspaceOnHost({
      host: plane.host as HostTarget,
      conversationId: plane.conversationId,
      path: relativeDir,
      recursive: true,
      maxEntries: config.workspace.maxFiles + 1,
    }).catch((error: unknown) => {
      throw mapHostWorkspaceError(error, plane.host?.hostId ?? '?')
    })
    const prefix = relativeDir === '' ? '' : `${relativeDir}/`
    return list.entries
      .filter((entry) => entry.kind === 'file' && entry.path.startsWith(prefix))
      .map((entry) => ({ relative: entry.path, size: entry.size ?? 0 }))
  }
  const { scanWorkspaceFiles } = await import('./store.js')
  const entries = await scanWorkspaceFiles(plane.rootPath)
  const prefix = relativeDir === '' ? '' : `${relativeDir}/`
  return entries
    .filter((entry) => entry.relative.startsWith(prefix))
    .map((entry) => ({ relative: entry.relative, size: entry.size }))
}

/** 目录打包（host 用原始 zip；本地沿用 backend 的 stored 编码器） */
export async function planeZip(
  plane: WorkspaceBytePlane,
  relativeDir: string,
): Promise<{ fileName: string; body: Buffer; entries: number }> {
  if (plane.mode === 'host') {
    return await zipWorkspaceOnHost({
      host: plane.host as HostTarget,
      conversationId: plane.conversationId,
      path: relativeDir,
      timeoutMs: 10 * 60_000,
    }).catch((error: unknown) => {
      throw mapHostWorkspaceError(error, plane.host?.hostId ?? '?')
    })
  }
  const { buildZip } = await import('./zip.js')
  const rows = await getPrisma().workspaceFile.findMany({
    where: { conversationId: plane.conversationId, deletedAt: null, ...(relativeDir === '' ? {} : { path: { startsWith: `${relativeDir}/` } }) },
    orderBy: { path: 'asc' },
    select: { path: true },
    take: config.workspace.zipMaxFiles + 1,
  })
  if (rows.length > config.workspace.zipMaxFiles) throw AppError.validation(appMsg('app.m284', { p0: String(config.workspace.zipMaxFiles) }))
  const entries: { name: string; data: Buffer }[] = []
  const maxFileBytes = config.limits.artifactMaxFileMb * 1024 * 1024
  for (const row of rows) {
    const size = await localFileSize(join(plane.rootPath, row.path))
    if (size === undefined || size > maxFileBytes) continue
    entries.push({ name: row.path, data: await localRead(join(plane.rootPath, row.path)) })
  }
  return { fileName: `${relativeDir === '' ? 'workspace' : (relativeDir.split('/').pop() ?? relativeDir)}.zip`, body: buildZip(entries), entries: entries.length }
}

/** 目录为空时从冷备恢复（host：按 DB 行下发计划；local：既有 `restoreWorkspaceFromCold`） */
export async function planeRestoreFromCold(plane: WorkspaceBytePlane): Promise<void> {
  if (plane.mode === 'local') {
    const { restoreWorkspaceFromCold } = await import('./cold.js')
    await restoreWorkspaceFromCold(plane.conversationId)
    return
  }
  const rows = await getPrisma().workspaceFile.findMany({
    where: { conversationId: plane.conversationId, deletedAt: null },
    select: { path: true, contentHash: true, mime: true, size: true },
  })
  const plan = planWorkspaceRestore(rows)
  if (plan.items.length === 0) return
  await restoreWorkspaceOnHost({
    host: plane.host as HostTarget,
    request: { conversationId: plane.conversationId, items: plan.items.map((item) => ({ path: item.path, hash: item.hash })) },
  }).catch((error: unknown) => {
    throw mapHostWorkspaceError(error, plane.host?.hostId ?? '?')
  })
}

/** host 原始字节响应头（回归 / 诊断用） */
export function workspaceHostOf(plane: WorkspaceBytePlane): HostTarget | undefined {
  return plane.host
}

function sha256Of(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 把 host 调用失败翻成给用户 / 调用方看的 `AppError`（文案统一走 i18n key） */
export function mapHostWorkspaceError(error: unknown, hostId: string): AppError {
  if (!(error instanceof HostCallError)) {
    return error instanceof AppError ? error : AppError.internal(error instanceof Error ? error.message : String(error))
  }
  if (error.status === 404 || error.reason === 'not-found' || error.reason === 'archived-not-found') {
    return AppError.notFound(appMsg('app.m033'))
  }
  if (error.reason === 'target-exists') return AppError.conflict(appMsg('app.m242'), { reason: error.reason })
  if (error.reason === 'path-escape' || error.reason === 'reserved-path' || error.reason === 'dependency-path') {
    return AppError.forbidden(appMsg('app.m359', { p0: error.message }))
  }
  if (error.status === 409) return AppError.conflict(appMsg('app.m238'))
  if (error.status === 413 || error.reason === 'file-too-large') return AppError.validation(appMsg('app.m284', { p0: 'host' }))
  getLogger().warn({ hostId, detail: describeHostCallFailure(error) }, 'host 工作区调用失败')
  if (error.reason === 'no-signing-key' || error.reason === 'unreachable' || error.reason === 'timeout') {
    return AppError.upstreamError(appMsg('app.m358'), { hostId, reason: error.reason })
  }
  return AppError.upstreamError(appMsg('app.m344', { p0: hostId, p1: describeHostCallFailure(error) }))
}
