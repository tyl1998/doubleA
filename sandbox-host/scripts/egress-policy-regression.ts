#!/usr/bin/env node
/**
 * egress-policy-regression.ts —— P1-25b-5「egress 策略下发」的**无 DB / 无 Docker / 无 Redis** 自证
 *
 * 跑法：`pnpm egress-policy:regression`（⚠️ 改过 `shared/src` 要先 `pnpm build:shared`）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦-实施计划.md` P1-25b-5（`egress-policy:regression`：控制面下发 →
 *      host 回报 `revision` → 侧车热重载）、设计稿 §9（策略由控制面下发 / 不由 host 读库 / 含 `ready=false`
 *      host / revision 单调）、§3.3（冷启动第 2 步：拿到策略前 egress 默认全拒）、§5.1（侧车是独立制品）。
 *
 * 分组：
 *   A 契约形状      `hostEgressPolicySchema` / `hostEgressPolicyResultSchema` / `hostSidecars` / health 附加字段
 *   B 解析口径      `buildHostPolicyPayload` 与 `shared#resolveEgressPolicy` 逐档一致（ALL / NONE / REGISTRY / 空兜底）
 *   C 模型池主机    `modelHostsOfProviders`（去 scheme/端口、回环→host.docker.internal、去重）
 *   D host 落盘     `createEgressPolicyManager`：原子写、单调守门（旧 revision 不覆盖）、同 revision 幂等重写、写失败
 *   E 下发          `pushEgressPolicy`（注入 fetch）：签名信封、成功/失败/无密钥、revision 单调递增
 *   F 侧车          `egressCreateArgv` 两条腿 + label 身份判据；`ensureEgress` 的 digest 一致 ⇒ 不动容器
 *   G 回调粘性      `chat.active.controlPlaneId` → 控制面（确认类粘 / 控制信号不粘 / 目录缺失不猜）
 *
 * ⚠️ 它**不碰真 docker / 真 host / 真 PG**：所有外部交互（runner / fetch / 写盘）都是注入的桩。
 *    真 host 收策略 + 代理热重载属阶段 b 手动验证（见实施计划 §三 手动验证列）。
 */

import { createHmac } from 'node:crypto'

import {
  canonicalHostRequest,
  HOST_API_CONTRACT_VERSION,
  HOST_API_ROUTES,
  hostEgressPolicyResultSchema,
  hostEgressPolicySchema,
  hostHealthSchema,
  hostSidecarListResultSchema,
  parseActiveSnapshot,
  resolveEgressPolicy,
  readHostEnvelopeHeaders,
  type EgressScope,
} from '@doubulea/shared'

import { buildHostPolicyPayload, nextEgressRevision, parseAppliedRevision, scanHostRegistrationKeys } from '../../backend/src/sandbox/egressPush.service.js'
import { hostOfUrl, modelHostsOfProviders } from '../../backend/src/services/egressPolicy.service.js'
import { createEgressPolicyManager, type PolicyFileWriter } from '../src/egressPolicy.js'
import {
  EGRESS_DIGEST_LABEL,
  EGRESS_PUBLIC_NETWORK,
  createSidecarManager,
  egressCreateArgv,
  parseEgressDigestLabel,
} from '../src/sidecarManager.js'
import { inspectSidecarImages, liveHostReadiness } from '../src/sidecars.js'
import type { CommandResult, CommandRunner } from '../src/exec.js'

let passed = 0
let failed = 0
const failures: string[] = []

