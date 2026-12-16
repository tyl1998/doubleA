#!/usr/bin/env node
/**
 * identity-regression.ts —— P1-25a-1「共享契约 + 身份与新注册键」的**无 Redis / 无 Docker / 无网络**自证
 *
 * 跑法：`pnpm --filter @doubulea/backend identity:regression`
 *      （= `node --import tsx scripts/identity-regression.ts`；⚠️ 改过 `shared/src` 要先 `pnpm build:shared`）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦-实施计划.md` 的 P1-25a-1（共享契约）/ P1-25a-4（身份与新注册键），
 *      设计稿 §四（身份、注册与路由）、§5.2（release.json）、§5.3（分层与四维 label）、§7.3（构建幂等键）、
 *      §3.3（Host API 硬契约）。
 *
 * ⚠️ 它验的是**纯判据**：键名构造、默认 id、抢注结论、注册值解析、release.json 解析、`inputsHash` 增量判据、
 *    runtime 桶选择、四维 label 复用、构建幂等键。它**验不了**端到端（要真 Redis + 多副本 + 真 host）——
 *    那些按设计稿 §11 留给阶段 b/e 的 `host-api:regression` 与手动验证。
 */

import {
  buildIdempotencyKey,
  buildJobOwner,
  buildLockKey,
  buildJobKey,
  changedProducts,
  classifySandboxCallback,
  isStickySandboxCallback,
  sandboxContainerCallbackPath,
  sandboxInternalCallbackPath,
  SANDBOX_CALLBACK_INTERNAL_PREFIX,
  SANDBOX_CALLBACK_PREFIX,
  computeInputsHashRoot,
  CONTAINER_DIGEST_PATTERN,
  containerDigestSchema,
  CHAT_ACTIVE_KEY_PREFIX,
  chatActiveKey,
  CONTROL_PLANE_DRAIN_KEY_PREFIX,
  CP_INSTANCE_KEY_PREFIX,
  controlPlaneDrainKey,
  cpInstanceKey,
  defaultIdentityId,
  digestDirName,
  digestFromDirName,
  digestKeySegment,
  HOST_API_ROUTES,
  identityClaimVerdict,
  imageRefWithDigest,
  isContainerDigest,
  isControlPlaneRegistrationCurrent,
  isRegisteredId,
  isSandboxHostRegistrationCurrent,
  newControlPlaneRegistration,
  newSandboxHostRegistration,
  parseControlPlaneRegistration,
  parseReleaseManifest,
  parseSandboxHostRegistration,
  readSandboxSpecLabels,
  registrationFresh,
  registrationHeartbeatMs,
  registrationMatchesKey,
  registrationTtlSec,
  RELEASE_BUILDER_PROFILE,
  runtimeCatalogKey,
  SANDBOX_CONTRACTS,
  SANDBOX_HOST_KEY_PREFIX,
  sandboxAgentLabelValue,
  sandboxHostKey,
  sandboxHostMatchesPlatform,
  sandboxOwnerKey,
  sandboxRuntimeBucketId,
  sandboxSpecReusable,
  sandboxSpecToLabels,
  SANDBOX_SPEC_CONTRACT_VERSION,
  SANDBOX_SPEC_LABEL,
  SANDBOX_SPEC_ROLE_VALUE,
  sandboxSpecLabels,
  selectRuntimeForHost,
  sha256HexBytes,
  workspaceOwnerKey,
  type ReleaseManifest,
  type SandboxRuntimeRow,
  type SandboxSpec,
} from '@doubulea/shared'

import {
  claimControlPlaneIdentity,
  identityRegistrationTtlSec,
  stopIdentityHeartbeat,
  workspaceOwnerTtlSec,
} from '../src/sandbox/owner.js'
import { config } from '../src/config.js'
import { ensureRedisConnected } from '../src/infra/redis.js'
import * as shared from '@doubulea/shared'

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
function assert(cond: boolean, message: string): void {
  if (!cond) throw new Error(message)
}
function eq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  assert(a === b, `${label}：期望 ${b}，实际 ${a}`)
}

/** 一个合法的 digest（64 位 hex；测试里只做形状比较，不需要真镜像） */
const dig = (n: number): string => `sha256:${String(n).padStart(64, '0')}`
const D_RT = dig(1)
const D_BASE = dig(2)
const D_TOOLBOX = dig(3)
const D_AGENT = dig(4)
const D_OTHER_BASE = dig(9)
const CID = '11111111-2222-3333-4444-555555555555'

// ───────────────────────────── A 身份与默认 id ─────────────────────────────

