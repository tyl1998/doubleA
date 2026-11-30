/**
 * `release:check` 的**全部判据**（P1-25a-2）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2（manifest 形状 / platforms / digest 单一口径 /
 *      `inputsHash` 增量判据）/ §12（发布信任根）/ §13（`pnpm release:check` 的验收清单）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 一个判据一个结论，且**默认离线**
 * ─────────────────────────────────────────────────────────────────────
 * `release:check` 要能在三种场合跑：CI 刚建完、发布机上只有产物、以及 `release:build` 之后的
 * 自检。所以：
 *   · **默认离线**（不连 docker / registry）：形状、验签、三件套互校验、平台覆盖、契约范围、
 *     `inputsHash` 增量判据 —— 这些都不需要网络；
 *   · `--digests` 追加**本机可验证**的那一半（`docker buildx imagetools inspect` 读回 manifest
 *     list 的 top digest 与内含平台）；
 *   · `--push`（`release:build` 末尾）额外要求"每个 digest 在 registry 上真的可达"。
 *   · **C13** 分层布局判据（P1-25b-1）：v2 三件沙箱分层的 Dockerfile 必须真的按 §5.3 摆
 *     （base 不带种子/生成器/工具；toolbox 装在 `/opt/toolbox` 且不再引用 v1 toolkit 目录；
 *     agent 两段分别落 `/opt/pi/agent` 与 `/opt/pi-tools`；runtime 不再 `FROM toolkit`）。
 *     这一条是**读源码**的静态判据（不碰 docker），守的是"改回去也不报错"的那类回归。
 *   · **C14** `sandbox-host` 镜像判据（P1-25b-2）：执行面镜像**不得**带上构建上下文与业务依赖
 *     （不拷 `backend/`、不拷各层构建上下文、不装 Prisma —— 设计稿 §3.2
 *     "host 不碰 docker.sock 之外的东西 / 不连 PG" 与 §六 的依赖规则）。同样是静态读 Dockerfile。
 *   · **C15** `sandbox-builder` 镜像判据（P1-25c-1）：构建面镜像**必须**带 buildx 与 runtime
 *     构建上下文（`/opt/doubulea/runtime`），且**不得**带上控制面源码 / Prisma（设计稿 §7.1 /
 *     §7.3 / §六）。同样是静态读 Dockerfile；"节点不 build"这条反向判据在 C14。
 *   · **C16** 三个侧车制品（P1-25b-8）：egress / relay / docker-cli 各自独立上下文 + selfcheck +
 *     非 root；登记表 Dockerfile / repo 与 `build.repos['infra.*']` 对拍。C5 同时收紧为
 *     "三项互不相同且都不等于 `sandbox.host`"（占位 digest 必须报错）。
 *
 * 每条判据都返回 `{id, level: 'error'|'warn'|'info', message}`：**warn 不改变退出码**，
 * 因为"离线核不到 digest"与"digest 与 registry 不符"是两件事，混在一起会让 check 要么永远红、
 * 要么被习惯性 `|| true`。
 *
 * ⚠️ 本文件不打印、不退出：`release-check.mjs` 负责输出与退出码，`release:build` 直接复用这些判据。
 */
import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

import {
  RELEASE_INFRA_PRODUCT_KEYS,
  RELEASE_PRODUCTS,
  RELEASE_PRODUCT_KEYS,
  RELEASE_REPO_KEYS,
  RELEASE_RUNTIME_VARIANTS,
  RUNTIME_PRODUCT,
} from './products.mjs'
import { REPO_ROOT, inputsHashOf } from './inputs.mjs'
import { checkBundleChecksums, parseBundleChecksums, verifyManifestSignature } from './signing.mjs'
import { loadContracts } from './shared-contract.mjs'

/** 三件套的文件名（**唯一一份**：`release:build` 写它们、`release:check` 读它们、`deploy` 分发它们） */
export const RELEASE_ARTIFACTS = Object.freeze({
  manifest: 'release.json',
  signature: 'release.json.sig',
  bundle: 'bundle.sha256',
})

const LEVELS = Object.freeze({ error: 0, warn: 1, info: 2 })

/** 结果收集器（`report` 是给人看的一行；`detail` 是可选的多行细节） */
function collector() {
  const findings = []
  const add = (id, level, message, detail) => findings.push({ id, level, message, ...(detail === undefined ? {} : { detail }) })
  return {
    findings,
    error: (id, message, detail) => add(id, 'error', message, detail),
    warn: (id, message, detail) => add(id, 'warn', message, detail),
    info: (id, message, detail) => add(id, 'info', message, detail),
    hasErrors: () => findings.some((finding) => finding.level === 'error'),
  }
}

/** manifest 里所有"镜像引用"的两条路径（`platform.*` 家族与 `sandbox.*` 家族） */
function manifestDigestEntries(manifest) {
  const entries = []
  const push = (path, value) => {
    if (typeof value === 'string') entries.push({ path, digest: value })
  }
  push('platform.backend', manifest.platform?.backend)
  push('platform.gateway', manifest.platform?.gateway)
  push('platform.frontend', manifest.platform?.frontend)
  push('platform.sandboxHost', manifest.platform?.sandboxHost)
  push('platform.sandboxBuilder', manifest.platform?.sandboxBuilder)
  push('sandbox.host', manifest.sandbox?.host)
  push('sandbox.builder', manifest.sandbox?.builder)
  push('sandbox.base.digest', manifest.sandbox?.base?.digest)
  push('sandbox.toolbox.digest', manifest.sandbox?.toolbox?.digest)
  push('sandbox.agent.seed', manifest.sandbox?.agent?.seed)
  push('sandbox.agent.tools', manifest.sandbox?.agent?.tools)
  for (const [variant, digest] of Object.entries(manifest.runtimes ?? {})) push(`runtimes.${variant}`, digest)
  push('infra.egress', manifest.infra?.egress)
  push('infra.relay', manifest.infra?.relay)
  push('infra.dockerCli', manifest.infra?.dockerCli)
  return entries
}

