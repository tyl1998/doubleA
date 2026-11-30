#!/usr/bin/env node
/**
 * runtime-catalog-regression.ts —— P1-25a-3「数据模型」的自证（DB 权威、缓存可重建）
 *
 * 跑法：`pnpm --filter @doubulea/backend runtime-catalog:regression`
 *      （= `node --import tsx scripts/runtime-catalog-regression.ts`；⚠️ 改过 `shared/src` 要先 `pnpm build:shared`）
 *
 * 依赖：**需要 `infra/.env` 里的 DATABASE_URL 可连**（迁移已前滚）；**不需要 Docker / Redis 在线**
 *      —— Redis 用例在连不上时跳过并明确打一行 SKIP（缓存"可重建"的证据正是"读判据不依赖它"）。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2 / `…-实施计划.md` 的 P1-25a-3（验收：迁移可前滚/回滚；
 *      `runtime-catalog:regression`（DB 权威、缓存可重建））。
 *
 * 七组断言：
 *   A. **迁移形状**：`sandboxes.image_digest` 存在且可空；`sandbox_runtimes` 的列 / 唯一索引 / 枚举取值
 *      与 `shared#SANDBOX_RUNTIME_STATUSES` **逐字对齐**；`schema.prisma` 与迁移 SQL 同步（防手改漏文件）。
 *   B. **digest 判据**（纯函数）：`RepoDigests` 挑选（同仓库优先 / 形状过滤 / 不取坏值）、仓库名解析、
 *      短形式只用于文案。
 *   C. **行 ↔ 契约转换**：DB 枚举大小写 ↔ 契约取值；`BigInt` 时刻 ↔ `number`；未知枚举值大声失败。
 *   D. **写入口校验**：`failed` 不带 digest、`current` 必须带 digest 且平台非空、非法 digest 拒收
 *      —— 全部**先于 IO**（不依赖 DB 的用例）。
 *   E. **DB 权威**：真写一个桶（`importRuntimeRows` → 读回 → 同桶覆盖不新增行 → `retireBucket`）。
 *      用**随机 variant + 随机 digest** 落一次真实数据，**结束时清理**（不污染开发库）。
 *   F. **缓存可重建**：`rebuildCacheForBucket` 在 Redis 不可达时只 warn（判据不变）；
 *      Redis 在线时 `runtime:catalog:*` 的键与 `shared#runtimeCatalogKey` 逐字一致，且删掉后读回相同。
 *   G. **调度判据跨来源一致**：`selectRuntimeForHost` 对"从 DB 读出的契约行"给出的结论与直接构造的行一致
 *      （证明"表 → 契约"的转换没有引入语义漂移）。
 *   H. **运行时解析（P1-25c-3）**：变体 → 本机镜像只认已构建的那一份；缺失 ⇒ `undefined`（**不回退**）；
 *      空串 ≡ `none`；`RUNTIME_NOT_READY` 是 `data.code` 子码（不在 `ERROR_CODES`），文案 key 已登记。
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  APP_MESSAGES,
  ERROR_CODES,
  RELEASE_BUILDER_PROFILE,
  runtimeCatalogKey,
  sandboxHostMatchesPlatform,
  SANDBOX_RUNTIME_NOT_READY,
  SANDBOX_RUNTIME_STATUSES,
  SANDBOX_VARIANT_EMPTY,
  sandboxRuntimeBucketId,
  selectRuntimeForHost,
  type SandboxRuntimeBucket,
  type SandboxRuntimeRow,
} from '@doubulea/shared'

import { closePrisma, getPrisma } from '../src/infra/prisma.js'
import { closeRedis, ensureRedisConnected } from '../src/infra/redis.js'
import { imageRepoOf, parseRepoDigest, pickDigestFromRepoDigests, shortDigest } from '../src/sandbox/imageDigest.js'
import { listSandboxRuntimes, resolveSandboxRuntimeImage } from '../src/sandbox/runtimeImages.js'
import {
  buildRuntimeAvailability,
  dynamicRuntimeDigests,
  type RuntimeAvailabilityHost,
} from '../src/sandbox/runtimeAvailability.js'
import {
  importRuntimeRows,
  listRuntimeRows,
  rebuildCacheForBucket,
  readRuntimeRows,
  retireBucket,
  RUNTIME_CATALOG_CACHE_TTL_SEC,
  runtimeRetentionCutoff,
  runtimeRowPrunable,
  toContractRow,
  validateRowForWrite,
  writeRuntimeRow,
  type RuntimeRowWrite,
} from '../src/sandbox/runtimeCatalog.js'
import { artifactKeepFrom } from '../src/sandbox/artifactGc.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCHEMA_PATH = resolve(HERE, '../prisma/schema.prisma')
const MIGRATION_PATH = resolve(HERE, '../prisma/migrations/20261124090000_sandbox_digest_and_runtime_catalog/migration.sql')

let passed = 0
let failed = 0
let skipped = 0

function it(name: string, fn: () => void): void {
  try {
    fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed += 1
    console.log(`  ✗ ${name}`)
    console.log(`      ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function itAsync(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed += 1
    console.log(`  ✗ ${name}`)
    console.log(`      ${error instanceof Error ? error.message : String(error)}`)
  }
}

function assert(cond: boolean, message: string): void {
  if (!cond) throw new Error(message)
}

function eq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  assert(a === b, `${label}：期望 ${b}，实际 ${a}`)
}

/** 形状合法的 digest（只做字段比较，不需要真镜像） */
const dig = (seed: string): string => `sha256:${seed.repeat(64).slice(0, 64)}`
const D_BASE = dig('a')
const D_BASE_OLD = dig('b')
const D_DYNAMIC = dig('c')
const D_RELEASE = dig('d')

