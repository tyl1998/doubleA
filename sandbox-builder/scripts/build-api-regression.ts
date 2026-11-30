#!/usr/bin/env node
/**
 * build-api-regression.ts —— P1-25c-1「builder 服务」的**无 docker / 无网络**自证
 *
 * 跑法：`pnpm --filter @doubulea/sandbox-builder build-api:regression`
 *      ⚠️ 改过 `shared/src` 要先 `pnpm build:shared`（本脚本 import 的是 `@doubulea/shared` 的 dist）。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦-实施计划.md` P1-25c-1 的验收列
 *      （幂等键含 profile、不含 platform；同 profile 跨 builder 去重；不同 profile 不复用；
 *        `partial` 登记）与设计稿 §7.2–§7.4、§5.2（digest-only / 平台不进键）、§12（builder 高权限）。
 *
 * 分组：
 *   A 配置与 profile     env schema / 默认 id / 平台 / profileDigest 稳定性与敏感性 / 不泄漏密钥
 *   B 契约与判据          幂等键四段、平台不进键、覆盖判定、请求核对（四种不一致）
 *   C 队列                同键去重、不同 profile 不复用、有限并发、排队取消、运行取消、partial
 *   D 真实 HTTP           capabilities / 验签 / 重放 / 启动快照 / 日志流 / 取消 / 平台未覆盖
 *   E 静态文件            runtime `FROM base@sha256`（REQUIRE_BASE_DIGEST）/ 不装公共工具；
 *                        builder 镜像带 runtime 构建上下文 + buildx + 非 root
 */

import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  BUILD_API_CONTRACT_VERSION,
  buildIdempotencyKey,
  builderPlatformCoverage,
  builderRequestVerdict,
  hostEnvelopeHeaders,
  sandboxVariantIdFromSelection,
  type BuilderBuildRequest,
} from '@doubulea/shared'

import { runtimeBuildTag } from '../src/build.js'
import {
  builderProfileDigest,
  computeBuildContextDigest,
  defaultBuilderId,
  describeBuilderConfig,
  nativeBuildPlatform,
  parseBuilderConfig,
  type BuilderConfig,
  type BuilderProfile,
} from '../src/config.js'
import { BuilderQueue, BuilderQueueError, type BuildRunner } from '../src/queue.js'
import { createBuilderServer } from '../src/server.js'
import { signBuilderRequest } from '../src/signing.js'

// ═════════════════════════════ 小工具 ═════════════════════════════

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

function digestOf(seed: string): string {
  const hash = (createHashSafe(seed))
  return `sha256:${hash}`
}

function createHashSafe(seed: string): string {
  // 只用来造夹具；不用 crypto 是为了让失败信息可复述
  let out = ''
  for (let index = 0; index < 64; index += 1) {
    const code = (seed.charCodeAt(index % Math.max(1, seed.length)) + index * 7) % 16
    out += code.toString(16)
  }
  return out
}

const PROFILE_A = digestOf('profile-a')
const PROFILE_B = digestOf('profile-b')
const CONTEXT = digestOf('runtime-context')

function makeRequest(overrides: {
  variant?: string
  components?: BuilderBuildRequest['components']
  baseDigest?: string
  contextDigest?: string
  profileDigest?: string
  platforms?: string[]
  idempotencyKey?: string
  repo?: string
} = {}): BuilderBuildRequest {
  const components = overrides.components ?? [{ language: 'node', version: '20' }]
  const variant = overrides.variant ?? sandboxVariantIdFromSelection(components)
  const baseDigest = overrides.baseDigest ?? digestOf('base')
  const buildContextDigest = overrides.contextDigest ?? CONTEXT
  const builderProfileDigestValue = overrides.profileDigest ?? PROFILE_A
  return {
    contractVersion: BUILD_API_CONTRACT_VERSION,
    idempotencyKey:
      overrides.idempotencyKey ??
      buildIdempotencyKey({ variant, baseDigest, buildContextDigest, builderProfileDigest: builderProfileDigestValue }),
    variant,
    components,
    baseDigest,
    buildContextDigest,
    builderProfileDigest: builderProfileDigestValue,
    platforms: overrides.platforms ?? ['linux/amd64', 'linux/arm64'],
    ...(overrides.repo === undefined ? {} : { repo: overrides.repo }),
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(10)
  }
  return predicate()
}

