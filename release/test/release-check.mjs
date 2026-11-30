#!/usr/bin/env node
/**
 * release-check.mjs —— `pnpm release:check`（P1-25a-2 的验收入口；**无 docker / 无网络**）
 *
 * 跑法：`pnpm release:regression`（= `node release/test/release-check.mjs`）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦-实施计划.md` 的 P1-25a-2（`release:build` / `release:check`
 *      / 三件套 / 验签公钥分发与轮换）；设计稿 §5.2（manifest + `inputsHash`）、§10.1（增量发布）、
 *      §11（a 阶段验收）、§12（发布信任根）、§13（`pnpm release:check` 的判据清单）。
 *
 * ── 它验什么（23 项）──────────────────────────────────────────────────
 *   · 契约对拍：`shared#computeInputsHashRoot`（纯 JS，浏览器图用）与本仓 `node:crypto` 版本逐字节一致；
 *     两份 SHA-256 实现对拍；登记表的键集合与 `RELEASE_INPUTS_HASH_KEYS` 一致；
 *   · 签名：三种算法各签各验；manifest 被改一个字 ⇒ 验不过；`.sig` 换成另一把钥 ⇒ 验不过；
 *     `--public-key` 信任根（对得上 / 对不上）；`.sig` 缺字段 / 版本不认识 ⇒ 明确报；
 *   · 三件套：`bundle.sha256` 逐字节校验；改一个字节 ⇒ 失败；多出未列出的文件 ⇒ 报告；
 *   · `release:check` 端到端：本仓真实 `inputsHash` 装配一份 manifest（假 digest）→ 落盘 → 判定全绿；
 *     再把每一类故障逐个注入 ⇒ 每条都被**它自己的**判据抓住（改 digest / 改平台 / 退回契约版本 /
 *     删签名 / 改 bundle / `--inputs` 漂移 / 未知键）；
 *   · 增量判据：`planRelease` 对"没变 ⇒ reuse"、"变了 ⇒ build"、"上一份没有 ⇒ build"逐条断言；
 *   · CLI 卫生：`release-check.mjs` / `release-build.mjs` / `release-keygen.mjs` 语法与 `--help` 可用；
 *   · **P1-25b-1 分层布局**（G 组）：v2 三件沙箱分层真的按设计稿 §5.3 摆（base 不带种子/生成器/工具、
 *     toolbox 落 `/opt/toolbox` 且 `buildArgs` 按 `{repo}@{digest}` 继承 base、agent 两段落
 *     `/opt/pi/agent` 与 `/opt/pi-tools`、runtime 不再 `FROM toolkit` 且不提供裸 python）——
 *     逐条把文件改坏 ⇒ C13 必须报错（反例成对）。
 *
 * ⚠️ 它**不真的建镜像、不推 registry**（那要 docker + registry，属 §13 的手动验证）。
 *    它验的是"发布流水线的判据"—— 判据错了，真构建跑得再顺也没意义。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { RELEASE_PRODUCTS, RELEASE_PRODUCT_KEYS, RELEASE_REPO_KEYS, RELEASE_RUNTIME_VARIANTS, RUNTIME_PRODUCT, productImageTargets } from '../lib/products.mjs'
import { REPO_ROOT, inputsHashOf } from '../lib/inputs.mjs'
import { assembleManifest, planRelease } from '../lib/manifest.mjs'
import {
  RELEASE_ARTIFACTS,
  artifactPaths,
  builderImageFindings,
  hostImageFindings,
  infraIdentityFindings,
  layerLayoutFindings,
  runReleaseCheck,
  sidecarImageFindings,
} from '../lib/check.mjs'
import { buildSandboxPlan } from '../lib/sandbox-plan.mjs'
import { SIGNATURE_ALGORITHMS, bundleChecksums, checkBundleChecksums, generateKeyPair, keyIdOf, parseBundleChecksums, signManifest, verifyManifestSignature } from '../lib/signing.mjs'
import { canonicalManifestJson, loadContracts, sortKeys } from '../lib/shared-contract.mjs'

let passed = 0
let failed = 0
function it(name, fn) {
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
async function itAsync(name, fn) {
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
function assert(cond, message) {
  if (!cond) throw new Error(message)
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  assert(a === b, `${label}：期望 ${b}，实际 ${a}`)
}

const contracts = loadContracts()
const dig = (n) => `sha256:${String(n).repeat(64).slice(0, 64)}`
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
const workDirs = []
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `doubulea-release-${prefix}-`))
  workDirs.push(dir)
  return dir
}

// ───────────────────────────── A 契约对拍 ─────────────────────────────
console.log('── A 契约对拍（shared 与 release 必须是同一套判据）──')

it('A1 contracts 来自 shared（dist 或 src），且关键导出都在', () => {
  assert(contracts._source === 'shared/dist' || contracts._source === 'shared/src', `契约来源：${contracts._source}`)
  assert(typeof contracts.computeInputsHashRoot === 'function', 'computeInputsHashRoot')
  assert(typeof contracts.parseReleaseManifest === 'function', 'parseReleaseManifest')
  assert(typeof contracts.changedProducts === 'function', 'changedProducts')
})

it('A2 登记表的制品键集合 == 契约的 inputsHash 键集合', () => {
  eq([...RELEASE_PRODUCT_KEYS].sort(), [...contracts.RELEASE_INPUTS_HASH_KEYS].sort(), '键集合')
})

it('A3 inputsHash 根：shared 的纯 JS 实现与 release 的 node:crypto 实现逐字节一致', () => {
  const entries = [
    { path: 'b.txt', content: 'second' },
    { path: 'a/inner.bin', content: new Uint8Array([0, 1, 2, 255]) },
    { path: 'a.txt', content: 'first' },
  ]
  const fromShared = contracts.computeInputsHashRoot(entries, contracts.sha256HexBytes)
  const fromNode = contracts.computeInputsHashRoot([...entries].reverse(), sha256Hex)
  eq(fromNode, fromShared, '两种哈希实现')
  assert(/^sha256:[0-9a-f]{64}$/u.test(fromShared), `根 hash 形状：${fromShared}`)
})

it('A4 根 hash 对"顺序 / 内容 / 路径"敏感，对"枚举顺序"不敏感', () => {
  const base = [
    { path: 'x', content: 'a' },
    { path: 'y', content: 'b' },
  ]
  const reordered = [
    { path: 'y', content: 'b' },
    { path: 'x', content: 'a' },
  ]
  const contentChanged = [
    { path: 'x', content: 'a' },
    { path: 'y', content: 'c' },
  ]
  const renamed = [
    { path: 'x', content: 'a' },
    { path: 'z', content: 'b' },
  ]
  const h = (list) => contracts.computeInputsHashRoot(list, contracts.sha256HexBytes)
  eq(h(reordered), h(base), '枚举顺序')
  assert(h(contentChanged) !== h(base), '内容变 ⇒ 根变')
  assert(h(renamed) !== h(base), '路径变 ⇒ 根变')
})

it('A5 规范化字节与键顺序无关（验签对象稳定）', () => {
  const manifest = { b: 1, a: { d: 2, c: [3, 1] } }
  const shuffled = { a: { c: [3, 1], d: 2 }, b: 1 }
  eq(canonicalManifestJson(shuffled), canonicalManifestJson(manifest), '规范化字节')
  eq(sortKeys({ z: 1, a: 2 }), { a: 2, z: 1 }, '键排序')
})

it('A6 真实仓库算得出全部 inputsHash（形状正确 + 与 products 登记一致）', () => {
  for (const role of RELEASE_PRODUCT_KEYS) {
    const entry = inputsHashOf(RELEASE_PRODUCTS[role].inputs, contracts.computeInputsHashRoot)
    assert(/^sha256:[0-9a-f]{64}$/u.test(entry.hash), `${role}：${entry.hash}`)
    assert(entry.files > 0, `${role} 的输入文件数为 0（登记表路径是不是全错了？）`)
  }
  assert(inputsHashOf(RUNTIME_PRODUCT.inputs, contracts.computeInputsHashRoot).files > 0, 'runtime 输入')
})

// ───────────────────────────── B 签名 ─────────────────────────────
console.log('── B 分离式签名（三种算法 / 篡改 / 换钥 / 信任根）──')

const keyrings = Object.fromEntries(SIGNATURE_ALGORITHMS.map((algorithm) => [algorithm, generateKeyPair(algorithm)]))
const sampleManifest = (overrides = {}) => {
  const ring = keyrings.ed25519
  return {
    release: 'test-1',
    platforms: ['linux/amd64', 'linux/arm64'],
    platform: { backend: dig('1'), gateway: dig('2'), frontend: dig('3'), sandboxHost: dig('4'), sandboxBuilder: dig('5') },
    sandbox: {
      host: dig('4'),
      builder: dig('5'),
      base: { digest: dig('6') },
      toolbox: { digest: dig('7') },
      agent: { version: 1, seed: dig('8'), tools: dig('9') },
    },
    runtimes: { none: dig('a').replace('a', 'a').replace(/[^0-9a-f]/gu, 'a') },
    infra: { egress: dig('a'), relay: dig('b'), dockerCli: dig('c') },
    contracts: { agent: [1], sandboxSpec: 1, hostApi: 8, buildApi: 1 },
    inputsHash: Object.fromEntries(contracts.RELEASE_INPUTS_HASH_KEYS.map((key, index) => [key, `sha256:${String(index + 1).repeat(64)}`])),
    signing: { keyId: keyIdOf(ring.publicKeyPem), publicKeyPem: ring.publicKeyPem },
    ...overrides,
  }
}

for (const algorithm of SIGNATURE_ALGORITHMS) {
  it(`B1 签名 / 验签往返：${algorithm}`, () => {
    const ring = keyrings[algorithm]
    const manifest = sampleManifest({ signing: { keyId: keyIdOf(ring.publicKeyPem), publicKeyPem: ring.publicKeyPem } })
    const signature = signManifest({ manifest, privateKeyPem: ring.privateKeyPem })
    eq(signature.algorithm, algorithm, '算法')
    eq(signature.keyId, keyIdOf(ring.publicKeyPem), 'keyId')
    const verdict = verifyManifestSignature({ manifest, signature })
    assert(verdict.ok, `应通过：${JSON.stringify(verdict.problems)}`)
    const trusted = verifyManifestSignature({ manifest, signature, trustedPublicKeyPem: ring.publicKeyPem })
    assert(trusted.ok, `信任根相同应通过：${JSON.stringify(trusted.problems)}`)
  })
}

it('B2 manifest 被改一个字 ⇒ 验签失败', () => {
  const ring = keyrings.ed25519
  const manifest = sampleManifest()
  const signature = signManifest({ manifest, privateKeyPem: ring.privateKeyPem })
  const tampered = { ...manifest, release: 'test-2' }
  const verdict = verifyManifestSignature({ manifest: tampered, signature })
  assert(!verdict.ok, '篡改后必须失败')
  assert(verdict.problems.some((problem) => problem.includes('签名不匹配')), `原因：${verdict.problems.join(' / ')}`)
})

it('B3 把 .sig 换成另一把钥签的（manifest 头没换）⇒ 互锁报错', () => {
  const manifest = sampleManifest()
  const attacker = keyrings['ecdsa-p256-sha256']
  const forged = signManifest({ manifest, privateKeyPem: attacker.privateKeyPem })
  const verdict = verifyManifestSignature({ manifest, signature: forged })
  assert(!verdict.ok, '换钥必须失败')
  assert(verdict.problems.some((problem) => problem.includes('keyId')), `原因：${verdict.problems.join(' / ')}`)
  assert(verdict.problems.some((problem) => problem.includes('publicKeyPem')), `原因：${verdict.problems.join(' / ')}`)
})

it('B4 --public-key（信任根）对不上 ⇒ 失败；对得上 ⇒ 通过', () => {
  const ring = keyrings.ed25519
  const manifest = sampleManifest()
  const signature = signManifest({ manifest, privateKeyPem: ring.privateKeyPem })
  const stranger = keyrings['rsa-pss-sha256']
  const bad = verifyManifestSignature({ manifest, signature, trustedPublicKeyPem: stranger.publicKeyPem })
  assert(!bad.ok, '信任根不符必须失败')
  assert(bad.problems.some((problem) => problem.includes('信任根')), `原因：${bad.problems.join(' / ')}`)
})

it('B5 .sig 缺字段 / 版本不认识 / 公钥坏了 ⇒ 明确报，不静默', () => {
  const ring = keyrings.ed25519
  const manifest = sampleManifest()
  const signature = signManifest({ manifest, privateKeyPem: ring.privateKeyPem })
  const noSig = verifyManifestSignature({ manifest, signature: { ...signature, signature: 'not base64 !!' } })
  assert(noSig.problems.some((problem) => problem.includes('base64')), `bad signature：${noSig.problems.join(' / ')}`)
  const oldVersion = verifyManifestSignature({ manifest, signature: { ...signature, version: 99 } })
  assert(oldVersion.problems.some((problem) => problem.includes('只认')), `version：${oldVersion.problems.join(' / ')}`)
  const noHeader = verifyManifestSignature({ manifest: { ...manifest, signing: undefined }, signature })
  assert(noHeader.problems.some((problem) => problem.includes('signing')), `header：${noHeader.problems.join(' / ')}`)
})

it('B6 轮换：新钥新 keyId，旧清单仍用旧钥验得过（manifest 头决定用哪把钥）', () => {
  const oldRing = keyrings.ed25519
  const newRing = generateKeyPair('ed25519')
  assert(keyIdOf(oldRing.publicKeyPem) !== keyIdOf(newRing.publicKeyPem), '换钥 ⇒ 新 keyId')
  const oldManifest = sampleManifest()
  const oldSignature = signManifest({ manifest: oldManifest, privateKeyPem: oldRing.privateKeyPem })
  const newManifest = sampleManifest({ signing: { keyId: keyIdOf(newRing.publicKeyPem), publicKeyPem: newRing.publicKeyPem } })
  const newSignature = signManifest({ manifest: newManifest, privateKeyPem: newRing.privateKeyPem })
  assert(verifyManifestSignature({ manifest: oldManifest, signature: oldSignature, trustedPublicKeyPem: oldRing.publicKeyPem }).ok, '旧清单 + 旧信任根')
  assert(verifyManifestSignature({ manifest: newManifest, signature: newSignature, trustedPublicKeyPem: newRing.publicKeyPem }).ok, '新清单 + 新信任根')
  assert(!verifyManifestSignature({ manifest: newManifest, signature: newSignature, trustedPublicKeyPem: oldRing.publicKeyPem }).ok, '新清单 + 旧信任根必须失败')
})

// ───────────────────────────── C 三件套 ─────────────────────────────
console.log('── C 三件套 bundle.sha256 ──')

it('C1 bundle.sha256 解析 / 校验 / 篡改 / 多文件', () => {
  const a = Buffer.from('{"release":"x"}\n', 'utf8')
  const b = Buffer.from('{"sig":"y"}\n', 'utf8')
  const text = bundleChecksums([
    { name: RELEASE_ARTIFACTS.manifest, bytes: a },
    { name: RELEASE_ARTIFACTS.signature, bytes: b },
  ])
  const parsed = parseBundleChecksums(text)
  assert(parsed.ok, '解析')
  eq(parsed.files.length, 2, '两条')
  assert(checkBundleChecksums({ expected: parsed.files, present: { [RELEASE_ARTIFACTS.manifest]: a, [RELEASE_ARTIFACTS.signature]: b } }).ok, '一致时通过')
  const tampered = checkBundleChecksums({ expected: parsed.files, present: { [RELEASE_ARTIFACTS.manifest]: Buffer.from('{"release":"X"}\n'), [RELEASE_ARTIFACTS.signature]: b } })
  assert(!tampered.ok && tampered.problems.some((problem) => problem.includes('不匹配')), `篡改：${tampered.problems.join(' / ')}`)
  const extra = checkBundleChecksums({ expected: parsed.files, present: { [RELEASE_ARTIFACTS.manifest]: a, [RELEASE_ARTIFACTS.signature]: b, 'extra.txt': Buffer.from('x') } })
  assert(!extra.ok && extra.problems.some((problem) => problem.includes('不在 bundle.sha256')), `多文件：${extra.problems.join(' / ')}`)
})

it('C2 bundle.sha256 坏行 / 空文件 ⇒ 明确失败', () => {
  assert(!parseBundleChecksums('not a checksum line').ok, '坏行')
  assert(!parseBundleChecksums('\n\n# only comments\n').ok, '空文件')
})

// ───────────────────────────── D 端到端 ─────────────────────────────
console.log('── D release:check 端到端（真实 inputsHash + 逐类故障注入）──')

/** 造一份"本仓真实 inputsHash + 假 digest + 真签名"的三件套 */
function writeArtifactSet(dir, options = {}) {
  const ring = options.ring ?? keyrings.ed25519
  const inputsHash = Object.fromEntries(
    RELEASE_PRODUCT_KEYS.map((role) => [role, inputsHashOf(RELEASE_PRODUCTS[role].inputs, contracts.computeInputsHashRoot).hash]),
  )
  const runtimeEntry = inputsHashOf(RUNTIME_PRODUCT.inputs, contracts.computeInputsHashRoot)
  let seed = 11
  const digests = new Map()
  for (const role of [...RELEASE_PRODUCT_KEYS, 'agent:tools']) {
    seed += 1
    digests.set(role, `sha256:${seed.toString(16).padStart(64, '0')}`)
  }
  for (const variant of RELEASE_RUNTIME_VARIANTS) {
    seed += 1
    digests.set(`runtime:${variant}`, `sha256:${seed.toString(16).padStart(64, '0')}`)
  }
  const plan = planRelease({ inputsHash, runtimeInputsHash: Object.fromEntries(RELEASE_RUNTIME_VARIANTS.map((variant) => [variant, runtimeEntry.hash])), previous: undefined, platforms: ['linux/amd64', 'linux/arm64'], contracts, variants: RELEASE_RUNTIME_VARIANTS })
  const repos = Object.fromEntries(RELEASE_PRODUCT_KEYS.map((role) => [RELEASE_REPO_KEYS[role] ?? role, productImageTargets({ product: RELEASE_PRODUCTS[role], registry: 'registry.example.com/team', releaseId: 'test-1' })[0].repo]))
  for (const variant of RELEASE_RUNTIME_VARIANTS) repos[`runtime:${variant}`] = `registry.example.com/team/doubulea/sandbox-runtime`
  const built = assembleManifest({
    release: 'test-1',
    platforms: ['linux/amd64', 'linux/arm64'],
    contracts: contracts.SANDBOX_CONTRACTS,
    plan,
    digests,
    repos,
    signing: { keyId: keyIdOf(ring.publicKeyPem), publicKeyPem: ring.publicKeyPem },
    inputsHash,
    extra: {
      version: '0.1.0',
      runtimeInputsHash: Object.fromEntries(RELEASE_RUNTIME_VARIANTS.map((variant) => [variant, runtimeEntry.hash])),
      plan: plan.summary,
      registry: 'registry.example.com/team',
      infra: { note: 'test：b-8 起三项独立制品' },
    },
  })
  const parsed = contracts.parseReleaseManifest(manifestCandidateLooks(contracts, built))
  assert(parsed.ok, `装配出的 manifest 不合契约：${parsed.ok ? '' : parsed.error}`)
  const manifest = parsed.manifest
  const signature = signManifest({ manifest, privateKeyPem: ring.privateKeyPem })
  mkdirSync(dir, { recursive: true })
  const paths = artifactPaths(dir)
  const manifestText = canonicalManifestJson(manifest)
  const signatureText = `${JSON.stringify(signature, null, 2)}\n`
  writeFileSync(paths.manifest, manifestText, 'utf8')
  writeFileSync(paths.signature, signatureText, 'utf8')
  writeFileSync(paths.bundle, bundleChecksums([{ name: RELEASE_ARTIFACTS.manifest, bytes: Buffer.from(manifestText) }, { name: RELEASE_ARTIFACTS.signature, bytes: Buffer.from(signatureText) }]), 'utf8')
  return { dir, paths, manifest, signature, ring, ring2: keyrings['rsa-pss-sha256'] }
}

