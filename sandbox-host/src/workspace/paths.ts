/**
 * workspace 路径判据（P1-25d-1；host 侧与 `backend/src/workspace/paths.ts` 同一纪律）
 *
 * 两道判据，缺一不可：
 *   ① **归一化**（`shared#normalizeWorkspacePath`）：拒绝绝对路径与任何 `..` 段；
 *   ② **realpath 包含性**：把最深的存在祖先 `realpath` 后，要求它落在工作区根内 ——
 *      防止 agent 用 `bash` 建一个指向根外的符号链接，再走一次普通读就逃逸。
 *
 * host **不 import backend**（见 `sandbox-host/src/config.ts` 头注），所以判据在这里独立实现；
 * 归一化本体仍只有 `shared` 一份。
 */

import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'

import { normalizeWorkspacePath } from '@doubulea/shared'

/** 工作区 / 会话 id 的宿主目录名判据（与 `shared#hostWorkspaceIdSchema` 同口径；点开头会落进 `.blobs` 内部目录） */
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

export class WorkspacePathError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    message: string,
  ) {
    super(message)
    this.name = 'WorkspacePathError'
  }
}

/** 校验工作区 id（防 `../` 逃出 `{root}`）；非法 ⇒ 403（契约层已挡一次，这里防直连 host） */
export function assertWorkspaceId(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 120 || !WORKSPACE_ID_PATTERN.test(trimmed)) {
    throw new WorkspacePathError(403, 'invalid-workspace-id', `非法的 workspaceId：${raw}`)
  }
  return trimmed
}

/** 校验 Skill 副本的会话 id（仍按会话键；与工作区判据同一形状） */
export function assertConversationId(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 120 || !WORKSPACE_ID_PATTERN.test(trimmed)) {
    throw new WorkspacePathError(403, 'invalid-conversation-id', `非法的 conversationId：${raw}`)
  }
  return trimmed
}

/** 一个工作区的 canonical 目录（宿主绝对路径） */
export function workspaceDirOf(root: string, workspaceId: string): string {
  return join(root, assertWorkspaceId(workspaceId))
}

export interface ResolvedWorkspacePath {
  relative: string
  absolute: string
}

/**
 * 把请求里的原始路径解析成"**确认落在工作区根内**"的绝对路径。
 *
 * @param allowRoot `true` 时允许空路径 = 工作区根本身（list / zip 用）
 * @throws WorkspacePathError 400（归一化失败）/ 403（realpath 逃逸）
 */
export function resolveWorkspacePath(rootDir: string, rawPath: unknown, allowRoot = false): ResolvedWorkspacePath {
  const text = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (allowRoot && text === '') return { relative: '', absolute: rootDir }

  const relative = normalizeWorkspacePath(rawPath)
  if (relative === null) {
    throw new WorkspacePathError(400, 'invalid-path', '工作区路径不合法（相对路径、无 `..`、长度 ≤ 1024）')
  }
  const absolute = join(rootDir, relative)
  assertRealPathInside(rootDir, absolute)
  return { relative, absolute }
}

/**
 * 包含性校验：把 `absolute`（或它**最深的存在祖先**）`realpath` 后，要求它在根之内。
 * 写新文件时目标还不存在 ⇒ 取最深的已存在祖先；任何一层是逃逸符号链接都已足以判死。
 */
export function assertRealPathInside(rootDir: string, absolute: string): void {
  const rootReal = realpathOf(rootDir) ?? rootDir
  const probe = deepestExistingAncestor(absolute)
  const probeReal = realpathOf(probe) ?? probe
  if (probeReal === rootReal) return
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`
  if (probeReal.startsWith(prefix)) return
  throw new WorkspacePathError(403, 'path-escape', '路径经 realpath 后落在工作区根之外（符号链接逃逸）')
}

function realpathOf(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch {
    return undefined
  }
}

function deepestExistingAncestor(absolute: string): string {
  let probe = absolute
  for (;;) {
    if (existsSync(probe)) return probe
    const parent = dirname(probe)
    if (parent === probe) return probe
    probe = parent
  }
}