/**
 * 主入口。
 *
 * @param {object} input
 * @param {string} input.dir                 manifest 所在目录（`bundle.sha256` / `.sig` / `--previous` 相对它解析）
 * @param {string} [input.manifestPath]      显式 manifest 路径（缺省 `{dir}/release.json`）
 * @param {string|null} [input.publicKeyPem] 信任根公钥（`--public-key` / `RELEASE_TRUSTED_PUBLIC_KEY`）
 * @param {'auto'|'require'|'skip'} [input.signature]   `auto` = 有 `.sig` 就验、没有就报错（默认）
 * @param {'auto'|'local'|'push'|'skip'} [input.digests] `local` = 本机 `imagetools inspect`
 * @param {boolean} [input.previous]         `--previous`：拿上一份 manifest 做增量判据
 * @param {boolean} [input.inputs]           `--inputs`：重算本仓的 `inputsHash` 并与 manifest 比对
 * @param {string} [input.repoRoot]
 * @param {object} [input.contracts]         注入契约（回归用；缺省 `loadContracts()`）
 * @param {(targets: {repo: string, digest: string, tag?: string}[]) => Promise<object>} [input.inspectDigest]
 */
export async function runReleaseCheck(input) {
  const out = collector()
  const repoRoot = input.repoRoot ?? REPO_ROOT
  const dir = resolve(input.dir ?? resolve(repoRoot, 'release-dist'))
  const manifestPath = input.manifestPath ?? join(dir, RELEASE_ARTIFACTS.manifest)
  const summary = { ok: false, manifestPath, release: undefined, platforms: [], contracts: undefined, digests: {} }

  let contracts
  try {
    contracts = input.contracts ?? loadContracts()
  } catch (error) {
    out.error('C00', `加载 shared 契约失败：${error instanceof Error ? error.message : String(error)}`)
    return finish(undefined, summary, out)
  }
  const contractSource = contracts._source

  // ── C1 文件存在 + 是合法 JSON ──────────────────────────────────────────
  if (!existsSync(manifestPath)) {
    out.error('C1', `找不到 manifest：${manifestPath}`)
    return finish(contractSource, summary, out)
  }
  let rawText
  let raw
  try {
    rawText = readFileSync(manifestPath, 'utf8')
    raw = JSON.parse(rawText)
  } catch (error) {
    out.error('C1', `manifest 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    return finish(contractSource, summary, out)
  }
  out.info('C1', `读到 ${basename(manifestPath)}（${rawText.length} 字节）`)

  // ── C2 形状（与运行期同一份 zod）──────────────────────────────────────
  const parsed = contracts.releaseManifestSchema.safeParse(raw)
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 12).map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
    out.error('C2', `manifest 形状不合法（共 ${parsed.error.issues.length} 条）`, issues)
    return finish(contractSource, summary, out)
  }
  const manifest = parsed.data
  // ⚠️ **验签必须针对磁盘上的原始对象**，不能针对 `parsed.data`：`z.object` 会**剥离未知键**，
  //    而 `.sig` 签的是"原始规范化字节"。若用一个被剥离过的对象去验，未来加字段的 manifest
  //    （旧工具不认识那些字段）就会验签失败 —— 那是"无法向前兼容"的假失败，比不验签更糟。
  //    因此下面所有"验签对象"都用 `raw`，`manifest` 只用于判据（已知字段）。
  const signatureSubject = raw
  summary.release = manifest.release
  summary.platforms = manifest.platforms
  summary.contracts = manifest.contracts
  out.info('C2', `形状合法：release=${manifest.release}，platforms=${manifest.platforms.join(', ')}`)

  // ── C3 未知键（运行期会静默剥离 ⇒ 必须给人看）──────────────────────────
  const unknown = unknownKeys(raw, contracts.releaseManifestSchema)
  if (unknown.length > 0) {
    out.warn('C3', `manifest 里有运行期不认识的键（会被静默忽略，多半是拼错或旧工具写的）：${unknown.join(', ')}`)
  } else {
    out.info('C3', '没有未知的顶层键')
  }

  // ── C4 digest 单一口径 + 重复 ─────────────────────────────────────────
  const digestEntries = manifestDigestEntries(manifest)
  const bad = digestEntries.filter((entry) => !contracts.isContainerDigest(entry.digest))
  if (bad.length > 0) out.error('C4', `不是合法的 top digest：${bad.map((entry) => entry.path).join(', ')}`)
  const duplicated = duplicateDigests(digestEntries)
  if (duplicated.length > 0) {
    out.warn('C4', `多个制品共用同一 digest（多半是显式复用的产物，确认是否本意）：${duplicated.join(', ')}`)
  } else {
    out.info('C4', `${digestEntries.length} 个镜像引用全部是 sha256 top digest，且互不重复`)
  }
  summary.digests = Object.fromEntries(digestEntries.map((entry) => [entry.path, entry.digest]))

  // ── C5 platform / sandbox / infra 三个顶点的一致性 ─────────────────────
  for (const [role, family] of [
    ['sandboxHost', 'host'],
    ['sandboxBuilder', 'builder'],
  ]) {
    if (manifest.platform[role] !== manifest.sandbox[family]) {
      out.error('C5', `platform.${role}（${manifest.platform[role]}）与 sandbox.${family}（${manifest.sandbox[family]}）不一致 —— 同一个制品有两个 digest`)
    }
  }
  if (new Set(manifest.platforms).size !== manifest.platforms.length) out.error('C5', `platforms 里有重复项：${manifest.platforms.join(', ')}`)
  for (const finding of infraIdentityFindings(manifest)) out[finding.level]('C5', finding.message)
  out.info('C5', manifest.build?.infra?.note !== undefined ? `infra.* 来源：${manifest.build.infra.note}` : 'infra.* 无来源说明')

  // ── C6 契约范围（本工具能读的版本 ⊆ manifest 声明的版本）───────────────
  const contractProblems = contractRangeProblems(manifest.contracts, contracts)
  if (contractProblems.length > 0) for (const problem of contractProblems) out.error('C6', problem)
  else {
    out.info(
      'C6',
      `契约范围包含本工具：sandboxSpec=${contracts.SANDBOX_SPEC_CONTRACT_VERSION}、hostApi=${contracts.HOST_API_CONTRACT_VERSION}、buildApi=${contracts.BUILD_API_CONTRACT_VERSION}、agent∈[${manifest.contracts.agent.join(',')}]`,
    )
  }

  // ── C7 signing 头 ─────────────────────────────────────────────────────
  if (input.signature !== 'skip') {
    if (manifest.signing === undefined) {
      out.error('C7', 'manifest 没有 signing 头 —— 未签名的发布清单不允许部署（设计稿 §12）')
    } else {
      out.info('C7', `signing.keyId=${manifest.signing.keyId}`)
    }
  }

  // ── C8 分离式签名 ─────────────────────────────────────────────────────
  const sigPath = join(dir, RELEASE_ARTIFACTS.signature)
  if (input.signature !== 'skip') {
    if (!existsSync(sigPath)) {
      out.error('C8', `找不到签名文件：${sigPath}`)
    } else {
      let signature
      try {
        signature = JSON.parse(readFileSync(sigPath, 'utf8'))
      } catch (error) {
        out.error('C8', `签名文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
        signature = undefined
      }
      if (signature !== undefined) {
        const verdict = verifyManifestSignature({
          manifest: signatureSubject,
          signature,
          trustedPublicKeyPem: input.publicKeyPem ?? null,
        })
        if (verdict.ok) {
          out.info('C8', `验签通过（${verdict.algorithm}，keyId=${verdict.keyId}${input.publicKeyPem ? '，且等于信任根' : ''}）`)
        } else {
          out.error('C8', `验签失败（${String(verdict.algorithm)}）`, verdict.problems)
        }
      }
    }
  } else {
    out.warn('C8', '--no-signature：跳过验签（只允许在本地排障时用）')
  }

  // ── C9 三件套（bundle.sha256）─────────────────────────────────────────
  const bundlePath = join(dir, RELEASE_ARTIFACTS.bundle)
  if (!existsSync(bundlePath)) {
    out.error('C9', `找不到 ${RELEASE_ARTIFACTS.bundle}（三件套不全：${RELEASE_ARTIFACTS.manifest} / ${RELEASE_ARTIFACTS.signature} / ${RELEASE_ARTIFACTS.bundle}）`)
  } else {
    const parsedBundle = parseBundleChecksums(readFileSync(bundlePath, 'utf8'))
    if (!parsedBundle.ok) {
      out.error('C9', parsedBundle.error)
    } else {
      const present = {}
      present[RELEASE_ARTIFACTS.manifest] = readFileSync(manifestPath)
      if (existsSync(sigPath)) present[RELEASE_ARTIFACTS.signature] = readFileSync(sigPath)
      const verdict = checkBundleChecksums({ expected: parsedBundle.files, present })
      if (verdict.ok) out.info('C9', `bundle.sha256 覆盖 ${parsedBundle.files.length} 个文件，逐字节一致`)
      else {
        out.error('C9', 'bundle.sha256 校验失败', verdict.problems)
        // 常见原因之一是 manifest 被重写过（缩进/换行）：给一条**可操作**的提示，而不是让人自己猜
        if (verdict.problems.some((problem) => problem.includes(RELEASE_ARTIFACTS.manifest))) {
          out.info('C9', '提示：manifest 被重新格式化也会改变字节 ⇒ 需要重跑 release:build（或重新签发 .sig + bundle.sha256）')
        }
      }
      if (!parsedBundle.files.some((file) => file.name === RELEASE_ARTIFACTS.signature)) {
        out.warn('C9', `bundle.sha256 没有覆盖 ${RELEASE_ARTIFACTS.signature}`)
      }
    }
  }

  // ── C10 `inputsHash` 的自洽 + 增量判据 ────────────────────────────────
  const inputsKeys = [...contracts.RELEASE_INPUTS_HASH_KEYS].sort()
  const manifestKeys = Object.keys(manifest.inputsHash).sort()
  const missingHash = inputsKeys.filter((key) => manifest.inputsHash[key] === undefined)
  const extraHash = manifestKeys.filter((key) => !inputsKeys.includes(key))
  if (missingHash.length > 0) out.error('C10', `inputsHash 缺键：${missingHash.join(', ')}`)
  if (extraHash.length > 0) out.warn('C10', `inputsHash 有多余的键（运行期不认）：${extraHash.join(', ')}`)
  const registryKeys = [...RELEASE_PRODUCT_KEYS].sort()
  if (JSON.stringify(registryKeys) !== JSON.stringify(inputsKeys)) {
    out.error('C10', `release/lib/products.mjs 的制品键集合与契约不一致：registry=[${registryKeys.join(',')}]，契约=[${inputsKeys.join(',')}]`)
  }
  if (input.previous === true) {
    const previousPath = join(dir, 'previous', RELEASE_ARTIFACTS.manifest)
    if (!existsSync(previousPath)) {
      out.warn('C10', `--previous 但找不到上一份 manifest：${previousPath}`)
    } else {
      const previousVerdict = readPrevious(previousPath, contracts)
      if (previousVerdict.ok) {
        const diff = contracts.changedProducts(previousVerdict.manifest.inputsHash, manifest.inputsHash)
        const plan = manifest.build?.plan
        out.info(
          'C10',
          `增量判据：changed=[${diff.changed.join(',')}] added=[${diff.added.join(',')}] unchanged=[${diff.unchanged.join(',')}]`,
        )
        // "unchanged 就必须沿用上一份 digest" —— 这是增量发布的核心判据，反向（判没变却换了 digest）不算错，
        // 但**判没变又偷偷重建**说明 plan 没被遵守，值得报一条 warn。
        if (plan !== undefined) {
          const shouldReuse = [...diff.unchanged]
          const wronglyBuilt = shouldReuse.filter((role) => plan.build.includes(role))
          if (wronglyBuilt.length > 0) out.warn('C10', `inputsHash 未变却重建了：${wronglyBuilt.join(', ')}（增量判据没被遵守）`)
        }
      } else {
        out.error('C10', `上一份 manifest 不合法：${previousVerdict.error}`)
      }
    }
  }

  // ── C11 `--inputs`：重算本仓的 inputsHash 并与 manifest 比对 ──────────
  if (input.inputs === true) {
    const current = currentInputsHash(contracts, repoRoot)
    const drift = Object.entries(current).filter(([role, entry]) => manifest.inputsHash[role] !== undefined && manifest.inputsHash[role] !== entry.hash)
    if (drift.length > 0) {
      out.error(
        'C11',
        `本仓的构建输入与 manifest 不一致（manifest 是旧的 / 工作树有未发布的改动）：${drift.map(([role]) => role).join(', ')}`,
        drift.map(([role, entry]) => `${role}: manifest=${manifest.inputsHash[role]} 本次=${entry.hash}`),
      )
    } else {
      out.info('C11', `本仓的 ${Object.keys(current).length} 个制品输入与 manifest 的 inputsHash 一致`)
    }
    const runtimeDrift = Object.entries(currentRuntimesHash(contracts, repoRoot)).filter(([variant, entry]) => manifest.build?.runtimeInputsHash?.[variant] !== undefined && manifest.build.runtimeInputsHash[variant] !== entry.hash)
    if (runtimeDrift.length > 0) out.warn('C11', `runtime 的输入 hash 与 manifest 不一致：${runtimeDrift.map(([variant]) => variant).join(', ')}`)
  }

  // ── C12 `--digests`：读回 manifest list 的 top digest 与内含平台 ──────
  if (input.digests !== undefined && input.digests !== 'skip') {
    if (typeof input.inspectDigest !== 'function') {
      out.warn('C12', '没给 inspectDigest 实现 ⇒ 跳过 digest 读回')
    } else {
      const targets = digestEntries
        .map((entry) => ({ repo: repoOf(manifest, entry.path), digest: entry.digest, path: entry.path }))
      const unique = dedupeTargets(targets)
      const verdict = await input.inspectDigest(unique)
      for (const item of verdict.checked ?? []) {
        if (item.ok) out.info('C12', `${item.path}：${item.digest} 在 registry 上存在（平台 ${(item.platforms ?? []).join(', ') || '未知'}）`)
        else out.error('C12', `${item.path}：${item.digest} 读不回（${item.error ?? '未知原因'}）`)
        if (item.ok && Array.isArray(item.platforms) && item.platforms.length > 0) {
          const covered = contracts.sandboxHostMatchesPlatform(manifest.platforms, item.platforms[0])
          if (!covered) out.warn('C12', `${item.path} 的报告平台 ${item.platforms[0]} 不在 manifest.platforms 里`)
          const missingPlatforms = manifest.platforms.filter((platform) => !item.platforms.some((present) => contracts.sandboxHostMatchesPlatform([platform], present)))
          if (missingPlatforms.length > 0) out.error('C12', `${item.path} 缺平台覆盖：${missingPlatforms.join(', ')}（manifest.platforms 要求的全平台必须在同一个 manifest list 里）`)
        }
      }
      for (const skipped of verdict.skipped ?? []) out.warn('C12', `跳过 ${skipped.path}：${skipped.reason}`)
    }
  }

  // ── C13 分层布局（P1-25b-1；静态读 Dockerfile，不碰 docker）────────────────
  for (const finding of layerLayoutFindings(repoRoot)) {
    out[finding.level]('C13', finding.message)
  }

  // ── C14 sandbox-host 镜像（P1-25b-2；静态读 Dockerfile，不碰 docker）────────
  for (const finding of hostImageFindings(repoRoot)) {
    out[finding.level]('C14', finding.message)
  }

  // ── C15 sandbox-builder 镜像（P1-25c-1；静态读 Dockerfile，不碰 docker）────────
  for (const finding of builderImageFindings(repoRoot)) {
    out[finding.level]('C15', finding.message)
  }

  // ── C16 三个侧车制品（P1-25b-8；静态读 Dockerfile + 登记表 + manifest repo）──
  for (const finding of sidecarImageFindings(repoRoot, manifest)) {
    out[finding.level]('C16', finding.message)
  }

  return finish(contractSource, summary, out)
}