// ───────────────────────────── A 迁移形状 ─────────────────────────────

console.log('\n── A 迁移形状（schema.prisma ↔ 迁移 SQL ↔ shared 契约）──')
const schemaText = readFileSync(SCHEMA_PATH, 'utf8')
const migrationText = readFileSync(MIGRATION_PATH, 'utf8')

it('A1 `sandboxes.image_digest` 在 schema 里可空（旧写入路径不受影响）', () => {
  assert(/imageDigest\s+String\?\s+@map\("image_digest"\)/u.test(schemaText), 'schema.prisma 里应有 imageDigest String? @map("image_digest")')
  assert(/ALTER TABLE "sandboxes" ADD COLUMN "image_digest" VARCHAR\(120\)/u.test(migrationText), '迁移应 ADD COLUMN image_digest（可空）')
  assert(!/ADD COLUMN "image_digest"[^;]*NOT NULL/iu.test(migrationText), '迁移不得把新列加成 NOT NULL（存量行全是 NULL）')
})

it('A2 `sandbox_runtimes` 的桶键是唯一索引（每桶一行）', () => {
  const uniqueIdx = /CREATE UNIQUE INDEX "sandbox_runtimes_variant_base_digest_builder_profile_digest_key"\s*\n\s*ON "sandbox_runtimes"\("variant", "base_digest", "builder_profile_digest"\)/u
  assert(uniqueIdx.test(migrationText), '迁移应有 (variant, base_digest, builder_profile_digest) 的唯一索引')
  assert(
    /@@unique\(\[variant, baseDigest, builderProfileDigest\]\)/u.test(schemaText),
    'schema.prisma 的 SandboxRuntime 应有同一组 @@unique',
  )
})

it('A3 枚举取值与 shared#SANDBOX_RUNTIME_STATUSES 逐字对齐', () => {
  const enumBlock = /enum SandboxRuntimeStatus \{([\s\S]*?)\n\}/u.exec(schemaText)
  assert(enumBlock !== null, 'schema.prisma 应有 enum SandboxRuntimeStatus')
  const values = (enumBlock[1] ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('//') && !line.startsWith('@@'))
  eq(values, SANDBOX_RUNTIME_STATUSES.map((status) => status.toUpperCase()), '枚举取值')
  const sqlEnum = /CREATE TYPE "sandbox_runtime_status" AS ENUM \(([^)]*)\)/u.exec(migrationText)
  assert(sqlEnum !== null, '迁移应 CREATE TYPE sandbox_runtime_status')
  const sqlValues = (sqlEnum[1] ?? '').split(',').map((item) => item.trim().replaceAll("'", '').toLowerCase())
  eq(sqlValues, [...SANDBOX_RUNTIME_STATUSES], '迁移枚举取值')
})

it('A4 迁移是纯增量（不删旧列 / 不写数据 / 不碰 SANDBOX_IMAGE）', () => {
  assert(!/\bDROP\s+(COLUMN|TABLE|TYPE)\b/iu.test(migrationText), '本批迁移不得有 DROP（前滚/回滚都是加列加表）')
  assert(!/\b(INSERT\s+INTO|UPDATE\s+)\b/iu.test(migrationText), '本批迁移不得写数据（回填走独立脚本，幂等可重跑）')
  // 注释里提到 SANDBOX_IMAGE 是给人看的说明；判据是"没有改配置的动作"（SET/ALTER 到该变量）
  assert(!/(SET\s+|ALTER\s+DATABASE\s+)[^;]*SANDBOX_IMAGE/u.test(migrationText), '迁移不得改写 SANDBOX_IMAGE 相关配置')
})

it('A5 `image` 列仍保留（tag 审计）且没有默认值', () => {
  assert(/image\s+String\s+@db\.VarChar\(255\)/u.test(schemaText), 'schema 里 image 仍是非空 VARCHAR(255)')
  assert(!/image\s+String\s+@default/u.test(schemaText), 'image 不得有默认值（v2 不再有 tag 回退默认值）')
})

// ───────────────────────────── B digest 判据 ─────────────────────────────

