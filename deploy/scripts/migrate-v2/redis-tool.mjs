#!/usr/bin/env node
/**
 * redis-tool.mjs —— 迁移脚本的 Redis 小工具（P1-25e-2）
 *
 * 为什么不用宿主 `redis-cli` / 也不在 shell 里手写 RESP：
 *   · 迁移包只保证有 docker；宿主不一定装 redis-cli，也不一定有 node；
 *   · 新 backend 镜像里**已经有 ioredis**（控制面同一份依赖），把脚本挂进镜像跑，
 *     既不需要额外制品，也不会在部署包里复制一套 RESP 解析。
 *
 * 用法（由 `lib.sh#mig_redis` / `mig_wait_redis_key` 调用）：
 *   node redis-tool.mjs get <key>
 *   node redis-tool.mjs set <key> <value> [ttlSec]
 *   node redis-tool.mjs del <key...>
 *   node redis-tool.mjs exists <key...>          # 输出 1 / 0
 *   node redis-tool.mjs count <pattern>          # SCAN，输出数字
 *   node redis-tool.mjs list <pattern> [--limit N]  # 输出 JSON 数组（默认 1000）
 *
 * 只做迁移窗口需要的命令；不打印连接串（不含口令）。
 */

import { Redis } from 'ioredis'

const url = (process.env.REDIS_URL ?? '').trim()
if (url === '') {
  console.error('缺 REDIS_URL')
  process.exit(1)
}

const argv = process.argv.slice(2)
const command = (argv.shift() ?? '').toLowerCase()
if (command === '') {
  console.error('用法：node redis-tool.mjs <get|set|del|exists|count|list> ...')
  process.exit(2)
}

const redis = new Redis(url, {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  enableReadyCheck: false,
  retryStrategy: () => null,
})

try {
  await redis.connect()
  switch (command) {
    case 'get': {
      const key = argv[0]
      if (key === undefined) throw new Error('get 需要 key')
      const value = await redis.get(key)
      if (value !== null) process.stdout.write(value)
      break
    }
    case 'set': {
      const [key, value, ttlRaw] = argv
      if (key === undefined || value === undefined) throw new Error('set 需要 key 与 value')
      const ttl = ttlRaw === undefined ? undefined : Number.parseInt(ttlRaw, 10)
      const result = ttl !== undefined && Number.isFinite(ttl) && ttl > 0
        ? await redis.set(key, value, 'EX', ttl)
        : await redis.set(key, value)
      process.stdout.write(result ?? '')
      break
    }
    case 'del': {
      if (argv.length === 0) throw new Error('del 至少需要 1 个 key')
      process.stdout.write(String(await redis.del(...argv)))
      break
    }
    case 'exists': {
      if (argv.length === 0) throw new Error('exists 至少需要 1 个 key')
      const count = await redis.exists(...argv)
      process.stdout.write(count > 0 ? '1' : '0')
      break
    }
    case 'count': {
      const pattern = argv[0]
      if (pattern === undefined) throw new Error('count 需要 pattern')
      process.stdout.write(String(await scanCount(redis, pattern)))
      break
    }
    case 'list': {
      const pattern = argv[0]
      if (pattern === undefined) throw new Error('list 需要 pattern')
      const limitIndex = argv.indexOf('--limit')
      const limit = limitIndex >= 0 ? Number.parseInt(argv[limitIndex + 1] ?? '1000', 10) : 1000
      const keys = await scanKeys(redis, pattern, Number.isFinite(limit) && limit > 0 ? limit : 1000)
      process.stdout.write(JSON.stringify(keys))
      break
    }
    default:
      throw new Error(`未知命令：${command}`)
  }
} catch (error) {
  console.error(`redis-tool 失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  await redis.quit().catch(() => undefined)
}

/** SCAN 计数（不用 KEYS：迁移窗口可能仍有大量会话键） */
async function scanCount(client, pattern) {
  let cursor = '0'
  let count = 0
  do {
    const [next, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 500)
    cursor = next
    count += batch.length
  } while (cursor !== '0')
  return count
}

async function scanKeys(client, pattern, limit) {
  let cursor = '0'
  const keys = []
  do {
    const [next, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 500)
    cursor = next
    for (const key of batch) {
      keys.push(key)
      if (keys.length >= limit) return keys
    }
  } while (cursor !== '0')
  return keys
}