/** 把 undefined 值剔掉（`z.object` 会拒 `undefined` 键？不会 —— 但 JSON 往返后它们会消失，这里对齐） */
function manifestCandidateLooks(_contracts, value) {
  return JSON.parse(JSON.stringify(value))
}

const good = writeArtifactSet(tempDir('good'))
const checkGood = (overrides = {}) => runReleaseCheck({ dir: good.dir, signature: 'auto', digests: 'skip', ...overrides })
const errorIds = (result) => result.findings.filter((finding) => finding.level === 'error').map((finding) => finding.id)

await itAsync('D1 三件套齐备 + 真签名 ⇒ 全部判据通过', async () => {
  const result = await checkGood({ inputs: true })
  assert(result.ok, `期望通过，实际 error：${errorIds(result).join(',')}｜${result.findings.filter((f) => f.level === 'error').map((f) => f.message).join(' / ')}`)
  eq(result.summary.release, 'test-1', 'release')
  assert(result.findings.some((finding) => finding.id === 'C8' && finding.level === 'info'), '验签应有 info 结论')
})

await itAsync('D2 信任根给了正确公钥 ⇒ 通过；给错公钥 ⇒ 只在这一条上失败', async () => {
  const right = await checkGood({ publicKeyPem: good.ring.publicKeyPem })
  assert(right.ok, `正确信任根应通过：${errorIds(right).join(',')}`)
  const wrong = await checkGood({ publicKeyPem: good.ring2.publicKeyPem })
  assert(!wrong.ok && errorIds(wrong).includes('C8'), `错误信任根应失败于 C8：${errorIds(wrong).join(',')}`)
})