console.log('\n── B digest 判据（RepoDigests → top digest）──')
{
  const sameRepo = `doubulea/sandbox-toolkit@${D_DYNAMIC}`
  const mirror = `registry.local:5000/doubulea/sandbox-toolkit@${D_RELEASE}`
  it('B1 同仓库条目优先（与仓库顺序无关）', () => {
    eq(pickDigestFromRepoDigests([mirror, sameRepo], 'doubulea/sandbox-toolkit'), D_DYNAMIC, '同仓库优先')
    eq(pickDigestFromRepoDigests([sameRepo, mirror], 'doubulea/sandbox-toolkit'), D_DYNAMIC, '同仓库优先（顺序无关）')
  })
  it('B2 没有同名仓库时退回第一条形状合法的', () => {
    eq(pickDigestFromRepoDigests([mirror], 'doubulea/sandbox-toolkit'), D_RELEASE, '其它仓库也算（同镜像内容）')
  })
  it('B3 形状不合法的一律丢掉（不猜）', () => {
    eq(pickDigestFromRepoDigests(['<none>@sha256:zzz', 'no-at-sign', `x@sha256:${'A'.repeat(63)}`]), undefined, '全部不合法 ⇒ undefined')
    eq(pickDigestFromRepoDigests([`repo@sha256:${'A'.repeat(64)}`]), undefined, '大写 hex 不算合法 digest')
    eq(pickDigestFromRepoDigests([`repo@${D_DYNAMIC}`], undefined), D_DYNAMIC, '不指定仓库 ⇒ 第一条合法')
  })
  it('B4 仓库名解析：tag 与 digest 都剥掉，端口不当 tag', () => {
    eq(imageRepoOf('example/toolkit:14'), 'example/toolkit', 'repo:tag')
    eq(imageRepoOf('registry.local:5000/example/toolkit:14'), 'registry.local:5000/example/toolkit', '带端口')
    eq(imageRepoOf(`doubulea/sandbox-toolkit@${D_DYNAMIC}`), 'doubulea/sandbox-toolkit', 'repo@digest')
    eq(imageRepoOf('doubulea/sandbox-toolkit'), 'doubulea/sandbox-toolkit', '裸 repo')
  })
  it('B5 `parseRepoDigest` 保形；短形式只用于文案', () => {
    eq(parseRepoDigest(`repo@${D_DYNAMIC}`), { repo: 'repo', digest: D_DYNAMIC }, '解析为 {repo,digest}')
    eq(parseRepoDigest('repo'), undefined, '无 @ ⇒ undefined')
    assert(shortDigest(D_DYNAMIC).startsWith('sha256:'), '短形式保留前缀')
    assert(shortDigest(D_DYNAMIC).length === 'sha256:'.length + 12, '短形式固定 12 位 hex')
    eq(shortDigest(null), '（无 digest）', '空值文案')
  })
}

// ───────────────────────────── C 行 ↔ 契约 ─────────────────────────────

console.log('\n── C 行 ↔ 契约转换 ──────────────────────────────')
{
  const row = {
    variant: 'python310',
    baseDigest: D_BASE,
    builderProfileDigest: RELEASE_BUILDER_PROFILE,
    digest: D_RELEASE,
    status: 'CURRENT',
    platforms: ['linux/amd64', 'linux/arm64'],
    builtBy: null,
    builtAt: BigInt(1_700_000_000_000),
  }
  it('C1 DB 枚举（大写）→ 契约取值（小写）', () => {
    const contract = toContractRow(row)
    eq(contract.status, 'current', 'CURRENT ⇒ current')
    eq(contract.builtAt, 1_700_000_000_000, 'BigInt ⇒ number')
    assert(!('id' in contract), '契约行不带 DB 主键')
  })
  it('C2 四种状态都能转换', () => {
    for (const status of SANDBOX_RUNTIME_STATUSES) {
      const contract = toContractRow({ ...row, status: status.toUpperCase(), digest: status === 'failed' ? null : D_RELEASE })
      eq(contract.status, status, `${status} 往返`)
    }
  })
  it('C3 未知枚举值大声失败（不同步比静默当 current 好）', () => {
    let threw = false
    try {
      toContractRow({ ...row, status: 'BUILDING' })
    } catch {
      threw = true
    }
    assert(threw, '未知 status 必须抛')
  })
  it('C4 超出安全整数范围的时刻 ⇒ null（不静默截断）', () => {
    eq(toContractRow({ ...row, builtAt: BigInt(Number.MAX_SAFE_INTEGER) + 1n }).builtAt, null, '超范围 ⇒ null')
    eq(toContractRow({ ...row, builtAt: null }).builtAt, null, 'null ⇒ null')
  })
}

// ───────────────────────────── D 写入口校验 ─────────────────────────────

console.log('\n── D 写入口校验（先于 IO）──────────────────────')
{
  const bucket: SandboxRuntimeBucket = { variant: 'python310', baseDigest: D_BASE, builderProfileDigest: 'p1' }
  const base: RuntimeRowWrite = {
    bucket,
    digest: D_DYNAMIC,
    status: 'current',
    platforms: ['linux/amd64'],
    builtBy: 'builder-1',
    builtAt: 1_700_000_000_000,
  }
  it('D1 合法行通过校验', () => {
    validateRowForWrite(base)
    validateRowForWrite({ ...base, status: 'partial' })
    validateRowForWrite({ ...base, status: 'failed', digest: null })
  })
  it('D2 failed 必须不带 digest（别把上次成功的 digest 留在桶里）', () => {
    let threw = false
    try {
      validateRowForWrite({ ...base, status: 'failed' })
    } catch {
      threw = true
    }
    assert(threw, 'failed + digest 必须拒绝')
  })
  it('D3 current/partial 必须带合法 digest 与非空平台', () => {
    const cases: RuntimeRowWrite[] = [
      { ...base, digest: null },
      { ...base, digest: 'sha256:short' },
      { ...base, platforms: [] },
      { ...base, status: 'partial', platforms: [] },
    ]
    for (const item of cases) {
      let threw = false
      try {
        validateRowForWrite(item)
      } catch {
        threw = true
      }
      assert(threw, `应拒绝：${JSON.stringify(item)}`)
    }
  })
  it('D4 superseded 允许保留 digest（GC / 复用判据要用）', () => {
    validateRowForWrite({ ...base, status: 'superseded' })
    validateRowForWrite({ ...base, status: 'superseded', digest: null })
  })
  it('D5 桶键字符串与 shared 口径一致', () => {
    eq(sandboxRuntimeBucketId(bucket), `python310|${D_BASE}|p1`, 'bucketId')
    eq(runtimeCatalogKey(bucket), `runtime:catalog:python310:${D_BASE.slice(7)}:p1`, 'Redis 键')
    assert(RUNTIME_CATALOG_CACHE_TTL_SEC > 0 && RUNTIME_CATALOG_CACHE_TTL_SEC <= 3600, '缓存 TTL 是个短值')
  })
}

