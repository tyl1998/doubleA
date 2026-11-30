/**
 * host 侧**动态 runtime** 的登记（P1-25c：`sandbox_runtimes` 里非 manifest 的桶）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么 host 需要自己记一份
 * ─────────────────────────────────────────────────────────────────────
 * `release.json.runtimes` 只有**发布基线**；用户在环境选择器里构建出来的
 * `node22-python3.11` 这类变体只写进控制面的 `sandbox_runtimes`（DB），不会回写 manifest。
 * host 的 catalog 以前只做"本机镜像 ∩ manifest"⇒ 动态变体即使拉下来了也**永远不可见**
 * （心跳不上报 ⇒ 选择器一直显示未构建，调度一直 `runtime-missing`）。
 *
 * 因此动态变体必须在 host 侧留一份登记：拉取成功后写入内存 + `{stateRoot}/dynamic-runtimes.json`，
 * 心跳每次把登记并进注册值。重启后先从文件恢复，再与本机镜像取交集（镜像被手工删掉就不上报）。
 *
 * ⚠️ 变体 id 只来自**控制面的签名请求**（`POST /host/artifacts/pull`），不从镜像 tag 反推 ——
 *    与设计稿「制品发现：digest-only」同一条纪律。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { containerDigestSchema, sandboxSelectionFromVariantId, type HostArtifactListResult } from '@doubulea/shared'
import { z } from 'zod'

const dynamicRuntimeEntrySchema = z.object({
  variant: z.string().trim().min(1).max(200),
  digest: containerDigestSchema,
  baseDigest: containerDigestSchema,
  builderProfileDigest: z.string().trim().min(1).max(200),
})
export type DynamicRuntimeEntry = z.infer<typeof dynamicRuntimeEntrySchema>

const dynamicRuntimeFileSchema = z.array(dynamicRuntimeEntrySchema).max(500)

/** 只认契约能反解的变体 id（`语言+版本` 用 `-` 连接；`none` 也合法） */
export function isDynamicRuntimeVariant(variant: string): boolean {
  return sandboxSelectionFromVariantId(variant) !== undefined
}

/** 文件文本 → 登记项（坏 JSON / 坏形状 ⇒ 空；同变体后写覆盖先写） */
export function parseDynamicRuntimes(text: string): DynamicRuntimeEntry[] {
  let decoded: unknown
  try {
    decoded = JSON.parse(text)
  } catch {
    return []
  }
  const parsed = dynamicRuntimeFileSchema.safeParse(decoded)
  if (!parsed.success) return []
  const byVariant = new Map<string, DynamicRuntimeEntry>()
  for (const entry of parsed.data) {
    if (!isDynamicRuntimeVariant(entry.variant)) continue
    byVariant.set(entry.variant, { ...entry })
  }
  return [...byVariant.values()].sort((left, right) => left.variant.localeCompare(right.variant))
}

/** 读登记文件（不存在 / 读不到 ⇒ 空；启动不应因它失败） */
export function loadDynamicRuntimes(file: string | undefined): DynamicRuntimeEntry[] {
  if (file === undefined || file.trim() === '') return []
  try {
    return parseDynamicRuntimes(readFileSync(file, 'utf8'))
  } catch {
    return []
  }
}

/**
 * 写登记文件（临时文件 + rename；失败返回 `false` 由调用方 warn）。
 *
 * 不抛：登记写不进去只影响"重启后还记得哪些动态变体"，不影响本次拉取与调度。
 */
export function saveDynamicRuntimes(file: string | undefined, entries: readonly DynamicRuntimeEntry[]): boolean {
  if (file === undefined || file.trim() === '') return false
  const sorted = [...entries].sort((left, right) => left.variant.localeCompare(right.variant))
  try {
    mkdirSync(dirname(file), { recursive: true })
    const temporary = `${file}.tmp`
    writeFileSync(temporary, JSON.stringify(sorted, null, 2), 'utf8')
    renameSync(temporary, file)
    return true
  } catch {
    return false
  }
}

/** 已安装 catalog ∪ 动态登记（同变体以 catalog 为准；重启后只有镜像还在的动态项才该进来） */
export function mergeInstalledRuntimes(
  catalog: HostArtifactListResult,
  extra: readonly DynamicRuntimeEntry[],
): HostArtifactListResult {
  if (extra.length === 0) return catalog
  const known = new Set(catalog.runtimes.map((item) => item.variant))
  const added = extra
    .filter((entry) => !known.has(entry.variant))
    .map((entry) => ({ variant: entry.variant, digest: entry.digest, baseDigest: entry.baseDigest }))
  return added.length === 0 ? catalog : { ...catalog, runtimes: [...catalog.runtimes, ...added] }
}

/** 注册值里的 `runtimes`（变体 → digest）与动态登记合并（manifest 基线永远优先） */
export function mergeRuntimeRegistration(
  runtimes: Readonly<Record<string, string>>,
  extra: readonly DynamicRuntimeEntry[],
  manifestRuntimes: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = { ...runtimes }
  for (const entry of extra) {
    if (manifestRuntimes[entry.variant] !== undefined) continue
    merged[entry.variant] = entry.digest
  }
  return merged
}