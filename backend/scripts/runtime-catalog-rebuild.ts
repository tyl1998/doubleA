#!/usr/bin/env node
/**
 * runtime-catalog-rebuild.ts —— 从 DB 重建 `runtime:catalog:*` 缓存（P1-25a-3）
 *
 * 跑法：`pnpm --filter @doubulea/backend runtime-catalog:rebuild`（Redis 不可达 ⇒ 非 0 退出）
 *
 * 为什么要这个入口：Redis 只是 `sandbox_runtimes` 的**缓存视图**（设计稿 §5.2），丢数据不影响任何判据，
 * 但排障时"页面/日志里看不到桶"会被误当成"catalog 里没有这个 runtime"。本脚本把每个桶的当前行
 * **按 `shared#runtimeCatalogKey` 再写一遍**（`runtimeCatalog.ts#rebuildCacheForBucket`），
 * 是"缓存可重建"这条口径的运维出口 —— 与 `runtime-catalog:regression` 的 F 组断言同一实现。
 */

import { sandboxRuntimeBucketId } from '@doubulea/shared'

import { closePrisma, getPrisma } from '../src/infra/prisma.js'
import { closeRedis, ensureRedisConnected } from '../src/infra/redis.js'
import { rebuildCacheForBucket, RUNTIME_CATALOG_CACHE_TTL_SEC } from '../src/sandbox/runtimeCatalog.js'

async function main(): Promise<void> {
  try {
    const redis = await ensureRedisConnected()
    await redis.ping()
  } catch (error) {
    console.error(`Redis 不可达，无法重建缓存：${error instanceof Error ? error.message : String(error)}`)
    await closePrisma()
    process.exit(1)
  }

  const rows = await getPrisma().sandboxRuntime.findMany({
    select: { variant: true, baseDigest: true, builderProfileDigest: true, status: true, digest: true },
  })
  const buckets = new Map<string, { variant: string; baseDigest: string; builderProfileDigest: string }>()
  for (const row of rows) {
    const bucket = { variant: row.variant, baseDigest: row.baseDigest, builderProfileDigest: row.builderProfileDigest }
    buckets.set(sandboxRuntimeBucketId(bucket), bucket)
  }

  let written = 0
  for (const bucket of buckets.values()) {
    const entries = await rebuildCacheForBucket(bucket)
    written += entries.length
    console.log(`  ✓ ${sandboxRuntimeBucketId(bucket)} ⇒ ${entries.map((row) => `${row.status}:${row.digest ?? '-'}`).join(', ') || '(空)'}`)
  }

  console.log(`\n✅ 已重建 ${String(buckets.size)} 个桶的缓存（TTL ${String(RUNTIME_CATALOG_CACHE_TTL_SEC)}s，共 ${String(written)} 行）`)
  await closePrisma()
  await closeRedis().catch(() => undefined)
  process.exit(0)
}

main().catch(async (error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  await closePrisma().catch(() => undefined)
  process.exit(1)
})