// ───────────────────────────── E/F DB 权威 & 缓存可重建 ─────────────────────────────

/** 本轮的测试变体名（带随机段 ⇒ 并发跑两次也不会互相踩；结束时删掉） */
const TEST_VARIANT = `rc-test-${Date.now().toString(36)}`

async function dbTests(): Promise<void> {
  const prisma = getPrisma()
  console.log(`\n── E DB 权威（临时变体 ${TEST_VARIANT}）──────────────`)
  const bucket: SandboxRuntimeBucket = { variant: TEST_VARIANT, baseDigest: D_BASE, builderProfileDigest: 'profile-a' }
  const otherProfile: SandboxRuntimeBucket = { ...bucket, builderProfileDigest: 'profile-b' }

  try {
    await itAsync('E1 首次写入 ⇒ 读回一行（current）', async () => {
      const written = await writeRuntimeRow({
        bucket,
        digest: D_DYNAMIC,
        status: 'current',
        platforms: ['linux/amd64', 'linux/arm64'],
        builtBy: 'builder-1',
        builtAt: 1_700_000_000_000,
      })
      eq(written.status, 'current', '写后状态')
      const rows = await readRuntimeRows(bucket)
      eq(rows.length, 1, '桶内一行')
      eq(rows[0]?.digest, D_DYNAMIC, 'digest')
      eq(rows[0]?.platforms, ['linux/amd64', 'linux/arm64'], '平台数组往返')
      eq(rows[0]?.builtAt, 1_700_000_000_000, 'builtAt 往返')
    })

    await itAsync('E2 同桶再写 ⇒ 就地覆盖（不新增行，仍只有一个 current）', async () => {
      const next = dig('e')
      await writeRuntimeRow({
        bucket,
        digest: next,
        status: 'current',
        platforms: ['linux/amd64'],
        builtBy: 'builder-2',
        builtAt: 1_700_000_100_000,
      })
      const rows = await readRuntimeRows(bucket)
      eq(rows.length, 1, '仍是桶内一行')
      eq(rows[0]?.digest, next, 'digest 被覆盖')
      eq(rows[0]?.builtBy, 'builder-2', 'builtBy 被覆盖')
    })

    await itAsync('E3 不同 profile ⇒ 各占一桶、互不覆盖', async () => {
      await writeRuntimeRow({
        bucket: otherProfile,
        digest: D_RELEASE,
        status: 'current',
        platforms: ['linux/amd64'],
        builtBy: 'builder-3',
        builtAt: 1_700_000_200_000,
      })
      const list = await listRuntimeRows(TEST_VARIANT, D_BASE)
      eq(list.length, 2, '两个 profile 两个桶')
      eq(new Set(list.map((row) => row.builderProfileDigest)), new Set(['profile-a', 'profile-b']), 'profile 集合')
      assert(list.every((row) => row.status === 'current'), '两桶都是 current（同桶唯一，不是同变体唯一）')
    })

    await itAsync('E4 旧 base 的桶不参与调度（base 升级后整体失效）', async () => {
      await writeRuntimeRow({
        bucket: { ...bucket, baseDigest: D_BASE_OLD },
        digest: dig('f'),
        status: 'current',
        platforms: ['linux/amd64'],
        builtBy: 'builder-1',
        builtAt: 1_700_000_300_000,
      })
      // 候选集 = 当前 base 下的全部桶（调度器只读这一批）；旧 base 的行**不进来**
      const current = await listRuntimeRows(TEST_VARIANT, D_BASE)
      const old = await listRuntimeRows(TEST_VARIANT, D_BASE_OLD)
      eq(old.map((row) => row.baseDigest), [D_BASE_OLD], '旧 base 的行仍在表里（供复用/GC）')
      assert(
        current.every((row) => row.baseDigest === D_BASE),
        '当前 base 的查询不得带出旧 base 的行',
      )
      const picked = selectRuntimeForHost(current, {
        variant: TEST_VARIANT,
        currentBaseDigest: D_BASE,
        hostProfileDigests: ['profile-a', 'profile-b'],
        hostPlatform: 'linux/amd64',
      })
      eq(picked?.baseDigest, D_BASE, '只在新 base 里选')
      // 旧 base 的行**混进来**也不会被选中（selectRuntimeForHost 的第一条规则就是按 currentBaseDigest 丢）
      const mixed = selectRuntimeForHost([...current, ...old], {
        variant: TEST_VARIANT,
        currentBaseDigest: D_BASE,
        hostProfileDigests: ['profile-a'],
        hostPlatform: 'linux/amd64',
      })
      eq(mixed?.baseDigest, D_BASE, '旧 base 的行被 currentBaseDigest 丢掉')
    })

    await itAsync('E5 `retireBucket` 把生效行标成 superseded（GC 仍看得到它）', async () => {
      const retired = await retireBucket(otherProfile)
      assert(retired, '应有一行被失效')
      const rows = await readRuntimeRows(otherProfile)
      eq(rows[0]?.status, 'superseded', '状态已改')
      eq(rows[0]?.digest, D_RELEASE, 'digest 保留（复用判据要用）')
      eq(await retireBucket(otherProfile), false, '重复失效 ⇒ 幂等 false')
      const picked = selectRuntimeForHost(rows, {
        variant: TEST_VARIANT,
        currentBaseDigest: D_BASE,
        hostProfileDigests: ['profile-b'],
        hostPlatform: 'linux/amd64',
      })
      eq(picked, undefined, 'superseded 不参与调度')
    })

    await itAsync('E6 `importRuntimeRows` 单行失败不中断其它行', async () => {
      const goodBucket: SandboxRuntimeBucket = { ...bucket, builderProfileDigest: 'profile-import' }
      const result = await importRuntimeRows([
        { bucket: goodBucket, digest: dig('1'), status: 'current', platforms: ['linux/amd64'], builtBy: 'release', builtAt: 1 },
        // 非法行（current 无 digest）⇒ 只它失败
        { bucket: { ...bucket, builderProfileDigest: 'profile-bad' }, digest: null, status: 'current', platforms: ['linux/amd64'], builtBy: null, builtAt: 1 },
      ])
      eq(result.written, 1, '好行写入')
      eq(result.failed.length, 1, '坏行记失败')
      assert(result.failed[0]?.bucket.includes('profile-bad'), '失败明细带桶键')
    })

    console.log('\n── F 缓存可重建 ──────────────────────────────')
    await itAsync('F1 `rebuildCacheForBucket` 不改变 DB 判据（Redis 挂了也只是缓存丢）', async () => {
      const before = await readRuntimeRows(bucket)
      const rebuilt = await rebuildCacheForBucket(bucket)
      eq(rebuilt, before, '重建前后一致')
    })

    let redisUp = false
    try {
      const redis = await ensureRedisConnected()
      await redis.ping()
      redisUp = true
    } catch {
      redisUp = false
    }
    if (!redisUp) {
      skipped += 1
      console.log('  - F2 SKIP（Redis 不可达：缓存视图用例跳过；判据本身在上一条已证明不依赖它）')
      console.log('  - F3 SKIP（同上）')
    } else {
      await itAsync('F2 缓存键/值与 shared#runtimeCatalogKey 一致', async () => {
        await rebuildCacheForBucket(bucket)
        const redis = await ensureRedisConnected()
        const raw = await redis.get(runtimeCatalogKey(bucket))
        assert(raw !== null, '桶的缓存键应存在')
        const cached = JSON.parse(raw) as SandboxRuntimeRow[]
        eq(cached.length, 1, '缓存是 0/1 元素数组')
        eq(cached[0]?.digest, (await readRuntimeRows(bucket))[0]?.digest, '缓存与 DB 同位')
      })
      await itAsync('F3 删掉缓存 ⇒ 从 DB 重建出完全相同的内容', async () => {
        const redis = await ensureRedisConnected()
        const expected = await readRuntimeRows(bucket)
        await redis.del(runtimeCatalogKey(bucket))
        eq(await readRuntimeRows(bucket), expected, '读判据不依赖缓存')
        await rebuildCacheForBucket(bucket)
        const raw = await redis.get(runtimeCatalogKey(bucket))
        eq(JSON.parse(raw ?? '[]'), expected, '重建后与 DB 一致')
      })
    }
  } finally {
    // 清理：删掉本轮写入的全部行（只删 TEST_VARIANT 的，绝不碰真实变体）
    const removed = await prisma.sandboxRuntime.deleteMany({ where: { variant: TEST_VARIANT } })
    console.log(`  （清理：删除临时变体 ${TEST_VARIANT} 共 ${String(removed.count)} 行）`)
  }
}

