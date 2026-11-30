#!/usr/bin/env node
/**
 * release-build.mjs —— `pnpm release:build`（P1-25a-2）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2（buildx 一次 push manifest list + top digest 回写 +
 *      `inputsHash` 增量判据 + 三件套）/ §10.1（增量发布：未改动制品沿用上一份 digest）/ §12
 *      （发布信任根：验签失败不启动 ⇒ 没有签名就不产出"可部署的"清单）。
 *
 * ── 它做的一圈事（顺序固定）──────────────────────────────────────────
 *   1. 算 `inputsHash`（每个制品的输入目录树）→ `planRelease` 给每个制品一个 `build / reuse` 结论；
 *   2. `--dry-run` 只打印计划与将要执行的 buildx 调用（**不连 docker**）；
 *   3. 按 plan 构建：`docker buildx build --push --platform <全部> --metadata-file …` ⇒ 读 top digest；
 *      `reuse` 的制品**不碰 docker**，digest 直接取自 `--previous` 指向的旧 manifest；
 *   4. 装配 manifest（形状来自 `shared#releaseManifestSchema`：与运行期同一份 zod）并**自校验**；
 *   5. 用私钥签 manifest ⇒ `release.json.sig`；写 `bundle.sha256`（覆盖前两个文件的字节）；
 *   6. 落盘三件套 → 跑一遍 `runReleaseCheck`（`--push` 时还要求每个 digest 在 registry 上可达）。
 *
 * ── 用法 ──────────────────────────────────────────────────────────────
 *   pnpm release:build -- --release 2026.11.24-1 --registry registry.example.com/team \
 *                      --signing-key ./keys/release.pem [--previous release-dist/release.json]
 *   pnpm release:build -- --release local-1 --dry-run              只看计划，不碰 docker
 *   pnpm release:build -- --release local-1 --skip-sandbox         只建 backend/gateway/frontend
 *   pnpm release:build -- --release local-1 --no-push              本地构建不推送（**产出不可部署**：
 *                                                                  拿不到 manifest list 的 top digest）
 *   pnpm release:build -- --help
 *
 * ── 关键口径（原文都在设计稿 / `shared` 里）────────────────────────────
 *   · **digest 只认 buildx manifest list 的 top digest**（`--metadata-file` 的 `containerimage.digest`）；
 *   · **`platform` 不进 `inputsHash`**：`--platform` 变了就是整体重建，不是"同键不同平台"；
 *   · **未改动的制品沿用上一份 digest**，不重建（判据 = `inputsHash`，不是 git diff、不是人工点名）；
 *   · **同一份 runtime Dockerfile 为每个变体各产一个 manifest list**（bake target 是静态的，
 *     一个 group 只能产一个 digest）⇒ runtime 逐变体调用；
 *   · **toolbox / agent 按 `{repo}@{digest}` 继承 base**（v2 分层：公共工具与 agent 配置独立成制品，
 *     见设计稿 §5.3）；runtime 同样从 **base** 派生（不继承 toolbox）。
 *   · **agent 是两段（seed + tools）**：一次构建产出两段字节 ⇒ manifest 的 `sandbox.agent.seed` 与
 *     `.tools` 同 digest（阶段 b-2 的 host 分别 `docker cp` 两段；契约形状不变）。
 *
 * ⚠️ 它**不替代** `pnpm sandbox:build`（后者产出本机 `docker load` 用的旧 tag，服务 v1 路径）。
 *    两者用同一份 `infra/sandbox/versions.mjs` 作为 ARG 的单一来源。
 * ⚠️ 它**不写** `infra/.env`（阶段 a 出口要求旧路径零行为变化）；换 `SANDBOX_IMAGE` 是阶段 e 的事。
 */
import { createPublicKey } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { parseArgs } from './lib/cli.mjs'
import {
  DEFAULT_CONTEXT,
  RELEASE_INFRA_PRODUCT_KEYS,
  RELEASE_PRODUCTS,
  RELEASE_PRODUCT_KEYS,
  RELEASE_REPO_KEYS,
  RELEASE_RUNTIME_VARIANTS,
  RUNTIME_PRODUCT,
  productImageTargets,
  runtimeImageTargets,
} from './lib/products.mjs'
import { REPO_ROOT, inputsHashOf } from './lib/inputs.mjs'
import { buildxAvailable, buildxBuild, dockerAvailable, findDocker } from './lib/docker.mjs'
import { assembleManifest, planRelease } from './lib/manifest.mjs'
import { buildSandboxPlan } from './lib/sandbox-plan.mjs'
import { bundleChecksums, keyIdOf, normalizePem, signManifest } from './lib/signing.mjs'
import { RELEASE_ARTIFACTS, artifactPaths, inspectWithDocker, runReleaseCheck } from './lib/check.mjs'
import { canonicalManifestJson, loadContracts } from './lib/shared-contract.mjs'