console.log('── A 身份与默认 id（shared#identity）──')
it('A1 默认 id 不再是裸 hostname：带 pid 后缀、同进程内稳定', () => {
  const first = defaultIdentityId({ hostname: 'worker-1', suffix: 'pid', pid: 42 })
  const second = defaultIdentityId({ hostname: 'worker-1', suffix: 'pid', pid: 42 })
  eq(first, 'worker-1:p42', '格式 hostname:p<pid>')
  eq(first, second, '同进程稳定')
  assert(first !== 'worker-1', '不能等于裸 hostname（同宿主多副本会静默双 owner）')
})
it('A2 默认 id 的随机形态每次不同，且总长 ≤ 120、合法', () => {
  const a = defaultIdentityId({ hostname: 'w', suffix: 'random' })
  const b = defaultIdentityId({ hostname: 'w', suffix: 'random' })
  assert(a !== b, '随机后缀应不同')
  assert(/^w:r[0-9a-f]{8}$/u.test(a), `随机形态：${a}`)
  const long = defaultIdentityId({ hostname: 'h'.repeat(400), suffix: 'random' })
  assert(long.length <= 120, `超长 hostname 要截断：${long.length}`)
  assert(isRegisteredId(long), '截断后仍要合法')
  assert(/^h{1,110}:r[0-9a-f]{8}$/u.test(long), `超长 hostname 截断后应保留完整后缀：${long.slice(-12)}`)
})
it('A3 身份判据：三种 id 同一口径（非空、无空白、≤120）', () => {
  assert(isRegisteredId('a:p1'), '合法')
  assert(!isRegisteredId(''), '空 ⇒ 不合法')
  assert(!isRegisteredId('a b'), '含空白 ⇒ 不合法')
  assert(!isRegisteredId('x'.repeat(121)) && isRegisteredId('x'.repeat(120)), '长度边界 120')
})

// ───────────────────────────── B 新注册键 ─────────────────────────────

console.log('── B 注册键（P1-25e-3：cp:instance 唯一上游）──')
it('B1 键名逐字对齐设计稿 §四表（+ P1-25e-3 的摘流 / 粘性键）', () => {
  eq(cpInstanceKey('cp-a'), 'cp:instance:cp-a', 'cp:instance')
  eq(controlPlaneDrainKey('cp-a'), 'cp:instance-drain:cp-a', 'cp:instance-drain')
  eq(chatActiveKey(CID), `chat.active:${CID}`, 'chat.active')
  eq(sandboxHostKey('h1'), 'sandbox:host:h1', 'sandbox:host')
  eq(workspaceOwnerKey(CID), `workspace:owner:${CID}`, 'workspace:owner')
  eq(buildJobKey('b1'), 'build:job:b1', 'build:job')
  eq(buildLockKey('k'), 'build:lock:k', 'build:lock')
  eq(runtimeCatalogKey({ variant: 'node22', baseDigest: D_BASE, builderProfileDigest: RELEASE_BUILDER_PROFILE }), `runtime:catalog:node22:${D_BASE.slice(7)}:release`, 'runtime:catalog')
  eq(`${CP_INSTANCE_KEY_PREFIX}:x`, 'cp:instance:x', '前缀常量与构造函数一致')
  eq(`${CONTROL_PLANE_DRAIN_KEY_PREFIX}:x`, 'cp:instance-drain:x', '摘流前缀一致')
  eq(CHAT_ACTIVE_KEY_PREFIX, 'chat.active', '粘性键前缀')
})
it('★ B2 v1 注册表已删除：shared 不再导出 `sandbox:instance` / 摘流键 / 旧解析器', () => {
  for (const name of [
    'SANDBOX_INSTANCE_KEY_PREFIX',
    'sandboxInstanceKey',
    'SANDBOX_DRAIN_KEY_PREFIX',
    'sandboxDrainKey',
    'parseInstanceRegistration',
    'parseInstanceRegistrationWithPort',
    'InstanceRegistration',
  ]) {
    assert(!(name in shared), `shared 仍导出 v1 符号 ${name}`)
  }
  assert(!cpInstanceKey('x').startsWith('sandbox:'), 'cp:instance 不能落进 sandbox: 命名空间')
  assert(sandboxHostKey('x').startsWith('sandbox:host:'), 'sandbox:host 精确前缀')
  assert(!workspaceOwnerKey('x').startsWith('sandbox:owner:'), '与容器目录键不重叠')
})
it('B3 注册键 TTL：3× 心跳；心跳关闭 ⇒ 短 TTL（而不是 0）', () => {
  eq(registrationTtlSec(30), 90, '30s 心跳 ⇒ 90s')
  eq(registrationTtlSec(0), 60, '关闭心跳 ⇒ 短 TTL')
  eq(registrationTtlSec(-5), 60, '负数按关闭处理')
  eq(registrationTtlSec(0.4), 3, '不足 1s 也要有可用 TTL（四舍五入到 1 × 3）')
})
it('B4 控制面 TTL 与工作区 TTL 都是正整数', () => {
  const heartbeat = identityRegistrationTtlSec()
  assert(Number.isInteger(heartbeat) && heartbeat > 0, `TTL 是正整数：${heartbeat}`)
  assert(workspaceOwnerTtlSec() > 0, '工作区 TTL 仍为正')
})

// ───────────────────────────── C 抢注结论 ─────────────────────────────

console.log('── C 抢注与同名自检（owner.ts#claimInstanceIdentity 的纯判据）──')
it('C1 抢到 ⇒ claimed；同宿主 ⇒ takeover；异宿主 ⇒ conflict', () => {
  eq(identityClaimVerdict({ claimed: true, existingHost: undefined, selfHost: 'a' }), 'claimed', '抢到')
  eq(identityClaimVerdict({ claimed: false, existingHost: 'a', selfHost: 'a' }), 'takeover', '同宿主接管')
  eq(identityClaimVerdict({ claimed: false, existingHost: 'b', selfHost: 'a' }), 'conflict', '异宿主拒启')
  eq(identityClaimVerdict({ claimed: false, existingHost: undefined, selfHost: 'a' }), 'conflict', '值不可读也按冲突（不猜）')
})
it('C2 注册值里的 id 必须与键后缀一致（不一致 = 键写坏了 ⇒ 当不在线）', () => {
  assert(registrationMatchesKey('sandbox:host:h1', 'h1', 'sandbox:host'), '一致')
  assert(!registrationMatchesKey('sandbox:host:h1', 'h2', 'sandbox:host'), '不一致')
})

