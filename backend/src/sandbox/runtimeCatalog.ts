/**
 * 运行时目录（runtime catalog）—— **DB 是唯一权威**，Redis 只是它的缓存视图（P1-25a-3）。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2（分桶 / status / base 升级失效 / release 桶优先）
 *      与 §四（`runtime:catalog:{variant}:{baseDigest}:{profileDigest}` 的键）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三条口径（写在这里，因为它们是本模块存在的全部理由）
 * ─────────────────────────────────────────────────────────────────────
 *   ① **写入口只此一处**（`writeRuntimeRow` / `retireBucket` / `importRuntimeRows`）：同 `token.ts` /
 *      `owner.ts` 的纪律。调度器、管理页、迁移脚本都读，但谁都不直接 `prisma.sandboxRuntime.*`。
 *   ② **缓存可重建**：Redis 丢了不影响任何判据 —— 每次读都是"先读 DB，再同步缓存"，
 *      缓存只用来给管理页 / 排障一个稳定视图（`runtime-catalog:regression` 断言"清空缓存后读到的行不变"）。
 *   ③ **表的形状与判据来自 `shared`**：`sandboxRuntimeRowSchema` / `sandboxRuntimeBucketId` /
 *      `selectRuntimeForHost` 都在 `shared/src/artifactCatalog.ts`（host / builder / 前端读同一份）。
 *      本模块只做"库行 ↔ 契约行"的转换（DB 枚举 `CURRENT` ↔ 契约 `current`、`BigInt` ↔ `number`）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么状态是**就地更新**而不是"插新行再改旧行"
 * ─────────────────────────────────────────────────────────────────────
 * 桶键 `(variant, baseDigest, builderProfileDigest)` 上有唯一索引 ⇒ 一个桶一行。
 * "每桶最多一个 current" 因此不是靠额外约束，而是靠"这一行只有一个 `status` 列"这个形状本身。
 * 旧 digest 要不要保留成 `SUPERSEDED` 是**调用方的策略**（GC / 容器复用判据需要它时保留），
 * 但**表里不会同时出现同桶的两个 current** —— 这正是设计稿 §5.2 的硬要求。
 */

import {
  isContainerDigest,
  runtimeCatalogKey,
  sandboxRuntimeBucketId,
  type SandboxRuntimeBucket,
  type SandboxRuntimeRow,
  type SandboxRuntimeStatus as ContractRuntimeStatus,
} from '@doubulea/shared'

import { getLogger } from '../infra/logger.js'
import { getPrisma } from '../infra/prisma.js'
import { ensureRedisConnected } from '../infra/redis.js'

/**
 * Redis 缓存的 TTL（秒）。刻意**很短**：它是"排障用的稳定视图"，不是调度判据 ——
 * 读路径每次都回 DB，缓存过期只是让排障时看到的东西偶尔需要重读一次。
 */
const CACHE_TTL_SEC = 300

/** DB 枚举 → 契约取值（两边逐字对齐，但大小写不同；转换只在这里做一次） */
const DB_TO_CONTRACT: Readonly<Record<string, ContractRuntimeStatus>> = {
  CURRENT: 'current',
  PARTIAL: 'partial',
  FAILED: 'failed',
  SUPERSEDED: 'superseded',
}

/** 契约取值 → DB 枚举 */
const CONTRACT_TO_DB = {
  current: 'CURRENT',
  partial: 'PARTIAL',
  failed: 'FAILED',
  superseded: 'SUPERSEDED',
} as const

// ───────────────────────────── 行 ↔ 契约 ─────────────────────────────

/** Prisma 行形状（只取本模块用到的列；不引生成类型，避免 `prisma generate` 未跑时脚本无法加载） */
interface RuntimeRowShape {
  variant: string
  baseDigest: string
  builderProfileDigest: string
  digest: string | null
  status: string
  platforms: string[]
  builtBy: string | null
  builtAt: bigint | null
}

/** Prisma 行 → 契约行（`sandboxRuntimeRowSchema` 的同形对象） */
export function toContractRow(row: RuntimeRowShape): SandboxRuntimeRow {
  const status = DB_TO_CONTRACT[row.status]
  if (status === undefined) {
    // 枚举只有四个值（迁移里建的）；出现别的值说明 schema 与代码不同步 —— 大声失败比静默当 current 好
    throw new Error(`sandbox_runtimes.status 取值不在契约内：${row.status}（迁移与 shared 契约已不同步）`)
  }
  return {
    variant: row.variant,
    baseDigest: row.baseDigest,
    builderProfileDigest: row.builderProfileDigest,
    digest: row.digest,
    status,
    platforms: row.platforms,
    builtBy: row.builtBy,
    builtAt: row.builtAt === null ? null : safeNumber(row.builtAt),
  }
}