const C = { red: '\u001b[31m', yellow: '\u001b[33m', green: '\u001b[32m', cyan: '\u001b[36m', dim: '\u001b[2m', reset: '\u001b[0m' }
const step = (text) => process.stdout.write(`\n${C.cyan}▸ ${text}${C.reset}\n`)
const info = (text) => process.stdout.write(`  ${C.dim}${text}${C.reset}\n`)
const ok = (text) => process.stdout.write(`  ${C.green}✓${C.reset} ${text}\n`)
const warn = (text) => process.stdout.write(`  ${C.yellow}!${C.reset} ${text}\n`)
function fail(text) {
  process.stderr.write(`\n${C.red}✗ ${text}${C.reset}\n`)
  process.exit(1)
}

const parsed = parseArgs(process.argv.slice(2), {
  release: 'string',
  registry: 'string',
  'signing-key': 'string',
  previous: 'string',
  out: 'string',
  platform: 'string[]',
  'no-cache': 'boolean',
  'dry-run': 'boolean',
  'skip-sandbox': 'boolean',
  'skip-platform': 'boolean',
  only: 'string[]',
  'agent-version': 'string',
  'apt-mirror': 'string',
  'npm-registry': 'string',
  'node-dist-mirror': 'string',
  'rust-dist-mirror': 'string',
  'pip-index-url': 'string',
  'uv-index-url': 'string',
  'uv-python-mirror': 'string',
  'no-push': 'boolean',
  json: 'boolean',
  help: 'boolean',
}, { positional: 0 })

if (parsed.values.help === true) {
  const own = readFileSync(new URL(import.meta.url), 'utf8').split('\n')
  const start = own.findIndex((line) => line.startsWith(' * ── 用法'))
  const end = own.findIndex((line) => line.startsWith(' * ── 关键口径'))
  process.stdout.write(`${own.slice(start, end < 0 ? start + 25 : end).map((line) => line.replace(/^ \* ?/u, '')).join('\n')}\n`)
  process.exit(0)
}
if (parsed.errors.length > 0) fail(parsed.errors.join('\n'))

const release = parsed.values.release
if (release === undefined || release.trim() === '') {
  fail('必须给 --release <标识>（如 2026.11.24-1）：它是 manifest 的 release 与镜像 tag 的可读部分，不参与任何 digest 判据。')
}
const releaseId = release.trim()
const registry = (parsed.values.registry ?? process.env.RELEASE_REGISTRY ?? '').trim().replace(/\/+$/u, '')
const dryRun = parsed.values['dry-run'] === true
const push = parsed.values['no-push'] !== true
const outDir = resolve(parsed.values.out ?? join(REPO_ROOT, 'release-dist'))
const explicitPlatforms = parsed.values.platform ?? (process.env.RELEASE_PLATFORMS === undefined ? undefined : process.env.RELEASE_PLATFORMS.split(','))
const platformList = [
  ...new Set((explicitPlatforms ?? ['linux/amd64', 'linux/arm64']).map((platform) => platform.trim()).filter((platform) => platform !== '')),
]
const only = (parsed.values.only ?? []).filter((role) => role !== '')

const contracts = (() => {
  try {
    return loadContracts({ requireDist: true })
  } catch (error) {
    fail(
      [
        '找不到可用的 @doubulea/shared 构建产物 —— release:build 必须与控制面读同一份 zod 形状。',
        error instanceof Error ? error.message : String(error),
        '  修法：pnpm build:shared（`pnpm release:build` 这个 npm script 已经会先跑它）。',
      ].join('\n'),
    )
  }
})()

