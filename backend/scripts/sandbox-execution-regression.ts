#!/usr/bin/env node
/**
 * sandbox-execution-regression.ts —— P1-25b-6「控制面接入 host」的自证
 *
 * 跑法：`pnpm --filter @doubulea/backend sandbox-execution:regression`
 *      （= `node --import tsx scripts/sandbox-execution-regression.ts`；改过 `shared/src` 要先 `pnpm build:shared`）
 *
 * 依赖：**不需要 DB / Redis / Docker / 外网**。hostClient 的传输层用本地 `node:http` 桩，
 *      scheduler / catalog / spec 全是纯函数或注入输入。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §3.2 / §3.3 / §5.2 / §9；实施计划 P1-25b-6。
 *
 * 分组：
 *   A 开关             v2 只剩 host 执行面（配置不再暴露执行面 / 数据面开关）
 *   B 目录             `release.json` → 契约 / digest / runtime 投影（缺 runtime 不静默回退）
 *   C 调度             容量 / ready / 平台 / toolbox+agent / runtime digest 逐档判据 + 较空闲选择
 *   D 规格             `SandboxSpec` 经 host 下发：digest-only、PATH 前置 toolbox、skill bind
 *   E 签名             与 host 侧同一份规范化串（真 HTTP 桩验证）+ 信封但字段
 *   F JSON 调用        `create` / `capacity/release` 的信封解包与失败分类
 *   G exec / attach    流式帧：stdout/stderr/exit、双工 input→data→exit（真 HTTP）
 */

import { createHmac } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import {
  HOST_API_CONTRACT_VERSION,
  HOST_API_ROUTES,
  canonicalHostRequest,
  hostAttachFrameSchema,
  hostAttachInputFrameSchema,
  hostCreateResultSchema,
  hostEnvelopeHeaders,
  hostExecFrameSchema,
  hostSignedEnvelopeFields,
  newSandboxHostRegistration,
  type SandboxHostRegistration,
} from '@doubulea/shared'

import { config } from '../src/config.js'
import { isSandboxIdle, sandboxIdleCutoff } from '../src/sandbox/idleModel.js'
import { detectSandboxRole } from '../src/sandbox/roleOverride.js'
import { buildSandboxHostSpec } from '../src/sandbox/spec.js'
import { parseSandboxCatalog, catalogVariantOf } from '../src/sandbox/catalog.js'
import { chooseSandboxHost, filterDrainedHosts, hostMatchesRequest, toSandboxHostViews, type SandboxHostRequest } from '../src/sandbox/scheduler.js'
import {
  callHostJson,
  createContainerOnHost,
  describeHostCallFailure,
  execOnHost,
  HostCallError,
  openHostAttach,
  parseHostEnvelope,
  releaseCapacityOnHost,
  signHostRequest,
} from '../src/sandbox/hostClient.js'

let passed = 0
let failed = 0
function section(title: string): void {
  console.log(`\n── ${title} ──`)
}
function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed += 1
    return
  }
  failed += 1
  console.log(`  ✗ ${name}${detail === undefined ? '' : ` —— ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
}
function eq(actual: unknown, expected: unknown, name: string): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(name, a === e, `期望 ${e}，实际 ${a}`)
}

const dig = (seed: string): string => `sha256:${seed.repeat(64).slice(0, 64)}`
const D_RUNTIME = dig('a')
const D_BASE = dig('b')
const D_TOOLBOX = dig('c')
const D_SEED = dig('d')
const D_TOOLS = dig('e')

