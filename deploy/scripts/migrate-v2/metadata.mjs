#!/usr/bin/env node
/**
 * metadata.mjs —— v1 → v2 的**元数据迁移**（P1-25e-2；设计稿 §10.2 第 6 步）
 *
 * 跑法（由 `migrate-v2/migrate.sh metadata` 在**新 backend 镜像**里执行；宿主不需要 node / pg）：
 *   node metadata.mjs inspect --state-dir /opt/migrate-state \
 *     --local-old-id <旧实例 id> --host-id <新 host id> --write-template
 *   node metadata.mjs apply   --state-dir /opt/migrate-state [--apply] [--delete-unknown-owner-keys]
 *   node metadata.mjs verify  --state-dir /opt/migrate-state
 *
 * 输入（状态目录里，**由人确认**）：
 *   instance-map.json    {"<旧 sandboxes.instance_id>": "<新 host id>", ...}
 *   image-digests.json   {"<旧 sandboxes.image tag>": "sha256:…", ...}
 *   runtimes.json        [{variant, baseDigest, builderProfileDigest?, digest, status?, platforms?, builtBy?, builtAt?}]
 *
 * 输出：
 *   inspect：inspect.json / instances.tsv / images.tsv / runtime-images.tsv + instance-map.json 模板
 *   apply：metadata-report.json
 *   verify：verify-report.json（有问题 ⇒ 退出 1）
 *
 * ── 三条纪律 ──────────────────────────────────────────────────────────
 *   ① **默认干跑**：`apply` 不加 `--apply` 只打印计划；加 `--apply` 才写库 / 写 Redis。
 *   ② **不猜**：映射缺项、digest 拿不到、runtime 的 baseDigest 为空 ⇒ 拒绝写入（错一个字符的
 *      digest 比没有更危险；`image_digest` 可空并不等于可以随便填）。
 *   ③ **幂等**：instance 映射只改旧值；image_digest 只填 `NULL`；runtime 桶只覆盖
 *      `built_by=legacy-import` 的行；owner 键只在值仍是旧 id 时改写。
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { runtimeCatalogKey } from '@doubulea/shared'
import { Redis } from 'ioredis'
import pg from 'pg'

const { Client } = pg

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/u
const ID_RE = /^[^\s]{1,120}$/u
const STATUS_CONTRACT = new Set(['current', 'partial', 'failed', 'superseded'])
const STATUS_DB = {
  current: 'CURRENT',
  partial: 'PARTIAL',
  failed: 'FAILED',
  superseded: 'SUPERSEDED',
}
const CONTRACT_STATUS = {
  CURRENT: 'current',
  PARTIAL: 'partial',
  FAILED: 'failed',
  SUPERSEDED: 'superseded',
}
const CACHE_TTL_SEC = 300

/** @type {{ mode: string, stateDir: string, apply: boolean, localOldId: string, hostId: string, writeTemplate: boolean, deleteUnknownOwnerKeys: boolean }} */
const options = {
  mode: 'inspect',
  stateDir: '/opt/migrate-state',
  apply: false,
  localOldId: '',
  hostId: '',
  writeTemplate: false,
  deleteUnknownOwnerKeys: false,
}

const helpText = [
  '用法：node metadata.mjs <inspect|apply|verify|rollback-owners> --state-dir DIR [--apply]',
  '  inspect         : 读 DB 现状，写 instances.tsv / images.tsv / runtime-images.tsv 与映射模板',
  '  apply           : 干跑（默认）或 --apply 真写：instanceId→host、image_digest、runtime 桶、owner 键',
  '  verify          : 只读校验（旧 id 清空、digest 无遗漏、owner 键无旧值）',
  '  rollback-owners : 用 apply 前保存的 owner-keys-backup.ndjson 把 owner 键**原样恢复**（回滚用）',
  '  --local-old-id / --host-id：inspect 写 instance-map.json 模板时，本机旧 id 自动映射到本机 host',
  '  --delete-unknown-owner-keys：显式允许删除指向“映射表里没有的旧 id”的 owner 键（默认拒绝）',
].join('\n')