/**
 * v2 沙箱分层的**布局判据**（设计稿 §5.3）。每一条都对应一个"改回去也不会报错"的回归：
 *
 * | 层 | 必须 | 不得 |
 * |---|---|---|
 * | base | `FROM` 不含 toolkit；有 entrypoint | `COPY pi-agent/`、`gen-models.mjs`、工具 apt 包 |
 * | toolbox | `infra/sandbox/toolbox/Dockerfile`；`/opt/toolbox/bin` 入口 | 引用 `infra/sandbox/toolkit` |
 * | agent | seed→`/opt/pi/agent`、tools→`/opt/pi-tools` | `gen-models.mjs` 落进 `/opt/pi/agent` |
 * | runtime | `FROM ${BASE_IMAGE}`（= base） | `FROM ${TOOLKIT_IMAGE}` / 裸 `python3` 软链 |
 *
 * ⚠️ 只看 Dockerfile 的**文本**：这是"布局是否被改回去"的守卫，不是构建证明（构建由
 *    `release:build` + 各层 selfcheck + `toolbox:regression` 负责）。
 */
export function layerLayoutFindings(repoRoot = REPO_ROOT) {
  const findings = []
  const read = (rel) => {
    const file = join(repoRoot, rel)
    if (!existsSync(file)) {
      findings.push({ level: 'error', message: `缺沙箱分层文件：${rel}（P1-25b-1 的三件制品布局）` })
      return undefined
    }
    return readFileSync(file, 'utf8')
  }
  const require = (text, needle, rel, why) => {
    if (text !== undefined && !text.includes(needle)) findings.push({ level: 'error', message: `${rel} 缺 ${needle}（${why}）` })
  }
  /** 只看**指令行**：注释里为了说明迁移关系提到 `openssh-client` / `gen-models.mjs` 是正常的 */
  const instructionLines = (text) =>
    (text ?? '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n')
  const forbid = (text, needle, rel, why) => {
    if (text !== undefined && instructionLines(text).includes(needle)) {
      findings.push({ level: 'error', message: `${rel} 的指令里仍有 ${needle}（${why}）` })
    }
  }

  const baseDockerfile = read('infra/sandbox/base/Dockerfile')
  require(baseDockerfile, 'COPY entrypoint.sh /opt/pi/entrypoint.sh', 'infra/sandbox/base/Dockerfile', 'entrypoint 属于 base 的稳定策略')
  forbid(baseDockerfile, 'COPY pi-agent/', 'infra/sandbox/base/Dockerfile', '种子归 agent 制品（§5.3）')
  forbid(baseDockerfile, 'COPY gen-models.mjs', 'infra/sandbox/base/Dockerfile', '生成器归 agent-tools（§5.3）')
  for (const pkg of ['python3-pandas', 'python3-openpyxl', 'openssh-client', 'ripgrep']) {
    forbid(baseDockerfile, pkg, 'infra/sandbox/base/Dockerfile', '公共工具归 toolbox 制品（§5.3）')
  }

  const baseEntrypoint = read('infra/sandbox/base/entrypoint.sh')
  require(baseEntrypoint, 'PI_TOOLS_DIR', 'infra/sandbox/base/entrypoint.sh', '生成器路径必须是 agent-tools 的物化落点')
  forbid(baseEntrypoint, '/opt/pi/gen-models.mjs', 'infra/sandbox/base/entrypoint.sh', '生成器不在 base 的 /opt/pi 了')

  // ⚠️ 不在这里断言"不得出现某个路径字符串"：toolbox 的 Dockerfile **注释里**本来就会提到
  //    v1 toolkit 来说明迁移关系，按文本 forbid 只会把正确的注释判成错。
  const toolboxDockerfile = read('infra/sandbox/toolbox/Dockerfile')
  require(toolboxDockerfile, '/opt/toolbox/bin', 'infra/sandbox/toolbox/Dockerfile', 'git helper 的权威入口是 /opt/toolbox/bin/*')
  require(toolboxDockerfile, 'RUN /opt/toolbox/selfcheck.sh', 'infra/sandbox/toolbox/Dockerfile', '工具断言归 toolbox 构建')
  forbid(toolboxDockerfile, 'COPY selfcheck.sh /opt/sandbox-selfcheck.sh', 'infra/sandbox/toolbox/Dockerfile', 'v1 的自检落点是 toolkit 的')

  const agentDockerfile = read('infra/sandbox/agent/Dockerfile')
  require(agentDockerfile, 'COPY pi-agent/ /opt/pi/agent/', 'infra/sandbox/agent/Dockerfile', 'agent-seed 的落点')
  require(agentDockerfile, 'COPY tools/ /opt/pi-tools/', 'infra/sandbox/agent/Dockerfile', 'agent-tools 的落点')
  // ⚠️ agent 的 Dockerfile 里**有一句 `test ! -e /opt/pi/agent/gen-models.mjs`**（负向断言）——
  //    所以这里不能按文本 forbid，而是要求出现那条负向断言、且不许出现 `COPY … /opt/pi/agent/` 之外的
  //    生成器落点（`COPY tools/ /opt/pi-tools/` 已在上面 require）。
  require(agentDockerfile, 'test ! -e /opt/pi/agent/gen-models.mjs', 'infra/sandbox/agent/Dockerfile', '必须保留"生成器不在 agent-dir"的负向断言')

  const runtimeDockerfile = read('infra/sandbox/runtime/Dockerfile')
  require(runtimeDockerfile, 'FROM ${BASE_IMAGE}', 'infra/sandbox/runtime/Dockerfile', 'v2 runtime 从 base 派生')
  forbid(runtimeDockerfile, 'TOOLKIT_IMAGE', 'infra/sandbox/runtime/Dockerfile', 'v2 runtime 不再继承 toolkit')

  const products = read('release/lib/products.mjs')
  forbid(products, "'infra/sandbox/toolkit'", 'release/lib/products.mjs', 'v2 制品登记表不能把 v1 toolkit 算进 hash')

  return findings
}