/** `BigInt`（epoch ms）→ `number`；超出安全整数范围 ⇒ `null`（宁可"没有时刻"，也不静默截断） */
function safeNumber(value: bigint): number | null {
  const asNumber = Number(value)
  return Number.isSafeInteger(asNumber) ? asNumber : null
}

// ───────────────────────────── 读 ─────────────────────────────

/**
 * 读某个桶（`variant + baseDigest + builderProfileDigest`）的全部行 —— 一个桶只有一行，用数组形态
 * 是为了与"一次读多个桶"的调用点共用形状。
 */
export async function readRuntimeRows(bucket: SandboxRuntimeBucket): Promise<SandboxRuntimeRow[]> {
  const rows = await getPrisma().sandboxRuntime.findMany({
    where: {
      variant: bucket.variant,
      baseDigest: bucket.baseDigest,
      builderProfileDigest: bucket.builderProfileDigest,
    },
  })
  return rows.map(toContractRow)
}

/** 读某变体在某 base 下的**全部桶**（调度候选集；`selectRuntimeForHost` 的输入） */
export async function listRuntimeRows(variant: string, baseDigest: string): Promise<SandboxRuntimeRow[]> {
  const rows = await getPrisma().sandboxRuntime.findMany({ where: { variant, baseDigest } })
  return rows.map(toContractRow)
}

/** 读某个桶的**那一行**（没有 ⇒ `undefined`；写失败行前判断"是否已有可用 digest"用） */
export async function readRuntimeRow(bucket: SandboxRuntimeBucket): Promise<SandboxRuntimeRow | undefined> {
  const row = await getPrisma().sandboxRuntime.findUnique({
    where: {
      variant_baseDigest_builderProfileDigest: {
        variant: bucket.variant,
        baseDigest: bucket.baseDigest,
        builderProfileDigest: bucket.builderProfileDigest,
      },
    },
  })
  return row === null ? undefined : toContractRow(row)
}

/** 读全表（管理页 / 排障；行数按"变体 × base × profile"的量级，不分页） */
export async function listAllRuntimeRows(): Promise<SandboxRuntimeRow[]> {
  const rows = await getPrisma().sandboxRuntime.findMany({ orderBy: [{ variant: 'asc' }, { baseDigest: 'asc' }] })
  return rows.map(toContractRow)
}

// ───────────────────────────── 写 ─────────────────────────────

/** 一次写行的输入（`digest` 与 `status` 的搭配由 {@link validateRowForWrite} 判定） */
export interface RuntimeRowWrite {
  bucket: SandboxRuntimeBucket
  digest: string | null
  status: ContractRuntimeStatus
  platforms: string[]
  builtBy: string | null
  builtAt: number | null
}

/**
 * 写一行（**唯一写入口**）。桶键已存在 ⇒ **就地覆盖**（同桶不可能出现两个 current）。
 *
 * 校验（先于任何 IO，失败抛 `Error` —— 这里是内部契约，不是用户输入，不需要 `AppError`）：
 *   · `status=current` / `partial` ⇒ 必须有合法 digest，且 `platforms` 非空；
 *   · `status=failed` ⇒ `digest` 必须为空（失败时登记"没有镜像"这一事实，别把上次成功的 digest 留在桶里）；
 *   · `status=superseded` ⇒ 允许保留原 digest（GC 与已在跑的容器复用判据要用）。
 *
 * @returns 写后的契约行
 */
export async function writeRuntimeRow(input: RuntimeRowWrite): Promise<SandboxRuntimeRow> {
  validateRowForWrite(input)
  const prisma = getPrisma()
  const data = {
    digest: input.digest,
    status: CONTRACT_TO_DB[input.status],
    platforms: [...input.platforms],
    builtBy: input.builtBy,
    builtAt: input.builtAt === null ? null : BigInt(Math.trunc(input.builtAt)),
  }
  const row = await prisma.sandboxRuntime.upsert({
    where: {
      variant_baseDigest_builderProfileDigest: {
        variant: input.bucket.variant,
        baseDigest: input.bucket.baseDigest,
        builderProfileDigest: input.bucket.builderProfileDigest,
      },
    },
    create: {
      variant: input.bucket.variant,
      baseDigest: input.bucket.baseDigest,
      builderProfileDigest: input.bucket.builderProfileDigest,
      ...data,
    },
    update: data,
  })
  const contract = toContractRow(row)
  await syncCacheForBucket(input.bucket, [contract])
  return contract
}