// ── 0. 上一份 manifest + 私钥 ────────────────────────────────────────────
let previous
if (parsed.values.previous !== undefined) {
  try {
    const verdict = contracts.parseReleaseManifest(JSON.parse(readFileSync(parsed.values.previous, 'utf8')))
    if (!verdict.ok) fail(`--previous 指向的 manifest 不合法：${verdict.error}`)
    previous = verdict.manifest
  } catch (error) {
    fail(`--previous 读不到：${error instanceof Error ? error.message : String(error)}`)
  }
}
const signingKeyPath = parsed.values['signing-key'] ?? process.env.RELEASE_SIGNING_KEY
if (signingKeyPath === undefined || signingKeyPath === '') {
  fail(
    [
      '必须给 --signing-key <私钥文件>（或 RELEASE_SIGNING_KEY）。',
      '  没有签名的 manifest 不允许部署（设计稿 §12「验签失败不启动」）。',
      '  生成一对：pnpm release:keygen -- --out release/keys/（私钥绝不能进仓库）。',
    ].join('\n'),
  )
}
if (!existsSync(signingKeyPath)) fail(`找不到私钥：${signingKeyPath}`)
const privateKeyPem = readFileSync(signingKeyPath, 'utf8')

// ── 1. 计划 ──────────────────────────────────────────────────────────────
step(`计划（release=${releaseId}${registry === '' ? '，无 registry' : `，registry=${registry}`}，platforms=${platformList.join('+')}）`)
if (registry === '' && push) warn('没有 --registry：镜像会被推到不带前缀的名字（docker.io/doubulea/…），多半不是本意')
const productInputs = Object.fromEntries(RELEASE_PRODUCT_KEYS.map((role) => [role, inputsHashOf(RELEASE_PRODUCTS[role].inputs, contracts.computeInputsHashRoot)]))
const runtimeInput = inputsHashOf(RUNTIME_PRODUCT.inputs, contracts.computeInputsHashRoot)
const runtimeInputsHash = Object.fromEntries(RELEASE_RUNTIME_VARIANTS.map((variant) => [variant, runtimeInput]))
const inputsHash = Object.fromEntries(Object.entries(productInputs).map(([role, entry]) => [role, entry.hash]))
const missingInputs = [...new Set(Object.values(productInputs).flatMap((entry) => entry.missing))]
const plan = planRelease({
  inputsHash,
  runtimeInputsHash: Object.fromEntries(Object.entries(runtimeInputsHash).map(([variant, entry]) => [variant, entry.hash])),
  previous,
  platforms: platformList,
  contracts,
  variants: RELEASE_RUNTIME_VARIANTS,
})
for (const item of plan.products) {
  info(`${item.role.padEnd(16)} ${item.action === 'build' ? `${C.cyan}build${C.reset}` : `${C.green}reuse${C.reset}`}  ${item.reason}`)
}
for (const item of plan.runtimes) {
  info(`runtime:${item.variant.padEnd(9)} ${item.action === 'build' ? `${C.cyan}build${C.reset}` : `${C.green}reuse${C.reset}`}  ${item.reason}`)
}
if (missingInputs.length > 0) warn(`这些输入路径还不存在（阶段 a 的 b/c 阶段包，或缺目录）：${missingInputs.join(', ')}`)

// ── 2. 本次要构建哪些（--only / --skip-*）────────────────────────────────
const sandboxRoles = ['base', 'toolbox', 'agent', ...RELEASE_INFRA_PRODUCT_KEYS]
const platformRoles = ['backend', 'gateway', 'frontend', 'sandboxHost', 'sandboxBuilder']
const buildRoles = new Set(plan.products.filter((item) => item.action === 'build').map((item) => item.role))
const buildRuntimes = new Set(plan.runtimes.filter((item) => item.action === 'build').map((item) => item.variant))
if (parsed.values['skip-sandbox'] === true) {
  for (const role of sandboxRoles) buildRoles.delete(role)
  buildRuntimes.clear()
}
if (parsed.values['skip-platform'] === true) {
  for (const role of platformRoles) buildRoles.delete(role)
}
if (only.length > 0) {
  for (const role of [...buildRoles]) if (!only.includes(role)) buildRoles.delete(role)
  for (const variant of [...buildRuntimes]) if (!only.includes(`runtime:${variant}`) && !only.includes('runtime')) buildRuntimes.delete(variant)
}
const wantsBuild = buildRoles.size > 0 || buildRuntimes.size > 0
const sandboxPlan = buildSandboxPlan({ env: process.env, overrides: parsed.values })