await itAsync('D3 manifest 改一个 digest（不改签名）⇒ C8 抓住', async () => {
  const dir = tempDir('tamper-digest')
  writeArtifactSet(dir)
  const paths = artifactPaths(dir)
  const manifest = JSON.parse(readFileSync(paths.manifest, 'utf8'))
  manifest.platform.backend = `sha256:${'f'.repeat(64)}`
  writeFileSync(paths.manifest, canonicalManifestJson(manifest), 'utf8')
  const result = await runReleaseCheck({ dir, signature: 'auto', digests: 'skip' })
  assert(!result.ok, '必须失败')
  assert(errorIds(result).includes('C8') || errorIds(result).includes('C9'), `应被 C8/C9 抓住：${errorIds(result).join(',')}`)
})

await itAsync('D4 platform.sandboxHost ≠ sandbox.host ⇒ C5 抓住', async () => {
  const dir = tempDir('topology')
  const set = writeArtifactSet(dir)
  const manifest = JSON.parse(readFileSync(set.paths.manifest, 'utf8'))
  manifest.sandbox.host = `sha256:${'e'.repeat(64)}`
  const signature = signManifest({ manifest, privateKeyPem: set.ring.privateKeyPem })
  writeFileSync(set.paths.manifest, canonicalManifestJson(manifest), 'utf8')
  writeFileSync(set.paths.signature, `${JSON.stringify(signature, null, 2)}\n`, 'utf8')
  writeFileSync(set.paths.bundle, bundleChecksums([{ name: RELEASE_ARTIFACTS.manifest, bytes: Buffer.from(canonicalManifestJson(manifest)) }, { name: RELEASE_ARTIFACTS.signature, bytes: Buffer.from(`${JSON.stringify(signature, null, 2)}\n`) }]), 'utf8')
  const result = await runReleaseCheck({ dir, signature: 'auto', digests: 'skip' })
  assert(!result.ok && errorIds(result).includes('C5'), `应被 C5 抓住：${errorIds(result).join(',')}`)
})