// ───────────────────────────── D 注册值解析 ─────────────────────────────

console.log('── D 注册值解析（cp:instance / sandbox:host）──')
const cpBase = {
  controlPlaneId: 'cp-a',
  advertiseAddr: 'a:13000',
  pid: 7,
  host: 'a',
  ready: true,
  startedAt: 1_000,
}
const hostBase = {
  hostId: 'h1',
  hostApiUrl: 'http://10.0.0.5:19000',
  capacity: { slotsUsed: 1, slotsTotal: 10, queueDepth: 0 },
  runtimes: { node22: D_RT },
  toolbox: { digest: D_TOOLBOX },
  agent: { version: 1, digest: D_AGENT },
  ready: false,
  detail: 'egress-image-missing',
  hostPlatform: 'linux/arm64',
  heartbeatAt: 1_000,
}
it('D1 合法值通过；坏 JSON / 缺字段 / id 类型错 ⇒ undefined（不抛）', () => {
  eq(parseControlPlaneRegistration(JSON.stringify(cpBase))?.controlPlaneId, 'cp-a', 'cp 合法')
  eq(parseControlPlaneRegistration('{not json'), undefined, 'cp 坏 JSON')
  eq(parseControlPlaneRegistration(JSON.stringify({ ...cpBase, pid: 0 })), undefined, 'cp pid 非法')
  eq(parseControlPlaneRegistration(null), undefined, 'cp null')
  const host = parseSandboxHostRegistration(JSON.stringify(hostBase))
  eq(host?.ready, false, 'host ready=false 仍可解析（可见但不可调度）')
  eq(host?.detail, 'egress-image-missing', '降级原因保留')
  eq(parseSandboxHostRegistration(JSON.stringify({ ...hostBase, hostApiUrl: 'not-a-url' })), undefined, 'hostApiUrl 必须是 URL')
  eq(parseSandboxHostRegistration(JSON.stringify({ ...hostBase, capacity: { slotsUsed: 1 } })), undefined, 'capacity 缺字段')
})
it('D2 load 快照可缺（老值 / 采样失败 ⇒ 未知，不作废整条注册值）', () => {
  const noLoad = parseControlPlaneRegistration(JSON.stringify(cpBase))
  eq(noLoad?.load, undefined, '缺 load ⇒ undefined')
  const withLoad = parseControlPlaneRegistration(
    JSON.stringify({ ...cpBase, load: { slotsUsed: 2, slotsTotal: 4, queueDepth: 1, chatInFlight: 2, sampledAt: 5 } }),
  )
  eq(withLoad?.load?.chatInFlight, 2, 'chatInFlight（v1 chatbotInFlight 的 v2 名）')
})

// ───────────────────────────── E release.json ─────────────────────────────