// ── 3. dry-run ───────────────────────────────────────────────────────────
if (dryRun) {
  step('dry-run：不执行任何 docker 命令')
  for (const role of [...buildRoles].sort()) {
    const target = productImageTargets({ product: RELEASE_PRODUCTS[role], registry, releaseId })[0]
    const args = RELEASE_INFRA_PRODUCT_KEYS.includes(role) ? sandboxPlan.sidecarArgs(role) : []
    const argText = args.map((entry) => `--build-arg ${entry}`).join(' ')
    info(`docker buildx build -f ${RELEASE_PRODUCTS[role].dockerfile} -t ${target.ref} --platform ${platformList.join(',')} ${argText} ${RELEASE_PRODUCTS[role].context ?? '.'} --push`)
  }
  for (const variant of [...buildRuntimes]) {
    const target = runtimeImageTargets({ registry, releaseId }).find((entry) => entry.variant === variant)
    info(`docker buildx build -f ${RUNTIME_PRODUCT.dockerfile} -t ${target.ref} --platform ${platformList.join(',')} --build-arg COMPONENTS=${sandboxPlan.componentsArg(variant)} ${RUNTIME_PRODUCT.context ?? '.'} --push`)
  }
  if (!wantsBuild) info('（本次全部 reuse：digest 直接取自 --previous 的 manifest，不碰 docker）')
  process.stdout.write(`\n${C.green}dry-run 完成${C.reset}\n`)
  process.exit(0)
}

if (wantsBuild && !push) {
  fail(
    [
      '--no-push 只适用于"全部 reuse"的发布（没有要构建的制品）。',
      '  原因：digest 只认 buildx manifest list 的 top digest，它只有 `--push` 之后才存在；',
      '  `--load` 拿到的是单平台镜像，写进 manifest 会让 host 在多架构节点上拉错平台。',
    ].join('\n'),
  )
}

let docker
if (wantsBuild) {
  docker = findDocker()
  if (docker === undefined) fail('找不到 docker（可用 DOCKER_BIN 指定；OrbStack 下在 /usr/local/bin/docker）')
  const daemon = dockerAvailable(docker)
  if (!daemon.ok) fail(`docker daemon 不可达：${daemon.detail}`)
  if (!buildxAvailable(docker).ok) fail('本机没有 docker buildx —— release:build 需要它才能 push manifest list 并读回 top digest')
  ok(`docker buildx 可用：${docker}`)
}

// ── 4. 构建 / 沿用 ───────────────────────────────────────────────────────
/**
 * 角色 → digest 的**唯一**来源：本次构建的写进 `digests`，本次沿用的取 `previous`。
 *
 * ⚠️ 特意分成两层（`digests` 先查、`previous` 兜底），因为 `--only backend` 这类"只重建一部分"
 *    的调用必须能装配出**完整**的 manifest（其余角色来自上一份）。缺任何一个 ⇒ 立刻失败，
 *    绝不产出"少了一个制品的清单"（那会让 rollout 拿到 `undefined` 镜像名）。
 */
const digests = new Map()
const repos = Object.fromEntries(
  RELEASE_PRODUCT_KEYS.map((role) => [
    RELEASE_REPO_KEYS[role] ?? role,
    productImageTargets({ product: RELEASE_PRODUCTS[role], registry, releaseId })[0].repo,
  ]),
)
for (const target of runtimeImageTargets({ registry, releaseId })) repos[`runtime:${target.variant}`] = target.repo

function resolvedDigest(key, role) {
  const built = digests.get(key)
  if (built !== undefined) return built
  const fromPrevious = roleDigest(previous, role)
  if (fromPrevious !== undefined) return fromPrevious
  return undefined
}

// 顺序固定：platform 三件 → base → toolbox → agent → runtimes（后者的 FROM 依赖前者的 digest）
for (const role of RELEASE_PRODUCT_KEYS) {
  if (buildRoles.has(role)) continue
  const digest = roleDigest(previous, role)
  if (digest === undefined) {
    fail(`${role}：本次不构建，但上一份 manifest 也没有它的 digest —— 先跑一次完整发布（不要 --only / --skip-*）`)
  }
  digests.set(role, digest)
  if (role === 'agent') digests.set('agent:tools', previous?.sandbox?.agent?.tools ?? digest)
  ok(`${role}：沿用 ${digest}`)
}

/**
 * 平台制品的源配置**只**走 `--build-arg NPM_REGISTRY` + Dockerfile 里的 `~/.npmrc`。
 *
 * ⚠️ 不要试图把 `npm_config_registry` 塞进 buildx 的子进程 env：buildx 不把宿主 env 转发进
 *    RUN 层（2026-11-27 实测：宿主设了 `NPM_REGISTRY`/`npm_config_registry`，构建层里两者都是空，
 *    `npm config get registry` 仍是 registry.npmjs.org）。`--build-arg` 才是唯一入口。
 */