await itAsync('D5 契约声明的 agent 版本不含本工具 ⇒ C6 抓住（形状先过关）', async () => {
  const dir = tempDir('contracts')
  const set = writeArtifactSet(dir)
  const manifest = JSON.parse(readFileSync(set.paths.manifest, 'utf8'))
  // 用一个"合法但比工具新"的值：形状要求正整数，0 会先被 C2（形状）挡下。
  // `agent` 是数组，形状上不限制上限 ⇒ 用它表达"这份清单要求一个本工具还不认识的 agent 契约版本"。
  // ⚠️ `hostApi = 本工具版本 + 1` 是**兼容**的（设计稿：host/builder 保持上一版 API 兼容），
  //    所以那不是错误用例 —— 要测的是"声明的版本**不含**本工具实现的版本"。
  manifest.contracts.agent = [Math.max(...manifest.contracts.agent, ...contracts.SANDBOX_CONTRACTS.agent) + 1]
  const signature = signManifest({ manifest, privateKeyPem: set.ring.privateKeyPem })
  writeFileSync(set.paths.manifest, canonicalManifestJson(manifest), 'utf8')
  writeFileSync(set.paths.signature, `${JSON.stringify(signature, null, 2)}\n`, 'utf8')
  writeFileSync(set.paths.bundle, bundleChecksums([{ name: RELEASE_ARTIFACTS.manifest, bytes: Buffer.from(canonicalManifestJson(manifest)) }, { name: RELEASE_ARTIFACTS.signature, bytes: Buffer.from(`${JSON.stringify(signature, null, 2)}\n`) }]), 'utf8')
  const result = await runReleaseCheck({ dir, signature: 'auto', digests: 'skip' })
  assert(!result.ok && errorIds(result).includes('C6'), `应被 C6 抓住：${errorIds(result).join(',')}｜${result.findings.map((f) => `${f.level}:${f.id}:${f.message}`).join(' ; ')}`)
})

await itAsync('D6 没有 signing 头 / 删掉 .sig / 改 bundle ⇒ C7 / C8 / C9 各自抓住', async () => {
  const noHeaderDir = tempDir('no-header')
  const set = writeArtifactSet(noHeaderDir)
  const manifest = JSON.parse(readFileSync(set.paths.manifest, 'utf8'))
  delete manifest.signing
  writeFileSync(set.paths.manifest, canonicalManifestJson(manifest), 'utf8')
  const noHeader = await runReleaseCheck({ dir: noHeaderDir, signature: 'auto', digests: 'skip' })
  assert(errorIds(noHeader).includes('C7'), `无 signing 头应失败于 C7：${errorIds(noHeader).join(',')}`)

  const noSigDir = tempDir('no-sig')
  const set2 = writeArtifactSet(noSigDir)
  rmSync(set2.paths.signature)
  const noSig = await runReleaseCheck({ dir: noSigDir, signature: 'auto', digests: 'skip' })
  assert(errorIds(noSig).includes('C8'), `缺 .sig 应失败于 C8：${errorIds(noSig).join(',')}`)

  const badBundleDir = tempDir('bad-bundle')
  const set3 = writeArtifactSet(badBundleDir)
  writeFileSync(set3.paths.bundle, `${'0'.repeat(64)}  ${RELEASE_ARTIFACTS.manifest}\n${'0'.repeat(64)}  ${RELEASE_ARTIFACTS.signature}\n`, 'utf8')
  const badBundle = await runReleaseCheck({ dir: badBundleDir, signature: 'auto', digests: 'skip' })
  assert(errorIds(badBundle).includes('C9'), `坏 bundle 应失败于 C9：${errorIds(badBundle).join(',')}`)
})

await itAsync('D7 未知顶层键只 warn（不改变退出码）', async () => {
  const dir = tempDir('unknown')
  const set = writeArtifactSet(dir)
  const manifest = JSON.parse(readFileSync(set.paths.manifest, 'utf8'))
  manifest.futureField = true
  // ⚠️ 必须先签约、再落盘：`signManifest` 会往 manifest 里补 `signing` 头（公钥 + keyId），
  //    若先写文件再签，文件里就没有 `signing` ⇒ 会被 C7 抓住（而本用例要验的是 C3 的 warn）。
  const signature = signManifest({ manifest, privateKeyPem: set.ring.privateKeyPem })
  writeFileSync(set.paths.manifest, canonicalManifestJson(manifest), 'utf8')
  writeFileSync(set.paths.signature, `${JSON.stringify(signature, null, 2)}\n`, 'utf8')
  writeFileSync(set.paths.bundle, bundleChecksums([{ name: RELEASE_ARTIFACTS.manifest, bytes: Buffer.from(canonicalManifestJson(manifest)) }, { name: RELEASE_ARTIFACTS.signature, bytes: Buffer.from(`${JSON.stringify(signature, null, 2)}\n`) }]), 'utf8')
  const result = await runReleaseCheck({ dir, signature: 'auto', digests: 'skip' })
  assert(errorIds(result).every((id) => id === 'C3'), `未知键只应让 C3 报 warn，不该有 error：${result.findings.filter((f) => f.level === 'error').map((f) => `${f.id}:${f.message}`).join(' / ')}`)
  assert(result.findings.some((finding) => finding.id === 'C3' && finding.level === 'warn'), 'C3 应是 warn')
})