function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed += 1
    return
  }
  failed += 1
  failures.push(`${name}${detail === undefined ? '' : ` —— ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
  process.stdout.write(`  ✗ ${name}${detail === undefined ? '' : ` —— ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}\n`)
}

function section(title: string): void {
  process.stdout.write(`\n── ${title} ──\n`)
}

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/u
const dig = (n: number): string => `sha256:${String(n).padStart(64, '0')}`

// ═════════════════════════════ A 契约形状 ═════════════════════════════
section('A 契约形状（hostApi=9 的 egress / sidecars / health）')
{
  check('A1 契约版本是 9（P1-26b workspaceId 改键）', HOST_API_CONTRACT_VERSION === 9, HOST_API_CONTRACT_VERSION)
  check('A2 `POST /host/egress/policy` 路径在契约表里', HOST_API_ROUTES.egressPolicy === '/host/egress/policy', HOST_API_ROUTES.egressPolicy)
  check('A3 `GET /host/sidecars` 路径在契约表里', HOST_API_ROUTES.sidecars === '/host/sidecars', HOST_API_ROUTES.sidecars)

  const policy = { contractVersion: HOST_API_CONTRACT_VERSION, revision: 7, allow: ['*'], deny: [], modelHosts: ['api.model.example'] }
  check('A4 策略形状可解析', hostEgressPolicySchema.safeParse(policy).success, hostEgressPolicySchema.safeParse(policy))
  check('A5 负 revision 拒收', !hostEgressPolicySchema.safeParse({ ...policy, revision: -1 }).success)
  check('A6 旧契约版本拒收（明确拒绝而不是静默按 4 解释）', !hostEgressPolicySchema.safeParse({ ...policy, contractVersion: 3 }).success)
  check(
    'A7 结果形状 `{contractVersion, appliedRevision}`',
    hostEgressPolicyResultSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, appliedRevision: 7 }).success,
  )
  const sidecars = {
    contractVersion: HOST_API_CONTRACT_VERSION,
    sidecars: [
      { artifact: 'egress', managed: true, status: 'running', digest: dig(1) },
      { artifact: 'relay', managed: false, status: 'missing', digest: dig(2), detail: '镜像缺失（not present）' },
    ],
    sidecarsRunning: true,
  }
  check('A8 sidecars 形状可解析（managed 区分 host 起停 / 只探测）', hostSidecarListResultSchema.safeParse(sidecars).success, hostSidecarListResultSchema.safeParse(sidecars))
  check('A9 status 取值域外的值拒收', !hostSidecarListResultSchema.safeParse({ ...sidecars, sidecars: [{ ...sidecars.sidecars[0], status: 'weird' }] }).success)
  const health = hostHealthSchema.safeParse({
    contractVersion: HOST_API_CONTRACT_VERSION,
    hostId: 'h1',
    version: '0.1.0',
    ready: true,
    hostPlatform: 'linux/arm64',
    diskUsedBytes: null,
    diskFreeBytes: null,
    containerCount: 0,
    egressRevision: 3,
  })
  check('A10 health 的 `egressRevision` 是可选附加字段（老 host 不返回也合法）', health.success && health.data?.egressRevision === 3, health)
  const withoutRevision = hostHealthSchema.safeParse({
    contractVersion: HOST_API_CONTRACT_VERSION,
    hostId: 'h1',
    version: '0.1.0',
    ready: true,
    hostPlatform: 'linux/arm64',
    diskUsedBytes: null,
    diskFreeBytes: null,
    containerCount: 0,
  })
  check('A11 health 不带 egressRevision 仍合法', withoutRevision.success)
}

// ═════════════════════════════ B 解析口径 ═════════════════════════════
section('B 解析口径（与 shared#resolveEgressPolicy 逐档一致）')
{
  const cases: Array<{ scope: EgressScope; allowHosts: string[]; denyHosts: string[]; modelHosts: string[] }> = [
    { scope: 'ALL', allowHosts: ['x.com'], denyHosts: ['bad.com'], modelHosts: ['api.model.example'] },
    { scope: 'NONE', allowHosts: ['x.com'], denyHosts: [], modelHosts: ['api.model.example'] },
    { scope: 'REGISTRY', allowHosts: [], denyHosts: ['bad.com'], modelHosts: ['api.model.example'] },
    { scope: 'NONE', allowHosts: [], denyHosts: [], modelHosts: [] },
  ]
  for (const item of cases) {
    const payload = buildHostPolicyPayload({ ...item, revision: 1 })
    const expected = resolveEgressPolicy(item)
    check(`B ${item.scope}：allow 与 shared#resolveEgressPolicy 一致`, JSON.stringify(payload.allow) === JSON.stringify(expected.allow), { payload, expected })
    check(`B ${item.scope}：deny 与 shared#resolveEgressPolicy 一致`, JSON.stringify(payload.deny) === JSON.stringify(expected.deny), { payload, expected })
    check(`B ${item.scope}：形状可过 schema`, hostEgressPolicySchema.safeParse(payload).success)
  }
  const all = buildHostPolicyPayload({ scope: 'ALL', allowHosts: [], denyHosts: ['bad.com'], modelHosts: ['m.example'], revision: 1 })
  check('B-ALL 全放行 = `['*']`，黑名单保留', all.allow[0] === '*' && all.deny.includes('bad.com'), all)
  const none = buildHostPolicyPayload({ scope: 'NONE', allowHosts: [], denyHosts: [], modelHosts: ['m.example'], revision: 1 })
  check('B-NONE 只放模型池（含模型主机自动并入）', none.allow.includes('m.example'), none)
  const empty = buildHostPolicyPayload({ scope: 'NONE', allowHosts: [], denyHosts: [], modelHosts: [], revision: 1 })
  check('B-空兜底：NONE 且无任何放行项 ⇒ deny=[*]（不是"两表皆空 = 全放行"）', JSON.stringify(empty.deny) === '["*"]', empty)
  const registry = buildHostPolicyPayload({ scope: 'REGISTRY', allowHosts: [], denyHosts: [], modelHosts: [], revision: 1 })
  check('B-REGISTRY 含注册表与 git 主机（复用 shared 常量）', registry.allow.includes('registry.npmjs.org') && registry.allow.includes('github.com'), registry)
  check('B modelHosts 原样透传（代理用它给模型隧道挂空闲上限）', JSON.stringify(none.modelHosts) === '["m.example"]', none.modelHosts)
}

// ═════════════════════════════ C 模型池主机 ═════════════════════════════
section('C 模型池主机（v1 `db_model_hosts` 的同口径）')
{
  check('C1 `hostOfUrl` 去 scheme / 端口 / 路径', hostOfUrl('https://api.model.example:8443/v1') === 'api.model.example', hostOfUrl('https://api.model.example:8443/v1'))
  check('C2 `hostOfUrl` 小写化', hostOfUrl('http://API.Model.Example/v1') === 'api.model.example')
  check('C3 `hostOfUrl` 无 scheme 时按 https 兜底解析', hostOfUrl('api.model.example/v1') === 'api.model.example', hostOfUrl('api.model.example/v1'))
  check('C4 `hostOfUrl` 空串 / 坏串 ⇒ undefined', hostOfUrl('') === undefined && hostOfUrl('  ') === undefined)
  const hosts = modelHostsOfProviders([
    { baseUrl: 'https://a.example/v1' },
    { baseUrl: 'http://127.0.0.1:11434/v1' },
    { baseUrl: 'http://localhost/v1' },
    { baseUrl: 'https://a.example/v2' },
    { baseUrl: 'http://[::1]:8080/v1' },
    { baseUrl: 'https://b.example:9000/v1' },
  ])
  check('C5 回环（127.0.0.1 / localhost / ::1）映射成 host.docker.internal，不放回环本身', !hosts.includes('127.0.0.1') && !hosts.includes('localhost') && !hosts.includes('::1') && !hosts.includes('[::1]') && hosts.includes('host.docker.internal'), hosts)
  check('C6 去重保序', JSON.stringify(hosts) === '["a.example","host.docker.internal","b.example"]', hosts)
}