console.log('── E release.json 契约（artifactCatalog）──')
const manifest: ReleaseManifest = {
  release: '2026.11.23-1',
  platforms: ['linux/amd64', 'linux/arm64'],
  platform: { backend: dig(11), gateway: dig(12), frontend: dig(13), sandboxHost: dig(14), sandboxBuilder: dig(15) },
  sandbox: {
    host: dig(16),
    builder: dig(17),
    base: { digest: D_BASE, repo: 'registry.local/doubulea/sandbox-base' },
    toolbox: { digest: D_TOOLBOX },
    agent: { version: 1, seed: dig(18), tools: dig(19) },
  },
  runtimes: { none: D_RT, node22: dig(20) },
  infra: { egress: dig(21), relay: dig(22), dockerCli: dig(23) },
  contracts: { agent: [1], sandboxSpec: 1, hostApi: 9, buildApi: 1 },
  inputsHash: {
    backend: dig(31),
    gateway: dig(32),
    frontend: dig(33),
    sandboxHost: dig(34),
    sandboxBuilder: dig(35),
    base: dig(36),
    toolbox: dig(37),
    agent: dig(38),
  },
}
it('E1 设计稿 §5.2 的形状可解析；未知键被剥离（前向兼容）', () => {
  const parsed = parseReleaseManifest(manifest)
  assert(parsed.ok, `应解析成功：${parsed.ok ? '' : parsed.error}`)
  if (!parsed.ok) return
  eq(parsed.manifest.release, '2026.11.23-1', 'release')
  eq(parsed.manifest.contracts.agent, [1], 'agent 契约是数组')
  const withExtra = parseReleaseManifest({ ...manifest, futureField: 'x' })
  assert(withExtra.ok, '未知键不应让整份 manifest 失败')
})
it('E2 digest-only：tag 形式 / 非 hex 的 digest 一律拒收', () => {
  assert(!isContainerDigest('example/base-image:v1'), 'tag 不是 digest')
  assert(isContainerDigest(dig(1)), '合法 digest')
  assert(CONTAINER_DIGEST_PATTERN.test(dig(0)), '常量与判据同源')
  const bad = parseReleaseManifest({ ...manifest, platform: { ...manifest.platform, backend: 'plain-tag' } })
  assert(!bad.ok, '非法 digest 必须拒收')
  const upper = parseReleaseManifest({ ...manifest, platform: { ...manifest.platform, backend: `sha256:${'A'.repeat(64)}` } })
  assert(!upper.ok, '大写 hex 也不行（口径唯一：小写）')
  eq(containerDigestSchema.safeParse(dig(1)).success, true, 'zod 形态一致')
})
it('E3 引用拼接只给 @digest 形式（不提供 tag 形式）', () => {
  eq(imageRefWithDigest('reg/x', D_BASE), `reg/x@${D_BASE}`, '@digest')
  eq(digestFromDirName(digestDirName(D_BASE)), D_BASE, '目录名互逆')
  eq(digestDirName(D_BASE), D_BASE.slice(7), '目录名只留 hex（Windows 上 : 非法）')
})
it('E4 inputsHash 增量判据：相同 ⇒ 不重建；不同 ⇒ 重建；新增 ⇒ added；首次 ⇒ 全 added', () => {
  const next = manifest.inputsHash
  const same = changedProducts(next, next)
  eq(same.changed, [], 'hash 全同 ⇒ 无变更')
  eq(same.unchanged.length, 8, '全部沿用')
  const one = changedProducts({ ...next, backend: dig(99) }, next)
  eq(one.changed, ['backend'], '只重建 backend')
  eq(changedProducts(undefined, next).added.length, 8, '首次发布 ⇒ 全部新增')
  eq(changedProducts({}, next).added.length, 8, '空对象 ⇒ 全部新增')
})
it('E5 inputsHash 根：路径序不影响结果；内容长度参与哈希（拼接歧义不会撞）', () => {
  const e1 = [
    { path: 'b.sh', content: 'x' },
    { path: 'a.sh', content: 'y' },
  ]
  const e2 = [...e1].reverse()
  eq(computeInputsHashRoot(e1, sha256HexBytes), computeInputsHashRoot(e2, sha256HexBytes), '顺序无关')
  const joined = computeInputsHashRoot([{ path: 'f', content: 'ab' }], sha256HexBytes)
  const split = computeInputsHashRoot(
    [
      { path: 'f', content: 'a' },
      { path: 'f2', content: 'b' },
    ],
    sha256HexBytes,
  )
  assert(joined !== split, '不同目录树不能撞同一个根')
  const base = computeInputsHashRoot([{ path: 'a', content: '1' }], sha256HexBytes)
  assert(/^sha256:[0-9a-f]{64}$/u.test(base), '根是标准 digest 形态')
})

// ───────────────────────────── F runtime 分桶 ─────────────────────────────

console.log('── F runtime catalog 分桶与调度选择 ──')
const rowOf = (over: Partial<SandboxRuntimeRow>): SandboxRuntimeRow => ({
  variant: 'node22',
  baseDigest: D_BASE,
  builderProfileDigest: RELEASE_BUILDER_PROFILE,
  digest: D_RT,
  status: 'current',
  platforms: ['linux/amd64', 'linux/arm64'],
  builtBy: 'release',
  builtAt: 100,
  ...over,
})
const hostQuery = {
  variant: 'node22',
  currentBaseDigest: D_BASE,
  hostProfileDigests: [RELEASE_BUILDER_PROFILE, 'profile-local'],
  hostPlatform: 'linux/arm64',
}
it('F1 桶键 = (variant, baseDigest, profile)：profile 不同 ⇒ 不同桶，互不覆盖', () => {
  const a = sandboxRuntimeBucketId({ variant: 'node22', baseDigest: D_BASE, builderProfileDigest: RELEASE_BUILDER_PROFILE })
  const b = sandboxRuntimeBucketId({ variant: 'node22', baseDigest: D_BASE, builderProfileDigest: 'profile-local' })
  assert(a !== b, '不同 profile 不能同桶')
  eq(digestKeySegment('release'), 'release', '非 digest 的 profile 原样（只替换 :）')
})
it('F2 base 升级 ⇒ 旧桶整体失效（不参与调度）', () => {
  const old = rowOf({ baseDigest: D_OTHER_BASE })
  eq(selectRuntimeForHost([old], hostQuery), undefined, '旧 base 的行不可用')
})
it('F3 release 桶优先于动态桶；同 profile 内取 builtAt 新的', () => {
  const releaseRow = rowOf({ digest: dig(50), builtAt: 100 })
  const dynamicNewer = rowOf({ builderProfileDigest: 'profile-local', digest: dig(51), builtAt: 900 })
  eq(selectRuntimeForHost([dynamicNewer, releaseRow], hostQuery)?.digest, dig(50), 'release 桶优先')
  const a = rowOf({ builderProfileDigest: 'profile-local', digest: dig(52), builtAt: 900 })
  const b = rowOf({ builderProfileDigest: 'profile-local', digest: dig(53), builtAt: 800 })
  eq(selectRuntimeForHost([b, a], { ...hostQuery, hostProfileDigests: ['profile-local'] })?.digest, dig(52), '取 builtAt 新的')
})
it('F4 partial 只覆盖部分平台：平台不匹配的 host 视为未安装；failed / superseded 不参与', () => {
  const partial = rowOf({ status: 'partial', platforms: ['linux/amd64'], digest: dig(60) })
  eq(selectRuntimeForHost([partial], hostQuery), undefined, 'arm64 host 拿不到 amd64-only')
  eq(selectRuntimeForHost([partial], { ...hostQuery, hostPlatform: 'linux/amd64' })?.digest, dig(60), 'amd64 host 可用')
  eq(selectRuntimeForHost([rowOf({ status: 'failed' })], hostQuery), undefined, 'failed')
  eq(selectRuntimeForHost([rowOf({ status: 'superseded' })], hostQuery), undefined, 'superseded')
})
it('F5 host 没有该 profile 的桶 ⇒ undefined（不跨 profile 复用）；并列不同 digest ⇒ 不猜', () => {
  const foreign = rowOf({ builderProfileDigest: 'profile-foreign' })
  eq(selectRuntimeForHost([foreign], hostQuery), undefined, '跨 profile 不复用')
  const tieA = rowOf({ builderProfileDigest: 'profile-local', digest: dig(70), builtAt: 500 })
  const tieB = rowOf({ builderProfileDigest: 'profile-local', digest: dig(71), builtAt: 500 })
  eq(selectRuntimeForHost([tieA, tieB], { ...hostQuery, hostProfileDigests: ['profile-local'] }), undefined, '并列 ⇒ undefined')
  eq(sandboxHostMatchesPlatform(['linux/arm64/v8'], 'linux/arm64'), true, 'arch variant 同族')
  eq(sandboxHostMatchesPlatform(['linux/amd64'], 'linux/arm64'), false, '不同族')
})