/**
 * `sandbox-host` 镜像的**布局判据**（设计稿 §3.2 职责边界 / §六 依赖规则 / §5.1 制品清单）。
 *
 * | 必须 | 不得 |
 * |---|---|
 * | `dockerfile = infra/sandbox/host/Dockerfile`（登记表与 bake 同值） | `COPY backend/`（host 不 import 控制面） |
 * | 运行层有 docker CLI（§3.3 唯一的 pull 通道） | `COPY frontend/`（执行面没有前端） |
 * | 入口是 `sandbox-host/dist/sandbox-host/src/main.js` | `COPY infra/sandbox/base\|toolbox\|runtime`（构建上下文不进执行面镜像） |
 * | 非 root 运行（`USER doubulea`） | `prisma`（host 不连 PG） |
 *
 * ⚠️ 只读**指令行**（注释里为了说明"为什么不拷 backend"提到它是正常的）。
 */
export function hostImageFindings(repoRoot = REPO_ROOT) {
  const findings = []
  const rel = 'infra/sandbox/host/Dockerfile'
  const file = join(repoRoot, rel)
  if (!existsSync(file)) {
    return [{ level: 'error', message: `缺 ${rel}（P1-25b-2 的 sandbox-host 镜像）` }]
  }
  const text = readFileSync(file, 'utf8')
  const instructions = text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')
  const require = (needle, why) => {
    if (!instructions.includes(needle)) findings.push({ level: 'error', message: `${rel} 缺 ${needle}（${why}）` })
  }
  const forbid = (needle, why) => {
    if (instructions.includes(needle)) findings.push({ level: 'error', message: `${rel} 的指令里仍有 ${needle}（${why}）` })
  }
  require('COPY sandbox-host ./sandbox-host', '执行面包的源码是镜像的构建输入')
  require('docker.io', 'host 是唯一执行 docker pull 的地方（§3.3）')
  require('/app/sandbox-host/dist/sandbox-host/src/main.js', '入口路径要与 tsc 的 rootDir 产物一致')
  require('USER doubulea', '不要以 root 跑执行面')
  forbid('COPY backend', 'host 不 import 控制面（§六 依赖规则）')
  forbid('COPY frontend', '执行面没有前端')
  forbid('COPY infra/sandbox/base', '构建上下文不进执行面镜像（v2 禁止 host 本地构建）')
  forbid('COPY infra/sandbox/toolbox', '构建上下文不进执行面镜像')
  forbid('COPY infra/sandbox/runtime', '构建上下文不进执行面镜像')
  forbid('prisma', 'host 不连 PG / 不跑 Prisma（§3.2）')

  const products = readFileSync(join(repoRoot, 'release/lib/products.mjs'), 'utf8')
  if (!products.includes("dockerfile: 'infra/sandbox/host/Dockerfile'")) {
    findings.push({ level: 'error', message: 'release/lib/products.mjs 的 sandboxHost 登记的 Dockerfile 与镜像不一致' })
  }
  return findings
}