// ───────────────────────────── G 调度判据跨来源一致 ─────────────────────────────

function schedulingTests(): void {
  console.log('\n── G 调度判据（表 → 契约 无语义漂移）──────────────')
  const rows: SandboxRuntimeRow[] = [
    {
      variant: 'python310',
      baseDigest: D_BASE,
      builderProfileDigest: 'profile-a',
      digest: D_DYNAMIC,
      status: 'current',
      platforms: ['linux/amd64'],
      builtBy: 'builder-1',
      builtAt: 2,
    },
    {
      variant: 'python310',
      baseDigest: D_BASE,
      builderProfileDigest: RELEASE_BUILDER_PROFILE,
      digest: D_RELEASE,
      status: 'current',
      platforms: ['linux/amd64'],
      builtBy: 'release',
      builtAt: 1,
    },
  ]
  it('G1 release 桶优先于更新的动态桶', () => {
    const picked = selectRuntimeForHost(rows, {
      variant: 'python310',
      currentBaseDigest: D_BASE,
      hostProfileDigests: ['profile-a', RELEASE_BUILDER_PROFILE],
      hostPlatform: 'linux/amd64',
    })
    eq(picked?.digest, D_RELEASE, 'release 桶优先')
  })
  it('G2 host 不可达 release profile ⇒ 只在动态桶里找', () => {
    const picked = selectRuntimeForHost(rows, {
      variant: 'python310',
      currentBaseDigest: D_BASE,
      hostProfileDigests: ['profile-a'],
      hostPlatform: 'linux/amd64',
    })
    eq(picked?.digest, D_DYNAMIC, '动态桶')
  })
  it('G4 `sandboxHostMatchesPlatform` 把 arm64 与 arm64/v8 视为同族（manifest 覆盖判据）', () => {
    assert(sandboxHostMatchesPlatform(['linux/amd64', 'linux/arm64'], 'linux/arm64/v8'), 'arm64/v8 被 arm64 覆盖')
    assert(!sandboxHostMatchesPlatform(['linux/amd64'], 'linux/arm64/v8'), 'arm64 不在覆盖内')
  })
  it('G3 partial 只算给平台匹配的 host', () => {
    const partial: SandboxRuntimeRow[] = [{ ...rows[0]!, status: 'partial', platforms: ['linux/arm64'] }]
    eq(
      selectRuntimeForHost(partial, {
        variant: 'python310',
        currentBaseDigest: D_BASE,
        hostProfileDigests: ['profile-a'],
        hostPlatform: 'linux/amd64',
      }),
      undefined,
      '平台不匹配 ⇒ 未就绪',
    )
    // ⚠️ 契约层的 `platforms.includes(hostPlatform)` 是**逐字比较**（不带 variant 归一）；
    //    "arm64 与 arm64/v8 同族"的判据在 `sandboxHostMatchesPlatform`（host 是否被 manifest 覆盖），
    //    这里断言的是：host 上报的平台**与行里写的逐字相同**才命中。
    eq(
      selectRuntimeForHost(partial, {
        variant: 'python310',
        currentBaseDigest: D_BASE,
        hostProfileDigests: ['profile-a'],
        hostPlatform: 'linux/arm64',
      })?.digest,
      D_DYNAMIC,
      '平台逐字匹配 ⇒ 命中',
    )
  })
}