await itAsync('D8 --inputs：manifest 的 inputsHash 与工作树不一致 ⇒ C11 抓住；一致 ⇒ 通过', async () => {
  const okInputs = await checkGood({ inputs: true })
  assert(okInputs.ok, `一致时应通过：${errorIds(okInputs).join(',')}`)
  const dir = tempDir('inputs-drift')
  const set = writeArtifactSet(dir)
  const manifest = JSON.parse(readFileSync(set.paths.manifest, 'utf8'))
  manifest.inputsHash.backend = `sha256:${'0'.repeat(64)}`
  const signature = signManifest({ manifest, privateKeyPem: set.ring.privateKeyPem })
  writeFileSync(set.paths.manifest, canonicalManifestJson(manifest), 'utf8')
  writeFileSync(set.paths.signature, `${JSON.stringify(signature, null, 2)}\n`, 'utf8')
  writeFileSync(set.paths.bundle, bundleChecksums([{ name: RELEASE_ARTIFACTS.manifest, bytes: Buffer.from(canonicalManifestJson(manifest)) }, { name: RELEASE_ARTIFACTS.signature, bytes: Buffer.from(`${JSON.stringify(signature, null, 2)}\n`) }]), 'utf8')
  const drift = await runReleaseCheck({ dir, signature: 'auto', digests: 'skip', inputs: true })
  assert(!drift.ok && errorIds(drift).includes('C11'), `应被 C11 抓住：${errorIds(drift).join(',')}`)
})

await itAsync('D9 三件套缺失（目录空）⇒ C1 报找不到，不抛异常', async () => {
  const result = await runReleaseCheck({ dir: tempDir('empty'), signature: 'auto', digests: 'skip' })
  assert(!result.ok && errorIds(result).includes('C1'), `应失败于 C1：${errorIds(result).join(',')}`)
})

// ───────────────────────────── E 增量判据 ─────────────────────────────
console.log('── E 增量判据（inputsHash ⇒ build / reuse）──')

const inputsOf = (overrides = {}) => Object.fromEntries(contracts.RELEASE_INPUTS_HASH_KEYS.map((key) => [key, overrides[key] ?? `sha256:${'1'.repeat(64)}`]))
const runtimeInputsOf = (value = `sha256:${'2'.repeat(64)}`) => Object.fromEntries(RELEASE_RUNTIME_VARIANTS.map((variant) => [variant, value]))
const planOf = (input) => planRelease({ inputsHash: inputsOf(), runtimeInputsHash: runtimeInputsOf(), previous: undefined, platforms: ['linux/amd64'], contracts, variants: RELEASE_RUNTIME_VARIANTS, ...input })

it('E1 没有上一份 ⇒ 全部 build', () => {
  const plan = planOf({})
  eq(plan.summary.build.sort(), [...RELEASE_PRODUCT_KEYS].sort(), 'build')
  eq(plan.summary.reuse, [], 'reuse')
  eq(plan.summary.runtimeBuild.length, RELEASE_RUNTIME_VARIANTS.length, 'runtime 全部 build')
})

it('E2 hash 全同 + 上一份有 digest ⇒ 全部 reuse', () => {
  const previous = previousManifestWithDigests()
  const plan = planOf({ previous })
  eq(plan.summary.build, [], 'build')
  eq(plan.summary.reuse.sort(), [...RELEASE_PRODUCT_KEYS].sort(), 'reuse')
  eq(plan.summary.runtimeReuse.length, RELEASE_RUNTIME_VARIANTS.length, 'runtime 全部 reuse')
})

it('E3 只改 backend ⇒ 只有 backend（+ 无 runtime 变化）重建', () => {
  const previous = previousManifestWithDigests()
  const plan = planOf({ previous, inputsHash: inputsOf({ backend: `sha256:${'9'.repeat(64)}` }) })
  eq(plan.summary.build, ['backend'], 'build')
  assert(plan.summary.reuse.includes('gateway') && plan.summary.reuse.includes('base'), '其余 reuse')
})

it('E4 runtime 输入变了 ⇒ runtime 全部重建，平台制品仍 reuse', () => {
  const previous = previousManifestWithDigests()
  const plan = planOf({ previous, runtimeInputsHash: runtimeInputsOf(`sha256:${'7'.repeat(64)}`) })
  eq(plan.summary.build, [], '平台制品 build')
  eq(plan.summary.runtimeBuild.sort(), [...RELEASE_RUNTIME_VARIANTS].sort(), 'runtime build')
})

it('E5 上一份判 unchanged 但没有 digest ⇒ 必须 build（不允许沿用 undefined）', () => {
  const previous = { inputsHash: inputsOf(), platform: {}, sandbox: {}, runtimes: {} }
  const plan = planOf({ previous })
  assert(plan.products.every((item) => item.action === 'build'), '缺 digest 时必须 build')
  assert(plan.products.some((item) => item.reason.includes('没有这个制品的 digest')), '理由要说清楚')
})

it('E6 base 变了 ⇒ base build，toolbox / runtime 的输入各自判（不连带）', () => {
  const previous = previousManifestWithDigests()
  const plan = planOf({ previous, inputsHash: inputsOf({ base: `sha256:${'5'.repeat(64)}` }) })
  eq(plan.summary.build, ['base'], '只重建 base（toolbox/runtime 的输入没变）')
})

function previousManifestWithDigests() {
  const inputsHash = inputsOf()
  let seed = 40
  const digest = () => {
    seed += 1
    return `sha256:${seed.toString(16).padStart(64, '0')}`
  }
  return {
    inputsHash,
    platform: { backend: digest(), gateway: digest(), frontend: digest(), sandboxHost: digest(), sandboxBuilder: digest() },
    sandbox: { host: digest(), base: { digest: digest() }, toolbox: { digest: digest() }, agent: { version: 1, seed: digest(), tools: digest() } },
    infra: { egress: digest(), relay: digest(), dockerCli: digest() },
    runtimes: Object.fromEntries(RELEASE_RUNTIME_VARIANTS.map((variant) => [variant, digest()])),
    build: { runtimeInputsHash: Object.fromEntries(RELEASE_RUNTIME_VARIANTS.map((variant) => [variant, `sha256:${'2'.repeat(64)}`])) },
  }
}

// ───────────────────────────── F CLI 卫生 ─────────────────────────────
console.log('── F CLI 卫生 ──')

it('F1 三个 CLI 都能 --help 且不碰 docker / 不写文件', () => {
  for (const cli of ['release/release-check.mjs', 'release/release-build.mjs', 'release/release-keygen.mjs']) {
    const result = spawnSync(process.execPath, [join(REPO_ROOT, cli), '--help'], { encoding: 'utf8', cwd: REPO_ROOT })
    eq(result.status, 0, `${cli} --help 退出码`)
    assert((result.stdout ?? '').includes('用法'), `${cli} --help 应打印用法：${(result.stdout ?? '').slice(0, 120)}`)
  }
})

it('F2 未知参数 / 缺 --release ⇒ 明确拒绝（不静默继续）', () => {
  const unknown = spawnSync(process.execPath, [join(REPO_ROOT, 'release/release-check.mjs'), '--registy', 'x'], { encoding: 'utf8', cwd: REPO_ROOT })
  eq(unknown.status, 2, '未知参数退出码')
  assert((unknown.stdout ?? '').includes('未知参数'), `应报未知参数：${(unknown.stdout ?? '').slice(0, 200)}`)
  const noRelease = spawnSync(process.execPath, [join(REPO_ROOT, 'release/release-build.mjs'), '--signing-key', '/nope'], { encoding: 'utf8', cwd: REPO_ROOT })
  assert(noRelease.status !== 0, '缺 --release 必须失败')
  assert((noRelease.stderr ?? '').includes('--release'), `应提示 --release：${(noRelease.stderr ?? '').slice(0, 200)}`)
})