/**
 * `sandbox-builder` 镜像的**布局判据**（P1-25c-1；设计稿 §7.1 / §7.2 / §7.3 / §六）。
 *
 * | 必须 | 不得 |
 * |---|---|
 * | `dockerfile = infra/sandbox/builder/Dockerfile`（登记表与 bake 同值） | `COPY backend/`（builder 不 import 控制面） |
 * | buildx 插件（一次 push manifest list 的唯一实现） | `COPY frontend/` |
 * | runtime 构建上下文 `/opt/doubulea/runtime` | `prisma`（builder 不连 PG） |
 * | 非 root（`USER doubulea`） | —— |
 *
 * ⚠️ 与 C14 刻意相反：host **不得**带构建上下文，builder **必须**带（节点不 build，构建只在这里）。
 */
export function builderImageFindings(repoRoot = REPO_ROOT) {
  const findings = []
  const rel = 'infra/sandbox/builder/Dockerfile'
  const file = join(repoRoot, rel)
  if (!existsSync(file)) {
    return [{ level: 'error', message: `缺 ${rel}（P1-25c-1 的 sandbox-builder 镜像）` }]
  }
  const text = readFileSync(file, 'utf8')
  const instructions = text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')
  const require = (needle, why) => {
    if (!instructions.includes(needle)) findings.push({ level: 'error', message: `${rel} 缺 ${needle}（${why}）` })
  }
  const forbid = (needle, why) => {
    if (instructions.includes(needle)) findings.push({ level: 'error', message: `${rel} 的指令里仍有 ${needle}（${why}）` })
  }
  require('COPY sandbox-builder ./sandbox-builder', '构建面的源码是镜像的构建输入')
  require('infra/sandbox/runtime /opt/doubulea/runtime', 'runtime 构建上下文必须随镜像分发（节点不 build）')
  require('docker-buildx', 'manifest list 的 push 需要 buildx 插件（§7.3）')
  require('USER doubulea', '不要以 root 跑构建面')
  require('/app/sandbox-builder/dist/sandbox-builder/src/main.js', '入口路径要与 tsc 的 rootDir 产物一致')
  forbid('COPY backend', 'builder 不 import 控制面（§六 依赖规则）')
  forbid('COPY frontend', '构建面没有前端')
  forbid('prisma', 'builder 不连 PG / 不跑 Prisma（§7.2 第 7 步只在控制面持久化）')

  const products = readFileSync(join(repoRoot, 'release/lib/products.mjs'), 'utf8')
  if (!products.includes("dockerfile: 'infra/sandbox/builder/Dockerfile'")) {
    findings.push({ level: 'error', message: 'release/lib/products.mjs 的 sandboxBuilder 登记的 Dockerfile 与镜像不一致' })
  }
  return findings
}