for (const role of ['backend', 'gateway', 'frontend', 'sandboxHost', 'sandboxBuilder', ...RELEASE_INFRA_PRODUCT_KEYS, 'base', 'toolbox', 'agent']) {
  if (!buildRoles.has(role)) continue
  step(`构建 ${role}`)
  const product = RELEASE_PRODUCTS[role]
  const target = productImageTargets({ product, registry, releaseId })[0]
  const args =
    role === 'base'
      ? sandboxPlan.baseArgs
      : role === 'toolbox'
        ? sandboxPlan.toolboxArgs(resolvedDigest('base', 'base'), repos.base)
        : role === 'agent'
          ? sandboxPlan.agentArgs(resolvedDigest('base', 'base'), repos.base)
          : RELEASE_INFRA_PRODUCT_KEYS.includes(role)
            ? sandboxPlan.sidecarArgs(role)
            : // 平台制品也要源配置（Dockerfile 里同样是 `pnpm install`，见 sandbox-plan.mjs#platformArgs）
              sandboxPlan.platformArgs
  const result = buildxBuild({
    docker,
    dockerfile: product.dockerfile,
    context: product.context ?? DEFAULT_CONTEXT,
    tag: target.ref,
    platforms: platformList,
    buildArgs: args,
    bakeTarget: product.bakeTarget,
    noCache: parsed.values['no-cache'] === true,
    onLine: (line) => info(line),
  })
  if (!result.ok) fail(`${role} 构建失败：${result.error}\n${(result.log ?? '').split('\n').slice(-25).join('\n')}`)
  digests.set(role, result.digest)
  if (role === 'agent') {
    // agent 制品是 **两段**（seed + tools）：阶段 a 的一次构建同时产出两段所需的字节，
    // 因此两段共用同一个 digest；阶段 b-1 拆成两个 target 时改为各取各的（契约形状不变）。
    digests.set('agent:tools', result.digest)
  }
  ok(`${role} → ${result.digest}（${target.ref}）`)
}
if (buildRoles.has('agent') === false && digests.get('agent') !== undefined) digests.set('agent:tools', previous?.sandbox?.agent?.tools ?? digests.get('agent'))

for (const variant of RELEASE_RUNTIME_VARIANTS) {
  if (buildRuntimes.has(variant)) {
    step(`构建 runtime:${variant}`)
    const target = runtimeImageTargets({ registry, releaseId }).find((entry) => entry.variant === variant)
    const baseDigest = resolvedDigest('base', 'base')
    if (baseDigest === undefined) fail('runtime 需要 base 的 digest（本次没建 base 且上一份 manifest 也没有）')
    const result = buildxBuild({
      docker,
      dockerfile: RUNTIME_PRODUCT.dockerfile,
      context: RUNTIME_PRODUCT.context ?? DEFAULT_CONTEXT,
      tag: target.ref,
      platforms: platformList,
      buildArgs: sandboxPlan.runtimeArgs(variant, baseDigest, repos.base),
      bakeTarget: RUNTIME_PRODUCT.bakeTarget,
      noCache: parsed.values['no-cache'] === true,
      onLine: (line) => info(line),
    })
    if (!result.ok) fail(`runtime:${variant} 构建失败：${result.error}\n${(result.log ?? '').split('\n').slice(-25).join('\n')}`)
    digests.set(`runtime:${variant}`, result.digest)
    ok(`runtime:${variant} → ${result.digest}（${target.ref}）`)
    continue
  }
  const previousDigest = previous?.runtimes?.[variant]
  if (previousDigest === undefined) fail(`runtime:${variant}：本次不构建，但上一份 manifest 也没有它的 digest`)
  digests.set(`runtime:${variant}`, previousDigest)
  ok(`runtime:${variant}：沿用 ${previousDigest}`)
}

