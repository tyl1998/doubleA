#!/usr/bin/env node
/**
 * runtime-build-regression.ts —— P1-25c-2「控制面编排」的自证（**无 DB / 无 Docker / 无网络**）
 *
 * 跑法：`pnpm --filter @doubulea/backend runtime-build:regression`
 *      （= `node --import tsx scripts/runtime-build-regression.ts`；⚠️ 改过 `shared/src` 要先 `pnpm build:shared`）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦-实施计划.md` P1-25c-2
 *      与 `子方案/沙箱制品与部署解耦.md` §7.2 / §7.3 / §5.2。
 *
 * 六组断言：
 *   A. **候选选择**：全平台覆盖 > 子集、缺 `buildContextDigest` 的老 builder 被过滤、同 variant 偏好、
 *      无交集 ⇒ 空、排序稳定（builderId 字典序）。
 *   B. **幂等键**：`builderProfileDigest` / `buildContextDigest` / `baseDigest` 进键；`platform` 不进键。
 *   C. **DB 行 → 前端快照**：状态映射（QUEUED/RUNNING → running）、`instanceId=null`（Global）、
 *      时长、镜像引用、`partial` 桶判定。
 *   D. **builder 客户端签名**：与 builder 的验签算法逐字一致（共享 `canonicalHostRequest`）、
 *      路径模板替换、配置目标解析（单台 / 多台 / 非法）。
 *   E. **迁移形状**：`build_jobs` 列 / 唯一索引 / 枚举与 `schema.prisma` 同步。
 *   F. **V1 兼容**：`interpretBuildLine` 仍是纯函数（nodeBootstrap 还在用）；阶段表包含 builder 的 push。
 */

import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildIdempotencyKey,
  canonicalHostRequest,
  HOST_SIGNATURE_ALGORITHM,
  readHostEnvelopeHeaders,
  SANDBOX_BUILD_PHASE_KEY,
  SANDBOX_BUILD_PHASE_LABELS,
  SANDBOX_BUILD_PHASES,
  translate,
  type BuilderJobSnapshot,
} from '@doubulea/shared'

import { parseSandboxBuilderTargets } from '../src/config.js'
import { buildJobPath, signBuilderRequest } from '../src/sandbox/builderClient.js'
import {
  buildJobSnapshotOf,
  interpretBuildLine,
  rankBuilderCandidates,
  runtimeStatusOf,
  SANDBOX_BUILD_PHASE_ORDER,
  toBuilderCandidate,
  type BuildJobRow,
  type BuilderCandidate,
} from '../src/sandbox/runtimeBuild.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCHEMA_PATH = resolve(HERE, '../prisma/schema.prisma')
const MIGRATION_PATH = resolve(HERE, '../prisma/migrations/20261124120000_build_jobs/migration.sql')

let passed = 0
let failed = 0
function it(name: string, fn: () => void): void {
  try {
    fn()
    passed += 1
    console.log(`  [PASS] ${name}`)
  } catch (error) {
    failed += 1
    console.log(`  [FAIL] ${name}`)
    console.log(`         ${error instanceof Error ? error.message : String(error)}`)
  }
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${message}\n    实际 ${a}\n    期望 ${e}`)
}

const dig = (seed: string): string => `sha256:${seed.repeat(64).slice(0, 64)}`
const BASE = dig('a')
const CTX = dig('b')
const PROFILE = 'profile-1'

function candidate(overrides: Partial<BuilderCandidate> & { builderId: string }): BuilderCandidate {
  return {
    builderUrl: `http://builder.test:7400`,
    profileDigest: PROFILE,
    buildContextDigest: CTX,
    platforms: ['linux/amd64', 'linux/arm64'],
    maxConcurrency: 2,
    running: 0,
    queued: 0,
    ...overrides,
  }
}

function snapshotFixture(overrides: Partial<BuilderJobSnapshot> = {}): BuilderJobSnapshot {
  return {
    contractVersion: 1,
    buildId: 'bld_1',
    idempotencyKey: 'k',
    builderId: 'b1',
    variant: 'node22',
    state: 'running',
    phase: 'language',
    detail: null,
    progress: 0.4,
    logTail: 'tail',
    digest: null,
    platforms: [],
    partial: false,
    error: null,
    startedAt: 1_000,
    finishedAt: null,
    ...overrides,
  }
}

function rowFixture(overrides: Partial<BuildJobRow> = {}): BuildJobRow {
  return {
    id: 'job-1',
    userId: 'u1',
    agentId: 'a1',
    conversationId: null,
    originInstanceId: 'cp-1',
    variant: 'node22',
    label: 'Node.js 22',
    components: [{ language: 'node', version: '22' }],
    idempotencyKey: 'key',
    baseDigest: BASE,
    buildContextDigest: CTX,
    builderProfileDigest: PROFILE,
    platforms: ['linux/amd64', 'linux/arm64'],
    builderId: 'b1',
    builderJobId: 'bld_1',
    status: 'RUNNING',
    phase: 'language',
    detail: null,
    progress: 0.4,
    logTail: 'tail',
    error: null,
    imageDigest: null,
    platformsCovered: [],
    partial: false,
    startedAt: 1_000n,
    finishedAt: null,
    ...overrides,
  }
}