// ───────────────────────────── H 运行时解析（P1-25c-3 去静默回退）─────────────────────────────

function runtimeResolutionTests(): void {
  console.log('\n── H 运行时解析（P1-25c-3 去静默回退）──────────────')
  const repo = 'doubulea/sandbox-runtime'
  const runtimes = listSandboxRuntimes(
    [
      `${repo}:python3.12-v9`,
      `${repo}:python3.12-v10`,
      `${repo}:node22-v4`,
      `${repo}:none-v3`,
      `registry.local:5000/${repo}:python3.12-v11`,
      `${repo}:bad-tag`,
      'other/repo:python3.12-v99',
    ],
    repo,
  )
  it('H1 每个 id 只留层版本最大的一份（跨层版本去重；别的仓库不算）', () => {
    eq(runtimes.map((item) => item.id), ['node22', 'none', 'python3.12'], 'id 集合与排序')
    eq(runtimes.find((item) => item.id === 'python3.12')?.image, `${repo}:python3.12-v10`, '取最大 -v 版本')
    eq(runtimes.find((item) => item.id === 'none')?.image, `${repo}:none-v3`, 'none 是显式变体')
  })
  it('H2 已就绪的变体按 id 取到镜像', () => {
    eq(resolveSandboxRuntimeImage('python3.12', runtimes), `${repo}:python3.12-v10`, '已知变体')
    eq(resolveSandboxRuntimeImage('  python3.12  ', runtimes), `${repo}:python3.12-v10`, '首尾空白不改变匹配')
  })
  it('H3 未构建的变体 ⇒ `undefined`（不静默回退 `SANDBOX_IMAGE` / none）', () => {
    eq(resolveSandboxRuntimeImage('python3.13', runtimes), undefined, '没有该变体')
    eq(resolveSandboxRuntimeImage('python3.13', []), undefined, '本机一个运行时都没有')
  })
  it('H4 空串与 `none` 是同一变体（都命中 none 镜像）', () => {
    const noneImage = `${repo}:none-v3`
    eq(resolveSandboxRuntimeImage('', runtimes), noneImage, '空串 ⇒ none')
    eq(resolveSandboxRuntimeImage(SANDBOX_VARIANT_EMPTY, runtimes), noneImage, 'none ⇒ none')
    eq(resolveSandboxRuntimeImage('', runtimes.filter((item) => item.id !== 'none')), undefined, '连 none 都没构建 ⇒ 未就绪')
  })
  it('H5 `RUNTIME_NOT_READY` 是 `data.code` 子码，不在封闭的 `ERROR_CODES` 里', () => {
    eq(SANDBOX_RUNTIME_NOT_READY, 'RUNTIME_NOT_READY', '子码字面量')
    assert(!(ERROR_CODES as readonly string[]).includes(SANDBOX_RUNTIME_NOT_READY), '子码不得进 ERROR_CODES')
  })
  it('H6 `app.m357` 登记了变体占位参数（zh/en 齐平由 verify:i18n 守）', () => {
    const entry = Object.values(APP_MESSAGES).find((item) => item.key === 'app.m357')
    assert(entry !== undefined, 'APP_MESSAGES 应有 app.m357')
    eq(entry?.names, ['p0'], '占位参数')
  })
}