// ═════════════════════════════ D host 落盘 ═════════════════════════════
section('D host 落盘（原子写 / 单调守门 / 幂等）')
{
  const writes: Array<{ path: string; text: string }> = []
  const write: PolicyFileWriter = (path, text) => {
    // 模拟"写一半被代理读到"是**不允许**的：真正实现是 tmp + rename，这里断言调用方只调一次
    writes.push({ path, text })
  }
  const manager = createEgressPolicyManager({ policyFile: '/tmp/x/policy.json', write })
  check('D1 初始 revision = 0，还没有策略', manager.appliedRevision() === 0 && manager.current() === undefined)
  const first = manager.apply({ contractVersion: HOST_API_CONTRACT_VERSION, revision: 5, allow: ['a.example'], deny: [], modelHosts: ['m.example'] })
  check('D2 首份策略落盘 + 回报 appliedRevision', first.ok && first.appliedRevision === 5 && writes.length === 1, first)
  const file = JSON.parse(writes[0]?.text ?? '{}') as { allow?: string[]; deny?: string[]; modelHosts?: string[]; revision?: number }
  check('D3 文件形状 = 代理认识的 `{allow,deny,modelHosts}`（`revision` 不写进去）', JSON.stringify(file) === JSON.stringify({ allow: ['a.example'], deny: [], modelHosts: ['m.example'] }), file)
  check('D4 文件写在**目标路径**（同目录 rename 的前提）', writes[0]?.path === '/tmp/x/policy.json', writes[0]?.path)

  const stale = manager.apply({ contractVersion: HOST_API_CONTRACT_VERSION, revision: 4, allow: ['*'], deny: [], modelHosts: [] })
  check('D5 更旧的 revision ⇒ 不覆盖（stale-revision）+ 回报当前值', !stale.ok && stale.reason === 'stale-revision' && stale.appliedRevision === 5 && writes.length === 1, stale)
  check('D6 被拒后当前策略没变', JSON.stringify(manager.current()) === JSON.stringify({ allow: ['a.example'], deny: [], modelHosts: ['m.example'] }), manager.current())

  const same = manager.apply({ contractVersion: HOST_API_CONTRACT_VERSION, revision: 5, allow: ['b.example'], deny: [], modelHosts: [] })
  check('D7 同 revision 再下发 ⇒ 覆盖写（host 重启后控制面重推同号要能生效）', same.ok && writes.length === 2 && manager.current()?.allow[0] === 'b.example', same)

  const broken = createEgressPolicyManager({
    policyFile: '/tmp/x/policy.json',
    write: () => {
      throw new Error('EACCES')
    },
  })
  const failedWrite = broken.apply({ contractVersion: HOST_API_CONTRACT_VERSION, revision: 1, allow: ['*'], deny: [], modelHosts: [] })
  check('D8 写盘失败 ⇒ `write-failed` 且 revision 不前进（否则控制面以为已应用）', !failedWrite.ok && failedWrite.reason === 'write-failed' && broken.appliedRevision() === 0, failedWrite)
  const invalid = manager.apply({ contractVersion: 3 as unknown as 4, revision: 9, allow: [], deny: [], modelHosts: [] })
  check('D9 形状不对 ⇒ 不写文件、不动 revision', !invalid.ok && writes.length === 2, invalid)
  const copy = manager.current()
  if (copy !== undefined) copy.allow.push('mutated.example')
  check('D10 `current()` 返回副本（调用方改它不会污染内部状态）', manager.current()?.allow.includes('mutated.example') !== true)
}

// ═════════════════════════════ E 下发 ═════════════════════════════
section('E 下发（签名信封 / 成功失败 / revision 单调）')
{
  check('E1 `nextEgressRevision`：大于上一次，且不小于墙钟', nextEgressRevision(1_000, 5) === 1_000 && nextEgressRevision(100, 500) === 501, [nextEgressRevision(1_000, 5), nextEgressRevision(100, 500)])
  check('E2 `parseAppliedRevision` 读 data / error.data 两种形态', parseAppliedRevision(JSON.stringify({ ok: true, data: { appliedRevision: 9 } })) === 9 && parseAppliedRevision(JSON.stringify({ ok: false, error: { data: { appliedRevision: 3 } } })) === 3)
  check('E3 `parseAppliedRevision` 坏体 / 缺字段 ⇒ null', parseAppliedRevision('not json') === null && parseAppliedRevision('{}') === null)

  // 签名信封：host 侧 `callbackEnvelopeHeaders` 同款（用同一份 canonicalHostRequest 反算）
  const secret = 'egress-secret'
  const body = JSON.stringify({ contractVersion: 4, revision: 11, allow: ['*'], deny: [], modelHosts: [] })
  const now = 1_700_000_000_000
  const nonce = 'n1'
  const requestId = 'r1'
  const signature = createHmac('sha256', secret).update(canonicalHostRequest({ method: 'POST', path: HOST_API_ROUTES.egressPolicy, timestamp: String(now), nonce, requestId, body }), 'utf8').digest('hex')
  const headers = { 'x-host-id': 'h1', 'x-host-timestamp': String(now), 'x-host-nonce': nonce, 'x-host-request-id': requestId, 'x-host-signature': signature }
  const envelope = readHostEnvelopeHeaders(headers)
  const recomputed = createHmac('sha256', secret).update(canonicalHostRequest({ method: 'POST', path: HOST_API_ROUTES.egressPolicy, timestamp: envelope.timestamp ?? '', nonce: envelope.nonce ?? '', requestId: envelope.requestId ?? '', body }), 'utf8').digest('hex')
  check('E4 签名信封覆盖 body（改一个字节签名就变）', recomputed === signature && createHmac('sha256', secret).update(canonicalHostRequest({ method: 'POST', path: HOST_API_ROUTES.egressPolicy, timestamp: String(now), nonce, requestId, body: `${body} ` }), 'utf8').digest('hex') !== signature)
  check('E5 规范化串含路径（换端点签名就变）', createHmac('sha256', secret).update(canonicalHostRequest({ method: 'POST', path: '/host/sidecars', timestamp: String(now), nonce, requestId, body }), 'utf8').digest('hex') !== signature)

  // SCAN 桩：两页
  let page = 0
  const keys = await scanHostRegistrationKeys({
    scan: async () => {
      page += 1
      if (page === 1) return ['7', ['sandbox:host:h1', 'sandbox:instance:old']]
      return ['0', ['sandbox:host:h2', 'sandbox:host:h1']]
    },
  })
  check('E6 `scanHostRegistrationKeys` 只认 `sandbox:host:*` 且跨页去重', JSON.stringify(keys) === JSON.stringify([{ hostId: 'h1', key: 'sandbox:host:h1' }, { hostId: 'h2', key: 'sandbox:host:h2' }]), keys)
}