console.log('runtime-build-regression —— 控制面构建编排（P1-25c-2）\n')

// ───────────────────────── A 候选选择 ─────────────────────────
console.log('── A 选 builder（设计稿 §7.3）──')
it('A1 全平台覆盖优先于只覆盖子集（即使后者队列更短）', () => {
  const ranked = rankBuilderCandidates(
    [
      candidate({ builderId: 'partial', platforms: ['linux/amd64'], queued: 0 }),
      candidate({ builderId: 'full', platforms: ['linux/amd64', 'linux/arm64'], queued: 5 }),
    ],
    ['linux/amd64', 'linux/arm64'],
  )
  assertEqual(ranked.map((item) => item.candidate.builderId), ['full', 'partial'], '顺序')
  assertEqual(ranked[0]?.partial, false, 'full 不是 partial')
  assertEqual(ranked[1]?.missingPlatforms, ['linux/arm64'], 'partial 缺平台')
})

it('A2 没有 buildContextDigest 的老 builder 被过滤（算不出幂等键）', () => {
  const ranked = rankBuilderCandidates(
    [
      candidate({ builderId: 'old', buildContextDigest: undefined }),
      candidate({ builderId: 'new' }),
    ],
    ['linux/amd64'],
  )
  assertEqual(ranked.map((item) => item.candidate.builderId), ['new'], '只留 new')
})

it('A3 同 variant 偏好上次的 builder（其余条件相同时）', () => {
  const ranked = rankBuilderCandidates(
    [candidate({ builderId: 'aaa' }), candidate({ builderId: 'bbb' })],
    ['linux/amd64'],
    'bbb',
  )
  assertEqual(ranked[0]?.candidate.builderId, 'bbb', '偏好 bbb')
})

it('A4 平台无交集 ⇒ 空（控制面报错，不发给 builder 换 409）', () => {
  const ranked = rankBuilderCandidates(
    [candidate({ builderId: 'b1', platforms: ['linux/arm64'] })],
    ['linux/amd64'],
  )
  assertEqual(ranked, [], '无交集')
})

it('A5 arm64 ≡ arm64/v8（与 host 同一平台口径）；排序按负载 / 队深 / id 稳定', () => {
  const ranked = rankBuilderCandidates(
    [
      candidate({ builderId: 'c', platforms: ['linux/arm64/v8'], running: 1, maxConcurrency: 2 }),
      candidate({ builderId: 'a', platforms: ['linux/arm64'], running: 1, maxConcurrency: 2 }),
      candidate({ builderId: 'b', platforms: ['linux/arm64'], queued: 1, maxConcurrency: 2 }),
    ],
    ['linux/arm64/v8'],
  )
  assertEqual(ranked.map((item) => item.candidate.builderId), ['a', 'c', 'b'], '排序')
})

it('A6 capabilities → 候选（平台 / profile / 上下文摘要都原样）', () => {
  const built = toBuilderCandidate({
    builderId: 'b1',
    builderUrl: 'http://b1:7400',
    capabilities: {
      contractVersion: 1,
      builderId: 'b1',
      version: '0.1',
      profileDigest: 'p',
      buildContextDigest: CTX,
      platforms: ['linux/amd64'],
      maxConcurrency: 1,
      running: 0,
      queued: 2,
    },
  })
  assertEqual(built.profileDigest, 'p', 'profile')
  assertEqual(built.buildContextDigest, CTX, 'context')
  assertEqual(built.queued, 2, '队列')
})

// ───────────────────────── B 幂等键 ─────────────────────────
console.log('\n── B 幂等键（platform 不进键）──')
const KEY = buildIdempotencyKey({ variant: 'node22', baseDigest: BASE, buildContextDigest: CTX, builderProfileDigest: PROFILE })
it('B1 variant / base / context / profile 四段都在键里', () => {
  assert(KEY.startsWith('node22|'), 'variant 段')
  assert(KEY.includes(BASE.slice('sha256:'.length)), 'base 段')
  assert(KEY.includes(CTX.slice('sha256:'.length)), 'context 段')
  assert(KEY.endsWith(`|${PROFILE}`), 'profile 段')
})
it('B2 profile / context / base 任一不同 ⇒ 不同键（不跨台复用）', () => {
  assert(KEY !== buildIdempotencyKey({ variant: 'node22', baseDigest: BASE, buildContextDigest: CTX, builderProfileDigest: 'profile-2' }), 'profile')
  assert(KEY !== buildIdempotencyKey({ variant: 'node22', baseDigest: BASE, buildContextDigest: dig('c'), builderProfileDigest: PROFILE }), 'context')
  assert(KEY !== buildIdempotencyKey({ variant: 'node22', baseDigest: dig('d'), buildContextDigest: CTX, builderProfileDigest: PROFILE }), 'base')
})
it('B3 平台覆盖不进键（整体重建，不是新 key）', () => {
  const again = buildIdempotencyKey({ variant: 'node22', baseDigest: BASE, buildContextDigest: CTX, builderProfileDigest: PROFILE })
  assertEqual(again, KEY, '同键')
})