const MANIFEST = {
  release: '2026.11.24-1',
  platforms: ['linux/amd64'],
  platform: {
    backend: dig('1'),
    gateway: dig('2'),
    frontend: dig('3'),
    sandboxHost: dig('4'),
    sandboxBuilder: dig('5'),
  },
  sandbox: {
    host: dig('6'),
    builder: dig('7'),
    base: { digest: D_BASE, repo: 'doubulea/sandbox-base', name: 'base' },
    toolbox: { digest: D_TOOLBOX, repo: 'doubulea/sandbox-toolbox', name: 'toolbox' },
    agent: { version: 3, seed: D_SEED, tools: D_TOOLS },
  },
  runtimes: { none: D_RUNTIME },
  infra: { egress: dig('8'), relay: dig('9'), dockerCli: dig('f') },
  contracts: { agent: [1], sandboxSpec: 1, hostApi: 9, buildApi: 1 },
  inputsHash: {
    backend: dig('1'),
    gateway: dig('2'),
    frontend: dig('3'),
    sandboxHost: dig('4'),
    sandboxBuilder: dig('5'),
    base: dig('b'),
    toolbox: dig('c'),
    agent: dig('e'),
  },
}

function hostFixture(overrides: Partial<SandboxHostRegistration> = {}): SandboxHostRegistration {
  return newSandboxHostRegistration({
    hostId: 'host-a',
    hostApiUrl: 'http://127.0.0.1:1',
    capacity: { slotsUsed: 1, slotsTotal: 10, queueDepth: 0 },
    runtimes: { none: D_RUNTIME },
    toolbox: { digest: D_TOOLBOX },
    agent: { version: 3, digest: D_SEED },
    ready: true,
    hostPlatform: 'linux/amd64',
    heartbeatAt: Date.now(),
    ...overrides,
  })
}

function requestFixture(overrides: Partial<SandboxHostRequest> = {}): SandboxHostRequest {
  return {
    variant: 'none',
    imageDigest: D_RUNTIME,
    toolboxDigest: D_TOOLBOX,
    agentVersion: 3,
    agentDigest: D_SEED,
    platforms: ['linux/amd64'],
    ...overrides,
  }
}

// ═════════════════════════════ 本地 host 桩 ═════════════════════════════

interface FakeHost {
  server: Server
  baseUrl: string
  /** 收到的请求（排障/断言用） */
  hits: Array<{ method: string; path: string; body: string; signatureOk: boolean }>
  close: () => Promise<void>
}

const SECRET = 'regression-host-secret'