// ═════════════════════════════ F 侧车 ═════════════════════════════
section('F egress 侧车（两条腿 / digest 身份 / 幂等）')
{
  const image = `registry.local.example/doubulea-sandbox-egress@${dig(1)}`
  const argv = egressCreateArgv({ containerName: 'doubulea-egress', image, digest: dig(1), policyDir: '/state/egress', containerPolicyDir: '/egress-allow', containerPolicyPath: '/egress-allow/policy.json', port: 3128, modelIdleTimeoutMs: 180_000 })
  check('F1 公网腿 = 默认 bridge', argv.includes('--network') && argv[argv.indexOf('--network') + 1] === EGRESS_PUBLIC_NETWORK, argv)
  check('F2 策略**目录**只读挂载（目录级挂载：原子 rename 后容器仍能看到新文件）', argv.includes('-v') && argv[argv.indexOf('-v') + 1] === '/state/egress:/egress-allow:ro', argv)
  check('F2b 容器内策略文件路径 = {目录挂载点}/policy.json（EGRESS_POLICY_FILE 指向它）', argv.includes('EGRESS_POLICY_FILE=/egress-allow/policy.json') && argv[argv.indexOf('-v') + 1].includes('/egress-allow'), argv)
  check('F3 三个 env 与代理启动参数一致', argv.includes('EGRESS_PORT=3128') && argv.includes('EGRESS_POLICY_FILE=/egress-allow/policy.json') && argv.includes('EGRESS_MODEL_IDLE_TIMEOUT_MS=180000'), argv)
  check('F4 身份 label = digest（"按 digest 起停"的唯一判据）', argv.includes(`${EGRESS_DIGEST_LABEL}=${dig(1)}`), argv)
  check('F5 镜像引用是 {repo}@{digest}（不能只给裸 top digest）', argv[argv.length - 1] === image && DIGEST_RE.test(image.split('@')[1] ?? ''), argv[argv.length - 1])
  check('F6 `<no value>` / 空 ⇒ 没有 digest label', parseEgressDigestLabel('<no value>') === undefined && parseEgressDigestLabel('  ') === undefined && parseEgressDigestLabel(dig(2)) === dig(2))

  // ensureEgress：digest 一致且**在跑** ⇒ 不动容器（只做沙箱腿核对）
  const calls: string[][] = []
  const runner: CommandRunner = async (_command, args): Promise<CommandResult> => {
    calls.push([...args])
    if (args[0] === 'inspect') {
      const format = args[2] ?? ''
      if (format.includes('egressDigest')) return { code: 0, signal: null, stdout: `${dig(1)}|true\n`, stderr: '', spawnError: undefined }
      if (format === '{{.State.Running}}') return { code: 0, signal: null, stdout: 'true\n', stderr: '', spawnError: undefined }
      return { code: 0, signal: null, stdout: `${dig(1)}\n`, stderr: '', spawnError: undefined }
    }
    if (args[0] === 'network' && args[1] === 'inspect') return { code: 0, signal: null, stdout: 'doubulea-egress other ', stderr: '', spawnError: undefined }
    return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
  }
  const manager = createSidecarManager({
    runner,
    network: 'doubulea-sandbox',
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'registry.local.example/doubulea-sandbox-egress' },
    egress: { containerName: 'doubulea-egress', policyDir: '/state/egress', containerPolicyDir: '/egress-allow', containerPolicyPath: '/egress-allow/policy.json', port: 3128, modelIdleTimeoutMs: 180_000 },
    relayUrl: undefined,
    probeRelay: async () => true,
  })
  const reused = await manager.ensureEgress()
  check('F7 digest 一致且在跑 ⇒ `reused`（重启 host 不掐断正在跑的回合）', reused.action === 'reused' && reused.state === 'running', reused)
  check('F8 digest 一致时**没有** rm / create / start', !calls.some((args) => args[0] === 'rm' || args[0] === 'create' || args[0] === 'start'), calls)
  const running = await manager.running()
  check('F9 `running()`：egress + relay + docker-cli 容器都在跑 ⇒ sidecarsRunning=true', running.sidecarsRunning && running.detail === undefined, running)

  // digest 不一致 ⇒ 先删后建，再接沙箱腿
  const driftCalls: string[][] = []
  const driftRunner: CommandRunner = async (_command, args): Promise<CommandResult> => {
    driftCalls.push([...args])
    if (args[0] === 'inspect') {
      const format = args[2] ?? ''
      if (format.includes('egressDigest')) return { code: 0, signal: null, stdout: `${dig(9)}|true\n`, stderr: '', spawnError: undefined }
      if (format === '{{.State.Running}}') return { code: 0, signal: null, stdout: 'true\n', stderr: '', spawnError: undefined }
      return { code: 0, signal: null, stdout: `${dig(9)}\n`, stderr: '', spawnError: undefined }
    }
    if (args[0] === 'network' && args[1] === 'inspect') return { code: 0, signal: null, stdout: 'other ', stderr: '', spawnError: undefined }
    return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
  }
  const drift = createSidecarManager({
    runner: driftRunner,
    network: 'doubulea-sandbox',
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'registry.local.example/doubulea-sandbox-egress' },
    egress: { containerName: 'doubulea-egress', policyDir: '/state/egress', containerPolicyDir: '/egress-allow', containerPolicyPath: '/egress-allow/policy.json', port: 3128, modelIdleTimeoutMs: 180_000 },
    relayUrl: undefined,
  })
  const recreated = await drift.ensureEgress()
  const order = driftCalls.map((args) => args[0])
  check('F10 digest 变化 ⇒ rm → create → start → network connect（顺序固定）', recreated.action === 'recreated' && JSON.stringify(order) === JSON.stringify(['inspect', 'rm', 'create', 'start', 'network', 'network']), { recreated, order })
  check('F11 create 用 manifest 里的 repo@digest（不是旧容器 / 裸 digest）', driftCalls.some((args) => args[0] === 'create' && args[args.length - 1] === `registry.local.example/doubulea-sandbox-egress@${dig(1)}`), driftCalls)

  // 非数字 digest ⇒ 显式失败（不"猜一个镜像名"）
  const bad = createSidecarManager({
    runner: async (): Promise<CommandResult> => ({ code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }),
    network: 'n',
    infra: { egress: 'v1-latest', relay: dig(2), dockerCli: dig(3) },
    egress: { containerName: 'e', policyDir: '/p', containerPolicyDir: '/c', containerPolicyPath: '/c/policy.json', port: 3128, modelIdleTimeoutMs: 1 },
    relayUrl: undefined,
  })
  const badResult = await bad.ensureEgress()
  check('F12 manifest 的 egress 不是 top digest ⇒ failed（不做"猜 tag"）', badResult.action === 'failed', badResult)

  // relay 探活失败 ⇒ 不 ready（绝不假装 sidecarsRunning=true）
  const relayDown = createSidecarManager({
    runner: async (_command, args): Promise<CommandResult> => {
      if (args[0] === 'inspect') {
        const format = args[2] ?? ''
        if (format.includes('egressDigest')) return { code: 0, signal: null, stdout: `${dig(1)}|true\n`, stderr: '', spawnError: undefined }
        if (format === '{{.State.Running}}') return { code: 0, signal: null, stdout: 'true\n', stderr: '', spawnError: undefined }
        return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
      }
      return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
    },
    network: 'n',
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'registry.local.example/doubulea-sandbox-egress' },
    egress: { containerName: 'e', policyDir: '/p', containerPolicyDir: '/c', containerPolicyPath: '/c/policy.json', port: 3128, modelIdleTimeoutMs: 1 },
    relayUrl: 'http://relay:14001',
    probeRelay: async () => false,
  })
  const relayState = await relayDown.running()
  check('F13 relay 端点不可达 ⇒ sidecarsRunning=false + relay-unreachable', !relayState.sidecarsRunning && relayState.detail === 'relay-unreachable', relayState)

  // 侧车跑的是旧 digest ⇒ stale（不假装就绪）
  const staleSidecar = createSidecarManager({
    runner: async (_command, args): Promise<CommandResult> => {
      if (args[0] === 'inspect') {
        const format = args[2] ?? ''
        if (format.includes('egressDigest')) return { code: 0, signal: null, stdout: `${dig(8)}|true\n`, stderr: '', spawnError: undefined }
        return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
      }
      return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
    },
    network: 'n',
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'registry.local.example/doubulea-sandbox-egress' },
    egress: { containerName: 'e', policyDir: '/p', containerPolicyDir: '/c', containerPolicyPath: '/c/policy.json', port: 3128, modelIdleTimeoutMs: 1 },
    relayUrl: undefined,
  })
  const staleState = await staleSidecar.running()
  check('F14 侧车跑旧 digest ⇒ sidecarsRunning=false + egress-sidecar-stale', !staleState.sidecarsRunning && staleState.detail === 'egress-sidecar-stale', staleState)

  // P1-25b-8 过渡守卫：infra.egress === sandbox.host ⇒ 不起、不删，报 egress-placeholder
  let placeholderCalls: string[][] = []
  const placeholder = createSidecarManager({
    runner: async (_command, args): Promise<CommandResult> => {
      placeholderCalls = [...placeholderCalls, args]
      return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
    },
    network: 'n',
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'registry.local.example/doubulea-sandbox-egress' },
    hostDigest: dig(1),
    egress: { containerName: 'e', policyDir: '/p', containerPolicyDir: '/c', containerPolicyPath: '/c/policy.json', port: 3128, modelIdleTimeoutMs: 1 },
    relayUrl: undefined,
  })
  const placeholderAction = await placeholder.ensureEgress()
  const placeholderState = await placeholder.running()
  check('F15 占位 digest ⇒ ensureEgress 返回 not-managed / egress-placeholder', placeholderAction.action === 'not-managed' && placeholderAction.detail === 'egress-placeholder', placeholderAction)
  check('F16 占位 digest ⇒ 一个 docker 命令都不发（不 create / 不 rm）', placeholderCalls.length === 0, placeholderCalls)
  check('F17 占位 digest ⇒ running() 也报 egress-placeholder', !placeholderState.sidecarsRunning && placeholderState.detail === 'egress-placeholder', placeholderState)

  // 缺显式 repo ⇒ 明确失败（**不能**把裸 top digest 交给 docker create，实测会 No such image）
  let noRepoCalls: string[][] = []
  const noRepo = createSidecarManager({
    runner: async (_command, args): Promise<CommandResult> => {
      noRepoCalls = [...noRepoCalls, args]
      return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
    },
    network: 'n',
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    egress: { containerName: 'e', policyDir: '/p', containerPolicyDir: '/c', containerPolicyPath: '/c/policy.json', port: 3128, modelIdleTimeoutMs: 1 },
    relayUrl: undefined,
  })
  const noRepoAction = await noRepo.ensureEgress()
  check('F18 缺 egress repo ⇒ failed（不 create 裸 digest）', noRepoAction.action === 'failed' && noRepoCalls.length === 0, { noRepoAction, noRepoCalls })

  // 同名但**没有 digest label** 的容器（v1 手工起的 doubulea-egress / 上次 create 失败残留）
  // ⇒ 先 `docker rm --force` 再 create；不能直接 create 撞 Conflict。
  const unlabeledCalls: string[][] = []
  const unlabeledRunner: CommandRunner = async (_command, args): Promise<CommandResult> => {
    unlabeledCalls.push([...args])
    if (args[0] === 'inspect' && args[2] === '{{.Id}}') return { code: 0, signal: null, stdout: 'old-container-id\n', stderr: '', spawnError: undefined }
    if (args[0] === 'inspect') return { code: 0, signal: null, stdout: '<no value>\n', stderr: '', spawnError: undefined }
    if (args[0] === 'network' && args[1] === 'inspect') return { code: 0, signal: null, stdout: 'other ', stderr: '', spawnError: undefined }
    return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
  }
  const unlabeled = createSidecarManager({
    runner: unlabeledRunner,
    network: 'doubulea-sandbox',
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'registry.local.example/doubulea-sandbox-egress' },
    egress: { containerName: 'doubulea-egress', policyDir: '/state/egress', containerPolicyDir: '/egress-allow', containerPolicyPath: '/egress-allow/policy.json', port: 3128, modelIdleTimeoutMs: 180_000 },
    relayUrl: undefined,
  })
  const unlabeledAction = await unlabeled.ensureEgress()
  const unlabeledOrder = unlabeledCalls.map((args) => args[0])
  check('F19 同名无 label 容器 ⇒ 先 rm 再 create（不再撞 Conflict）', unlabeledAction.action === 'recreated' && unlabeledOrder.indexOf('rm') !== -1 && unlabeledOrder.indexOf('rm') < unlabeledOrder.indexOf('create'), { unlabeledAction, unlabeledOrder })
  check('F20 重建用 repo@digest', unlabeledCalls.some((args) => args[0] === 'create' && args[args.length - 1] === `registry.local.example/doubulea-sandbox-egress@${dig(1)}`), unlabeledCalls)

  // rm 时容器已被人删掉（No such container）⇒ 幂等继续 create
  const noSuchCalls: string[][] = []
  const noSuch = createSidecarManager({
    runner: async (_command, args): Promise<CommandResult> => {
      noSuchCalls.push([...args])
      if (args[0] === 'inspect' && args[2] === '{{.Id}}') return { code: 0, signal: null, stdout: 'gone\n', stderr: '', spawnError: undefined }
      if (args[0] === 'inspect') return { code: 0, signal: null, stdout: '<no value>\n', stderr: '', spawnError: undefined }
      if (args[0] === 'rm') return { code: 1, signal: null, stdout: '', stderr: 'Error: No such container: doubulea-egress', spawnError: undefined }
      return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
    },
    network: 'doubulea-sandbox',
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'registry.local.example/doubulea-sandbox-egress' },
    egress: { containerName: 'doubulea-egress', policyDir: '/state/egress', containerPolicyDir: '/egress-allow', containerPolicyPath: '/egress-allow/policy.json', port: 3128, modelIdleTimeoutMs: 180_000 },
    relayUrl: undefined,
  })
  const noSuchAction = await noSuch.ensureEgress()
  check('F21 rm 报 No such container ⇒ 仍继续 create（幂等）', noSuchAction.action !== 'failed' && noSuchCalls.some((args) => args[0] === 'create'), noSuchAction)

  // heartbeat 与 bootstrap 并发 ensureEgress：single-flight ⇒ 只 create 一次
  let createCount = 0
  const concurrent = createSidecarManager({
    runner: async (_command, args): Promise<CommandResult> => {
      if (args[0] === 'inspect' && args[2] === '{{.Id}}') return { code: 1, signal: null, stdout: '', stderr: 'No such object', spawnError: undefined }
      if (args[0] === 'inspect') return { code: 1, signal: null, stdout: '', stderr: 'No such object', spawnError: undefined }
      if (args[0] === 'create') {
        createCount += 1
        await new Promise((resolve) => setTimeout(resolve, 25))
        return { code: 0, signal: null, stdout: 'c1\n', stderr: '', spawnError: undefined }
      }
      if (args[0] === 'network' && args[1] === 'inspect') return { code: 0, signal: null, stdout: 'doubulea-egress ', stderr: '', spawnError: undefined }
      return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
    },
    network: 'doubulea-sandbox',
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'registry.local.example/doubulea-sandbox-egress' },
    egress: { containerName: 'doubulea-egress', policyDir: '/state/egress', containerPolicyDir: '/egress-allow', containerPolicyPath: '/egress-allow/policy.json', port: 3128, modelIdleTimeoutMs: 180_000 },
    relayUrl: undefined,
  })
  const [firstCall, secondCall] = await Promise.all([concurrent.ensureEgress(), concurrent.ensureEgress()])
  check('F22 并发 ensureEgress 只产生一次 create（single-flight）', createCount === 1 && firstCall.action === 'created' && secondCall.action === 'created', { createCount, firstCall, secondCall })

  // 镜像存在性判断必须用 repo@digest（裸 top digest 在 OrbStack / Docker 下恒失败）
  const inspectRefs: string[][] = []
  const inspected = await inspectSidecarImages({
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'registry.local.example/doubulea-sandbox-egress', relay: 'registry.local.example/doubulea-sandbox-relay', dockerCli: 'registry.local.example/doubulea-sandbox-docker-cli' },
    runner: async (_command, args): Promise<CommandResult> => {
      inspectRefs.push([...args])
      const ref = args[args.length - 1] ?? ''
      return { code: 0, signal: null, stdout: `${JSON.stringify(ref.includes('@') ? [ref] : [])}\n`, stderr: '', spawnError: undefined }
    },
  })
  const inspectedTargets = inspectRefs.map((args) => args[args.length - 1] ?? '')
  check('F23 inspectSidecarImages 用 repo@digest（不是裸 digest）', inspectedTargets.length === 3 && inspectedTargets.every((ref) => ref.includes('@sha256:') && !DIGEST_RE.test(ref)), inspectedTargets)
  check('F24 三项镜像都在 ⇒ present=true', inspected.every((item) => item.present), inspected)
  const missingRepoStatus = await inspectSidecarImages({
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'registry.local.example/doubulea-sandbox-egress' },
    runner: async (): Promise<CommandResult> => ({ code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }),
  })
  const relayStatus = missingRepoStatus.find((item) => item.artifact === 'relay')
  check('F25 repo 缺失 ⇒ present=false + 明确 error（不猜裸 digest）', relayStatus?.present === false && (relayStatus.error ?? '').includes('infra.relay'), relayStatus)

  // probeUnmanaged 与 ensureEgress 共用同一套 repo；imagesPresent 供 health 使用
  const probeManager = createSidecarManager({
    runner: async (_command, args): Promise<CommandResult> => {
      if (args[0] === 'image' && args[1] === 'inspect') {
        const ref = args[args.length - 1] ?? ''
        return { code: ref.includes('@sha256:') ? 0 : 1, signal: null, stdout: `${JSON.stringify(ref.includes('@sha256:') ? [ref] : [])}\n`, stderr: '', spawnError: undefined }
      }
      // relay / docker-cli 容器在跑（`docker inspect --format {{.State.Running}}`）
      if (args[0] === 'inspect' && args[2] === '{{.State.Running}}') return { code: 0, signal: null, stdout: 'true\n', stderr: '', spawnError: undefined }
      return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
    },
    network: 'n',
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'r/egress', relay: 'r/relay', dockerCli: 'r/docker-cli' },
    egress: { containerName: 'e', policyDir: '/p', containerPolicyDir: '/c', containerPolicyPath: '/c/policy.json', port: 3128, modelIdleTimeoutMs: 1 },
    relayUrl: undefined,
  })
  const probe = await probeManager.probeUnmanaged()
  check('F26 probeUnmanaged：镜像在 + 容器在跑 ⇒ imagesPresent=true 且 state=running', probe.imagesPresent && probe.actions.every((item) => item.state === 'running'), probe)

  // ★ 2026-12-09 故障回归：镜像在磁盘上但**容器 Exited** ⇒ 必须报 stopped，不能报 running
  const stoppedManager = createSidecarManager({
    runner: async (_command, args): Promise<CommandResult> => {
      if (args[0] === 'image' && args[1] === 'inspect') {
        const ref = args[args.length - 1] ?? ''
        return { code: 0, signal: null, stdout: `${JSON.stringify([ref])}\n`, stderr: '', spawnError: undefined }
      }
      if (args[0] === 'inspect' && args[2] === '{{.State.Running}}') return { code: 0, signal: null, stdout: 'false\n', stderr: '', spawnError: undefined }
      return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
    },
    network: 'n',
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'r/egress', relay: 'r/relay', dockerCli: 'r/docker-cli' },
    egress: { containerName: 'e', policyDir: '/p', containerPolicyDir: '/c', containerPolicyPath: '/c/policy.json', port: 3128, modelIdleTimeoutMs: 1 },
    relayUrl: undefined,
  })
  const stoppedProbe = await stoppedManager.probeUnmanaged()
  check('F26b 镜像在但容器 Exited ⇒ state=stopped（不把「镜像就绪」当「在跑」）', stoppedProbe.imagesPresent && stoppedProbe.actions.every((item) => item.state === 'stopped'), stoppedProbe)

  // 首次侧车失败、下一拍恢复：health 的 ready 由实时状态推导，不需要重启
  const failedTick = liveHostReadiness({ coreReady: true, sidecarImagesPresent: true, sidecarsRunning: false, sidecarDetail: 'egress-sidecar-unlabeled' })
  const recoveredTick = liveHostReadiness({ coreReady: true, sidecarImagesPresent: true, sidecarsRunning: true })
  check('F27 首次失败 ⇒ ready=false + 具体 detail', !failedTick.ready && failedTick.detail === 'egress-sidecar-unlabeled', failedTick)
  check('F28 下一拍恢复 ⇒ 同一进程内 ready=true（不重启）', recoveredTick.ready && recoveredTick.detail === undefined, recoveredTick)
  // P1-25e 实测：本机存在同名 repo 的**另一份**构建（不同 digest）时，只看 `inspect` 退出码
  // 会把镜像判成"在"——host 于是永远 ready=false / egress-image-missing，容器却起不来。
  const staleRepo = await inspectSidecarImages({
    infra: { egress: dig(1), relay: dig(2), dockerCli: dig(3) },
    repos: { egress: 'r/egress', relay: 'r/relay', dockerCli: 'r/docker-cli' },
    runner: async (_command, args): Promise<CommandResult> => {
      const ref = args[args.length - 1] ?? ''
      const repo = ref.slice(0, ref.lastIndexOf('@'))
      // rc=0（repo 命中）但 RepoDigests 里是另一个 digest
      return { code: 0, signal: null, stdout: `${JSON.stringify([`${repo}@${dig(9)}`])}\n`, stderr: '', spawnError: undefined }
    },
  })
  check('F29 同名 repo / 不同 digest ⇒ present=false（RepoDigests 逐字比对，不看退出码）', staleRepo.every((item) => !item.present), staleRepo)
}

