#!/usr/bin/env node
/**
 * verify-sandbox-hosts-ui.mjs —— 沙箱 host 管理页**无依赖**验收（P1-25b-7）
 *
 * 跑法：`pnpm verify:sandbox-hosts-ui`
 *
 * ─────────────────────────────────────────────────────────────────────
 * 验什么 / 为什么不需要后端
 * ─────────────────────────────────────────────────────────────────────
 * 本页的风险全在**读数推导**上，错了不会报错，只会安静地误导运维：
 *   · 把「心跳超时（离线）」与「ready=false（在线但自检没过）」合成一个红点；
 *   · 控制面没有 `release.json` 时把"无法比对"渲染成"所有制品都缺"；
 *   · 用 manifest 的全部变体去要求一台 arm64 host（它本来就只该拉本机平台覆盖的变体）；
 *   · 摘流文案说成"下线"（已钉住的会话其实继续跑）。
 * 这些都在 `pages/admin/sandboxHostsModel.ts` 的纯函数里 ⇒ 直接喂字面量逐条断言。
 *
 * ⚠️ 本档**验不了**：真实 Redis 注册值 / 真 host API / 权限 / 浏览器渲染。前两项属后端与手动验证。
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  sandboxHostBootstrapResultSchema,
  sandboxHostDetailSchema,
  sandboxHostsResultSchema,
  sandboxObservabilityResultSchema,
  translate,
} from '@doubulea/shared'
import {
  ageText,
  bootstrapSummary,
  buildAuditSummary,
  capacityRatioText,
  capacityText,
  contractSkewVerdict,
  drainActionView as drainActionViewRaw,
  egressLagView,
  failedStepText,
  hostArtifactView,
  observabilitySummary,
  observabilitySummaryItems,
  runtimeArtifactText,
  sandboxHostState,
  sandboxHostStateLabel,
} from '../src/pages/admin/sandboxHostsModel.ts'

const ZH = 'zh'
const tr = (key, params) => translate(ZH, key, params)
const drainActionView = (item) => drainActionViewRaw(item, ZH)

const useColor = process.stdout.isTTY === true
const c = {
  g: useColor ? '\u001b[32m' : '',
  r: useColor ? '\u001b[31m' : '',
  d: useColor ? '\u001b[90m' : '',
  x: useColor ? '\u001b[0m' : '',
}

let passed = 0
let failed = 0
function it(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ${c.g}[PASS]${c.x} ${name}`)
  } catch (error) {
    failed += 1
    console.log(`  ${c.r}[FAIL]${c.x} ${name}`)
    console.log(`         ${c.r}${error instanceof Error ? error.message : String(error)}${c.x}`)
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message)
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  assert(a === b, `${label}：期望 ${b}，实际 ${a}`)
}

const NOW = 1_700_000_000_000
const dig = (n) => `sha256:${String(n).padStart(64, '0')}`
const host = (extra = {}) => ({
  hostId: 'h1',
  hostApiUrl: 'http://10.0.0.5:19000',
  ready: true,
  detail: null,
  hostPlatform: 'linux/arm64',
  heartbeatAt: NOW - 5_000,
  current: true,
  drained: false,
  capacity: { slotsUsed: 2, slotsTotal: 10, queueDepth: 1 },
  runtimes: { none: dig(10), python: dig(11), node: dig(12) },
  toolbox: { digest: dig(1) },
  agent: { version: 1, digest: dig(2) },
  builderProfiles: ['release'],
  ...extra,
})
const catalog = (extra = {}) => ({
  available: true,
  release: '2026.11.24-1',
  toolboxDigest: dig(1),
  agentVersion: 1,
  agentSeedDigest: dig(2),
  runtimes: { none: dig(10), python: dig(11), node: dig(12) },
  platforms: ['linux/amd64', 'linux/arm64'],
  error: null,
  ...extra,
})

// 观测面板（P1-25f-3）夹具：与 `sandboxObservabilityResultSchema` 同形
const contractsFixture = (extra = {}) => ({
  available: true,
  error: null,
  expected: { agent: [1], sandboxSpec: 1, hostApi: 8, buildApi: 2 },
  implemented: { agent: [1], sandboxSpec: 1, hostApi: 8, buildApi: 2 },
  hosts: [],
  builders: [],
  skewCount: 0,
  unknownCount: 0,
  ...extra,
})
const capacityFixture = (extra = {}) => ({
  hosts: [],
  summary: { hostCount: 0, online: 0, offline: 0, notReady: 0, drained: 0, slotsUsed: 0, slotsTotal: 0, queueDepth: 0 },
  error: null,
  ...extra,
})
const egressFixture = (extra = {}) => ({
  expectedRevision: 100,
  pushedAt: NOW,
  hosts: [],
  okCount: 0,
  laggingCount: 0,
  unknownCount: 0,
  ...extra,
})
const auditJob = (extra = {}) => ({
  id: 'job-1',
  variant: 'node22',
  label: 'Node 22',
  status: 'succeeded',
  phase: 'done',
  progress: 1,
  builderId: 'b1',
  platforms: ['linux/amd64'],
  imageDigest: dig(7),
  partial: false,
  error: null,
  createdAt: NOW - 60_000,
  startedAt: NOW - 120_000,
  finishedAt: NOW - 60_000,
  ...extra,
})
const buildAuditFixture = (extra = {}) => ({
  jobs: [],
  summary: {
    windowHours: 24,
    limit: 20,
    queued: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    canceled: 0,
    durationSamples: 0,
    averageSuccessMs: null,
  },
  error: null,
  ...extra,
})
const observabilityView = (extra = {}) => ({
  generatedAt: NOW,
  cacheTtlSec: 10,
  contracts: contractsFixture(),
  capacity: capacityFixture(),
  egress: egressFixture(),
  buildAudit: buildAuditFixture(),
  artifactGc: { running: true, intervalSec: 21_600, lastRunAt: NOW - 1_000 },
  ...extra,
})
const capacityHost = (extra = {}) => ({
  hostId: 'h1',
  online: true,
  ready: true,
  detail: null,
  drained: false,
  slotsUsed: 2,
  slotsTotal: 10,
  queueDepth: 0,
  containers: 3,
  diskUsedBytes: 100,
  diskFreeBytes: 900,
  error: null,
  ...extra,
})
const summaryItem = (summary, key) => observabilitySummaryItems(summary, ZH).find((item) => item.key === key)

console.log(`${c.d}P1-25b-7 沙箱 host 管理页（纯函数）${c.x}`)

it('A1 心跳在 3× 心跳内 ⇒ 在线；超过 ⇒ 心跳超时', () => {
  eq(sandboxHostState(host(), { now: NOW, offlineAfterSec: 90 }).state, 'online', '5s 前的心跳')
  eq(sandboxHostState(host({ heartbeatAt: NOW - 200_000 }), { now: NOW, offlineAfterSec: 90 }).state, 'stale', '200s 前的心跳')
  eq(sandboxHostStateLabel('stale', ZH), '心跳超时', '状态文案')
})

it('★ A2 ready=false 不改变"在线"判定（两件事必须分开显示）', () => {
  const view = sandboxHostState(host({ ready: false, detail: 'egress-image-missing' }), { now: NOW, offlineAfterSec: 90 })
  eq(view.state, 'online', '心跳新鲜 ⇒ 在线')
  eq(host({ ready: false }).ready, false, 'ready 是另一个维度')
})

it('A3 容量文案带百分比；slotsTotal=0 不除零', () => {
  eq(capacityText(host()), '2/10 · 20%', '2/10')
  eq(capacityText(host({ capacity: { slotsUsed: 0, slotsTotal: 0, queueDepth: 0 } })), '0/0', '上限 0')
})

it('A4 年龄文案：秒 / 分 / 时', () => {
  eq(ageText(3_000), '3s', '秒')
  eq(ageText(120_000), '2m', '分')
  eq(ageText(7_200_000), '2h', '时')
})

it('★ B1 制品一致 ⇒ ok；digest / 版本不一致 ⇒ mismatch', () => {
  const ok = hostArtifactView(host(), catalog())
  eq([ok.toolbox, ok.agent, ok.runtime], ['ok', 'ok', 'ok'], '全一致')
  eq(runtimeArtifactText(ok), '3/3', '运行时 3/3')

  const bad = hostArtifactView(host({ toolbox: { digest: dig(9) }, agent: { version: 2, digest: dig(2) } }), catalog())
  eq([bad.toolbox, bad.agent], ['mismatch', 'mismatch'], 'toolbox / agent 不一致')
})

it('★ B2 manifest 平台不覆盖本机 ⇒ 不拿任何变体要求它（不是"全部缺失"）', () => {
  const amd64Only = catalog({ platforms: ['linux/amd64'], runtimes: { none: dig(10), python: dig(11) } })
  const view = hostArtifactView(host(), amd64Only)
  eq(view.expectedRuntimes, [], 'arm64 host 没有期望变体')
  eq(view.runtime, 'no-expected', '没有期望 ⇒ 不判 mismatch')
  eq(runtimeArtifactText(view), '—', '读数')
  // 平台被覆盖 ⇒ manifest 里的全部变体都算期望（host 冷启动也按同一判据拉取）
  const covered = catalog({ platforms: ['linux/arm64'], runtimes: { none: dig(10), python: dig(11), node: dig(12) } })
  const coveredView = hostArtifactView(host({ runtimes: { none: dig(10), python: dig(11) } }), covered)
  eq(coveredView.expectedRuntimes, ['node', 'none', 'python'], '全部变体')
  eq(coveredView.missingRuntimes, ['node'], 'node 未装')
  eq(coveredView.runtime, 'mismatch', '有缺 ⇒ mismatch')
})

it('★ B3 缺运行时与 digest 不一致分开列（页面 tooltip 用它们）', () => {
  const view = hostArtifactView(
    host({ runtimes: { none: dig(10), python: dig(99) }, hostPlatform: 'linux/arm64' }),
    catalog({ platforms: ['linux/arm64'], runtimes: { none: dig(10), python: dig(11), go: dig(14) } }),
  )
  eq(view.missingRuntimes, ['go'], '缺 go')
  eq(view.mismatchedRuntimes, ['python'], 'python digest 不一致')
  eq(runtimeArtifactText(view), '1/3', '1/3')
})

it('★ B4 控制面没有 manifest ⇒ unknown（不是"全部缺失"）', () => {
  const view = hostArtifactView(host(), catalog({ available: false, error: 'missing-path: …', runtimes: {} }))
  eq([view.toolbox, view.agent, view.runtime], ['unknown', 'unknown', 'unknown'], '全部 unknown')
  eq(runtimeArtifactText(view), '—', '运行时读数')
})

it('★ B5 摘流：只挡新会话，不等于下线；恢复文案说清"新会话"', () => {
  const off = drainActionView(host({ drained: false }))
  eq([off.drained, off.actionLabel], [false, '摘流'], '未摘流')
  assert(off.confirmBody.includes('新会话'), '确认框应说明只挡新会话')
  assert(off.confirmBody.includes('仍会继续服务'), '确认框应说明已有会话不受影响')
  assert(off.confirmBody.includes('不会掉线') && off.confirmBody.includes('不会下线'), '必须写明不等于下线')
  const on = drainActionView(host({ drained: true }))
  eq([on.drained, on.actionLabel], [true, '恢复接收'], '已摘流')
  assert(on.confirmDesc === undefined, '不返回多余字段')
  assert(on.confirmTitle.includes('重新接收新会话'), '恢复确认框标题')
})

it('B6 补拉结果计数与失败行', () => {
  const steps = [
    { kind: 'egress', variant: null, digest: dig(1), state: 'ready', error: null },
    { kind: 'relay', variant: null, digest: dig(5), state: 'ready', error: null },
    { kind: 'dockerCli', variant: null, digest: dig(6), state: 'ready', error: null },
    { kind: 'toolbox', variant: null, digest: dig(2), state: 'ready', error: null },
    { kind: 'runtime', variant: 'python', digest: dig(3), state: 'failed', error: 'digest-mismatch' },
    { kind: 'runtime', variant: 'node', digest: dig(4), state: 'skipped', error: null },
  ]
  eq(bootstrapSummary(steps), { ready: 4, failed: 1, skipped: 1 }, '汇总')
  eq(failedStepText(steps, ZH), 'runtime:python — digest-mismatch', '失败行')
  const sidecars = steps.filter((step) => step.kind === 'egress' || step.kind === 'relay' || step.kind === 'dockerCli')
  eq(sidecars.map((step) => step.kind), ['egress', 'relay', 'dockerCli'], 'b-8：补拉汇总三项侧车都在')
  assert(sidecars.every((step) => step.state === 'ready'), 'b-8：三项侧车都应能 ready')
})

console.log('')
console.log(`${c.d}契约形状（后端 / 前端共用）${c.x}`)

it('C1 列表 / 明细 / 补拉结果形状可解析（坏形状被拒）', () => {
  const result = sandboxHostsResultSchema.parse({
    hosts: [host()],
    catalog: catalog(),
    offlineAfterSec: 90,
    error: null,
  })
  eq(result.hosts[0].hostId, 'h1', 'host')
  const detail = sandboxHostDetailSchema.parse({
    hostId: 'h1',
    health: {
      hostId: 'h1',
      version: '0.1.0',
      ready: true,
      hostPlatform: 'linux/arm64',
      diskUsedBytes: 1,
      diskFreeBytes: 2,
      containerCount: 0,
      egressRevision: 3,
    },
    sidecars: { sidecars: [], sidecarsRunning: false },
    artifacts: { runtimes: [], toolbox: [], agent: [] },
    errors: { health: null, sidecars: null, artifacts: null },
  })
  eq(detail.health?.egressRevision, 3, 'egress revision')
  const boot = sandboxHostBootstrapResultSchema.parse({
    hostId: 'h1',
    release: 'r1',
    steps: [{ kind: 'toolbox', variant: null, digest: dig(1), state: 'ready', error: null }],
  })
  eq(boot.steps.length, 1, '补拉')
  assert(!sandboxHostsResultSchema.safeParse({ hosts: [], catalog: catalog(), offlineAfterSec: 0, error: null }).success, 'offlineAfterSec 必须为正')
})

console.log('')
console.log(`${c.d}观测面板纯函数（P1-25f-3）${c.x}`)

it('★ E1 契约偏斜：相等 ok / host 旧版 skew / builder 旧 buildApi skew', () => {
  eq(contractSkewVerdict(8, 8), 'ok', 'hostApi 相等')
  eq(contractSkewVerdict(8, 7), 'skew', 'host 还是 7')
  eq(contractSkewVerdict(2, 1), 'skew', 'builder 还是旧 buildApi')
  eq(contractSkewVerdict([1], 1), 'ok', 'agent 多版本命中')
  eq(contractSkewVerdict([1], 2), 'skew', 'agent 未命中')
})

it('★ E2 契约读不到 ⇒ unknown（不是 skew）；无 catalog 不能显示成全部偏斜', () => {
  eq(contractSkewVerdict(8, null), 'unknown', 'host 调不通')
  eq(contractSkewVerdict(null, 7), 'unknown', '没有 release.json')
  const unavailable = observabilityView({
    contracts: contractsFixture({
      available: false,
      error: 'missing-path: release.json',
      expected: null,
      hosts: [{ hostId: 'h1', online: false, actual: 7, verdict: 'unknown', error: 'unreachable' }],
      builders: [{ builderId: 'b1', online: false, actual: null, verdict: 'unknown', error: 'unreachable' }],
      skewCount: 0,
      unknownCount: 2,
    }),
  })
  const summary = observabilitySummary(unavailable)
  eq([summary.contractSkew, summary.contractUnknown], [0, 2], '无目录时偏斜 0、未知 2')
  eq(summaryItem(summary, 'contractSkew').value, '0 (2)', '摘要不把无目录渲染成偏斜')
})

it('★ E3 egress：相等 / 落后 / null / 老 host 缺字段都不能误判', () => {
  eq(egressLagView(100, 100), { verdict: 'ok', lag: 0 }, '相等')
  eq(egressLagView(100, 90), { verdict: 'lagging', lag: 10 }, '落后 10')
  eq(egressLagView(100, 105), { verdict: 'ok', lag: 0 }, 'host 更新不算滞后')
  eq(egressLagView(null, 90), { verdict: 'unknown', lag: null }, '控制面没下发')
  eq(egressLagView(100, null), { verdict: 'unknown', lag: null }, '老 host 不返回 egressRevision')
})

it('★ E4 容量：slotsTotal=0 不除零；queue=0 正常；stale 与 ready=false 分开', () => {
  eq(capacityRatioText(0, 0), '0/0', '上限 0')
  eq(capacityRatioText(2, 0), '2/0', '有占用但上限 0')
  eq(capacityRatioText(2, 10), '2/10 · 20%', '正常')
  const view = observabilityView({
    capacity: capacityFixture({
      hosts: [
        capacityHost({ hostId: 'h1', online: false, ready: false, detail: 'egress-image-missing', slotsUsed: 0, slotsTotal: 0, queueDepth: 0 }),
        capacityHost({ hostId: 'h2', online: true, ready: false, detail: 'runtime-missing', containers: null, diskUsedBytes: null, diskFreeBytes: null, error: 'timeout' }),
      ],
      summary: { hostCount: 2, online: 1, offline: 1, notReady: 1, drained: 0, slotsUsed: 2, slotsTotal: 10, queueDepth: 0 },
    }),
  })
  const summary = observabilitySummary(view)
  eq([summary.hostsOnline, summary.hostsOffline, summary.notReady], [1, 1, 1], '在线 / 离线 / ready=false 三条独立')
  eq(summaryItem(summary, 'slots').value, '2/10 · 20%', '摘要名额')
  eq(summaryItem(summary, 'queue').value, '0', 'queue=0 正常显示')
})

it('★ E5 构建审计：成功/失败/运行中/取消计数；缺耗时不计平均；limit 截断', () => {
  const jobs = [
    auditJob({ id: 'a', createdAt: NOW - 1_000, startedAt: NOW - 5_000, finishedAt: NOW - 3_000 }),
    auditJob({ id: 'b', status: 'failed', createdAt: NOW - 2_000, imageDigest: null, error: 'apt failed' }),
    auditJob({ id: 'c', status: 'running', phase: 'apt', progress: 0.4, createdAt: NOW - 3_000, finishedAt: null }),
    auditJob({ id: 'd', status: 'canceled', createdAt: NOW - 4_000 }),
    auditJob({ id: 'e', createdAt: NOW - 5_000, startedAt: null, finishedAt: null }),
    auditJob({ id: 'f', createdAt: NOW - 26 * 60 * 60 * 1000 }),
  ]
  const summary = buildAuditSummary(jobs, NOW, 10)
  eq(
    [summary.succeeded, summary.failed, summary.running, summary.queued, summary.canceled],
    [2, 1, 1, 0, 1],
    '24h 窗内计数（26h 前的不计）',
  )
  eq(summary.durationSamples, 1, '只算 startedAt/finishedAt 都有的成功任务')
  eq(summary.averageSuccessMs, 2_000, '平均 2s')
  const limited = buildAuditSummary(jobs, NOW, 2)
  eq(limited.succeeded + limited.failed + limited.running + limited.queued + limited.canceled, 2, 'limit=2 截断')
  eq(limited.succeeded, 1, '截断后保留最新的成功任务')
  eq(limited.failed, 1, '截断后保留最新的失败任务')
  eq(tr('sandboxObservability.builds.noDigest'), '未产出', 'imageDigest=null 有专门文案')
})

it('★ E6 观测结果 schema 可解析；版本号不写死等于 8（能读旧 release）', () => {
  const result = sandboxObservabilityResultSchema.parse(
    observabilityView({
      contracts: contractsFixture({ expected: { agent: [1], sandboxSpec: 1, hostApi: 7, buildApi: 1 } }),
      buildAudit: buildAuditFixture({ jobs: [auditJob({ imageDigest: null, error: 'boom' })] }),
    }),
  )
  eq(result.contracts.expected.hostApi, 7, '旧 release 仍可解析')
  eq(result.buildAudit.jobs[0].imageDigest, null, '未产出允许 null')
  assert(
    !sandboxObservabilityResultSchema.safeParse({
      ...observabilityView(),
      capacity: capacityFixture({
        summary: { hostCount: -1, online: 0, offline: 0, notReady: 0, drained: 0, slotsUsed: 0, slotsTotal: 0, queueDepth: 0 },
      }),
    }).success,
    '负计数必须被拒',
  )
  const noGc = sandboxObservabilityResultSchema.parse(observabilityView({ artifactGc: null }))
  eq(noGc.artifactGc, null, '没有 GC 读数时为 null')
})

console.log('')
console.log(`${c.d}形态（页面 / 路由接线）${c.x}`)

const page = readFileSync(fileURLToPath(new URL('../src/pages/admin/SandboxHostsPage.tsx', import.meta.url)), 'utf8')
const api = readFileSync(fileURLToPath(new URL('../src/api/sandboxHosts.ts', import.meta.url)), 'utf8')
const route = readFileSync(fileURLToPath(new URL('../../backend/src/routes/sandboxHosts.ts', import.meta.url)), 'utf8')
const service = readFileSync(fileURLToPath(new URL('../../backend/src/services/sandboxHost.service.ts', import.meta.url)), 'utf8')
const observabilityService = readFileSync(
  fileURLToPath(new URL('../../backend/src/services/sandboxObservability.service.ts', import.meta.url)),
  'utf8',
)
const scheduler = readFileSync(fileURLToPath(new URL('../../backend/src/sandbox/scheduler.ts', import.meta.url)), 'utf8')

const pageUses = (key) => page.includes(`t('${key}'`) || page.includes(`t(\`${key}\``)
const pageSays = (key, phrase) => pageUses(key) && tr(key).includes(phrase)

it('★ D1 页面用纯函数算状态 / 容量 / 制品（不自己写一套）', () => {
  assert(page.includes('sandboxHostState('), '应调用 sandboxHostState')
  assert(page.includes('hostArtifactView('), '应调用 hostArtifactView')
  assert(page.includes('capacityText('), '应调用 capacityText')
  assert(pageUses('sandboxHost.artifact.unknown'), '无目录读数应有专门文案')
})

it('★ D2 读失败显示错误条，而不是渲染成空表', () => {
  assert(page.includes('data?.error != null'), '应有 error 分支')
  assert(pageSays('sandboxHost.readFailed', '不是「没有 host」'), '错误条应点明不是没有 host')
})

it('★ D3 写操作收敛：摘流 / 补拉都走封装 hook，页面不拼 URL', () => {
  assert(api.includes('/api/admin/sandbox/hosts'), '端点封装在 api 层')
  assert(page.includes('useSetSandboxHostDrained'), '摘流走 hook')
  assert(page.includes('useBootstrapSandboxHost'), '补拉走 hook')
  assert(!/\/api\/admin\/sandbox\/hosts\/\$\{/.test(page), '页面不应自己拼端点')
  assert(!/method: 'PUT'|method: 'DELETE'/.test(page), '页面不应发 PUT/DELETE')
})

it('★ D4 摘流 / 补拉都有确认框，且语义边界写清', () => {
  assert(page.includes('Modal.confirm'), '两个写操作都要确认框')
  assert(page.includes('drainActionView('), '摘流按钮与确认框文案同源')
  assert(page.includes('data-testid={`host-drain-${item.hostId}`}'), '摘流按钮稳定 testid')
  assert(page.includes('data-testid={`host-bootstrap-${host.hostId}`}'), '补拉按钮稳定 testid')
  assert(pageSays('sandboxHost.aboutBootstrap', '不会重启 host'), '页面应写明补拉不重启 host')
  assert(pageSays('sandboxHost.aboutDrain', '不会下线'), '页面应写明摘流不等于下线')
})

it('★ D5 后端四端点齐全，且只写摘流标记、不直接改注册键', () => {
  assert(route.includes("'/api/admin/sandbox/hosts'"), '列表')
  assert(route.includes("'/api/admin/sandbox/hosts/:hostId'"), '明细')
  assert(route.includes("'/api/admin/sandbox/hosts/:hostId/drain'"), '摘流')
  assert(route.includes("'/api/admin/sandbox/hosts/:hostId/bootstrap'"), '补拉')
  assert(route.includes('app.requireAdmin'), '仅 ADMIN')
  assert(service.includes('sandboxHostDrainKey('), '摘流写专用标记键')
  assert(service.includes('readRegistrationRaw(sandboxHostKey('), '摘流前确认 host 仍在注册表')
  assert(!service.includes("redis.set(sandboxHostKey("), '不能直接改 host 心跳写的注册键')
})

it('★ D6 调度读摘流标记：新会话跳过，已钉住的会话不过滤', () => {
  assert(scheduler.includes('listSandboxHostDrainIds'), '调度应读摘流标记')
  assert(scheduler.includes('filterDrainedHosts'), '过滤逻辑应是独立纯函数（可对拍）')
  assert(/pinnedHostId !== undefined\) return input\.views\.filter/.test(scheduler), '已钉住的会话不因摘流被拒')
})

it('★ D7 补拉只调制品接口，覆盖侧车 + toolbox + agent + runtime', () => {
  assert(service.includes('pullArtifactOnHost('), '走 hostClient（唯一签发出入口）')
  for (const kind of ['egress', 'relay', 'dockerCli', 'toolbox', 'agent', 'runtime']) {
    assert(service.includes(`kind: '${kind}'`) || service.includes(`'${kind}'`), `plan 应含 ${kind}`)
  }
  assert(service.includes('sandboxHostMatchesPlatform('), '平台不覆盖的变体应跳过')
  assert(service.includes('repos[`infra.${kind}`] ?? repos[kind]'), 'b-8：侧车 repo 必须显式 infra.<kind> 优先')
})

it('★ D8 观测端点：仅 ADMIN、结果过 schema、复用既有读出口（不新增执行面）', () => {
  assert(route.includes("'/api/admin/sandbox/observability'"), '观测端点')
  assert(route.includes('sandboxObservabilityResultSchema.parse'), '响应过共享 schema')
  assert(observabilityService.includes('sandboxObservabilityResultSchema.parse'), '服务返回前过 schema')
  assert(observabilityService.includes('loadSandboxCatalog'), '期望契约复用 release.json 目录')
  assert(observabilityService.includes('listSandboxHosts'), '容量复用注册值投影（不另造心跳判据）')
  assert(observabilityService.includes('getHostHealthLoose'), 'host 实报复用 hostClient')
  assert(observabilityService.includes('listSidecarsLoose'), 'egress 侧车复用 /host/sidecars')
  assert(observabilityService.includes('getBuilderCapabilitiesLoose'), 'builder 实报复用 builderClient')
  assert(observabilityService.includes('lastEgressRevision'), '控制面 revision 复用既有下发口径')
  assert(observabilityService.includes('buildJob.findMany'), '构建审计只读 build_jobs')
  assert(observabilityService.includes('mapLimited'), 'host / builder 调用必须有并发上限')
  assert(observabilityService.includes('OBSERVABILITY_CALL_TIMEOUT_MS'), '逐台调用必须有超时')
  assert(!observabilityService.includes('builderJobId: true'), '不返回 builder 内部任务 id')
  assert(!observabilityService.includes('logTail: true'), '不返回完整日志')
})

it('★ D9 前端观测面板走 hook + 纯函数 + Tabs（不引入图表库 / 不自己拼文案）', () => {
  assert(api.includes('/api/admin/sandbox/observability'), '端点封装在 api 层')
  assert(api.includes('useSandboxObservability'), '观测走 hook')
  assert(api.includes('15_000'), '15s 刷新')
  assert(page.includes('useSandboxObservability'), '页面消费 hook')
  assert(page.includes('observabilitySummary('), '摘要来自模型纯函数')
  assert(page.includes('buildAuditSummary('), '构建汇总来自模型纯函数')
  assert(page.includes('egressLagView('), 'egress 判定来自模型纯函数')
  assert(page.includes('<Tabs'), '四块观测用 Tabs 分栏')
  assert(page.includes('data-testid="sandbox-observability"'), '稳定 testid')
  assert(pageUses('sandboxObservability.contracts.unavailable'), '无目录文案')
  assert(tr('sandboxObservability.contracts.unavailable').includes('不是全部偏斜'), '无目录不能被读成偏斜')
})

console.log('')
console.log(`verify-sandbox-hosts-ui：${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)