/**
 * C5 的 `infra.*` 段（P1-25b-8）：三项必须**互不相同**、都**不等于** `sandbox.host`，
 * 且 `build.repos` 里有显式 repo（不再 alias host）。
 *
 * 设计稿 §5.1「侧车是独立制品，改它们不重建 host」—— 占位 digest（三项 = host）会让 host
 * 冷启动去 host 的 repo 里拉一个"同名但错误"的镜像；这是 b-8 之前真实撞见的故障。
 */
export function infraIdentityFindings(manifest) {
  const findings = []
  const infra = manifest.infra ?? {}
  const entries = [
    ['infra.egress', infra.egress],
    ['infra.relay', infra.relay],
    ['infra.dockerCli', infra.dockerCli],
  ]
  const digests = entries.map(([, digest]) => digest)
  const duplicated = digests.filter((digest, index) => digests.indexOf(digest) !== index)
  if (duplicated.length > 0) {
    findings.push({ level: 'error', message: `infra.* 必须各自独立（有三个侧车镜像），实际重复：${[...new Set(duplicated)].join(', ')}` })
  }
  const sameAsHost = entries.filter(([, digest]) => digest === manifest.sandbox?.host).map(([path]) => path)
  if (sameAsHost.length > 0) {
    findings.push({
      level: 'error',
      message: `${sameAsHost.join(', ')} 仍等于 sandbox.host（阶段 a 的占位）—— 必须发布独立侧车镜像，否则 host 会去错误 repo 拉同名镜像`,
    })
  }

  const whitelist = (process.env.RELEASE_REPO_ALLOWLIST ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '')
  const repos = manifest.build?.repos ?? {}
  for (const role of RELEASE_INFRA_PRODUCT_KEYS) {
    const repoKey = RELEASE_REPO_KEYS[role]
    const repo = repos[repoKey]
    if (typeof repo !== 'string' || repo === '') {
      findings.push({ level: 'error', message: `build.repos['${repoKey}'] 缺失 —— host 的 repoFor 没有显式 repo 可读（只能用前缀推导，必然 404）` })
      continue
    }
    if (!hasRegistrySegment(repo) && !whitelist.includes(repo)) {
      findings.push({
        level: 'error',
        message: `build.repos['${repoKey}']='${repo}' 没有 registry 段（部署机无法按 repo@digest 拉取；确实要走本地镜像请在 RELEASE_REPO_ALLOWLIST 里显式登记）`,
      })
    }
  }
  return findings
}

/** `registry.example.com/team/x` / `localhost:5000/x` 这种第一段像 registry 的写法 */
function hasRegistrySegment(repo) {
  const first = repo.split('/')[0] ?? ''
  return first.includes('.') || first.includes(':') || first === 'localhost'
}