// ───────────────────────────── G SandboxSpec 与四维 label ─────────────────────────────

console.log('── G SandboxSpec / label 与四维复用判据 ──')
const spec: SandboxSpec = {
  contractVersion: SANDBOX_SPEC_CONTRACT_VERSION,
  requestId: 'req-1',
  conversationId: CID,
  runtime: 'node22',
  image: { digest: D_RT },
  base: { digest: D_BASE },
  toolbox: { digest: D_TOOLBOX },
  agent: { version: 1, seed: dig(18), tools: dig(19) },
  mounts: [{ source: `/var/lib/doubulea/workspace/${CID}`, target: '/work', readOnly: false }],
  network: { name: 'doubulea-sandbox' },
  limits: { memMb: 2048, cpu: 1.5, pids: 512, tmpfsMb: 256 },
  env: { HTTP_PROXY: 'http://egress:3128' },
  modelId: 'm1',
  startedAt: 1_700_000_000_000,
}
it('G1 契约版本进 SANDBOX_CONTRACTS（release.json.contracts 同源）', () => {
  eq(SANDBOX_CONTRACTS.sandboxSpec, SANDBOX_SPEC_CONTRACT_VERSION, 'sandboxSpec')
  eq(SANDBOX_CONTRACTS.hostApi, 9, 'hostApi（P1-26b：workspaceId 改键）')
  eq(SANDBOX_CONTRACTS.buildApi, 1, 'buildApi')
  eq(SANDBOX_CONTRACTS.agent, [1], 'agent 数组')
  eq(manifest.contracts.sandboxSpec, SANDBOX_CONTRACTS.sandboxSpec, '与样例 manifest 同版本')
})
it('G2 label 单一构造函数：四维 + role + conversation 齐全，agent 标签含 seed 与 tools', () => {
  const labels = sandboxSpecToLabels(spec)
  eq(labels[SANDBOX_SPEC_LABEL.role], SANDBOX_SPEC_ROLE_VALUE, 'role')
  eq(labels[SANDBOX_SPEC_LABEL.conversation], CID, 'conversation')
  eq(labels[SANDBOX_SPEC_LABEL.runtime], 'node22', 'runtime')
  eq(labels[SANDBOX_SPEC_LABEL.image], D_RT, 'image（digest，不是 tag）')
  eq(labels[SANDBOX_SPEC_LABEL.toolbox], D_TOOLBOX, 'toolbox')
  eq(labels[SANDBOX_SPEC_LABEL.agent], sandboxAgentLabelValue(spec.agent), 'agent')
  assert(labels[SANDBOX_SPEC_LABEL.agent]?.includes(dig(18)) === true, 'agent 标签含 seed')
  assert(labels[SANDBOX_SPEC_LABEL.agent]?.includes(dig(19)) === true, 'agent 标签含 tools')
  eq(labels[SANDBOX_SPEC_LABEL.model], 'm1', 'model（不带 = 省略）')
  const noModel = sandboxSpecLabels({ conversationId: CID, startedAt: new Date(1), reuse: { ...readSandboxSpecLabels(labels)!.reuse, modelId: '' } })
  eq(noModel[SANDBOX_SPEC_LABEL.model], undefined, '无 modelId ⇒ 无 model 标签')
})
it('G3 读回 ⇄ 构造是镜像：四维逐字相等，且 startedAt 可读', () => {
  const labels = sandboxSpecToLabels(spec)
  const read = readSandboxSpecLabels(labels)
  assert(read !== undefined, '应读得回')
  eq(read?.conversationId, CID, 'conversation')
  eq(read?.reuse.runtime, 'node22', 'runtime')
  eq(read?.reuse.imageDigest, D_RT, 'image')
  eq(read?.reuse.toolboxDigest, D_TOOLBOX, 'toolbox')
  eq(read?.reuse.agentDigest, sandboxAgentLabelValue(spec.agent), 'agent')
  eq(read?.startedAt, new Date(spec.startedAt).toISOString(), 'startedAt')
})
it('G4 复用判据：全维相等才复用；任一维不同 / 缺 label ⇒ 重建', () => {
  const labels = sandboxSpecToLabels(spec)
  eq(sandboxSpecReusable(labels, spec), true, '全维相等 ⇒ 复用')
  eq(sandboxSpecReusable(labels, { ...spec, runtime: 'python3.12' }), false, 'runtime 变 ⇒ 重建')
  eq(sandboxSpecReusable(labels, { ...spec, image: { digest: dig(80) } }), false, 'image 变 ⇒ 重建')
  eq(sandboxSpecReusable(labels, { ...spec, toolbox: { digest: dig(81) } }), false, 'toolbox 变 ⇒ 重建')
  eq(
    sandboxSpecReusable(labels, { ...spec, agent: { version: 2, seed: dig(18), tools: dig(82) } }),
    false,
    'agent tools 变 ⇒ 重建',
  )
  eq(sandboxSpecReusable(labels, { ...spec, modelId: 'm2' }), false, 'model 变 ⇒ 重建')
  eq(sandboxSpecReusable({ ...labels, [SANDBOX_SPEC_LABEL.model]: undefined as unknown as string }, spec), false, '缺 model label ⇒ 重建')
  eq(sandboxSpecReusable({ ...labels, [SANDBOX_SPEC_LABEL.agent]: undefined as unknown as string }, spec), false, '缺 agent label ⇒ 重建')
  eq(sandboxSpecReusable({ ...labels, [SANDBOX_SPEC_LABEL.role]: 'other' }, spec), false, '不是沙箱容器 ⇒ 不复用')
  eq(sandboxSpecReusable(undefined, spec), false, '没有 label ⇒ 不复用')
})
it('G5 复用判据与请求 id 无关（requestId 不参与归属判定）', () => {
  const labels = sandboxSpecToLabels(spec)
  eq(sandboxSpecReusable(labels, { ...spec, requestId: 'req-999' }), true, 'requestId 不同不影响复用')
})