// ───────────────────────── C DB 行 → 前端快照 ─────────────────────────
console.log('\n── C 任务快照（DB 权威 / Global）──')
it('C1 QUEUED / RUNNING 都映射成 running；instanceId = null（任务不钉在进程上）', () => {
  for (const status of ['QUEUED', 'RUNNING']) {
    const snapshot = buildJobSnapshotOf(rowFixture({ status }))
    assertEqual(snapshot.status, 'running', status)
    assertEqual(snapshot.instanceId, null, 'instanceId')
  }
})
it('C2 终态 / 时长 / 日志尾 / 镜像引用', () => {
  const snapshot = buildJobSnapshotOf(
    rowFixture({ status: 'SUCCEEDED', imageDigest: dig('e'), startedAt: 1_000n, finishedAt: 4_000n, progress: 1 }),
    9_999,
  )
  assertEqual(snapshot.status, 'succeeded', 'status')
  assertEqual(snapshot.durationMs, 3_000, 'duration')
  assertEqual(snapshot.image?.endsWith(`@${dig('e')}`), true, 'repo@digest')
  assertEqual(snapshot.log, 'tail', '日志尾')
})
it('C3 未知 phase 回退 queued（不把坏值透给前端）', () => {
  assertEqual(buildJobSnapshotOf(rowFixture({ phase: 'wat' })).phase, 'queued', 'fallback')
})
it('C4 builder 的 push 阶段可直接透传（前端已有文案）', () => {
  assertEqual(buildJobSnapshotOf(rowFixture({ status: 'RUNNING', phase: 'push' })).phase, 'push', 'push')
})
it('C5 partial / 空平台 ⇒ 只登记 partial 桶；全平台 ⇒ current', () => {
  assertEqual(runtimeStatusOf(snapshotFixture({ state: 'succeeded', partial: true, platforms: ['linux/amd64'] })), 'partial', 'partial')
  assertEqual(runtimeStatusOf(snapshotFixture({ state: 'succeeded', platforms: [] })), 'partial', '空平台')
  assertEqual(
    runtimeStatusOf(snapshotFixture({ state: 'succeeded', platforms: ['linux/amd64', 'linux/arm64'] })),
    'current',
    'current',
  )
})

// ───────────────────────── D 签名与配置 ─────────────────────────
console.log('\n── D builder 客户端（签名 / 路径 / 配置）──')
it('D1 签名与 builder 的验签算法逐字一致（共享 canonicalHostRequest）', () => {
  const headers = signBuilderRequest({
    secret: 'secret',
    builderId: 'b1',
    method: 'POST',
    path: '/builder/build/runtime',
    body: '{"a":1}',
    now: 1_000,
    nonce: 'n1',
    requestId: 'r1',
  })
  const envelope = readHostEnvelopeHeaders(headers)
  assertEqual(envelope.hostId, 'b1', 'x-host-id')
  assertEqual(envelope.timestamp, '1000', 'timestamp')
  const expected = createHmac('sha256', 'secret')
    .update(
      canonicalHostRequest({
        method: 'POST',
        path: '/builder/build/runtime',
        timestamp: '1000',
        nonce: 'n1',
        requestId: 'r1',
        body: '{"a":1}',
      }),
      'utf8',
    )
    .digest('hex')
  assertEqual(envelope.signature, expected, 'signature')
  assert(canonicalHostRequest({ method: 'POST', path: '/', timestamp: '1', nonce: 'n', requestId: 'r', body: '' }).startsWith(HOST_SIGNATURE_ALGORITHM), '算法行')
})
it('D2 路径模板只替换 :id 并做 URL 编码', () => {
  assertEqual(buildJobPath('/builder/build/jobs/:id', 'bld_1'), '/builder/build/jobs/bld_1', '普通')
  assertEqual(buildJobPath('/builder/build/jobs/:id/logs', 'a/b'), '/builder/build/jobs/a%2Fb/logs', '编码')
})
it('D3 单台 / 多台 / 非法目标', () => {
  assertEqual(parseSandboxBuilderTargets(undefined, 'b1', 'http://b1:7400/'), [{ builderId: 'b1', builderUrl: 'http://b1:7400' }], '单台')
  assertEqual(
    parseSandboxBuilderTargets('b1@http://b1:7400,b2@https://b2.internal:7500/path', undefined, undefined),
    [
      { builderId: 'b1', builderUrl: 'http://b1:7400' },
      { builderId: 'b2', builderUrl: 'https://b2.internal:7500/path' },
    ],
    '多台',
  )
  for (const bad of ['b1', '@http://x', 'b1@ftp://x', 'b1@http://x?y=1', 'a@http://x,a@http://y']) {
    let threw = false
    try {
      parseSandboxBuilderTargets(bad, undefined, undefined)
    } catch {
      threw = true
    }
    assert(threw, `应拒绝：${bad}`)
  }
  assertEqual(parseSandboxBuilderTargets(undefined, 'b1', undefined), [], '缺 URL ⇒ 无目标')
})

