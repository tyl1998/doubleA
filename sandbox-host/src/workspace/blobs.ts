/**
 * 历史字节存储（P1-25d-1）—— 宿主本地、内容寻址（sha256）
 *
 * 位置与 backend **逐字相同**：`{WORKSPACE_ROOT}/.blobs/{conversationId}/{sha256}`。
 * 放在会话目录**之外**：容器 `/work`、产物扫描、工作区枚举都天然看不到它（不用额外排除规则），
 * 同时 d-2 的冷备与 d-3 的控制面切换仍能按同一路径找到既有字节。
 *
 * 这里是 **P1-25d-2 S3 冷备的本地半边**：写 / 编辑覆盖前先归档旧字节，任一次历史版本都可按 hash 取回。
 */

import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'

import { WORKSPACE_BLOB_DIR } from '@doubulea/shared'

const HASH_PATTERN = /^[0-9a-f]{64}$/u
const BLOB_FILE_MODE = 0o644

export function workspaceBlobDirOf(root: string, conversationId: string): string {
  return join(root, WORKSPACE_BLOB_DIR, conversationId)
}

export function workspaceBlobPathOf(root: string, conversationId: string, hash: string): string {
  if (!HASH_PATTERN.test(hash)) throw new Error(`非法的内容 hash：${hash}`)
  return join(workspaceBlobDirOf(root, conversationId), hash)
}

/** 存一份字节（内容寻址）；返回是否**新写入**（`false` = 相同内容已存在） */
export async function putWorkspaceBlob(root: string, conversationId: string, hash: string, data: Buffer): Promise<boolean> {
  const target = workspaceBlobPathOf(root, conversationId, hash)
  if (await blobExists(target)) return false
  await mkdir(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${randomBytes(8).toString('hex')}`
  try {
    await writeFile(tmp, data, { mode: BLOB_FILE_MODE })
    await rename(tmp, target)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
  return true
}

/** 读一份历史字节；不存在 ⇒ `null` */
export async function readWorkspaceBlob(root: string, conversationId: string, hash: string): Promise<Buffer | null> {
  try {
    return await readFile(workspaceBlobPathOf(root, conversationId, hash))
  } catch {
    return null
  }
}

export async function workspaceBlobExists(root: string, conversationId: string, hash: string): Promise<boolean> {
  return await blobExists(workspaceBlobPathOf(root, conversationId, hash))
}

/** 一个会话的归档对象数（配额快照用；目录不存在 ⇒ 0） */
export async function countWorkspaceBlobs(root: string, conversationId: string): Promise<number> {
  let names: string[]
  try {
    names = await readdir(workspaceBlobDirOf(root, conversationId))
  } catch {
    return 0
  }
  let count = 0
  for (const name of names) {
    if (!HASH_PATTERN.test(name)) continue
    try {
      if ((await stat(join(workspaceBlobDirOf(root, conversationId), name))).isFile()) count += 1
    } catch {
      // 并发删除：跳过
    }
  }
  return count
}

async function blobExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile()
  } catch {
    return false
  }
}