// ───────────────────────────── H 构建幂等键 ─────────────────────────────

console.log('── H builder 幂等键（§7.3）──')
it('H1 键 = variant|base|context|profile；platform 不在键里', () => {
  const key = buildIdempotencyKey({
    variant: 'node20-python3.12',
    baseDigest: D_BASE,
    buildContextDigest: dig(40),
    builderProfileDigest: 'profile-a',
  })
  eq(key, `node20-python3.12|${D_BASE.slice(7)}|${dig(40).slice(7)}|profile-a`, '四段拼法')
  const same = buildIdempotencyKey({
    variant: 'node20-python3.12',
    baseDigest: D_BASE,
    buildContextDigest: dig(40),
    builderProfileDigest: 'profile-a',
  })
  eq(key, same, '同输入 ⇒ 同键（platform 变化不该影响它，函数本身没有 platform 参数）')
})
it('H2 profile 不同 ⇒ 键不同（不跨 profile 复用 job）；context 变 ⇒ 键不同', () => {
  const base = { variant: 'go1.22', baseDigest: D_BASE, buildContextDigest: dig(41) }
  const a = buildIdempotencyKey({ ...base, builderProfileDigest: 'profile-a' })
  const b = buildIdempotencyKey({ ...base, builderProfileDigest: 'profile-b' })
  assert(a !== b, '不同 profile 不能同键')
  const c = buildIdempotencyKey({ ...base, buildContextDigest: dig(42), builderProfileDigest: 'profile-a' })
  assert(a !== c, '构建上下文变了要新键')
})
it('H3 归属键 = (userId, agentId)；conversationId 不进归属', () => {
  eq(buildJobOwner({ userId: 'u1', agentId: 'a1' }), 'u1|a1', '归属')
  assert(buildJobOwner({ userId: 'u1', agentId: 'a1' }) !== buildJobOwner({ userId: 'u1', agentId: 'a2' }), '不同 Agent 分开')
})
it('H4 Host API 路径表含 §3.3 要求的全部能力（create/attach/exec/workspace/artifacts/capacity/egress/health）', () => {
  const paths = Object.values(HOST_API_ROUTES)
  for (const required of ['create', 'attach', 'exec', 'workspace', 'artifacts', 'capacity', 'egress', 'health']) {
    assert(paths.some((path) => path.includes(required)), `缺能力：${required}`)
  }
  assert(new Set(paths).size === paths.length, '路径不能重复')
})

// ───────────────────────────── I 新注册值构造 + 新鲜度（P1-25a-4）─────────────────────────────