// ───────────────────────────── I 环境目录（P1-25c-4 选择即构建）─────────────────────────────

const row = (extra: Partial<SandboxRuntimeRow> = {}): SandboxRuntimeRow => ({
  variant: 'python3.12',
  baseDigest: D_BASE,
  builderProfileDigest: 'profile-a',
  digest: D_DYNAMIC,
  status: 'current',
  platforms: ['linux/amd64'],
  builtBy: 'tester',
  builtAt: 1,
  ...extra,
})
const host = (extra: Partial<RuntimeAvailabilityHost> = {}): RuntimeAvailabilityHost => ({
  hostId: 'h1',
  current: true,
  ready: true,
  drained: false,
  hostPlatform: 'linux/amd64',
  toolboxDigest: D_RELEASE,
  agentVersion: 3,
  agentDigest: D_RELEASE,
  runtimes: { 'python3.12': D_DYNAMIC },
  ...extra,
})

function environmentCatalogTests(): void {
  console.log('\n── I 环境目录（P1-25c-4 选择即构建）────────────────')
  const baseInput = {
    manifestRuntimes: { none: D_RELEASE, node22: D_RELEASE },
    platforms: ['linux/amd64'],
    toolboxDigest: D_RELEASE,
    agentVersion: 3,
    agentDigest: D_RELEASE,
    currentBaseDigest: D_BASE,
    dynamicRows: [] as SandboxRuntimeRow[],
    buildable: true,
    repo: 'doubulea/sandbox-runtime',
  }
  it('I1 只有「可调度 host 已装同 digest」才算 installed（未就绪 / 摘流 / digest 不符都不算）', () => {
    const view = buildRuntimeAvailability({
      ...baseInput,
      hosts: [
        host({ hostId: 'ok', runtimes: { node22: D_RELEASE } }),
        host({ hostId: 'not-ready', ready: false, runtimes: { node22: D_RELEASE } }),
        host({ hostId: 'drained', drained: true, runtimes: { node22: D_RELEASE } }),
        host({ hostId: 'stale-digest', runtimes: { node22: D_DYNAMIC } }),
        host({ hostId: 'artifact-mismatch', toolboxDigest: D_BASE, runtimes: { node22: D_RELEASE } }),
      ],
    })
    const node = view.catalog.find((item) => item.id === 'node22')
    eq(node?.installed, true, '至少一台可用')
    eq(node?.hosts, ['ok'], '只列真正可调度的 host')
    eq(node?.image, `doubulea/sandbox-runtime@${D_RELEASE}`, 'digest-only 引用')
    eq(view.installed.map((item) => item.id), ['node22'], 'installed 集合')
  })
  it('★ I2 未安装 + builder 在线 ⇒ 仍出现在 catalog，标可构建（不伪装成已就绪）', () => {
    const view = buildRuntimeAvailability({ ...baseInput, hosts: [] })
    const node = view.catalog.find((item) => item.id === 'node22')
    eq(node?.installed, false, '未安装')
    eq(node?.buildable, true, '有 builder')
    eq(node?.image, null, '未安装没有镜像 ref')
    eq(view.installed, [], 'installed 为空')
  })
  it('★ I3 没有在线 builder ⇒ 未安装项 buildable=false（前端据此禁用）', () => {
    const view = buildRuntimeAvailability({ ...baseInput, buildable: false, hosts: [] })
    eq(view.catalog.find((item) => item.id === 'node22')?.buildable, false, '不可构建')
  })
  it('★ I4 动态桶只认本 base 的 current，且 digest 唯一才列入', () => {
    const unique = dynamicRuntimeDigests([row(), row({ builderProfileDigest: 'profile-b' })], D_BASE)
    eq(unique.get('python3.12'), D_DYNAMIC, '同 digest 的两个 profile 视为唯一')
    eq(dynamicRuntimeDigests([row({ baseDigest: D_BASE_OLD })], D_BASE).size, 0, '旧 base 不算')
    eq(dynamicRuntimeDigests([row({ status: 'superseded' })], D_BASE).size, 0, 'superseded 不算')
    eq(dynamicRuntimeDigests([row(), row({ digest: D_RELEASE })], D_BASE).size, 0, '两个不同 digest ⇒ 不猜')
  })
  it('★ I5 动态变体补进目录；manifest 已有的变体不被动态桶覆盖（release 优先）', () => {
    const view = buildRuntimeAvailability({
      ...baseInput,
      dynamicRows: [row(), row({ variant: 'node22', digest: D_DYNAMIC })],
      hosts: [],
    })
    const ids = view.catalog.map((item) => item.id)
    assert(ids.includes('python3.12'), '动态变体应出现')
    eq(view.catalog.find((item) => item.id === 'node22')?.source, 'release', 'manifest 优先')
    eq(view.catalog.find((item) => item.id === 'python3.12')?.source, 'dynamic', '动态来源')
  })
  it('★ I6 空环境（none）不进目录（选择器有独立的空环境入口）', () => {
    const view = buildRuntimeAvailability({ ...baseInput, hosts: [host({ runtimes: { none: D_RELEASE } })] })
    assert(!view.catalog.some((item) => item.id === SANDBOX_VARIANT_EMPTY), 'none 不应重复列出')
  })
}