// ───────────────────────── E 迁移形状 ─────────────────────────
console.log('\n── E 迁移形状（schema.prisma ↔ migration.sql）──')
const schemaText = readFileSync(SCHEMA_PATH, 'utf8')
const migrationText = readFileSync(MIGRATION_PATH, 'utf8')
it('E1 build_jobs 表 / 枚举 / 唯一幂等键 / 归属索引都在迁移里', () => {
  assert(/CREATE TYPE "build_job_status"/u.test(migrationText), '枚举')
  assert(/CREATE TABLE "build_jobs"/u.test(migrationText), '表')
  assert(/CREATE UNIQUE INDEX "build_jobs_idempotency_key_key" ON "build_jobs"\("idempotency_key"\)/u.test(migrationText), '幂等键唯一')
  assert(/CREATE INDEX "build_jobs_user_id_agent_id_idx" ON "build_jobs"\("user_id", "agent_id"\)/u.test(migrationText), '归属索引')
  assert(/CREATE INDEX "build_jobs_builder_id_builder_job_id_idx"/u.test(migrationText), 'builder job 反查')
})
it('E2 schema.prisma 与迁移同步（列名 / 默认值 / @@unique / @@map）', () => {
  assert(/model BuildJob\s*\{/u.test(schemaText), 'model BuildJob')
  assert(/idempotencyKey\s+String\s+@unique\s+@map\("idempotency_key"\)/u.test(schemaText), 'idempotencyKey')
  assert(/logTail\s+String\s+@default\(""\) @map\("log_tail"\)/u.test(schemaText), 'logTail')
  assert(/status\s+BuildJobStatus @default\(QUEUED\)/u.test(schemaText), 'status 默认')
  assert(/@@index\(\[userId, agentId\]\)/u.test(schemaText), '归属索引')
  assert(/@@map\("build_jobs"\)/u.test(schemaText), '表名')
  assert(/enum BuildJobStatus\s*\{[\s\S]*QUEUED[\s\S]*RUNNING[\s\S]*SUCCEEDED[\s\S]*FAILED[\s\S]*CANCELED/u.test(schemaText), '枚举取值')
})

// ───────────────────────── F V1 兼容 ─────────────────────────
console.log('\n── F V1 兼容（nodeBootstrap 的构建输出解析仍在）──')
it('F1 interpretBuildLine 仍是纯函数（认不出的行不猜）', () => {
  assertEqual(interpretBuildLine('some random build chatter'), {}, '空')
  assertEqual(interpretBuildLine('#5 [2/5] RUN apt-get update').phase, 'apt', 'apt')
  assertEqual(interpretBuildLine('Step 3/6 : RUN echo hi').progress, 0.1 + 0.75 * (3 / 6), '进度')
})
it('F2 旧 docker 阶段顺序保留（queued → … → done，不含 push）', () => {
  assertEqual(SANDBOX_BUILD_PHASE_ORDER, ['queued', 'preparing', 'apt', 'language', 'verifying', 'done'], '顺序')
})
it('F3 阶段表包含 push，且每个阶段都有 zh / en 文案', () => {
  assert(SANDBOX_BUILD_PHASES.includes('push'), 'push')
  for (const phase of SANDBOX_BUILD_PHASES) {
    assert(typeof SANDBOX_BUILD_PHASE_LABELS[phase] === 'string' && SANDBOX_BUILD_PHASE_LABELS[phase] !== '', `缺 ${phase} 中文`)
    assertEqual(translate('zh', SANDBOX_BUILD_PHASE_KEY[phase]), SANDBOX_BUILD_PHASE_LABELS[phase], `${phase} zh`)
    assert(!/[\u4e00-\u9fff]/u.test(translate('en', SANDBOX_BUILD_PHASE_KEY[phase])), `${phase} en`)
  }
})

console.log(`\nruntime-build-regression：${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exit(1)