console.log('── I 注册值构造与新鲜度（a-4 新增纯函数）──')
it('I1 注册心跳毫秒与 TTL 同口径（心跳 > 0 时周期 = 1 × 心跳）', () => {
  eq(registrationHeartbeatMs(30), 30_000, '30s ⇒ 30s 周期')
  eq(registrationHeartbeatMs(0), 60_000, '关闭心跳 ⇒ 短兜底 60s')
})
it('I2 新鲜度判据：3× 心跳内算在线；超时 / 缺时刻 / 未来时刻越界 ⇒ 不在线', () => {
  const ttl = registrationTtlSec(30) * 1000 // 90s
  assert(registrationFresh({ heartbeatAt: 1_000_000, now: 1_000_000 + ttl - 1, ttlMs: ttl }), 'TTL 内在线')
  assert(!registrationFresh({ heartbeatAt: 1_000_000, now: 1_000_000 + ttl, ttlMs: ttl }), '恰好到期 ⇒ 不在线')
  assert(!registrationFresh({ heartbeatAt: undefined, now: 1, ttlMs: ttl }), '缺时刻 ⇒ 不在线（不猜）')
  assert(registrationFresh({ heartbeatAt: 2_000, now: 1_000, ttlMs: ttl }), '轻微时钟回拨仍算新鲜')
  assert(!registrationFresh({ heartbeatAt: 1_000_000 + 10 * ttl, now: 1_000_000, ttlMs: ttl }), '越界的未来时刻不永远在线')
})
it('I3 cp / host 注册值构造与解析往返一致；host 新鲜度按 heartbeatAt', () => {
  const cp = newControlPlaneRegistration({ controlPlaneId: 'cp-1', advertiseAddr: 'a:1', pid: 7, host: 'a', ready: true, startedAt: 5_000 })
  const cpBack = parseControlPlaneRegistration(JSON.stringify(cp))
  eq(cpBack?.controlPlaneId, 'cp-1', 'cp 往返')
  assert(isControlPlaneRegistrationCurrent(cpBack, 5_000 + 1_000, 30), 'cp 在线（心跳内）')
  assert(!isControlPlaneRegistrationCurrent(cpBack, 5_000 + 10 * 90_000, 30), 'cp 早已掉线')
  const host = newSandboxHostRegistration({
    hostId: 'h-1',
    hostApiUrl: 'http://h-1:19000',
    capacity: { slotsUsed: 0, slotsTotal: 4, queueDepth: 0 },
    toolbox: { digest: 'toolbox:1' },
    agent: { version: 1, digest: 'agent:1' },
    ready: false,
    detail: 'stage-a-placeholder',
    hostPlatform: 'linux/arm64',
    heartbeatAt: 5_000,
  })
  const hostBack = parseSandboxHostRegistration(JSON.stringify(host))
  eq(hostBack?.detail, 'stage-a-placeholder', 'host 往返（detail 保留）')
  eq(hostBack?.runtimes, {}, '未给 runtimes ⇒ 空对象（已安装集合为空）')
  assert(isSandboxHostRegistrationCurrent(hostBack, 6_000, 30), 'host 在线')
  assert(!isSandboxHostRegistrationCurrent(undefined, 6_000, 30), '缺注册值 ⇒ 不在线')
})
it('I4 新键前缀不落进已删除的 sandbox:instance 命名空间', () => {
  assert(`${SANDBOX_HOST_KEY_PREFIX}:x`.startsWith('sandbox:host:'), 'sandbox:host 精确前缀')
  assert(!`${SANDBOX_HOST_KEY_PREFIX}:x`.startsWith('sandbox:instance:'), '不与旧键重叠')
  assert(`${CP_INSTANCE_KEY_PREFIX}:x`.startsWith('cp:instance:'), 'cp:instance 精确前缀')
})

// ───────────────────────────── K 回调路由分类（P1-25b-5）─────────────────────────────

console.log('── K 回调路由分类（确认类粘性 / 控制信号不粘）──')
it('K1 前缀与内部入口一一对应（`/api/sandbox/x` ⇄ `/internal/sandbox/x`）', () => {
  eq(sandboxInternalCallbackPath('/api/sandbox/mcp/call'), '/internal/sandbox/mcp/call', '容器路径 → 内部入口')
  eq(sandboxInternalCallbackPath('/api/sandbox/workspace/read?x=1'), '/internal/sandbox/workspace/read', '查询串由调用方拼回（本函数只换前缀）')
  eq(sandboxInternalCallbackPath('/api/sandbox'), SANDBOX_CALLBACK_INTERNAL_PREFIX, '根路径')
  eq(sandboxInternalCallbackPath('/api/sandboxx'), undefined, '前缀必须整段匹配（`/api/sandboxx` 不算）')
  eq(sandboxContainerCallbackPath('/internal/sandbox/mcp/call'), '/api/sandbox/mcp/call', '反向往回')
  eq(sandboxContainerCallbackPath('/api/sandbox/mcp/call'), undefined, '不是内部前缀 ⇒ undefined')
  eq(SANDBOX_CALLBACK_PREFIX, '/api/sandbox', '容器路径前缀')
})
it('K2 确认类回调**粘性**（问用户的必须落到持有流的那台）', () => {
  for (const path of ['/api/sandbox/mcp/call', '/api/sandbox/builtin/call']) {
    const dispatch = classifySandboxCallback('POST', path)
    eq(dispatch, { kind: 'sticky', reason: 'confirmation' }, `${path} 必须粘性`)
    assert(isStickySandboxCallback('POST', path), `${path} 的粘性判据为真`)
    assert(isStickySandboxCallback('post', `${path}?x=1`), '方法大小写 / 查询串不影响')
  }
})
it('K3 控制信号**不粘**（Redis 信号，任一副本都能写）', () => {
  for (const path of ['/api/sandbox/stop', '/api/sandbox/steer', '/api/sandbox/confirm', '/api/sandbox/auto-approve']) {
    eq(classifySandboxCallback('POST', path), { kind: 'round-robin', reason: 'control-signal' }, `${path} 不粘`)
    assert(!isStickySandboxCallback('POST', path), `${path} 不是粘性`)
  }
})
it('K4 无状态回调（工具清单 / 工作区 / git 凭据）任选副本', () => {
  for (const path of ['/api/sandbox/mcp/tools', '/api/sandbox/workspace/read', '/api/sandbox/workspace/write', '/api/sandbox/git-credential', '/api/sandbox/unknown']) {
    eq(classifySandboxCallback('POST', path), { kind: 'round-robin', reason: 'stateless' }, `${path} 不粘`)
  }
  eq(classifySandboxCallback('GET', '/api/sandbox/mcp/tools'), { kind: 'round-robin', reason: 'stateless' }, 'GET 一律无状态')
})
it('K5 不是容器回调路径 ⇒ reject（host 不会把任意 URL 转进来）', () => {
  for (const path of ['/api/conversations', '/host/egress/policy', '/internal/sandbox/mcp/call', '/open/v1/chat']) {
    eq(classifySandboxCallback('POST', path).kind, 'reject', `${path} 不是容器回调`)
  }
})
it('K6 粘性清单用的是**工作区外的独立前缀**：不与 `/api/conversations/:id/*` 的粘性混淆', () => {
  // 工作区/会话粘性按会话 id 查目录；回调粘性按 `chat.active.controlPlaneId` 选控制面 —— 两条判据各自独立
  assert(!isStickySandboxCallback('POST', '/api/conversations/abc/chat'), '会话粘性不在本函数里判断')
  assert(isStickySandboxCallback('POST', '/api/sandbox/mcp/call'), '回调粘性由本函数判断')
})