// ───────────────────────────── J 制品 GC（P1-25f-1）─────────────────────────────

function artifactGcTests(): void {
  console.log('\n── J 制品 GC 存活集与保留期（P1-25f-1）──')
  const row = (overrides: Partial<SandboxRuntimeRow> = {}): SandboxRuntimeRow => ({
    variant: 'node22',
    baseDigest: D_BASE,
    builderProfileDigest: RELEASE_BUILDER_PROFILE,
    digest: D_DYNAMIC,
    status: 'current',
    platforms: ['linux/amd64'],
    builtBy: 'builder-a',
    builtAt: 1,
    ...overrides,
  })
  it('J1 存活集 = manifest 基线 + 本 base 的 current/partial 动态桶', () => {
    const D_PARTIAL = dig('e')
    const D_OLD_BASE = dig('f')
    const keep = artifactKeepFrom({
      manifest: { runtimes: { none: D_RELEASE }, sandbox: { toolbox: { digest: D_BASE }, agent: { version: 1, seed: D_BASE, tools: D_DYNAMIC } } },
      rows: [
        row(),
        row({ variant: 'python3.12', digest: D_PARTIAL, status: 'partial', platforms: ['linux/arm64'] }),
        row({ variant: 'stale', digest: D_OLD_BASE, status: 'superseded' }),
        row({ variant: 'failed', digest: null, status: 'failed' }),
        row({ variant: 'old-base', baseDigest: D_BASE_OLD, digest: D_OLD_BASE }),
      ],
      currentBaseDigest: D_BASE,
    })
    assert(keep.runtimes.includes(D_RELEASE), 'manifest 基线要在存活集里')
    assert(keep.runtimes.includes(D_DYNAMIC), 'current 动态桶要在存活集里')
    assert(keep.runtimes.includes(D_PARTIAL), 'partial 桶要在存活集里（按平台匹配由 host 决定，不提前删）')
    assert(!keep.runtimes.includes(D_OLD_BASE), 'superseded / 旧 base 行不进存活集')
    assert(keep.toolbox.includes(D_BASE), 'toolbox 基线要在存活集里')
    assert(keep.agent.includes(D_DYNAMIC), 'agent tools 基线要在存活集里')
  })
  it('J2 旧 base / superseded / failed 不因“看起来像动态桶”而进存活集', () => {
    const keep = artifactKeepFrom({
      manifest: undefined,
      rows: [
        row({ variant: 'old-base', baseDigest: D_BASE_OLD, digest: dig('1') }),
        row({ variant: 'old', digest: dig('2'), status: 'superseded' }),
        row({ variant: 'failed', digest: null, status: 'failed' }),
      ],
      currentBaseDigest: D_BASE,
    })
    eq(keep.runtimes, [], '没有 manifest 时只认本 base 的 current/partial；旧 base / 失效行不进存活集')
  })
  it('J3 保留期边界：严格小于截止时刻才可清（status 只认 superseded / failed）', () => {
    const now = 1_700_000_000_000
    const retentionMs = 14 * 24 * 60 * 60 * 1000
    eq(runtimeRetentionCutoff(now, retentionMs), now - retentionMs, '截止时刻 = now - retention')
    assert(runtimeRowPrunable({ status: 'superseded', updatedAt: now - retentionMs - 1, now, retentionMs }), '早于截止 ⇒ 可清')
    assert(!runtimeRowPrunable({ status: 'superseded', updatedAt: now - retentionMs, now, retentionMs }), '恰好等于截止 ⇒ 保留')
    assert(!runtimeRowPrunable({ status: 'current', updatedAt: 0, now, retentionMs }), 'current 永不清')
    assert(!runtimeRowPrunable({ status: 'partial', updatedAt: 0, now, retentionMs }), 'partial 永不清')
    assert(runtimeRowPrunable({ status: 'failed', updatedAt: 0, now, retentionMs }), 'failed 到期可清')
  })
}

// ───────────────────────────── main ─────────────────────────────

async function main(): Promise<void> {
  schedulingTests()
  runtimeResolutionTests()
  environmentCatalogTests()
  artifactGcTests()
  let dbReady = true
  try {
    await getPrisma().$queryRaw`SELECT 1`
  } catch (error) {
    dbReady = false
    failed += 1
    console.log(`\n✗ 数据库不可达（需要 infra/.env 的 DATABASE_URL）：${error instanceof Error ? error.message : String(error)}`)
  }
  if (dbReady) await dbTests()

  await closePrisma()
  await closeRedis().catch(() => undefined)
  console.log(
    `\n${failed === 0 ? '✅' : '❌'} runtime-catalog-regression：${String(passed)} 通过 / ${String(failed)} 失败${skipped > 0 ? ` / ${String(skipped)} 跳过` : ''}`,
  )
  process.exit(failed === 0 ? 0 : 1)
}

await main()