interface FakeRunnerOptions {
  delayMs?: number
  honorAbort?: boolean
  digest?: string
}

function makeFakeRunner(options: FakeRunnerOptions = {}): { runner: BuildRunner; starts: BuilderBuildRequest[]; aborted: AbortSignal[] } {
  const starts: BuilderBuildRequest[] = []
  const aborted: AbortSignal[] = []
  const runner: BuildRunner = async (input) => {
    starts.push(input.request)
    input.phase('preparing', 0.1)
    input.log(`fake build ${input.request.variant}`)
    const delayMs = options.delayMs ?? 20
    await new Promise<void>((resolve, reject) => {
      if (input.signal.aborted) {
        aborted.push(input.signal)
        reject(new Error('aborted'))
        return
      }
      const timer = setTimeout(resolve, delayMs)
      input.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          aborted.push(input.signal)
          if (options.honorAbort === false) resolve()
          else reject(new Error('aborted'))
        },
        { once: true },
      )
    })
    input.phase('done', 1)
    input.log('fake build done')
    return {
      digest: options.digest ?? digestOf(`result-${input.request.variant}`),
      platforms: [...input.coveredPlatforms],
      partial: input.partial,
    }
  }
  return { runner, starts, aborted }
}

function makeQueue(overrides: {
  runner?: BuildRunner
  maxConcurrency?: number
  supportedPlatforms?: string[]
  timeoutMs?: number
} = {}): BuilderQueue {
  return new BuilderQueue({
    builderId: 'builder-test',
    maxConcurrency: overrides.maxConcurrency ?? 1,
    logMaxLines: 200,
    supportedPlatforms: overrides.supportedPlatforms ?? ['linux/amd64', 'linux/arm64'],
    runner: overrides.runner ?? makeFakeRunner().runner,
    ...(overrides.timeoutMs === undefined ? {} : { timeoutMs: overrides.timeoutMs }),
    tagFor: ({ request }) => `registry.local/doubulea/sandbox-runtime:${request.variant}`,
  })
}

function makeServerConfig(overrides: Partial<BuilderConfig> = {}): BuilderConfig {
  const loaded = parseBuilderConfig({
    SANDBOX_BUILDER_ID: 'builder-http-test',
    SANDBOX_BUILDER_SIGNING_KEY: 'test-builder-secret',
    SANDBOX_BUILDER_PLATFORMS: 'linux/amd64',
    SANDBOX_BUILDER_PORT: '7400',
    SANDBOX_BUILDER_BIND: '127.0.0.1',
  })
  if (!loaded.ok) throw new Error(`夹具配置不合法：${JSON.stringify(loaded.issues)}`)
  return { ...loaded.config, port: 0, ...overrides }
}

function signedHeaders(config: BuilderConfig, input: { method: string; path: string; body: string; nonce?: string; timestamp?: string }): Record<string, string> {
  const secret = config.signingKeyPem
  if (secret === undefined) throw new Error('夹具缺签名密钥')
  const timestamp = input.timestamp ?? String(Date.now())
  const nonce = input.nonce ?? randomUUID()
  const requestId = `req_${randomUUID()}`
  const signature = signBuilderRequest(secret, {
    method: input.method,
    path: input.path,
    timestamp,
    nonce,
    requestId,
    body: input.body,
  })
  return hostEnvelopeHeaders({ hostId: config.builderId, timestamp: Number(timestamp), nonce, requestId, signature })
}

interface HttpResult {
  status: number
  text: string
}