// ───────────────────────────── J 启动抢注（真 Redis，缺则 SKIP）─────────────────────────────

async function identityClaimSuite(): Promise<void> {
  async function ait(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn()
      passed += 1
      console.log(`  [PASS] ${name}`)
    } catch (error) {
      failed += 1
      console.log(`  [FAIL] ${name}`)
      console.log(`         ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  let redisUp = true
  try {
    const redis = await ensureRedisConnected()
    await redis.ping()
  } catch {
    redisUp = false
  }
  if (!redisUp) {
    console.log('  - J* SKIP（Redis 不可达：启动抢注 / 新旧键并存用例跳过；纯判据在 C / I 组已证明）')
    return
  }
  const redis = await ensureRedisConnected()
  const ttl = identityRegistrationTtlSec()

  // 用一个**独有的随机 id** 落在真 redis 上（结束时清理，不污染开发库）
  const cpId = `it-cp-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 8)}`
  const cpKey = cpInstanceKey(cpId)
  await redis.del(cpKey)

  // claim* 读的是 config 里的 id，这里注入同一份 config 对象的字段（浅改 → 用完还原）
  const originalCp = config.sandbox.controlPlaneId
  ;(config.sandbox as { controlPlaneId: string }).controlPlaneId = cpId

  try {
    await ait('J1 cp 首次抢注成功（新键写入）', async () => {
      const firstCp = await claimControlPlaneIdentity({ startupReady: false })
      eq(firstCp.ok, true, 'cp 首次抢注应成功')
      eq(await redis.exists(cpKey), 1, 'cp:instance 键已写入')
    })

    await ait('J2 同宿主重复抢注 ⇒ takeover（不是拒启）', async () => {
      const againCp = await claimControlPlaneIdentity({ startupReady: false })
      eq(againCp.ok, true, 'cp 同宿主再抢注应接管（不是冲突）')
      eq(againCp.ok ? againCp.tookOver : false, true, 'cp 第二次是 takeover')
    })

    await ait('J3 异宿主同名在线 ⇒ conflict（拒启，回报注册原值）', async () => {
      const { hostname } = await import('node:os')
      const current = JSON.parse((await redis.get(cpKey)) ?? '{}') as Record<string, unknown>
      await redis.set(cpKey, JSON.stringify({ ...current, host: `${hostname()}-other` }), 'EX', ttl)
      const conflictCp = await claimControlPlaneIdentity({ startupReady: false })
      eq(conflictCp.ok, false, 'cp 异宿主 ⇒ 冲突（拒启）')
      assert(conflictCp.ok === false && conflictCp.heldBy.length > 0, '冲突时回报非空的 heldBy（注册值原样给出）')
    })

    await ait('J4 cp 注册键与 `sandbox:owner` 互不覆盖（P1-25e-3 的键族边界）', async () => {
      // 把 cp 键恢复成本机可读（J3 把它改成了"异宿主"）
      const { hostname } = await import('node:os')
      const current = JSON.parse((await redis.get(cpKey)) ?? '{}') as Record<string, unknown>
      await redis.set(cpKey, JSON.stringify({ ...current, host: hostname() }), 'EX', ttl)
      const ownerKey = sandboxOwnerKey('sandbox:owner', `it-owner-${Date.now().toString(16)}`)
      await redis.set(ownerKey, JSON.stringify({ instanceId: cpId, at: Date.now() }), 'EX', 60)
      try {
        const keys = await redis.exists(cpKey, ownerKey)
        eq(keys, 2, 'cp 键 + owner 目录键并存（两类职责独立）')
        assert(!ownerKey.startsWith('cp:instance:'), 'owner 目录不落进 cp:instance 命名空间')
      } finally {
        await redis.del(ownerKey)
      }
    })
  } finally {
    ;(config.sandbox as { controlPlaneId: string }).controlPlaneId = originalCp
    await stopIdentityHeartbeat().catch(() => undefined)
    await redis.del(cpKey)
  }
}

await identityClaimSuite()

console.log('')
console.log(`identity-regression：${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