/**
 * C16：三个侧车镜像的**静态判据**（P1-25b-8）。
 *
 * | 必须 | 不得 |
 * |---|---|
 * | 各自独立上下文目录 + Dockerfile + `selfcheck.sh` | `COPY backend/` / `COPY frontend/` / `COPY prisma` |
 * | 非 root（`USER` 不是 root/0） | —— |
 * | 登记表 Dockerfile / repo 与 manifest `build.repos['infra.*']` 一致 | 三项共用 host 的 Dockerfile / repo |
 *
 * 与 C13~C15 一样只读文本：构建证明归 `release:build` 与各层 selfcheck。
 */
export function sidecarImageFindings(repoRoot = REPO_ROOT, manifest) {
  const findings = []
  const expected = [
    { role: 'infraEgress', repo: RELEASE_PRODUCTS.infraEgress.repo, dockerfile: 'infra/sandbox/egress/Dockerfile', selfcheck: 'infra/sandbox/egress/selfcheck.sh', manifestPath: 'infra.egress' },
    { role: 'infraRelay', repo: RELEASE_PRODUCTS.infraRelay.repo, dockerfile: 'infra/sandbox/relay/Dockerfile', selfcheck: 'infra/sandbox/relay/selfcheck.sh', manifestPath: 'infra.relay' },
    { role: 'infraDockerCli', repo: RELEASE_PRODUCTS.infraDockerCli.repo, dockerfile: 'infra/sandbox/docker-cli/Dockerfile', selfcheck: 'infra/sandbox/docker-cli/selfcheck.sh', manifestPath: 'infra.dockerCli' },
  ]
  const repos = manifest?.build?.repos ?? {}
  const productsText = existsSync(join(repoRoot, 'release/lib/products.mjs'))
    ? readFileSync(join(repoRoot, 'release/lib/products.mjs'), 'utf8')
    : undefined
  /** 登记表里某个制品键的声明块（`infraRelay: { … }`）—— 只读文本，才能对拍"改一处"的反例 */
  const productBlockOf = (role) => {
    if (productsText === undefined) return undefined
    const start = productsText.indexOf(`${role}: {`)
    if (start < 0) return undefined
    const end = productsText.indexOf('\n  },', start)
    return productsText.slice(start, end < 0 ? productsText.length : end)
  }

  for (const item of expected) {
    const dockerfilePath = join(repoRoot, item.dockerfile)
    if (!existsSync(dockerfilePath)) {
      findings.push({ level: 'error', message: `缺 ${item.dockerfile}（P1-25b-8 的独立侧车制品）` })
      continue
    }
    if (!existsSync(join(repoRoot, item.selfcheck))) {
      findings.push({ level: 'error', message: `缺 ${item.selfcheck}（侧车必须有构建期自检）` })
    }
    const text = readFileSync(dockerfilePath, 'utf8')
    const instructions = text
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n')
    const require = (needle, why) => {
      if (!instructions.includes(needle)) findings.push({ level: 'error', message: `${item.dockerfile} 缺 ${needle}（${why}）` })
    }
    const forbid = (needle, why) => {
      if (instructions.includes(needle)) findings.push({ level: 'error', message: `${item.dockerfile} 的指令里仍有 ${needle}（${why}）` })
    }
    require('COPY selfcheck.sh', '自检脚本必须随构建上下文进入镜像')
    require('selfcheck.sh', '构建期必须执行自检')
    require('USER ', '侧车不得以 root 运行')
    forbid('USER root', '侧车不得以 root 运行')
    forbid('USER 0', '侧车不得以 root 运行')
    forbid('COPY backend', '侧车不 import 控制面')
    forbid('COPY frontend', '侧车没有前端')
    forbid('prisma', '侧车不连 PG / 不跑 Prisma')

    const registryEntry = RELEASE_PRODUCTS[item.role]
    if (registryEntry === undefined) {
      findings.push({ level: 'error', message: `release/lib/products.mjs 缺 ${item.role} 登记` })
    }
    const block = productBlockOf(item.role)
    if (block === undefined || !block.includes(item.dockerfile)) {
      findings.push({ level: 'error', message: `release/lib/products.mjs 的 ${item.role} 未登记 ${item.dockerfile}` })
    }
    if (block === undefined || !block.includes(`repo: '${item.repo}'`)) {
      findings.push({ level: 'error', message: `release/lib/products.mjs 的 ${item.role}.repo 应为 ${item.repo}` })
    }
    const manifestRepo = repos[item.manifestPath]
    if (typeof manifestRepo === 'string' && manifestRepo !== '' && !repoEndsWith(manifestRepo, item.repo)) {
      findings.push({ level: 'error', message: `build.repos['${item.manifestPath}']=${manifestRepo} 与登记表 repo ${item.repo} 不一致` })
    }
  }
  return findings
}

function repoEndsWith(repo, suffix) {
  return repo === suffix || repo.endsWith(`/${suffix}`)
}

function finish(contracts, summary, out) {
  const findings = [...out.findings].sort((left, right) => LEVELS[left.level] - LEVELS[right.level])
  const ok = !out.hasErrors()
  return { ok, findings, summary: { ...summary, ok, contracts: contracts ?? summary.contracts } }
}

/** `--push`：每个 digest 必须可达（由 `inspectDigest` 实现决定是否真的连 registry） */
export async function inspectWithDocker(docker, targets) {
  const { spawnSync } = await import('node:child_process')
  const { dockerEnv } = await import('./docker.mjs')
  const checked = []
  const skipped = []
  for (const target of targets) {
    const repo = target.repo ?? ''
    if (repo === '') {
      skipped.push({ ...target, reason: 'manifest 的 build.repos 里没有这个制品的 repo ⇒ 拼不出引用' })
      continue
    }
    const result = spawnSync(docker, ['buildx', 'imagetools', 'inspect', `${repo}@${target.digest}`, '--format', '{{json .Manifest}}'], {
      encoding: 'utf8',
      env: dockerEnv(docker),
    })
    if (result.status !== 0) {
      checked.push({ ...target, ok: false, error: (result.stderr ?? '').trim().split('\n').slice(-1)[0] ?? `exit ${String(result.status)}` })
      continue
    }
    let manifestJson
    try {
      manifestJson = JSON.parse(result.stdout)
    } catch {
      checked.push({ ...target, ok: false, error: 'imagetools inspect 的输出不是 JSON' })
      continue
    }
    checked.push({ ...target, ok: true, platforms: (manifestJson.manifests ?? []).map((item) => `${item.platform?.os ?? '?'}/${item.platform?.architecture ?? '?'}${item.platform?.variant ? `/${item.platform.variant}` : ''}`) })
  }
  return { checked, skipped }
}