const argv = process.argv.slice(2)
const first = argv.shift()
if (first === '--help' || first === '-h') {
  console.log(helpText)
  process.exit(0)
}
options.mode = (first ?? 'inspect').toLowerCase()
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]
  if (arg === '--state-dir') {
    index += 1
    options.stateDir = argv[index] ?? options.stateDir
  } else if (arg === '--apply') options.apply = true
  else if (arg === '--local-old-id') {
    index += 1
    options.localOldId = argv[index] ?? ''
  } else if (arg === '--host-id') {
    index += 1
    options.hostId = argv[index] ?? ''
  } else if (arg === '--write-template') options.writeTemplate = true
  else if (arg === '--delete-unknown-owner-keys') options.deleteUnknownOwnerKeys = true
  else if (arg === '--help' || arg === '-h') {
    console.log(
      helpText,
    )
    process.exit(0)
  } else {
    console.error(`未知参数：${arg}`)
    process.exit(2)
  }
}

const statePath = (name) => join(options.stateDir, name)
const instanceMapPath = statePath('instance-map.json')
const digestMapPath = statePath('image-digests.json')
const runtimesPath = statePath('runtimes.json')

const databaseUrl = (process.env.DATABASE_URL ?? '').trim()
if (databaseUrl === '') {
  console.error('缺 DATABASE_URL')
  process.exit(1)
}

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`读不懂 ${path}：${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function writeTsv(path, header, rows) {
  const lines = [header]
  for (const row of rows) lines.push(row.join('\t'))
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8')
}

function assertDigest(value, label) {
  if (typeof value !== 'string' || !DIGEST_RE.test(value)) {
    throw new Error(`${label} 不是 top digest（sha256:<64hex>）：${String(value)}`)
  }
  return value
}

function assertId(value, label) {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new Error(`${label} 不是合法 id（非空、无空白、≤120）：${String(value)}`)
  }
  return value
}

async function connectPg() {
  const client = new Client({ connectionString: databaseUrl, application_name: 'doubulea-migrate-v2' })
  await client.connect()
  return client
}

async function inspectSchema(client) {
  const columns = await client.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sandboxes'`,
  )
  const columnNames = new Set(columns.rows.map((row) => row.column_name))
  const tables = await client.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'sandbox_runtimes'`,
  )
  return {
    imageDigest: columnNames.has('image_digest'),
    sandboxRuntimes: tables.rows.length > 0,
  }
}

async function distinctInstances(client) {
  const result = await client.query(
    `SELECT instance_id AS "instanceId", COUNT(*)::int AS "count", MAX(created_at) AS "latestCreatedAt"
       FROM sandboxes GROUP BY instance_id ORDER BY instance_id`,
  )
  return result.rows
}

async function distinctImages(client, schema) {
  const digestColumn = schema.imageDigest
    ? `COUNT(*) FILTER (WHERE image_digest IS NULL)::int`
    : `COUNT(*)::int`
  const result = await client.query(
    `SELECT image, COUNT(*)::int AS "count", ${digestColumn} AS "needsDigest"
       FROM sandboxes GROUP BY image ORDER BY image`,
  )
  return result.rows
}

async function distinctRuntimeImages(client, schema) {
  if (!schema.imageDigest) return []
  const repo = process.env.SANDBOX_RUNTIME_REPO ?? 'doubulea/sandbox-runtime'
  const result = await client.query(
    `SELECT image, COUNT(*)::int AS "count"
       FROM sandboxes
      WHERE image LIKE $1
      GROUP BY image ORDER BY image`,
    [`${repo}:%`],
  )
  return result.rows
}

async function inspect(client) {
  const schema = await inspectSchema(client)
  const instances = await distinctInstances(client)
  const images = await distinctImages(client, schema)
  const runtimeImages = await distinctRuntimeImages(client, schema)

  writeJson(statePath('inspect.json'), { schema, instances, images, runtimeImages })
  writeTsv(statePath('instances.tsv'), 'instanceId\tcount\tlatestCreatedAt', instances.map((row) => [row.instanceId, row.count, row.latestCreatedAt?.toISOString?.() ?? '']))
  writeTsv(statePath('images.tsv'), 'image\tcount\tneedsDigest', images.map((row) => [row.image, row.count, row.needsDigest]))
  writeTsv(statePath('runtime-images.tsv'), 'image\tcount', runtimeImages.map((row) => [row.image, row.count]))

  if (options.writeTemplate) {
    // 只在文件不存在时建模板；已有文件只补“本机旧 id → 本机 host”的空位（不覆盖人工填的值）
    let template = existsSync(instanceMapPath) ? readJson(instanceMapPath, {}) : undefined
    if (template === undefined || typeof template !== 'object' || template === null || Array.isArray(template)) {
      template = {}
    }
    for (const row of instances) template[row.instanceId] ??= null
    if (options.localOldId !== '' && options.hostId !== '' && template[options.localOldId] == null) {
      template[options.localOldId] = options.hostId
    }
    writeJson(instanceMapPath, template)
    console.log(`已更新 instance-map.json（${instanceMapPath}）：请为每个旧实例填入新 hostId`)
  }

  console.log(JSON.stringify({ schema, instances, images, runtimeImages }, null, 2))
  if (!schema.imageDigest || !schema.sandboxRuntimes) {
    console.warn('⚠️ 数据库还不是 v2 结构（缺 image_digest 或 sandbox_runtimes）：`start-control-plane` 会先跑 prisma migrate deploy')
  }
}

function loadInstanceMap() {
  const map = readJson(instanceMapPath, undefined)
  if (map === undefined || typeof map !== 'object' || map === null || Array.isArray(map)) {
    throw new Error(`缺 ${instanceMapPath}（先跑 inspect --write-template，再填旧实例 → 新 hostId）`)
  }
  const normalized = {}
  for (const [oldId, hostId] of Object.entries(map)) {
    assertId(oldId, `instance-map 的旧实例 id`)
    if (hostId === null) continue
    assertId(hostId, `instance-map[${oldId}] 的新 hostId`)
    normalized[oldId] = hostId
  }
  return normalized
}

function loadDigestMap() {
  const map = readJson(digestMapPath, undefined)
  if (map === undefined || typeof map !== 'object' || map === null || Array.isArray(map)) {
    throw new Error(`缺 ${digestMapPath}（第 1 步会用本机 RepoDigests 生成；多节点需要人工合并成一份）`)
  }
  const normalized = {}
  for (const [image, digest] of Object.entries(map)) {
    normalized[image] = assertDigest(digest, `image-digests[${image}]`)
  }
  return normalized
}

function loadRuntimes() {
  if (!existsSync(runtimesPath)) return undefined
  const rows = readJson(runtimesPath, undefined)
  if (!Array.isArray(rows)) throw new Error(`${runtimesPath} 必须是数组`)
  return rows.map((row, index) => {
    if (typeof row !== 'object' || row === null) throw new Error(`runtimes[${index}] 不是对象`)
    const variant = assertId(row.variant, `runtimes[${index}].variant`)
    const baseDigest = assertDigest(row.baseDigest, `runtimes[${index}].baseDigest`)
    const digest = assertDigest(row.digest, `runtimes[${index}].digest`)
    const profile = typeof row.builderProfileDigest === 'string' && row.builderProfileDigest !== ''
      ? row.builderProfileDigest
      : 'legacy-import'
    const status = typeof row.status === 'string' ? row.status.toLowerCase() : 'superseded'
    if (!STATUS_CONTRACT.has(status)) throw new Error(`runtimes[${index}].status 非法：${row.status}`)
    const platforms = Array.isArray(row.platforms) ? row.platforms.map(String) : []
    return {
      variant,
      baseDigest,
      builderProfileDigest: profile,
      digest,
      status,
      platforms,
      builtBy: typeof row.builtBy === 'string' ? row.builtBy : 'legacy-import',
      builtAt: Number.isFinite(Number(row.builtAt)) && Number(row.builtAt) > 0 ? Number(row.builtAt) : Date.now(),
    }
  })
}

function digestOfImage(image) {
  const at = image.indexOf('@sha256:')
  return at >= 0 ? image.slice(at + 1) : undefined
}

function planDigests(images, digestMap) {
  const resolved = new Map()
  const unresolved = []
  for (const row of images) {
    if (row.needsDigest === 0) continue
    const direct = digestOfImage(row.image)
    if (direct !== undefined) {
      if (!DIGEST_RE.test(direct)) {
        unresolved.push({ image: row.image, count: row.count, reason: `image 自带 digest 形状不对：${direct}` })
        continue
      }
      resolved.set(row.image, direct)
      continue
    }
    const mapped = digestMap[row.image]
    if (mapped === undefined) {
      unresolved.push({ image: row.image, count: row.count, reason: 'image-digests.json 没有映射' })
      continue
    }
    resolved.set(row.image, mapped)
  }
  return { resolved, unresolved }
}

async function scanKeys(redis, pattern) {
  let cursor = '0'
  const keys = []
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500)
    cursor = next
    keys.push(...batch)
  } while (cursor !== '0')
  return keys
}

function parseOwnerValue(raw) {
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'string') return { instanceId: parsed, record: null }
    if (typeof parsed === 'object' && parsed !== null && typeof parsed.instanceId === 'string') {
      return { instanceId: parsed.instanceId, record: parsed }
    }
  } catch {
    // 不是 JSON：按裸 id 处理（早期键 / 手工写入）
  }
  return { instanceId: raw.trim(), record: null }
}

/**
 * 把 owner 键里的旧实例 id 改成新 host id（**保留 TTL，且不短于工作区寿命**）。
 * 未知旧 id 默认拒绝（说明还有节点没迁完）；`--delete-unknown-owner-keys` 才删。
 */
async function rewriteOwnerKeys(redis, prefixes, instanceMap, ownerTtlSec, apply, deleteUnknown, backupPath) {
  const report = {
    scanned: 0,
    rewritten: 0,
    unchanged: 0,
    deletedUnknown: 0,
    unknown: [],
  }
  const unknownKeys = []
  const backedUpKeys = new Set()
  if (apply && backupPath !== undefined && existsSync(backupPath)) {
    for (const line of readFileSync(backupPath, 'utf8').split('\n')) {
      if (line.trim() === '') continue
      try {
        const entry = JSON.parse(line)
        if (typeof entry.key === 'string') backedUpKeys.add(entry.key)
      } catch {
        // 坏行跳过：回滚时也读不懂它，不能因此阻断本次 apply
      }
    }
  }
  for (const prefix of prefixes) {
    const keys = await scanKeys(redis, `${prefix}:*`)
    for (const key of keys) {
      report.scanned += 1
      const raw = await redis.get(key)
      if (raw === null) continue
      const parsed = parseOwnerValue(raw)
      const mapped = instanceMap[parsed.instanceId]
      if (mapped === undefined) {
        if (parsed.instanceId !== undefined && parsed.instanceId !== '') {
          unknownKeys.push({ key, instanceId: parsed.instanceId, value: raw })
        }
        continue
      }
      if (mapped === parsed.instanceId) {
        report.unchanged += 1
        continue
      }
      const nextRecord = parsed.record === null
        ? { instanceId: mapped, at: Date.now() }
        : { ...parsed.record, instanceId: mapped }
      if (apply) {
        const pttl = await redis.pttl(key)
        if (backupPath !== undefined && !backedUpKeys.has(key)) {
          appendFileSync(backupPath, `${JSON.stringify({ key, value: raw, pttl })}\n`)
          backedUpKeys.add(key)
        }
        const existingTtlSec = pttl > 0 ? Math.ceil(pttl / 1000) : 0
        const ttlSec = Math.max(existingTtlSec, ownerTtlSec)
        await redis.set(key, JSON.stringify(nextRecord), 'EX', ttlSec)
      }
      report.rewritten += 1
    }
  }

  if (unknownKeys.length > 0) {
    report.unknown = unknownKeys.slice(0, 50)
    if (!deleteUnknown) {
      return { report, error: `有 ${unknownKeys.length} 个 owner 键指向 instance-map 里没有的旧 id（补映射或显式 --delete-unknown-owner-keys）` }
    }
    if (apply) {
      for (const entry of unknownKeys) {
        if (backupPath !== undefined && !backedUpKeys.has(entry.key)) {
          appendFileSync(backupPath, `${JSON.stringify({ key: entry.key, value: entry.value, pttl: await redis.pttl(entry.key) })}\n`)
          backedUpKeys.add(entry.key)
        }
        await redis.del(entry.key)
      }
    }
    report.deletedUnknown = unknownKeys.length
  }
  return { report, error: undefined }
}

function toContractRow(row) {
  const status = CONTRACT_STATUS[row.status]
  if (status === undefined) throw new Error(`sandbox_runtimes.status 不在契约内：${row.status}`)
  return {
    variant: row.variant,
    baseDigest: row.base_digest,
    builderProfileDigest: row.builder_profile_digest,
    digest: row.digest,
    status,
    platforms: row.platforms,
    builtBy: row.built_by,
    builtAt: row.built_at === null ? null : Number(row.built_at),
  }
}

async function rebuildRuntimeCache(client, redis) {
  const rows = await client.query(
    `SELECT variant, base_digest, builder_profile_digest, digest, status, platforms, built_by, built_at
       FROM sandbox_runtimes`,
  )
  const buckets = new Map()
  for (const row of rows.rows) {
    const bucketId = `${row.variant}\u0000${row.base_digest}\u0000${row.builder_profile_digest}`
    if (!buckets.has(bucketId)) buckets.set(bucketId, [])
    buckets.get(bucketId).push(row)
  }
  let written = 0
  for (const entries of buckets.values()) {
    const first = entries[0]
    const contractRows = entries.map(toContractRow)
    const key = runtimeCatalogKey({
      variant: first.variant,
      baseDigest: first.base_digest,
      builderProfileDigest: first.builder_profile_digest,
    })
    await redis.set(key, JSON.stringify(contractRows), 'EX', CACHE_TTL_SEC)
    written += contractRows.length
  }
  return { buckets: buckets.size, written }
}

async function apply(client) {
  const schema = await inspectSchema(client)
  if (!schema.imageDigest || !schema.sandboxRuntimes) {
    throw new Error('数据库缺 v2 结构（image_digest / sandbox_runtimes）：先跑 start-control-plane（prisma migrate deploy）')
  }

  const instanceMap = loadInstanceMap()
  const digestMap = loadDigestMap()
  const runtimes = loadRuntimes()
  const oldInstances = await distinctInstances(client)
  const missingMappings = oldInstances.filter((row) => instanceMap[row.instanceId] === undefined)
  if (missingMappings.length > 0) {
    throw new Error(
      `instance-map.json 缺少这些旧实例的映射：${missingMappings.map((row) => `${row.instanceId}(${row.count})`).join(', ')}`,
    )
  }

  const images = await distinctImages(client, schema)
  const digestPlan = planDigests(images, digestMap)
  if (digestPlan.unresolved.length > 0) {
    throw new Error(
      `这些 image 的 digest 没有定版（补 image-digests.json）：${digestPlan.unresolved.map((row) => `${row.image}(${row.count})`).join(', ')}`,
    )
  }

  const runtimeImages = await distinctRuntimeImages(client, schema)
  if (runtimeImages.length > 0 && runtimes === undefined) {
    throw new Error(`有 ${runtimeImages.length} 个动态 runtime 镜像需要导入，但缺 ${runtimesPath}（第 1 步生成 runtimes.draft.json，填 baseDigest 后改名）`)
  }

  const plan = {
    apply: options.apply,
    databaseUrl: databaseUrl.replace(/:\/\/([^:/@]+):([^@]*)@/u, '://$1:***@'),
    instances: oldInstances.map((row) => ({
      old: row.instanceId,
      rows: row.count,
      host: instanceMap[row.instanceId],
    })),
    images: images.map((row) => ({
      image: row.image,
      rows: row.count,
      needsDigest: row.needsDigest,
      digest: digestPlan.resolved.get(row.image) ?? null,
    })),
    runtimes: runtimes?.length ?? 0,
    ownerPrefixes: [
      process.env.SANDBOX_OWNER_KEY_PREFIX ?? 'sandbox:owner',
      process.env.WORKSPACE_OWNER_KEY_PREFIX ?? 'workspace:owner',
    ],
    ownerTtlSec: ownerTtlSec(),
  }

  if (!options.apply) {
    console.log(JSON.stringify(plan, null, 2))
    console.log('\n（干跑：加 --apply 才写库 / 写 Redis）')
    return
  }

  await client.query('BEGIN')
  try {
    const instanceUpdated = {}
    for (const row of oldInstances) {
      const host = instanceMap[row.instanceId]
      const result = await client.query(
        `UPDATE sandboxes SET instance_id = $1 WHERE instance_id = $2 AND instance_id <> $1`,
        [host, row.instanceId],
      )
      instanceUpdated[row.instanceId] = result.rowCount
    }

    const digestUpdated = {}
    for (const [image, digest] of digestPlan.resolved) {
      const result = await client.query(
        `UPDATE sandboxes SET image_digest = $1 WHERE image = $2 AND image_digest IS NULL`,
        [digest, image],
      )
      digestUpdated[image] = result.rowCount
    }

    let runtimeWritten = 0
    if (runtimes !== undefined) {
      for (const row of runtimes) {
        const result = await client.query(
          `INSERT INTO sandbox_runtimes
             (id, variant, base_digest, builder_profile_digest, digest, status, platforms, built_by, built_at)
           VALUES ($1, $2, $3, $4, $5, $6::sandbox_runtime_status, $7::text[], $8, $9)
           ON CONFLICT (variant, base_digest, builder_profile_digest)
           DO UPDATE SET digest = EXCLUDED.digest,
                         status = EXCLUDED.status,
                         platforms = EXCLUDED.platforms,
                         built_by = EXCLUDED.built_by,
                         built_at = EXCLUDED.built_at,
                         updated_at = now()
           WHERE sandbox_runtimes.built_by = 'legacy-import'`,
          [
            randomUUID(),
            row.variant,
            row.baseDigest,
            row.builderProfileDigest,
            row.digest,
            STATUS_DB[row.status],
            row.platforms,
            row.builtBy,
            row.builtAt,
          ],
        )
        runtimeWritten += result.rowCount
      }
    }

    await client.query('COMMIT')

    const redisUrl = (process.env.REDIS_URL ?? '').trim()
    if (redisUrl === '') throw new Error('缺 REDIS_URL')
    const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, enableReadyCheck: false, retryStrategy: () => null })
    await redis.connect()
    let cache
    let owners
    try {
      cache = await rebuildRuntimeCache(client, redis)
      const ownerResult = await rewriteOwnerKeys(
        redis,
        plan.ownerPrefixes,
        instanceMap,
        plan.ownerTtlSec,
        true,
        options.deleteUnknownOwnerKeys,
        statePath('owner-keys-backup.ndjson'),
      )
      owners = ownerResult.report
      if (ownerResult.error !== undefined) throw new Error(ownerResult.error)
    } finally {
      await redis.quit().catch(() => undefined)
    }

    const report = {
      at: new Date().toISOString(),
      instanceUpdated,
      digestUpdated,
      runtimeWritten,
      cache,
      owners,
    }
    writeJson(statePath('metadata-report.json'), report)
    console.log(JSON.stringify(report, null, 2))
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  }
}

function ownerTtlSec() {
  const ownerTtl = Number.parseInt(process.env.SANDBOX_OWNER_TTL_SEC ?? '7200', 10)
  const retentionDays = Number.parseInt(process.env.WORKSPACE_RETENTION_DAYS ?? '7', 10)
  const safeOwner = Number.isFinite(ownerTtl) && ownerTtl > 0 ? ownerTtl : 7200
  const safeDays = Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 7
  return Math.max(safeOwner, safeDays * 86_400 + 3_600)
}

async function verify(client) {
  const schema = await inspectSchema(client)
  const instanceMap = loadInstanceMap()
  const problems = []

  const oldInstances = await distinctInstances(client)
  for (const row of oldInstances) {
    const mapped = instanceMap[row.instanceId]
    if (mapped === undefined) {
      problems.push(`instance-map.json 缺少旧实例 ${row.instanceId} 的映射（${row.count} 行）`)
    } else if (mapped !== row.instanceId) {
      problems.push(`sandboxes.instance_id 仍是旧实例 ${row.instanceId}（${row.count} 行）`)
    }
  }

  if (!schema.imageDigest) {
    problems.push('sandboxes.image_digest 列不存在')
  } else {
    const missing = await client.query(
      `SELECT image, COUNT(*)::int AS count FROM sandboxes WHERE image_digest IS NULL GROUP BY image ORDER BY image`,
    )
    if (missing.rows.length > 0) {
      problems.push(`image_digest 仍为 NULL：${missing.rows.map((row) => `${row.image}(${row.count})`).join(', ')}`)
    }
  }

  let runtimeRows = 0
  if (!schema.sandboxRuntimes) {
    problems.push('sandbox_runtimes 表不存在')
  } else {
    const result = await client.query(`SELECT COUNT(*)::int AS count FROM sandbox_runtimes`)
    runtimeRows = result.rows[0]?.count ?? 0
  }

  const redisUrl = (process.env.REDIS_URL ?? '').trim()
  if (redisUrl === '') throw new Error('缺 REDIS_URL')
  const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, enableReadyCheck: false, retryStrategy: () => null })
  await redis.connect()
  let ownerReport
  try {
    const ownerResult = await rewriteOwnerKeys(
      redis,
      [process.env.SANDBOX_OWNER_KEY_PREFIX ?? 'sandbox:owner', process.env.WORKSPACE_OWNER_KEY_PREFIX ?? 'workspace:owner'],
      instanceMap,
      ownerTtlSec(),
      false,
      options.deleteUnknownOwnerKeys,
    )
    ownerReport = ownerResult.report
    if (ownerResult.error !== undefined) problems.push(ownerResult.error)
    if (ownerReport.rewritten > 0) problems.push(`还有 ${ownerReport.rewritten} 个 owner 键指向旧 id（先跑 metadata --apply）`)
    if (ownerReport.unknown.length > 0) problems.push(`有 ${ownerReport.unknown.length} 个 owner 键指向未知旧 id`)
  } finally {
    await redis.quit().catch(() => undefined)
  }

  const report = { at: new Date().toISOString(), schema, oldInstances, runtimeRows, owners: ownerReport, problems }
  writeJson(statePath('verify-report.json'), report)
  console.log(JSON.stringify(report, null, 2))
  if (problems.length > 0) process.exitCode = 1
}

async function rollbackOwners() {
  const backupPath = statePath('owner-keys-backup.ndjson')
  if (!existsSync(backupPath)) throw new Error(`缺 ${backupPath}（只有 apply 真正改过 owner 键时才会生成）`)
  const lines = readFileSync(backupPath, 'utf8').split('\n').filter((line) => line.trim() !== '')
  const redisUrl = (process.env.REDIS_URL ?? '').trim()
  if (redisUrl === '') throw new Error('缺 REDIS_URL')
  const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, enableReadyCheck: false, retryStrategy: () => null })
  await redis.connect()
  let restored = 0
  try {
    for (const line of lines) {
      const entry = JSON.parse(line)
      if (typeof entry.key !== 'string' || typeof entry.value !== 'string') continue
      if (!options.apply) {
        restored += 1
        continue
      }
      const pttl = Number(entry.pttl)
      if (Number.isFinite(pttl) && pttl > 0) await redis.set(entry.key, entry.value, 'PX', pttl)
      else if (pttl === -1) await redis.set(entry.key, entry.value)
      else await redis.del(entry.key)
      restored += 1
    }
  } finally {
    await redis.quit().catch(() => undefined)
  }
  console.log(JSON.stringify({ apply: options.apply, restored, backupPath }, null, 2))
  if (!options.apply) console.log('（干跑：加 --apply 才恢复 owner 键）')
}

const client = await connectPg()
try {
  if (options.mode === 'inspect') await inspect(client)
  else if (options.mode === 'apply') await apply(client)
  else if (options.mode === 'verify') await verify(client)
  else if (options.mode === 'rollback-owners') {
    await client.end().catch(() => undefined)
    await rollbackOwners()
  } else {
    console.error(`未知模式：${options.mode}（inspect / apply / verify）`)
    process.exitCode = 2
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  await client.end().catch(() => undefined)
}