function httpCall(input: {
  port: number
  method: string
  path: string
  body?: string
  headers?: Record<string, string>
}): Promise<HttpResult> {
  return new Promise<HttpResult>((resolve, reject) => {
    const body = input.body ?? ''
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port: input.port,
        method: input.method,
        path: input.path,
        headers: {
          ...(body === '' ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }),
          ...(input.headers ?? {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    request.once('error', reject)
    if (body !== '') request.write(body)
    request.end()
  })
}

// ═════════════════════════════ A 配置与 profile ═════════════════════════════

function testConfig(): void {
  section('A 配置与 profile')
  check('默认 id = hostname():p<pid>', defaultBuilderId({ hostname: 'h1', pid: 42 }) === 'h1:p42')
  check('缺省平台 x64 → linux/amd64', nativeBuildPlatform('x64') === 'linux/amd64')
  check('缺省平台 arm64 → linux/arm64', nativeBuildPlatform('arm64') === 'linux/arm64')

  const loaded = parseBuilderConfig({ SANDBOX_BUILDER_PLATFORMS: 'linux/amd64,linux/arm64' })
  check('合法 env 可解析', loaded.ok)
  if (loaded.ok) {
    check('平台列表按逗号拆分', loaded.config.platforms.length === 2)
    check('默认并发 = 1（串行，避免缓存互踩）', loaded.config.maxConcurrency === 1)
    check('无密钥时如实标记', loaded.config.signingKeyPem === undefined && loaded.config.signingKeySource === undefined)
    check('runtime 构建上下文默认落点', loaded.config.runtimeContext === '/opt/doubulea/runtime')
  }

  const bad = parseBuilderConfig({ SANDBOX_BUILDER_PLATFORMS: 'linux' })
  check('非法平台被拒', !bad.ok)

  const profileA = parseBuilderConfig({ SANDBOX_NPM_REGISTRY: 'https://a.example' })
  const profileB = parseBuilderConfig({ SANDBOX_NPM_REGISTRY: 'https://b.example' })
  check('profile 夹具都可解析', profileA.ok && profileB.ok)
  if (profileA.ok && profileB.ok) {
    const digestA = builderProfileDigest(profileA.config.profile)
    check('profileDigest 形如 sha256:<64hex>', /^sha256:[0-9a-f]{64}$/u.test(digestA))
    check('同一配置的 profileDigest 稳定', digestA === builderProfileDigest(profileA.config.profile))
    check('源配置不同 ⇒ profileDigest 不同', digestA !== builderProfileDigest(profileB.config.profile))
    const changed: BuilderProfile = { ...profileA.config.profile, aptMirror: 'https://mirror.example' }
    check('任一进 profile 的字段变化都会换摘要', digestA !== builderProfileDigest(changed))

    const signing = parseBuilderConfig({ SANDBOX_BUILDER_SIGNING_KEY: 'super-secret-value', SANDBOX_NPM_REGISTRY: 'https://a.example' })
    check('带密钥的配置可解析', signing.ok)
    if (signing.ok) {
      const described = JSON.stringify(describeBuilderConfig(signing.config))
      check('describe 不泄漏签名密钥', !described.includes('super-secret-value'))
      check('describe 含 profileDigest', described.includes('sha256:'))
    }
  }

  // 构建上下文摘要：确定性 + 内容变化 ⇒ 变化
  const root = mkdtempSync(join(tmpdir(), 'doubulea-builder-context-'))
  try {
    writeFileSync(join(root, 'Dockerfile'), 'FROM base\n')
    writeFileSync(join(root, 'selfcheck.sh'), 'echo ok\n')
    const first = computeBuildContextDigest(root)
    const second = computeBuildContextDigest(root)
    check('构建上下文摘要稳定', first.digest === second.digest && first.files === 2)
    writeFileSync(join(root, 'install-python-version.sh'), 'echo py\n')
    const third = computeBuildContextDigest(root)
    check('改构建脚本 ⇒ 新上下文摘要', third.digest !== first.digest && third.files === 3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ═════════════════════════════ B 契约与判据 ═════════════════════════════

function testContract(): void {
  section('B 契约与判据')
  const key = buildIdempotencyKey({
    variant: 'node20',
    baseDigest: digestOf('base'),
    buildContextDigest: CONTEXT,
    builderProfileDigest: PROFILE_A,
  })
  const sameAcrossBuilder = buildIdempotencyKey({
    variant: 'node20',
    baseDigest: digestOf('base'),
    buildContextDigest: CONTEXT,
    builderProfileDigest: PROFILE_A,
  })
  check('同 profile 的两台 builder 算出同一把键（跨 builder 去重的唯一依据）', key === sameAcrossBuilder)
  check('键里不含 builderId', !key.includes('builder'))
  const differentProfile = buildIdempotencyKey({
    variant: 'node20',
    baseDigest: digestOf('base'),
    buildContextDigest: CONTEXT,
    builderProfileDigest: PROFILE_B,
  })
  check('不同 profile ⇒ 不同键（不复用 job）', key !== differentProfile)
  check('键里不含 platform', !key.includes('linux/amd64') && !key.includes('arm64'))

  const covered = builderPlatformCoverage({ requested: ['linux/amd64', 'linux/arm64'], supported: ['linux/amd64'] })
  check('单平台 builder 只能覆盖子集 ⇒ partial', covered.partial && covered.covered.join(',') === 'linux/amd64')
  const full = builderPlatformCoverage({ requested: ['linux/arm64'], supported: ['linux/arm64/v8'] })
  check('arm64 与 arm64/v8 同族 ⇒ 全覆盖', !full.partial && full.covered.length === 1)
  const none = builderPlatformCoverage({ requested: ['linux/riscv64'], supported: ['linux/amd64'] })
  check('无交集 ⇒ 0 覆盖', none.covered.length === 0 && none.partial)

  const request = makeRequest()
  const ok = builderRequestVerdict({ request, profileDigest: PROFILE_A, buildContextDigest: CONTEXT })
  check('一致的请求通过核对', ok.ok && ok.idempotencyKey === request.idempotencyKey)

  const variantBad = builderRequestVerdict({
    request: makeRequest({ variant: 'none', idempotencyKey: buildIdempotencyKey({ variant: 'none', baseDigest: digestOf('base'), buildContextDigest: CONTEXT, builderProfileDigest: PROFILE_A }) }),
    profileDigest: PROFILE_A,
    buildContextDigest: CONTEXT,
  })
  check('components 与 variant 不一致 ⇒ variant-mismatch', !variantBad.ok && variantBad.reason === 'variant-mismatch')

  const profileBad = builderRequestVerdict({ request: makeRequest({ profileDigest: PROFILE_B }), profileDigest: PROFILE_A, buildContextDigest: CONTEXT })
  check('选错 profile 的 builder ⇒ profile-mismatch', !profileBad.ok && profileBad.reason === 'profile-mismatch')

  const contextBad = builderRequestVerdict({
    request: makeRequest({ contextDigest: digestOf('other-context'), idempotencyKey: buildIdempotencyKey({ variant: 'node20', baseDigest: digestOf('base'), buildContextDigest: digestOf('other-context'), builderProfileDigest: PROFILE_A }) }),
    profileDigest: PROFILE_A,
    buildContextDigest: CONTEXT,
  })
  check('构建脚本变了 ⇒ context-mismatch', !contextBad.ok && contextBad.reason === 'context-mismatch')

  const keyBad = builderRequestVerdict({ request: makeRequest({ idempotencyKey: 'hand-made-key' }), profileDigest: PROFILE_A, buildContextDigest: CONTEXT })
  check('调用方手拼键 ⇒ idempotency-key-mismatch', !keyBad.ok && keyBad.reason === 'idempotency-key-mismatch')

  const config = makeServerConfig()
  const tagA = runtimeBuildTag({ config, variant: 'node20', baseDigest: digestOf('base'), buildContextDigest: CONTEXT })
  const configB = { ...config, profile: { ...config.profile, npmRegistry: 'https://other.example' } }
  const tagB = runtimeBuildTag({ config: configB, variant: 'node20', baseDigest: digestOf('base'), buildContextDigest: CONTEXT })
  check('tag 里带 profile 短摘要（不同源不互相覆盖 tag）', tagA !== tagB)
}

// ═════════════════════════════ C 队列 ═════════════════════════════

async function testQueue(): Promise<void> {
  section('C 队列')

  const fake = makeFakeRunner({ delayMs: 30 })
  const queue = makeQueue({ runner: fake.runner, maxConcurrency: 1 })
  const request = makeRequest()
  const first = queue.submit(request)
  const second = queue.submit(request)
  check('同键提交去重（同 profile）', !first.deduped && second.deduped && first.snapshot.buildId === second.snapshot.buildId)
  check('去重后 runner 只启动一次', fake.starts.length === 1)
  await waitUntil(() => queue.snapshot(first.snapshot.buildId).state === 'succeeded')
  check('构建成功后快照带 digest', queue.snapshot(first.snapshot.buildId).digest !== null)
  const replay = queue.submit(request)
  check('成功后的同键重放直接回旧结果', replay.deduped && replay.snapshot.buildId === first.snapshot.buildId)

  const different = makeRequest({
    profileDigest: PROFILE_B,
    idempotencyKey: buildIdempotencyKey({
      variant: 'node20',
      baseDigest: digestOf('base'),
      buildContextDigest: CONTEXT,
      builderProfileDigest: PROFILE_B,
    }),
  })
  const third = queue.submit(different)
  check('不同 profile 不复用 job', !third.deduped && third.snapshot.buildId !== first.snapshot.buildId)
  await waitUntil(() => queue.snapshot(third.snapshot.buildId).state === 'succeeded')

  // 有限并发：max=2，三条不同请求 ⇒ 第三条 queued
  const fake2 = makeFakeRunner({ delayMs: 120 })
  const concurrent = makeQueue({ runner: fake2.runner, maxConcurrency: 2 })
  const requests = [makeRequest({ components: [{ language: 'node', version: '20' }] }), makeRequest({ components: [{ language: 'python', version: '3.12' }] }), makeRequest({ components: [{ language: 'go', version: '1.22' }] })]
  const ids = requests.map((item) => concurrent.submit(item).snapshot.buildId)
  const states = ids.map((id) => concurrent.snapshot(id).state)
  check('maxConcurrency=2 ⇒ 两个 running、一个 queued', states.filter((state) => state === 'running').length === 2 && states.filter((state) => state === 'queued').length === 1)
  const queuedId = ids[states.indexOf('queued')]
  const canceledQueued = concurrent.cancel(queuedId)
  check('排队中的 job 可取消', canceledQueued.canceled && concurrent.snapshot(queuedId).state === 'canceled')
  await waitUntil(() => ids.filter((id) => id !== queuedId).every((id) => concurrent.snapshot(id).state === 'succeeded'))
  check('排队取消后不启动 runner', fake2.starts.length === 2)

  // 运行中取消
  const fake3 = makeFakeRunner({ delayMs: 1_000 })
  const runningQueue = makeQueue({ runner: fake3.runner, maxConcurrency: 1 })
  const runningId = runningQueue.submit(makeRequest()).snapshot.buildId
  await waitUntil(() => runningQueue.snapshot(runningId).state === 'running')
  const canceledRunning = runningQueue.cancel(runningId)
  await waitUntil(() => runningQueue.snapshot(runningId).state === 'canceled')
  check('运行中取消 ⇒ runner 收到 abort', canceledRunning.canceled && fake3.aborted.length === 1)
  check('取消的 job 不回假 digest', runningQueue.snapshot(runningId).digest === null)

  // partial：单平台 builder 请求双平台
  const fake4 = makeFakeRunner()
  const partialQueue = makeQueue({ runner: fake4.runner, supportedPlatforms: ['linux/amd64'] })
  const partialId = partialQueue.submit(makeRequest()).snapshot.buildId
  check('单平台 builder 的 job 标 partial', partialQueue.snapshot(partialId).partial)
  await waitUntil(() => partialQueue.snapshot(partialId).state === 'succeeded')
  check('partial job 实际只登记覆盖平台', partialQueue.snapshot(partialId).platforms.join(',') === 'linux/amd64')

  // 无交集
  const uncovered = makeQueue({ supportedPlatforms: ['linux/riscv64'] })
  let uncoveredReason: string | undefined
  try {
    uncovered.submit(makeRequest())
  } catch (error) {
    uncoveredReason = error instanceof BuilderQueueError ? error.reason : String(error)
  }
  check('无覆盖平台 ⇒ platforms-uncovered', uncoveredReason === 'platforms-uncovered')

  await Promise.all([queue.close(), concurrent.close(), runningQueue.close(), partialQueue.close(), uncovered.close()])
}

// ═════════════════════════════ D 真实 HTTP ═════════════════════════════

async function testHttp(): Promise<void> {
  section('D 真实 HTTP')
  const config = makeServerConfig()
  const fake = makeFakeRunner({ delayMs: 30 })
  const queue = makeQueue({ runner: fake.runner, supportedPlatforms: ['linux/amd64'] })
  const server = createBuilderServer({
    config,
    queue,
    version: '0.1.0-test',
    buildContext: { digest: CONTEXT, files: 3, bytes: 100 },
    logPollMs: 10,
  })
  const listening = await server.listen()
  try {
    const capPath = '/builder/capabilities'
    const capHeaders = signedHeaders(config, { method: 'GET', path: capPath, body: '' })
    const cap = await httpCall({ port: listening.port, method: 'GET', path: capPath, headers: capHeaders })
    check('capabilities 需要签名且可读', cap.status === 200)
    const capBody = JSON.parse(cap.text) as { ok: boolean; data: { profileDigest: string; buildContextDigest: string; maxConcurrency: number; platforms: string[] } }
    check('capabilities 上报 profileDigest', capBody.ok && capBody.data.profileDigest === builderProfileDigest(config.profile))
    check('capabilities 上报 buildContextDigest（控制面算键用）', capBody.data.buildContextDigest === CONTEXT)
    check('capabilities 上报 maxConcurrency', capBody.data.maxConcurrency === 1)

    const missing = await httpCall({ port: listening.port, method: 'GET', path: capPath })
    check('缺签名信封 ⇒ 401', missing.status === 401)

    const wrongId = signedHeaders(config, { method: 'GET', path: capPath, body: '' })
    const wrong = await httpCall({ port: listening.port, method: 'GET', path: capPath, headers: { ...wrongId, 'x-host-id': 'another-builder' } })
    check('builder id 不符 ⇒ 401', wrong.status === 401)

    const replayHeaders = signedHeaders(config, { method: 'GET', path: capPath, body: '' })
    await httpCall({ port: listening.port, method: 'GET', path: capPath, headers: replayHeaders })
    const replay = await httpCall({ port: listening.port, method: 'GET', path: capPath, headers: replayHeaders })
    check('同 nonce 重放 ⇒ 409', replay.status === 409)

    const serverProfileDigest = builderProfileDigest(config.profile)
    const request = makeRequest({ profileDigest: serverProfileDigest })
    const body = JSON.stringify(request)
    const startPath = '/builder/build/runtime'
    const start = await httpCall({
      port: listening.port,
      method: 'POST',
      path: startPath,
      body,
      headers: signedHeaders(config, { method: 'POST', path: startPath, body }),
    })
    check('启动构建 ⇒ 202', start.status === 202, start.text)
    const started = JSON.parse(start.text) as { data: { buildId: string; state: string } }
    const buildId = started.data.buildId

    const snapshotPath = `/builder/build/jobs/${buildId}`
    let snapshotState = ''
    for (let index = 0; index < 100; index += 1) {
      const snapshot = await httpCall({
        port: listening.port,
        method: 'GET',
        path: snapshotPath,
        headers: signedHeaders(config, { method: 'GET', path: snapshotPath, body: '' }),
      })
      snapshotState = (JSON.parse(snapshot.text) as { data: { state: string } }).data.state
      if (snapshotState === 'succeeded') break
      await sleep(10)
    }
    check('快照最终 succeeded', snapshotState === 'succeeded')

    const logsPath = `/builder/build/jobs/${buildId}/logs?since=0`
    const logs = await httpCall({
      port: listening.port,
      method: 'GET',
      path: logsPath,
      headers: signedHeaders(config, { method: 'GET', path: logsPath, body: '' }),
    })
    check('日志流返回 NDJSON 且含构建行', logs.status === 200 && logs.text.includes('fake build') && logs.text.includes('"end":true'))

    // 平台未覆盖 ⇒ 409
    const uncoveredRequest = makeRequest({ components: [{ language: 'go', version: '1.22' }], profileDigest: serverProfileDigest })
    const uncoveredBody = JSON.stringify(uncoveredRequest)
    const uncovered = await httpCall({
      port: listening.port,
      method: 'POST',
      path: startPath,
      body: uncoveredBody,
      headers: signedHeaders(config, { method: 'POST', path: startPath, body: uncoveredBody }),
    })
    // go1.22 的平台仍是 amd64/arm64 ⇒ 覆盖；改平台到 riscv 才是未覆盖
    check('覆盖内的请求不会被 409', uncovered.status !== 409)

    const riscv = makeRequest({ components: [{ language: 'rust', version: 'stable' }], platforms: ['linux/riscv64'], profileDigest: serverProfileDigest })
    const riscvBody = JSON.stringify(riscv)
    const riscvResult = await httpCall({
      port: listening.port,
      method: 'POST',
      path: startPath,
      body: riscvBody,
      headers: signedHeaders(config, { method: 'POST', path: startPath, body: riscvBody }),
    })
    check('请求平台无交集 ⇒ 409 platforms-uncovered', riscvResult.status === 409 && riscvResult.text.includes('platforms-uncovered'))

    // 取消一个慢 job
    const slowFake = makeFakeRunner({ delayMs: 500 })
    const slowQueue = makeQueue({ runner: slowFake.runner, supportedPlatforms: ['linux/amd64', 'linux/arm64'] })
    const slowServer = createBuilderServer({ config, queue: slowQueue, version: '0.1.0-test', buildContext: { digest: CONTEXT, files: 3, bytes: 100 } })
    const slowListening = await slowServer.listen()
    try {
      const slowRequest = makeRequest({ components: [{ language: 'java', version: '17' }], profileDigest: serverProfileDigest })
      const slowBody = JSON.stringify(slowRequest)
      const slowStart = await httpCall({
        port: slowListening.port,
        method: 'POST',
        path: startPath,
        body: slowBody,
        headers: signedHeaders(config, { method: 'POST', path: startPath, body: slowBody }),
      })
      const slowId = (JSON.parse(slowStart.text) as { data: { buildId: string } }).data.buildId
      const slowLogsPath = `/builder/build/jobs/${slowId}/logs?since=0&follow=1`
      const followPromise = httpCall({
        port: slowListening.port,
        method: 'GET',
        path: slowLogsPath,
        headers: signedHeaders(config, { method: 'GET', path: slowLogsPath, body: '' }),
      })
      await sleep(30)
      const cancelPath = `/builder/build/jobs/${slowId}/cancel`
      const cancel = await httpCall({
        port: slowListening.port,
        method: 'POST',
        path: cancelPath,
        body: '',
        headers: signedHeaders(config, { method: 'POST', path: cancelPath, body: '' }),
      })
      check('cancel 端点回 canceled=true', cancel.status === 200 && (JSON.parse(cancel.text) as { data: { canceled: boolean } }).data.canceled)
      const followed = await followPromise
      check('日志 follow=1 在构建结束后自行收尾（误听 req.close 会让它立刻空流）', followed.status === 200 && followed.text.includes('fake build') && followed.text.includes('"end":true'))
    } finally {
      await slowServer.close()
      await slowQueue.close()
    }
  } finally {
    await server.close()
    await queue.close()
  }
}

// ═════════════════════════════ E 静态文件 ═════════════════════════════

function testStaticFiles(): void {
  section('E 静态文件')
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
  const runtime = readFileSync(join(repoRoot, 'infra/sandbox/runtime/Dockerfile'), 'utf8')
  check('runtime 仍从 base 派生', runtime.includes('FROM ${BASE_IMAGE}'))
  check('runtime 有 digest 硬断言开关（builder 传 1）', runtime.includes('ARG REQUIRE_BASE_DIGEST=0') && runtime.includes('"${REQUIRE_BASE_DIGEST}" = "1"'))
  check('runtime 不继承 toolkit', !runtime.includes('TOOLKIT_IMAGE') && !runtime.includes('FROM ${TOOLKIT_IMAGE}'))
  check('runtime 末步仍跑 selfcheck（builder 以 buildx 退出码判定）', runtime.includes('RUN /opt/sandbox-runtime-selfcheck.sh "${COMPONENTS}"'))
  check('runtime 的 python 源配置可注入', runtime.includes('PIP_INDEX_URL="${PIP_INDEX_URL:-}"') && runtime.includes('UV_INDEX_URL="${UV_INDEX_URL:-}"'))
  check('python 3.11 的 pip / venv 仍由 runtime 层提供（与 b-1 语义一致）', runtime.includes('python3-pip python3-venv'))

  const builder = readFileSync(join(repoRoot, 'infra/sandbox/builder/Dockerfile'), 'utf8')
  check('builder 镜像带 runtime 构建上下文', builder.includes('infra/sandbox/runtime /opt/doubulea/runtime'))
  check('builder 镜像带 docker CLI 与 buildx', builder.includes('docker.io') && builder.includes('docker-buildx'))
  check('builder 镜像非 root', builder.includes('USER doubulea'))
  check('builder 镜像不拷控制面', !builder.includes('COPY backend'))
}

// ═════════════════════════════ 运行 ═════════════════════════════

async function main(): Promise<void> {
  process.stdout.write('P1-25c-1 build API 回归（无 docker / 无网络）\n')
  testConfig()
  testContract()
  await testQueue()
  await testHttp()
  testStaticFiles()
  process.stdout.write(`\n结果：${String(passed)} 通过 / ${String(failed)} 失败\n`)
  if (failed > 0) {
    process.stdout.write(`失败项：\n  ${failures.join('\n  ')}\n`)
    process.exitCode = 1
  }
}

void main()