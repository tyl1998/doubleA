/**
 * workspace 版本判据（P1-25d-1）
 *
 * §8.3：**host 是当前 version 的权威**。本批用**内容哈希**表示版本 ——
 *   · 同一份字节永远得到同一个 version（跨 host 搬迁 / 冷备恢复后仍可判"内容没变"）；
 *   · `version` 在契约里是不透明字符串（控制面不解析），前缀 `sha256:` 只是给人看的；
 *   · CAS 比较的是整串（前缀 + hex）。
 *
 * 历史字节（`.blobs`）的文件名用**纯 hex**（与 backend `blob.ts` 的内容寻址键一致）。
 */

import { createHash } from 'node:crypto'

export const WORKSPACE_VERSION_PREFIX = 'sha256:'

/** sha256 的十六进制（64 位小写） */
export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 内容 → 版本串（`sha256:<hex>`） */
export function workspaceVersionOf(data: Uint8Array): string {
  return `${WORKSPACE_VERSION_PREFIX}${sha256Hex(data)}`
}

/** 版本串 → 归档 hash（非本实现产生的版本 ⇒ `undefined`，调用方按"未知版本"处理） */
export function hashOfWorkspaceVersion(version: string): string | undefined {
  if (!version.startsWith(WORKSPACE_VERSION_PREFIX)) return undefined
  const hash = version.slice(WORKSPACE_VERSION_PREFIX.length)
  return /^[0-9a-f]{64}$/u.test(hash) ? hash : undefined
}