// ── 5. 装配 manifest ─────────────────────────────────────────────────────
step('装配 manifest（形状 = shared#releaseManifestSchema）')
const publicKeyPem = normalizePem(createPublicKey(privateKeyPem).export({ type: 'spki', format: 'pem' }))
const manifestCandidate = assembleManifest({
  release: releaseId,
  platforms: platformList,
  contracts: contracts.SANDBOX_CONTRACTS,
  plan,
  digests,
  repos,
  signing: { keyId: keyIdOf(publicKeyPem), publicKeyPem },
  ...(previous === undefined ? {} : { previous }),
  inputsHash,
  ...(parsed.values['agent-version'] === undefined ? {} : { agentVersion: Number(parsed.values['agent-version']) }),
  extra: {
    version: packageVersion(),
    builtAt: Date.now(),
    registry: registry === '' ? null : registry,
    ...(missingInputs.length === 0 ? {} : { missingInputs }),
    runtimeInputsHash: inputsHashFromEntries(runtimeInputsHash),
    platforms: platformList,
    infra: {
      note: 'P1-25b-8：egress / relay / docker-cli 是独立 OCI 制品，digest 各自取自本次构建或上一份 manifest；build.repos 写显式 repo（infra.egress / infra.relay / infra.dockerCli）',
    },
  },
})
const verdict = contracts.parseReleaseManifest(manifestCandidate)
if (!verdict.ok) fail(`装配出来的 manifest 不合契约：${verdict.error}\n（这是 release:build 的 bug，不是输入问题）`)
const manifest = verdict.manifest
ok(`形状合法：${releaseId}，platforms=${platformList.join('+')}`)

// ── 6. 签名 + 三件套 ─────────────────────────────────────────────────────
step('签名 + 三件套')
const manifestText = canonicalManifestJson(manifest)
const signature = signManifest({ manifest, privateKeyPem })
const signatureText = `${JSON.stringify(signature, null, 2)}\n`
mkdirSync(outDir, { recursive: true })
const paths = artifactPaths(outDir)
writeFileSync(paths.manifest, manifestText, 'utf8')
writeFileSync(paths.signature, signatureText, 'utf8')
writeFileSync(
  paths.bundle,
  bundleChecksums([
    { name: RELEASE_ARTIFACTS.manifest, bytes: Buffer.from(manifestText, 'utf8') },
    { name: RELEASE_ARTIFACTS.signature, bytes: Buffer.from(signatureText, 'utf8') },
  ]),
  'utf8',
)
ok(paths.manifest)
ok(`${paths.signature}（${signature.algorithm}，keyId=${signature.keyId}）`)
ok(paths.bundle)

// ── 7. 自检（推完再验）───────────────────────────────────────────────────
step('自检（release:check）')
const check = await runReleaseCheck({
  dir: outDir,
  signature: 'auto',
  digests: push ? 'local' : 'skip',
  ...(push && docker !== undefined ? { inspectDigest: (targets) => inspectWithDocker(docker, targets) } : {}),
})
for (const finding of check.findings) {
  const mark = finding.level === 'error' ? `${C.red}✗${C.reset}` : finding.level === 'warn' ? `${C.yellow}!${C.reset}` : `${C.green}✓${C.reset}`
  process.stdout.write(`  ${mark} [${finding.id}] ${finding.message}\n`)
}
if (!check.ok) fail(`自检未通过 —— 三件套已写到 ${outDir}，但**不要部署**（修掉上面的 ✗ 后重跑）`)

process.stdout.write(`\n${C.green}release:build 完成${C.reset}：${outDir}\n`)
process.stdout.write(`  部署侧验签：pnpm release:check -- --dir <目录> --public-key <部署包里的 .pub.pem>\n`)
process.stdout.write(`  本次计划：build=[${plan.summary.build.join(',')}] reuse=[${plan.summary.reuse.join(',')}] runtimeBuild=[${plan.summary.runtimeBuild.join(',')}]\n`)

// ═════════════════════════════ 小工具 ═════════════════════════════

function roleDigest(manifest, role) {
  if (manifest === undefined) return undefined
  const map = {
    backend: manifest.platform?.backend,
    gateway: manifest.platform?.gateway,
    frontend: manifest.platform?.frontend,
    sandboxHost: manifest.platform?.sandboxHost,
    sandboxBuilder: manifest.platform?.sandboxBuilder,
    base: manifest.sandbox?.base?.digest,
    toolbox: manifest.sandbox?.toolbox?.digest,
    agent: manifest.sandbox?.agent?.seed,
    infraEgress: manifest.infra?.egress,
    infraRelay: manifest.infra?.relay,
    infraDockerCli: manifest.infra?.dockerCli,
  }
  return map[role]
}

function inputsHashFromEntries(entries) {
  return Object.fromEntries(Object.entries(entries).map(([variant, entry]) => [variant, entry.hash]))
}

function packageVersion() {
  try {
    return JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version
  } catch {
    return undefined
  }
}