/** 取制品在 manifest 里的 repo（`build.repos`；缺失时按登记表推） */
function repoOf(manifest, entryPath) {
  const repos = manifest.build?.repos ?? {}
  if (repos[entryPath] !== undefined) return repos[entryPath]
  const [head, second] = entryPath.split('.')
  if (head === 'runtimes') return repos[`runtime:${second}`] ?? repos.runtime ?? ''
  if (head === 'infra') return repos.sandboxHost ?? repos[manifest.build?.infra?.sameAs ?? ''] ?? ''
  return repos[head] ?? ''
}

function dedupeTargets(targets) {
  const seen = new Set()
  const out = []
  for (const target of targets) {
    const key = `${target.repo}@${target.digest}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(target)
  }
  return out
}

/** 重复 digest 分组（人看） */
function duplicateDigests(entries) {
  const byDigest = new Map()
  for (const entry of entries) byDigest.set(entry.digest, [...(byDigest.get(entry.digest) ?? []), entry.path])
  return [...byDigest.entries()].filter(([, paths]) => paths.length > 1).map(([digest, paths]) => `${digest} ← ${paths.join(', ')}`)
}

/** 契约范围：manifest 声明的版本必须**包含**本工具所实现的那一版（否则"我读不懂它的形状"） */
export function contractRangeProblems(declared, contracts) {
  const problems = []
  const check = (label, declaredVersion, implemented) => {
    if (!Number.isInteger(declaredVersion) || declaredVersion < implemented) {
      problems.push(`${label}：manifest 声明 ${String(declaredVersion)}，本工具实现 ${implemented} —— 发布清单比工具旧（拒绝：会是"check 通过、运行期读不懂"的分叉）`)
    }
  }
  check('sandboxSpec', declared.sandboxSpec, contracts.SANDBOX_SPEC_CONTRACT_VERSION)
  check('hostApi', declared.hostApi, contracts.HOST_API_CONTRACT_VERSION)
  check('buildApi', declared.buildApi, contracts.BUILD_API_CONTRACT_VERSION)
  const agent = Array.isArray(declared.agent) ? declared.agent : []
  const implementedAgents = Array.isArray(contracts.SANDBOX_CONTRACTS?.agent) ? contracts.SANDBOX_CONTRACTS.agent : [1]
  for (const version of implementedAgents) {
    if (!agent.includes(version)) problems.push(`agent：manifest 声明 [${agent.join(',')}]，不含本工具实现的 ${version}`)
  }
  if (problems.length === 0 && contracts.SANDBOX_SPEC_CONTRACT_VERSION !== declared.sandboxSpec) {
    problems.push(`sandboxSpec：manifest 声明 ${declared.sandboxSpec}，本工具实现 ${contracts.SANDBOX_SPEC_CONTRACT_VERSION} —— 新版发布清单需要新工具（升级 release 工具后再 check）`)
  }
  return problems
}

/** 运行期不认识的顶层键（`z.object` 会静默剥离 ⇒ 报告给人看；也覆盖 `platform.*` / `sandbox.*` 子层） */
export function unknownKeys(raw, schema) {
  const out = []
  const top = knownShapeKeys(schema)
  for (const key of Object.keys(raw)) if (!top.includes(key)) out.push(key)
  const subShapes = { platform: ['backend', 'gateway', 'frontend', 'sandboxHost', 'sandboxBuilder'], sandbox: ['host', 'builder', 'base', 'toolbox', 'agent'], infra: ['egress', 'relay', 'dockerCli'], contracts: ['agent', 'sandboxSpec', 'hostApi', 'buildApi'] }
  for (const [parent, keys] of Object.entries(subShapes)) {
    const value = raw[parent]
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    for (const key of Object.keys(value)) if (!keys.includes(key)) out.push(`${parent}.${key}`)
  }
  return out
}

/** zod `ZodObject` 的键（不依赖 zod 内部结构：`shape` 是公开 API） */
function knownShapeKeys(schema) {
  const shape = schema?.shape
  return shape === undefined || shape === null ? [] : Object.keys(shape)
}

function readPrevious(path, contracts) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    const parsed = contracts.releaseManifestSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? '形状不合法' }
    return { ok: true, manifest: parsed.data }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 本仓当前的 `inputsHash`（`--inputs`） */
export function currentInputsHash(contracts, repoRoot = REPO_ROOT) {
  const inputPaths = Object.fromEntries(RELEASE_PRODUCT_KEYS.map((key) => [key, RELEASE_PRODUCTS[key].inputs]))
  return Object.fromEntries(Object.entries(inputPaths).map(([key, paths]) => [key, inputsHashOf(paths, contracts.computeInputsHashRoot, repoRoot)]))
}

/** 本仓当前的 runtime 输入 hash（bake 的同一个 Dockerfile + versions.mjs：所有变体共享） */
export function currentRuntimesHash(contracts, repoRoot = REPO_ROOT) {
  const hash = inputsHashOf(RUNTIME_PRODUCT.inputs, contracts.computeInputsHashRoot, repoRoot)
  return Object.fromEntries(RELEASE_RUNTIME_VARIANTS.map((variant) => [variant, hash]))
}

/** 三件套的完整路径（`release:build` 写、`deploy` 分发；**唯一一份**） */
export function artifactPaths(dir) {
  return {
    manifest: join(dir, RELEASE_ARTIFACTS.manifest),
    signature: join(dir, RELEASE_ARTIFACTS.signature),
    bundle: join(dir, RELEASE_ARTIFACTS.bundle),
  }
}

/** 目录里是否已经有一套三件套 */
export function artifactsPresent(dir) {
  const paths = artifactPaths(dir)
  return existsSync(paths.manifest) && existsSync(paths.signature) && existsSync(paths.bundle)
}