it('F3 release:build --dry-run 只打印计划（不连 docker）', () => {
  const ring = keyrings.ed25519
  const keyDir = tempDir('key')
  const keyPath = join(keyDir, 'k.pem')
  writeFileSync(keyPath, ring.privateKeyPem, { encoding: 'utf8', mode: 0o600 })
  const result = spawnSync(process.execPath, [join(REPO_ROOT, 'release/release-build.mjs'), '--release', 'dry-1', '--signing-key', keyPath, '--dry-run'], { encoding: 'utf8', cwd: REPO_ROOT })
  eq(result.status, 0, `dry-run 退出码：${(result.stderr ?? '').slice(0, 300)}`)
  const stdout = result.stdout ?? ''
  assert(stdout.includes('dry-run'), '应打印 dry-run')
  assert(stdout.includes('backend'), '应列出制品计划')
})

it('F4 release-check.mjs 对坏参数给退出码 2；对缺失目录给 1', () => {
  const bad = spawnSync(process.execPath, [join(REPO_ROOT, 'release/release-check.mjs'), '--nope'], { encoding: 'utf8', cwd: REPO_ROOT })
  eq(bad.status, 2, '坏参数')
  const missing = spawnSync(process.execPath, [join(REPO_ROOT, 'release/release-check.mjs'), '--dir', tempDir('cli-empty'), '--json'], { encoding: 'utf8', cwd: REPO_ROOT })
  eq(missing.status, 1, '缺产物')
})

/**
 * 在临时目录里复制一份**只改了某一层文件**的仓库骨架，再跑 C13 —— 反例成对用。
 * 只复制 C13 会读的那几个文件（不复制整仓），跑完即删。
 */
function c13WithPatchedFile(relPath, patch) {
  const dir = tempDir('c13')
  const files = [
    'infra/sandbox/base/Dockerfile',
    'infra/sandbox/base/entrypoint.sh',
    'infra/sandbox/toolbox/Dockerfile',
    'infra/sandbox/agent/Dockerfile',
    'infra/sandbox/runtime/Dockerfile',
    'release/lib/products.mjs',
  ]
  for (const file of files) {
    const target = join(dir, file)
    mkdirSync(dirname(target), { recursive: true })
    const text = readFileSync(join(REPO_ROOT, file), 'utf8')
    writeFileSync(target, file === relPath ? patch(text) : text, 'utf8')
  }
  const findings = layerLayoutFindings(dir).filter((finding) => finding.level === 'error')
  return findings.map((finding) => finding.message).join(' / ') || undefined
}

// ───────────────────── G P1-25b-1 沙箱分层布局 ─────────────────────
console.log('── G 沙箱分层布局（C13）──')

it('G1 本仓的 v2 分层布局全绿（C13 无 error）', () => {
  const findings = layerLayoutFindings()
  eq(findings, [], 'C13 应无发现')
})

it('G2 base 里搬走的种子 / 生成器 / 公共工具被改回去 ⇒ C13 抓住（反例成对）', () => {
  const variants = [
    ['COPY pi-agent/ /opt/pi/agent/', 'seed'],
    ['COPY gen-models.mjs /opt/pi-tools/', 'gen-models'],
    ['apt-get install -y --no-install-recommends python3-pandas', 'pandas'],
  ]
  for (const [injected, label] of variants) {
    const error = c13WithPatchedFile('infra/sandbox/base/Dockerfile', (text) => `${text}\n${injected}\n`)
    assert(error !== undefined && error.includes('infra/sandbox/base/Dockerfile'), `${label}：C13 应报 base/Dockerfile，实际 ${String(error)}`)
  }
})

it('G3 entrypoint 退回 /opt/pi/gen-models.mjs ⇒ C13 抓住', () => {
  const error = c13WithPatchedFile('infra/sandbox/base/entrypoint.sh', (text) => text.replace('$TOOLS_DIR/gen-models.mjs', '/opt/pi/gen-models.mjs'))
  assert(error !== undefined && error.includes('entrypoint.sh'), `C13 应报 entrypoint，实际 ${String(error)}`)
})

it('G4 toolbox 的自检落点退回 v1（/opt/sandbox-selfcheck.sh）⇒ C13 抓住', () => {
  const error = c13WithPatchedFile('infra/sandbox/toolbox/Dockerfile', (text) => `${text}\nCOPY selfcheck.sh /opt/sandbox-selfcheck.sh\n`)
  assert(error !== undefined, `C13 应报 toolbox/Dockerfile，实际 ${String(error)}`)
})

it('G5 runtime 退回 FROM toolkit / 去掉裸 python 负向断言 ⇒ C13 抓住', () => {
  const error = c13WithPatchedFile('infra/sandbox/runtime/Dockerfile', (text) => text.replace('FROM ${BASE_IMAGE}', 'FROM ${TOOLKIT_IMAGE}'))
  assert(error !== undefined && error.includes('runtime/Dockerfile'), `C13 应报 runtime，实际 ${String(error)}`)
})

it('G6 release 登记表把 v1 toolkit 算回 toolbox 的输入 ⇒ C13 抓住', () => {
  const error = c13WithPatchedFile('release/lib/products.mjs', (text) => text.replace("inputs: ['infra/sandbox/toolbox', 'infra/sandbox/versions.mjs']", "inputs: ['infra/sandbox/toolkit', 'infra/sandbox/versions.mjs']"))
  assert(error !== undefined && error.includes('products.mjs'), `C13 应报 products.mjs，实际 ${String(error)}`)
})

it('G7 toolbox / agent 都按 {repo}@{digest} 继承 base（buildArgs 的形状）', () => {
  const plan = buildSandboxPlan({ env: {}, overrides: {} })
  const digest = `sha256:${'a'.repeat(64)}`
  for (const [label, args] of [
    ['toolbox', plan.toolboxArgs(digest, 'registry.example.com/team/doubulea/sandbox-base')],
    ['agent', plan.agentArgs(digest, 'registry.example.com/team/doubulea/sandbox-base')],
    ['runtime:none', plan.runtimeArgs('none', digest, 'registry.example.com/team/doubulea/sandbox-base')],
  ]) {
    const base = args.find((arg) => arg.startsWith('BASE_IMAGE='))
    eq(base, `BASE_IMAGE=registry.example.com/team/doubulea/sandbox-base@${digest}`, `${label} 的 BASE_IMAGE`)
  }
  assert(plan.runtimeArgs('none', digest, 'x').some((arg) => arg === 'COMPONENTS='), 'runtime:none 的 COMPONENTS 为空串')
  let threw = undefined
  try {
    plan.agentArgs(undefined, 'x')
  } catch (error) {
    threw = error
  }
  assert(threw !== undefined && String(threw.message).includes('base 的 digest'), `agentArgs 缺 digest 时必须抛（不静默传 undefined），实际 ${String(threw)}`)
})