/** 写前校验（也导出给回归逐条核对文案/判据） */
export function validateRowForWrite(input: RuntimeRowWrite): void {
  const bucketId = sandboxRuntimeBucketId(input.bucket)
  if (input.status === 'failed') {
    if (input.digest !== null) throw new Error(`status=failed 的行不能带 digest（桶 ${bucketId}）`)
    return
  }
  // `superseded` 允许 **digest 为空**：base 升级把整桶失效时，本就没有"后来那个 digest"；
  // 它不参与调度（`selectRuntimeForHost` 丢掉 superseded），空值只是"这份已不作数"。
  if (input.status === 'superseded' && input.digest === null) return
  if (input.digest === null) throw new Error(`status=${input.status} 必须带 digest（桶 ${bucketId}）`)
  if (!isContainerDigest(input.digest)) throw new Error(`digest 形状不合法：${input.digest}（桶 ${bucketId}）`)
  if (input.platforms.length === 0) throw new Error(`status=${input.status} 必须至少声明一个平台（桶 ${bucketId}）`)
}

/**
 * 把一个桶的**生效行**标记为失效（base 升级 / 同桶换 digest 后不再参与调度）。
 *
 * `status=superseded` 而不是删除：GC 与"已在跑的容器复用判据"要靠它知道"这份 digest 曾经合法"。
 * 桶不存在 ⇒ `false`（幂等：重复失效不算错误）。
 */
export async function retireBucket(bucket: SandboxRuntimeBucket): Promise<boolean> {
  const result = await getPrisma().sandboxRuntime.updateMany({
    where: {
      variant: bucket.variant,
      baseDigest: bucket.baseDigest,
      builderProfileDigest: bucket.builderProfileDigest,
      status: { not: 'SUPERSEDED' },
    },
    data: { status: 'SUPERSEDED' },
  })
  if (result.count > 0) await syncCacheForBucket(bucket, await readRuntimeRows(bucket))
  return result.count > 0
}

/**
 * base 升级：把**不属于当前 base** 的全部桶标记为 `superseded`（P1-25c-2；设计稿 §5.2）。
 *
 * 为什么是"标记"而不是删除：已在跑的容器仍可能引用旧 digest，GC 与复用判据要靠 `superseded`
 * 知道"这份曾经合法"。调度侧 `selectRuntimeForHost` 本来就会丢掉 `superseded`，所以这一步
 * 只让"旧桶失效"这件事在 DB 里**显式可见**，不是新的调度判据。
 *
 * 幂等：没有旧桶 ⇒ `0`；重复调用不会改已 `superseded` 的行。
 */
export async function retireStaleBaseBuckets(currentBaseDigest: string): Promise<number> {
  const prisma = getPrisma()
  const stale = await prisma.sandboxRuntime.findMany({
    where: { baseDigest: { not: currentBaseDigest }, status: { not: 'SUPERSEDED' } },
    select: { variant: true, baseDigest: true, builderProfileDigest: true },
    distinct: ['variant', 'baseDigest', 'builderProfileDigest'],
  })
  if (stale.length === 0) return 0
  const result = await prisma.sandboxRuntime.updateMany({
    where: { baseDigest: { not: currentBaseDigest }, status: { not: 'SUPERSEDED' } },
    data: { status: 'SUPERSEDED' },
  })
  for (const bucket of stale) {
    await syncCacheForBucket(bucket, await readRuntimeRows(bucket))
  }
  return result.count
}

/** GC 的保留期截止时刻（epoch ms；`now - retentionMs`）—— 纯函数，回归可直接核对边界 */
export function runtimeRetentionCutoff(now: number, retentionMs: number): number {
  return now - Math.max(0, Math.trunc(retentionMs))
}

/** 一行是否已过保留期（纯判据；DB 删除用同一组 status + `updated_at < cutoff`） */
export function runtimeRowPrunable(input: {
  status: ContractRuntimeStatus
  updatedAt: number
  now: number
  retentionMs: number
}): boolean {
  if (input.status !== 'superseded' && input.status !== 'failed') return false
  return input.updatedAt < runtimeRetentionCutoff(input.now, input.retentionMs)
}