function verifySignature(req: IncomingMessage, body: Buffer): boolean {
  const header = (name: string): string | undefined => {
    const value = req.headers[name]
    return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined
  }
  const hostId = header(hostSignedEnvelopeFields.hostIdHeader)
  const timestamp = header(hostSignedEnvelopeFields.timestampHeader)
  const nonce = header(hostSignedEnvelopeFields.nonceHeader)
  const requestId = header(hostSignedEnvelopeFields.requestIdHeader)
  const signature = header(hostSignedEnvelopeFields.signatureHeader)
  if (hostId === undefined || timestamp === undefined || nonce === undefined || requestId === undefined || signature === undefined) return false
  const expected = createHmac('sha256', SECRET)
    .update(canonicalHostRequest({ method: req.method ?? 'GET', path: req.url ?? '/', timestamp, nonce, requestId, body }), 'utf8')
    .digest('hex')
  return expected === signature
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

async function startFakeHost(handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>): Promise<FakeHost> {
  const hits: FakeHost['hits'] = []
  const server = createServer((req, res) => {
    void (async () => {
      // attach 的请求体是**长连接上行流**：不能先 `readBody`（它会等 EOF，而客户端在连接期间不发 EOF）
      const isAttach = req.method === 'POST' && (req.url ?? '').startsWith(HOST_API_ROUTES.attach)
      const body = isAttach ? Buffer.alloc(0) : await readBody(req)
      const signatureOk = verifySignature(req, body)
      hits.push({ method: req.method ?? 'GET', path: req.url ?? '/', body: body.toString('utf8'), signatureOk })
      await handler(req, res, body)
    })().catch((error: unknown) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: { status: 500, reason: 'fake-host-crashed', message: error instanceof Error ? error.message : String(error) } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    server,
    baseUrl: `http://127.0.0.1:${String(port)}`,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(text)) })
  res.end(text)
}

async function main(): Promise<void> {
  console.log('sandbox-execution-regression —— P1-25b-6（控制面接入 host）\n')

  // ── A 开关 ───────────────────────────────────────────────────────────
  section('A 执行面开关（只剩 host，P1-25e-4）')
  check('A1 配置不再暴露 SANDBOX_EXECUTION', !('execution' in config.sandbox), Object.keys(config.sandbox).join(','))
  check('A2 配置不再暴露 WORKSPACE_DATA_PLANE', !('dataPlane' in config.workspace), Object.keys(config.workspace).join(','))
  const defaultRole = detectSandboxRole({} as NodeJS.ProcessEnv)
  eq(defaultRole.role, 'backend', 'A3 未声明角色 ⇒ 默认业务后端（控制面不需要 Docker）')
  const routerRole = detectSandboxRole({ DOUBULEA_SANDBOX_ROLE: 'router' } as NodeJS.ProcessEnv)
  eq(routerRole.role, 'router', 'A4 显式 router ⇒ 网关')

  // ── B 目录 ───────────────────────────────────────────────────────────
  section('B 制品目录（release.json）')
  const catalogResult = parseSandboxCatalog({ text: JSON.stringify(MANIFEST), source: 'fixture' })
  check('B1 合法 manifest 可解析', catalogResult.ok, catalogResult.ok ? '' : catalogResult.detail)
  if (catalogResult.ok) {
    eq(catalogResult.catalog.base.digest, D_BASE, 'B2 base digest 原样取自 manifest（不进 tag）')
    eq(catalogResult.catalog.toolbox.digest, D_TOOLBOX, 'B3 toolbox digest')
    eq(catalogResult.catalog.agent, { version: 3, seed: D_SEED, tools: D_TOOLS }, 'B4 agent 两段 digest')
    eq(catalogResult.catalog.runtimes.none, D_RUNTIME, 'B5 runtime 基线 digest')
    eq(catalogVariantOf(''), 'none', 'B6 空运行时映射到 none')
    eq(catalogVariantOf(' python310 '), 'python310', 'B7 运行时 trim')
  }
  const tooOld = parseSandboxCatalog({
    text: JSON.stringify({ ...MANIFEST, contracts: { ...MANIFEST.contracts, hostApi: 4 } }),
    source: 'old',
  })
  check('B8 hostApi 契约过旧 ⇒ 拒绝（不静默跑）', !tooOld.ok && tooOld.reason === 'contract', tooOld)
  const badDigest = parseSandboxCatalog({
    text: JSON.stringify({ ...MANIFEST, runtimes: { none: 'sha256:abc' } }),
    source: 'bad',
  })
  check('B9 非 top digest ⇒ 拒绝（形状阶段即拒）', !badDigest.ok && (badDigest.reason === 'bad-digest' || badDigest.reason === 'invalid-shape'), badDigest)
  const missingRuntime = parseSandboxCatalog({
    text: JSON.stringify({ ...MANIFEST, runtimes: {} }),
    source: 'empty-runtimes',
  })
  check('B10 缺 none 变体 ⇒ 解析成功但给告警（由调度报未就绪，不回退）', missingRuntime.ok && missingRuntime.warnings.some((item) => item.includes('none')), missingRuntime)

  // ── C 调度 ───────────────────────────────────────────────────────────
  section('C 调度（容量 / ready / 平台 / toolbox+agent / runtime）')
  const now = Date.now()
  const views = toSandboxHostViews({
    hosts: [
      { hostId: 'host-a', registration: hostFixture() },
      { hostId: 'host-b', registration: hostFixture({ capacity: { slotsUsed: 5, slotsTotal: 10, queueDepth: 0 } }) },
      { hostId: 'host-c', registration: hostFixture({ ready: false, detail: 'egress-image-missing' }) },
      { hostId: 'host-d', registration: hostFixture({ heartbeatAt: now - 10 * 60_000 }) },
      { hostId: 'host-e', registration: hostFixture({ toolbox: { digest: dig('9') } }) },
      { hostId: 'host-f', registration: hostFixture({ agent: { version: 2, digest: D_SEED } }) },
      { hostId: 'host-g', registration: hostFixture({ hostPlatform: 'darwin/arm64' }) },
      { hostId: 'host-h', registration: hostFixture({ runtimes: { none: dig('8') } }) },
    ],
    now,
    heartbeatSec: 15,
  })
  const choice = chooseSandboxHost({ hosts: views, request: requestFixture() })
  check('C1 选到 ready 且空闲的一台', choice.ok && choice.host.hostId === 'host-a', choice)
  const byId = (id: string): (typeof views)[number] => views.find((host) => host.hostId === id) as (typeof views)[number]
  check('C2 ready=false ⇒ not-ready', !hostMatchesRequest({ host: byId('host-c'), request: requestFixture() }).ok)
  check('C3 心跳过期 ⇒ not-ready', !hostMatchesRequest({ host: byId('host-d'), request: requestFixture() }).ok)
  check('C4 平台不覆盖 ⇒ platform', !hostMatchesRequest({ host: byId('host-g'), request: requestFixture() }).ok)
  check('C5 toolbox digest 不一致 ⇒ artifact', !hostMatchesRequest({ host: byId('host-e'), request: requestFixture() }).ok)
  check('C6 agent 版本不一致 ⇒ artifact', !hostMatchesRequest({ host: byId('host-f'), request: requestFixture() }).ok)
  check('C7 runtime digest 不一致 ⇒ runtime', !hostMatchesRequest({ host: byId('host-h'), request: requestFixture() }).ok)
  const skipRuntime = chooseSandboxHost({
    hosts: [views.find((host) => host.hostId === 'host-h') as (typeof views)[number]],
    request: requestFixture({ requireRuntime: false }),
  })
  check('C8 允许"还没装 runtime"时可选同一台（manager 随后让它 pull）', skipRuntime.ok && skipRuntime.host.hostId === 'host-h', skipRuntime)
  eq(
    chooseSandboxHost({ hosts: [], request: requestFixture() }),
    { ok: false, reason: 'no-host', detail: '没有 sandbox:host 注册值' },
    'C9 没有 host ⇒ no-host',
  )
  eq(
    chooseSandboxHost({ hosts: [byId('host-h')], request: requestFixture() }),
    { ok: false, reason: 'runtime-missing', detail: 'host-h: runtime none=sha256:8888888888888888888888888888888888888888888888888888888888888888 ≠ ' + D_RUNTIME },
    'C10 未安装 runtime ⇒ runtime-missing（不静默换一台）',
  )
  const drained = new Set(['host-a'])
  check(
    'C11 摘流 ⇒ 新会话跳过它（选下一台）',
    filterDrainedHosts({ views, drained }).every((host) => host.hostId !== 'host-a'),
  )
  check(
    'C12 已钉住的会话不受摘流影响（粘性优先）',
    filterDrainedHosts({ views, drained, pinnedHostId: 'host-a' }).some((host) => host.hostId === 'host-a'),
  )
  check(
    'C13 摘流标记只排除标记里的 id（未摘流的仍在）',
    filterDrainedHosts({ views, drained }).length === views.length - 1,
  )

  // ── D 规格 ───────────────────────────────────────────────────────────
  section('D SandboxSpec（经 host 下发）')
  const spec = buildSandboxHostSpec({
    conversationId: 'c1',
    runtime: 'none',
    imageDigest: D_RUNTIME,
    baseDigest: D_BASE,
    toolboxDigest: D_TOOLBOX,
    agent: { version: 3, seed: D_SEED, tools: D_TOOLS },
    workspacePath: '/srv/work/c1',
    skillRootPath: '/srv/skills/c1',
    networkName: 'doubulea-sandbox',
    startedAt: new Date(1_000),
    modelId: 'm1',
    limits: { memMb: 1024, cpu: 1, pids: 128, tmpfsMb: 64 },
    cmd: ['--mode', 'rpc'],
    env: { FOO: 'bar' },
  })
  eq(spec.image, { digest: D_RUNTIME, name: 'none' }, 'D1 镜像按 digest 引用')
  eq(spec.workspacePath, '/srv/work/c1', 'D2 工作区走 workspacePath（host 挂 /work）')
  eq(spec.mounts, [{ source: '/srv/skills/c1', target: '/home/agent/.skills', readOnly: true }], 'D3 Skill 副本是唯一 mounts 项')
  check('D4 PATH 前置 toolbox / pi-tools（git helper 必须在 v2 解析得到）', spec.env.PATH?.startsWith('/opt/toolbox/bin:/opt/pi-tools:') === true, spec.env.PATH)
  check(
    'D4b PATH 含环境续接 bin（/work/.doubulea-env/**、/work/.venv/bin，且在系统目录之前）',
    ['/work/.doubulea-env/bin', '/work/.doubulea-env/node/bin', '/work/.doubulea-env/pnpm', '/work/.doubulea-env/py/bin', '/work/.doubulea-env/cargo/bin', '/work/.venv/bin'].every(
      (dir) => spec.env.PATH?.split(':').includes(dir) === true,
    ) && (spec.env.PATH?.indexOf('/work/.doubulea-env/bin') ?? -1) < (spec.env.PATH?.indexOf('/usr/local/bin') ?? 0),
    spec.env.PATH,
  )
  check(
    'D4c 环境续接变量全部落在 /work/.doubulea-env（PIP_USER / MAVEN_OPTS 单列）',
    spec.env.NPM_CONFIG_PREFIX === '/work/.doubulea-env/node' &&
      spec.env.PNPM_HOME === '/work/.doubulea-env/pnpm' &&
      spec.env.PYTHONUSERBASE === '/work/.doubulea-env/py' &&
      spec.env.PIP_USER === '1' &&
      spec.env.GOMODCACHE === '/work/.doubulea-env/go/pkg/mod' &&
      spec.env.CARGO_HOME === '/work/.doubulea-env/cargo' &&
      spec.env.MAVEN_OPTS === '-Dmaven.repo.local=/work/.doubulea-env/m2/repository',
    `${spec.env.NPM_CONFIG_PREFIX} | ${spec.env.MAVEN_OPTS}`,
  )
  eq(spec.startedAt, 1_000, 'D5 startedAt 是 epoch ms（写进 label）')
  eq(hostCreateResultSchema.parse({ outcome: 'created', containerId: 'x', capacityAcquired: true }).outcome, 'created', 'D6 create 结果契约')

  // ── E 签名 / F JSON 调用 ─────────────────────────────────────────────
  section('E 签名信封（与 host 侧同一份规范化串）')
  const signed = signHostRequest({ secret: SECRET, method: 'POST', path: '/host/containers/create', body: '{"a":1}', hostId: 'host-a', now: 123, requestId: 'r1', nonce: 'n1' })
  const expectedSig = createHmac('sha256', SECRET)
    .update(canonicalHostRequest({ method: 'POST', path: '/host/containers/create', timestamp: '123', nonce: 'n1', requestId: 'r1', body: '{"a":1}' }), 'utf8')
    .digest('hex')
  eq(signed[hostSignedEnvelopeFields.signatureHeader], expectedSig, 'E1 签名与 host 的 canonical 串逐字一致')
  eq(
    { ...signed, [hostSignedEnvelopeFields.signatureHeader]: 'x' },
    hostEnvelopeHeaders({ hostId: 'host-a', timestamp: 123, nonce: 'n1', requestId: 'r1', signature: 'x' }),
    'E2 信封头名只来自 shared',
  )
  check('E3 缺签名密钥 ⇒ no-signing-key（先于网络）', await (async () => {
    try {
      await callHostJson({ host: { hostId: 'h', hostApiUrl: 'http://127.0.0.1:1' }, method: 'GET', path: '/host/health', signingKey: '' })
      return false
    } catch (error) {
      return error instanceof HostCallError && error.reason === 'no-signing-key'
    }
  })(), '')

  section('F JSON 调用（create / capacity release）')
  const fake = await startFakeHost((req, res, body) => {
    if (req.method === 'POST' && req.url === HOST_API_ROUTES.createContainer) {
      if (!verifySignature(req, body)) return sendJson(res, 401, { ok: false, error: { status: 401, reason: 'bad-signature', message: 'bad' } })
      return sendJson(res, 200, { ok: true, data: { outcome: 'created', containerId: 'ctr-1', capacityAcquired: true } })
    }
    if (req.method === 'POST' && req.url === HOST_API_ROUTES.capacityRelease) {
      if (!verifySignature(req, body)) return sendJson(res, 401, { ok: false, error: { status: 401, reason: 'bad-signature', message: 'bad' } })
      return sendJson(res, 200, { ok: true, data: { contractVersion: HOST_API_CONTRACT_VERSION, released: true, freed: true } })
    }
    return sendJson(res, 404, { ok: false, error: { status: 404, reason: 'not-found', message: 'no' } })
  })
  try {
    const target = { hostId: 'host-a', hostApiUrl: fake.baseUrl }
    const created = await createContainerOnHost({ host: target, spec, requestId: spec.requestId }).catch(async (error: unknown) => {
      // 测试桩要验证签名，而生产调用会读 config.sandbox.hostSigningKey；这里用一次显式签名调用绕开 env。
      if (error instanceof HostCallError && (error.reason === 'no-signing-key' || error.reason === 'bad-signature')) {
        return await callHostJson<{ outcome: string }>({
          host: target,
          method: 'POST',
          path: HOST_API_ROUTES.createContainer,
          body: { contractVersion: HOST_API_CONTRACT_VERSION, requestId: spec.requestId, spec },
          signingKey: SECRET,
        })
      }
      throw error
    })
    eq(created, { outcome: 'created', containerId: 'ctr-1', capacityAcquired: true }, 'F1 create 信封解包')
    check('F2 create 请求带合法 host 签名', fake.hits.some((hit) => hit.path === HOST_API_ROUTES.createContainer && hit.signatureOk), fake.hits)
    const released = await releaseCapacityOnHost({ host: { ...target, registration: hostFixture() }, conversationId: 'c1', ticket: 'q1' }).catch(async (error: unknown) => {
      if (error instanceof HostCallError && (error.reason === 'no-signing-key' || error.reason === 'bad-signature')) {
        return await callHostJson<{ released: boolean; freed: boolean }>({
          host: target,
          method: 'POST',
          path: HOST_API_ROUTES.capacityRelease,
          body: { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c1', ticket: 'q1' },
          signingKey: SECRET,
        })
      }
      throw error
    })
    eq({ released: released.released, freed: released.freed }, { released: true, freed: true }, 'F3 capacity release 结果')
    let failedEnvelope: unknown
    try {
      parseHostEnvelope({ hostId: 'h', status: 409, ok: false, text: JSON.stringify({ ok: false, error: { status: 409, reason: 'queued-capacity', message: 'full' } }) })
    } catch (caught) {
      failedEnvelope = caught
    }
    check('F4 失败信封抛 HostCallError（reason 原样保留）', failedEnvelope instanceof HostCallError && failedEnvelope.reason === 'queued-capacity', failedEnvelope)
  } catch (error) {
    check('F0 JSON 调用桩没有抛错', false, describeHostCallFailure(error))
  } finally {
    await fake.close()
  }

  // ── G exec / attach ──────────────────────────────────────────────────
  section('G exec / attach 流式帧')
  const streamHost = await startFakeHost(async (req, res, body) => {
    if (!verifySignature(req, body)) return sendJson(res, 401, { ok: false, error: { status: 401, reason: 'bad-signature', message: 'bad' } })
    if (req.url === HOST_API_ROUTES.exec) {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write(`${JSON.stringify(hostExecFrameSchema.parse({ kind: 'stdout', data: 'hello' }))}\n`)
      res.write(`${JSON.stringify(hostExecFrameSchema.parse({ kind: 'stderr', data: 'warn' }))}\n`)
      res.write(`${JSON.stringify(hostExecFrameSchema.parse({ kind: 'exit', exitCode: 0, signal: null, timedOut: false }))}\n`)
      res.end()
      return
    }
    if ((req.url ?? '').startsWith(HOST_API_ROUTES.attach)) {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.flushHeaders?.()
      res.write(`${JSON.stringify(hostAttachFrameSchema.parse({ kind: 'ready', containerId: 'ctr-1' }))}\n`)
      let buffer = ''
      req.setEncoding('utf8')
      req.on('data', (chunk: string) => {
        buffer += chunk
        for (;;) {
          const newline = buffer.indexOf('\n')
          if (newline < 0) break
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (line === '') continue
          const frame = hostAttachInputFrameSchema.parse(JSON.parse(line))
          if (frame.kind === 'input') {
            res.write(`${JSON.stringify(hostAttachFrameSchema.parse({ kind: 'data', stream: 'stdout', data: Buffer.from('echo:' + Buffer.from(frame.data, 'base64').toString('utf8')).toString('base64') }))}\n`)
            res.write(`${JSON.stringify(hostAttachFrameSchema.parse({ kind: 'exit', exitCode: 0, signal: null }))}\n`)
            res.end()
          }
        }
      })
      return
    }
    sendJson(res, 404, { ok: false, error: { status: 404, reason: 'not-found', message: 'no' } })
  })
  try {
    const target = { hostId: 'host-a', hostApiUrl: streamHost.baseUrl }
    const exec = await execOnHost({
      host: target,
      signingKey: SECRET,
      request: { containerId: 'ctr-1', requestId: 'exec-1', argv: ['sh', '-c', 'echo hello'], timeoutMs: 5_000 },
    })
    eq(exec.stdout.toString('utf8'), 'hello', 'G1 exec stdout 收全')
    eq(exec.stderr.toString('utf8'), 'warn', 'G2 exec stderr 收全')
    eq(exec.exitCode, 0, 'G3 exec exitCode')
    const attach = await openHostAttach({ host: target, containerId: 'ctr-1', signingKey: SECRET })
    const received = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('attach 没有在 2s 内收到 data')), 2_000)
      attach.stdout.on('data', (chunk: Buffer) => {
        clearTimeout(timer)
        resolve(chunk.toString('utf8'))
      })
      attach.stream.on('error', reject)
      attach.stream.write('ping\n')
    })
    eq(received, 'echo:ping\n', 'G4 attach 上行 input → 下行 data（双工）')
    attach.detach()
    check('G5 attach 信号真打到 host（签名覆盖空体查询串）', streamHost.hits.some((hit) => hit.path.startsWith(HOST_API_ROUTES.attach) && hit.signatureOk), streamHost.hits.map((hit) => hit.path))
  } catch (error) {
    check('G0 exec / attach 桩没有抛错', false, describeHostCallFailure(error))
  } finally {
    await streamHost.close()
  }

  // ═════════════════════════════ H 空闲沙箱回收 ═════════════════════════════
  section('H 空闲沙箱回收（P1-25e-4 缺口：host 只收已停止的容器）')
  {
    const nowMs = Date.UTC(2026, 10, 27, 1, 0, 0)
    const cutoff = sandboxIdleCutoff(nowMs, 30)
    check('H1 cutoff = now - idleTtlMin 分钟', cutoff !== undefined && cutoff.getTime() === nowMs - 30 * 60_000, cutoff)
    check(
      'H2 严格小于才算空闲（正好等于 cutoff 不算）',
      isSandboxIdle({ lastActiveAt: new Date(nowMs - 30 * 60_000 - 1), nowMs, idleTtlMin: 30 }) &&
        !isSandboxIdle({ lastActiveAt: new Date(nowMs - 30 * 60_000), nowMs, idleTtlMin: 30 }),
    )
    check(
      'H3 刚有引擎事件的沙箱不收',
      !isSandboxIdle({ lastActiveAt: new Date(nowMs - 60_000), nowMs, idleTtlMin: 30 }),
    )
    check(
      'H4 TTL=0 / 负数 / 非法 ⇒ 关闭空闲回收',
      sandboxIdleCutoff(nowMs, 0) === undefined &&
        sandboxIdleCutoff(nowMs, -1) === undefined &&
        !isSandboxIdle({ lastActiveAt: new Date(0), nowMs, idleTtlMin: 0 }),
    )
  }

  console.log(`\nsandbox-execution-regression: ${String(passed)} passed, ${String(failed)} failed`)
  if (failed > 0) process.exitCode = 1
}

await main()