it('G7c toolbox 构建参数可传 PyPI / uv 源（受限网络）', () => {
  const digest = `sha256:${'b'.repeat(64)}`
  const fromEnv = buildSandboxPlan({
    env: {
      SANDBOX_PIP_INDEX_URL: 'https://mirror.corp/pypi/simple',
      SANDBOX_UV_INDEX_URL: 'https://mirror.corp/pypi/simple',
      SANDBOX_UV_PYTHON_INSTALL_MIRROR: 'https://mirror.corp/python-build-standalone',
    },
    overrides: {},
  }).toolboxArgs(digest, 'registry.example.com/team/doubulea/sandbox-base')
  for (const expected of [
    'PIP_INDEX_URL=https://mirror.corp/pypi/simple',
    'UV_INDEX_URL=https://mirror.corp/pypi/simple',
    'UV_PYTHON_INSTALL_MIRROR=https://mirror.corp/python-build-standalone',
  ]) {
    assert(fromEnv.includes(expected), `toolboxArgs 缺 ${expected}`)
  }
  const fromCli = buildSandboxPlan({
    env: { SANDBOX_PIP_INDEX_URL: 'https://mirror.corp/pypi/simple' },
    overrides: { 'pip-index-url': 'https://cli.corp/pypi/simple' },
  }).toolboxArgs(digest, 'registry.example.com/team/doubulea/sandbox-base')
  assert(fromCli.includes('PIP_INDEX_URL=https://cli.corp/pypi/simple'), '--pip-index-url 优先')
})