/**
 * 删除过期的 `superseded` / `failed` 行（P1-25f-1「失效桶清理」）。
 *
 * 为什么按 `updatedAt` 而不是 `builtAt`：一条桶可能先 `current` 后来被 `retireBucket` 标成
 * `superseded`（`builtAt` 还是几周前），保留期应从"它不再作数"的那一刻算起。`failed` 行同理，
 * `updatedAt` 是最后写入时刻。
 *
 * ⚠️ 只删 DB 行，不删镜像：镜像回收由 host 按引用计数做（控制面看不到别的 host 上的容器）。
 *    行删掉后该 digest 不再进存活集，下一轮 host GC 才会真正回收。
 */
export async function pruneRuntimeRows(input: {
  now: number
  retentionMs: number
}): Promise<{ removed: number; buckets: SandboxRuntimeBucket[] }> {
  const cutoff = new Date(runtimeRetentionCutoff(input.now, input.retentionMs))
  const stale = await getPrisma().sandboxRuntime.findMany({
    where: { status: { in: ['SUPERSEDED', 'FAILED'] }, updatedAt: { lt: cutoff } },
    select: { variant: true, baseDigest: true, builderProfileDigest: true },
  })
  if (stale.length === 0) return { removed: 0, buckets: [] }
  const removed = await getPrisma().sandboxRuntime.deleteMany({
    where: { status: { in: ['SUPERSEDED', 'FAILED'] }, updatedAt: { lt: cutoff } },
  })
  for (const bucket of stale) {
    await syncCacheForBucket(bucket, [])
  }
  return { removed: removed.count, buckets: stale }
}

/**
 * 批量导入（一次性迁移 / 基线 runtime 落库用；`P1-25e-2` 的元数据迁移步骤会调它）。
 *
 * 逐行 upsert，单行失败**不中断**（迁移期最怕"第 3 行坏了、前两行也没写成"），
 * 返回 `failed` 明细由调用方决定是否重跑。
 */
export async function importRuntimeRows(
  rows: readonly RuntimeRowWrite[],
): Promise<{ written: number; failed: { bucket: string; error: string }[] }> {
  let written = 0
  const failed: { bucket: string; error: string }[] = []
  for (const row of rows) {
    try {
      await writeRuntimeRow(row)
      written += 1
    } catch (error) {
      failed.push({
        bucket: sandboxRuntimeBucketId(row.bucket),
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return { written, failed }
}

// ───────────────────────────── 缓存（可重建）─────────────────────────────

/**
 * 把某个桶的**当前行**同步到 Redis（`runtime:catalog:{variant}:{base}:{profile}`）。
 *
 * ⚠️ 缓存里存的是契约行的 JSON 数组（同桶永远 0 或 1 个元素）。**写 DB 成功后才写缓存**，
 *    且失败只 warn —— 缓存是可重建的视图，不能因为它挂了就把一次成功的构建判成失败。
 */
export async function syncCacheForBucket(bucket: SandboxRuntimeBucket, rows: readonly SandboxRuntimeRow[]): Promise<void> {
  try {
    const redis = await ensureRedisConnected()
    const key = runtimeCatalogKey(bucket)
    if (rows.length === 0) {
      await redis.del(key)
      return
    }
    await redis.set(key, JSON.stringify(rows), 'EX', CACHE_TTL_SEC)
  } catch (error) {
    getLogger().warn({ err: error, bucket: sandboxRuntimeBucketId(bucket) }, 'runtime catalog 缓存同步失败（DB 已写入，缓存可重建）')
  }
}

/**
 * 从 DB **重建**某个桶的缓存（`runtime-catalog:regression` 用它证明"缓存丢了不影响判据"；
 * 运维也可以用 `pnpm --filter @doubulea/backend runtime-catalog:rebuild`）。
 */
export async function rebuildCacheForBucket(bucket: SandboxRuntimeBucket): Promise<SandboxRuntimeRow[]> {
  const rows = await readRuntimeRows(bucket)
  await syncCacheForBucket(bucket, rows)
  return rows
}

/** 缓存 TTL（给回归断言用：必须 > 0 且远小于"会话寿命"量级） */
export const RUNTIME_CATALOG_CACHE_TTL_SEC = CACHE_TTL_SEC