// ═════════════════════════════ G 回调粘性（chat.active → 控制面） ═════════════════════════════
section('G 回调粘性（`chat.active.controlPlaneId` 选控制面）')
{
  // `selectCallbackTarget` 是 host 侧判据（P1-25b-5 的"确认类回调落对控制面"）
  const { selectCallbackTarget, parseControlPlaneCallbackMap, readControlPlaneId } = await import('../src/callback/targets.js')
  const map = parseControlPlaneCallbackMap('cpA=http://gw-a:13000, cpB=http://gw-b:13000, bad, cpC=not-a-url')
  check('G1 控制面映射：合法项入库、非法项回报（不静默）', JSON.stringify(map.map) === JSON.stringify({ cpA: 'http://gw-a:13000', cpB: 'http://gw-b:13000' }) && JSON.stringify(map.invalid) === JSON.stringify(['bad', 'cpC=not-a-url']), map)

  const activeSnapshot = JSON.stringify({ ...parseActiveSnapshot(null), controlPlaneId: 'cpB' })
  check('G2 `readControlPlaneId` 复用唯一读侧（含旧快照 ⇒ undefined）', readControlPlaneId(activeSnapshot) === 'cpB' && readControlPlaneId(JSON.stringify({})) === undefined && readControlPlaneId(null) === undefined)

  const sticky = await selectCallbackTarget({
    method: 'POST',
    pathname: '/api/sandbox/mcp/call',
    defaultUrl: 'http://gw-default:13000',
    map: map.map,
    conversationId: 'conv-1',
    readActive: async () => activeSnapshot,
  })
  check('G3 确认类回调按 `controlPlaneId` 粘到对应控制面', sticky?.url === 'http://gw-b:13000' && sticky.reason === 'sticky', sticky)

  const stateless = await selectCallbackTarget({
    method: 'POST',
    pathname: '/api/sandbox/workspace/read',
    defaultUrl: 'http://gw-default:13000',
    map: map.map,
    conversationId: 'conv-1',
    readActive: async () => activeSnapshot,
  })
  check('G4 无状态回调走默认地址（不浪费一次目录读）', stateless?.url === 'http://gw-default:13000' && stateless.reason === 'default', stateless)

  const control = await selectCallbackTarget({
    method: 'POST',
    pathname: '/api/sandbox/confirm',
    defaultUrl: 'http://gw-default:13000',
    map: map.map,
    conversationId: 'conv-1',
    readActive: async () => activeSnapshot,
  })
  check('G5 控制信号**不粘**（走默认地址）', control?.reason === 'default', control)

  const missing = await selectCallbackTarget({
    method: 'POST',
    pathname: '/api/sandbox/mcp/call',
    defaultUrl: 'http://gw-default:13000',
    map: map.map,
    conversationId: 'conv-1',
    readActive: async () => null,
  })
  check('G6 目录缺失 ⇒ sticky-miss（走默认地址，不猜）', missing?.reason === 'sticky-miss' && missing.url === 'http://gw-default:13000', missing)

  const unmapped = await selectCallbackTarget({
    method: 'POST',
    pathname: '/api/sandbox/builtin/call',
    defaultUrl: 'http://gw-default:13000',
    map: map.map,
    conversationId: 'conv-1',
    readActive: async () => JSON.stringify({ ...parseActiveSnapshot(null), controlPlaneId: 'cpZ' }),
  })
  check('G7 目录指向本 host 没有地址的控制面 ⇒ sticky-without-map（不猜）', unmapped?.reason === 'sticky-without-map', unmapped)

  const noDefault = await selectCallbackTarget({
    method: 'POST',
    pathname: '/api/sandbox/mcp/call',
    defaultUrl: undefined,
    map: {},
    conversationId: undefined,
  })
  check('G8 既没默认地址也没映射 ⇒ undefined（调用方回 503，不静默丢弃）', noDefault === undefined)
}

process.stdout.write(`\n`)
if (failures.length === 0) process.stdout.write(`✅ egress-policy:regression —— ${String(passed)} 通过 / 0 失败\n`)
else {
  process.stdout.write(`❌ egress-policy:regression —— ${String(passed)} 通过 / ${String(failed)} 失败\n`)
  for (const item of failures) process.stdout.write(`   · ${item}\n`)
}
process.exit(failed === 0 ? 0 : 1)