it('G7b 平台制品也带源配置（NPM_REGISTRY），默认官方源、可被 --npm-registry / 环境变量覆盖', () => {
  const defaults = buildSandboxPlan({ env: {}, overrides: {} })
  eq(defaults.platformArgs, ['NPM_REGISTRY=https://registry.npmjs.org'], '默认 NPM_REGISTRY')
  const fromEnv = buildSandboxPlan({ env: { SANDBOX_NPM_REGISTRY: 'https://registry.npmmirror.com' }, overrides: {} })
  eq(fromEnv.platformArgs, ['NPM_REGISTRY=https://registry.npmmirror.com'], 'SANDBOX_NPM_REGISTRY')
  const fromCli = buildSandboxPlan({ env: { SANDBOX_NPM_REGISTRY: 'https://registry.npmmirror.com' }, overrides: { 'npm-registry': 'https://mirror.corp/npm' } })
  eq(fromCli.platformArgs, ['NPM_REGISTRY=https://mirror.corp/npm'], '--npm-registry 优先')
  // 五个平台镜像的 Dockerfile 都必须声明这个 ARG（否则 --build-arg 会被 buildx 忽略，且不报错）
  for (const dockerfile of ['infra/router/Dockerfile', 'infra/gateway/Dockerfile', 'infra/frontend/Dockerfile', 'infra/sandbox/host/Dockerfile', 'infra/sandbox/builder/Dockerfile']) {
    const text = readFileSync(join(REPO_ROOT, dockerfile), 'utf8')
    assert(text.includes('ARG NPM_REGISTRY='), `${dockerfile} 必须声明 ARG NPM_REGISTRY（--build-arg 才会生效）`)
    // ⚠️ 必须是**用户级 npmrc**：`corepack prepare` 下载 pnpm 本体只认 `NPM_CONFIG_USERCONFIG` 的 registry
    assert(text.includes('ENV NPM_CONFIG_USERCONFIG=/root/.npmrc'), `${dockerfile} 必须设 NPM_CONFIG_USERCONFIG`)
    assert(/printf 'registry=%s/.test(text), `${dockerfile} 必须把 NPM_REGISTRY 写进 ~/.npmrc`)
    // ⚠️ npmrc 必须写在 `corepack prepare` **之前**：反过来的话冷缓存构建（corepack 层没命中）
    //    仍会去 registry.npmjs.org（2026-11-27 实测：Docker Hub 与 npmjs 都不通，会挂住）。
    const npmrcAt = text.indexOf("printf 'registry=%s")
    const corepackAt = text.indexOf('RUN corepack enable && corepack prepare')
    assert(npmrcAt !== -1 && corepackAt !== -1 && npmrcAt < corepackAt, `${dockerfile}：~/.npmrc 必须在 corepack prepare 之前写入`)
  }
  // buildx 不把宿主 env 转发进 RUN 层 ⇒ 源配置只能走 --build-arg + Dockerfile 的 npmrc；
  // `npmRegistryEnv` / `input.env` 是无效透传（2026-11-27 探针：层内 ENV_REG=[][]，registry 仍是 npmjs）。
  const buildSrc = readFileSync(join(REPO_ROOT, 'release/release-build.mjs'), 'utf8')
  assert(!buildSrc.includes('npmRegistryEnv'), 'release-build.mjs 不应再有 npmRegistryEnv（宿主 env 进不了构建层）')
  const dockerSrc = readFileSync(join(REPO_ROOT, 'release/lib/docker.mjs'), 'utf8')
  assert(!/\binput\.env\b/u.test(dockerSrc), 'docker.mjs 不应再接收 input.env（buildx 不转发宿主 env）')
})

it('G8 制品登记表：toolbox 指向 v2 Dockerfile、agent 有真实 Dockerfile', () => {
  eq(RELEASE_PRODUCTS.toolbox.dockerfile, 'infra/sandbox/toolbox/Dockerfile', 'toolbox dockerfile')
  eq(RELEASE_PRODUCTS.toolbox.repo, 'doubulea/sandbox-toolbox', 'toolbox repo')
  eq(RELEASE_PRODUCTS.agent.dockerfile, 'infra/sandbox/agent/Dockerfile', 'agent dockerfile')
  assert(RELEASE_PRODUCTS.toolbox.inputs.every((path) => path !== 'infra/sandbox/toolkit'), 'toolbox 输入不含 v1 toolkit')
})

// ───────────────────── H P1-25b-2 sandbox-host 镜像 ─────────────────────
console.log('── H sandbox-host 镜像（C14）──')

/** 与 `c13WithPatchedFile` 同款：把仓里的 host Dockerfile / 登记表拷到临时目录后改一处 */
function c14WithPatchedFile(relPath, patch) {
  const dir = tempDir('c14')
  const files = ['infra/sandbox/host/Dockerfile', 'release/lib/products.mjs']
  for (const file of files) {
    const target = join(dir, file)
    mkdirSync(dirname(target), { recursive: true })
    const text = readFileSync(join(REPO_ROOT, file), 'utf8')
    writeFileSync(target, file === relPath ? patch(text) : text, 'utf8')
  }
  const findings = hostImageFindings(dir).filter((finding) => finding.level === 'error')
  return findings.map((finding) => finding.message).join(' / ') || undefined
}

it('H1 本仓的 sandbox-host 镜像布局全绿（C14 无 error）', () => {
  eq(hostImageFindings(), [], 'C14 应无发现')
})

it('H2 执行面镜像被改回"带上构建上下文 / 控制面源码" ⇒ C14 抓住（反例成对）', () => {
  const variants = [
    ['COPY backend ./backend', 'backend'],
    ['COPY infra/sandbox/toolbox ./infra/sandbox/toolbox', 'toolbox 构建上下文'],
    ['RUN true && apt-get install -y prisma', 'prisma'],
  ]
  for (const [injected, label] of variants) {
    const error = c14WithPatchedFile('infra/sandbox/host/Dockerfile', (text) => `${text}\n${injected}\n`)
    assert(error !== undefined && error.includes('infra/sandbox/host/Dockerfile'), `${label}：C14 应报 host/Dockerfile，实际 ${String(error)}`)
  }
})

it('H3 登记表的 sandboxHost 指向别的 Dockerfile ⇒ C14 抓住', () => {
  const error = c14WithPatchedFile('release/lib/products.mjs', (text) => text.replace("dockerfile: 'infra/sandbox/host/Dockerfile'", "dockerfile: 'infra/sandbox/builder/Dockerfile'"))
  assert(error !== undefined && error.includes('products.mjs'), `C14 应报 products.mjs，实际 ${String(error)}`)
})

// ───────────────────── I P1-25c-1 sandbox-builder 镜像 ─────────────────────
console.log('── I sandbox-builder 镜像（C15）──')

/** 与 C14 同款：把 builder Dockerfile / 登记表拷到临时目录后改一处 */
function c15WithPatchedFile(relPath, patch) {
  const dir = tempDir('c15')
  const files = ['infra/sandbox/builder/Dockerfile', 'release/lib/products.mjs']
  for (const file of files) {
    const target = join(dir, file)
    mkdirSync(dirname(target), { recursive: true })
    const text = readFileSync(join(REPO_ROOT, file), 'utf8')
    writeFileSync(target, file === relPath ? patch(text) : text, 'utf8')
  }
  const findings = builderImageFindings(dir).filter((finding) => finding.level === 'error')
  return findings.map((finding) => finding.message).join(' / ') || undefined
}

it('I1 本仓的 sandbox-builder 镜像布局全绿（C15 无 error）', () => {
  eq(builderImageFindings(), [], 'C15 应无发现')
})

it('I2 构建面镜像被改回"不带 runtime 上下文 / buildx / 带上控制面" ⇒ C15 抓住（反例成对）', () => {
  const variants = [
    ['COPY backend ./backend', 'backend'],
    ['RUN true && apt-get install -y prisma', 'prisma'],
  ]
  for (const [injected, label] of variants) {
    const error = c15WithPatchedFile('infra/sandbox/builder/Dockerfile', (text) => `${text}\n${injected}\n`)
    assert(error !== undefined && error.includes('infra/sandbox/builder/Dockerfile'), `${label}：C15 应报 builder/Dockerfile，实际 ${String(error)}`)
  }
  const noContext = c15WithPatchedFile('infra/sandbox/builder/Dockerfile', (text) => text.replace('COPY --chown=doubulea:doubulea infra/sandbox/runtime /opt/doubulea/runtime', ''))
  assert(noContext !== undefined && noContext.includes('runtime 构建上下文'), `缺 runtime 上下文：C15 应抓住，实际 ${String(noContext)}`)
})

it('I3 登记表的 sandboxBuilder 指向别的 Dockerfile ⇒ C15 抓住', () => {
  const error = c15WithPatchedFile('release/lib/products.mjs', (text) => text.replace("dockerfile: 'infra/sandbox/builder/Dockerfile'", "dockerfile: 'infra/sandbox/host/Dockerfile'"))
  assert(error !== undefined && error.includes('products.mjs'), `C15 应报 products.mjs，实际 ${String(error)}`)
})

// ───────────────────── J P1-25b-8 侧车制品 ─────────────────────
console.log('── J 侧车制品（C5 / C16）──')

/** 与 C14 同款：把侧车 Dockerfile / selfcheck / 登记表拷到临时目录后改一处 */
function c16WithPatchedFile(relPath, patch) {
  const dir = tempDir('c16')
  const files = [
    'infra/sandbox/egress/Dockerfile',
    'infra/sandbox/egress/selfcheck.sh',
    'infra/sandbox/relay/Dockerfile',
    'infra/sandbox/relay/selfcheck.sh',
    'infra/sandbox/docker-cli/Dockerfile',
    'infra/sandbox/docker-cli/selfcheck.sh',
    'release/lib/products.mjs',
  ]
  for (const file of files) {
    const target = join(dir, file)
    mkdirSync(dirname(target), { recursive: true })
    const text = readFileSync(join(REPO_ROOT, file), 'utf8')
    writeFileSync(target, file === relPath ? patch(text) : text, 'utf8')
  }
  const findings = sidecarImageFindings(dir, undefined).filter((finding) => finding.level === 'error')
  return findings.map((finding) => finding.message).join(' / ') || undefined
}

it('J1 本仓三个侧车制品全绿（C16 无 error）', () => {
  eq(sidecarImageFindings(REPO_ROOT, { build: { repos: {} } }), [], 'C16 应无发现')
})

it('J2 侧车 Dockerfile 被改回 root / 不带自检 / 拷控制面 ⇒ C16 抓住（反例成对）', () => {
  const variants = [
    ['USER root', 'root', 'infra/sandbox/egress/Dockerfile'],
    ['COPY backend ./backend', 'backend', 'infra/sandbox/relay/Dockerfile'],
    ['RUN true && apt-get install -y prisma', 'prisma', 'infra/sandbox/docker-cli/Dockerfile'],
  ]
  for (const [injected, label, file] of variants) {
    const error = c16WithPatchedFile(file, (text) => `${text}\n${injected}\n`)
    assert(error !== undefined && error.includes(file), `${label}：C16 应报 ${file}，实际 ${String(error)}`)
  }
  const noSelfcheck = c16WithPatchedFile('infra/sandbox/relay/Dockerfile', (text) => text.replace('COPY selfcheck.sh /usr/local/bin/relay-selfcheck.sh', ''))
  assert(noSelfcheck !== undefined && noSelfcheck.includes('selfcheck'), `缺自检：C16 应抓住，实际 ${String(noSelfcheck)}`)
})

it('J3 登记表把三个侧车指到同一个 Dockerfile ⇒ C16 抓住', () => {
  const error = c16WithPatchedFile('release/lib/products.mjs', (text) =>
    text.replace("dockerfile: 'infra/sandbox/relay/Dockerfile'", "dockerfile: 'infra/sandbox/egress/Dockerfile'"),
  )
  assert(error !== undefined && error.includes('products.mjs'), `C16 应报 products.mjs，实际 ${String(error)}`)
})

it('J4 C5：infra 三项必须独立且 ≠ sandbox.host，repo 必须是显式且带 registry 段', () => {
  const manifest = sampleManifest()
  const base = {
    ...manifest,
    build: {
      repos: {
        'infra.egress': 'registry.example.com/team/doubulea-sandbox-egress',
        'infra.relay': 'registry.example.com/team/doubulea-sandbox-relay',
        'infra.dockerCli': 'registry.example.com/team/doubulea-sandbox-docker-cli',
      },
    },
  }
  eq(infraIdentityFindings(base), [], '独立 digest + 显式 repo 应无发现')

  const placeholder = { ...base, infra: { egress: manifest.sandbox.host, relay: manifest.sandbox.host, dockerCli: manifest.sandbox.host } }
  const placeholderFindings = infraIdentityFindings(placeholder)
  assert(placeholderFindings.some((finding) => finding.message.includes('仍等于 sandbox.host')), '占位 digest 必须报错')

  const duplicate = { ...base, infra: { ...manifest.infra, relay: manifest.infra.egress } }
  assert(infraIdentityFindings(duplicate).some((finding) => finding.message.includes('必须各自独立')), '重复 digest 必须报错')

  const noRepo = { ...manifest, build: { repos: { ...base.build.repos, 'infra.relay': '' } } }
  assert(infraIdentityFindings(noRepo).some((finding) => finding.message.includes("build.repos['infra.relay'] 缺失")), '缺显式 repo 必须报错')

  const localRepo = { ...base, build: { repos: { ...base.build.repos, 'infra.egress': 'team/doubulea-sandbox-egress' } } }
  assert(infraIdentityFindings(localRepo).some((finding) => finding.message.includes('没有 registry 段')), '无 registry 段必须报错')
})

// ───────────────────────────── 收尾 ─────────────────────────────
for (const dir of workDirs) rmSync(dir, { recursive: true, force: true })
console.log(`\nrelease:regression —— ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
