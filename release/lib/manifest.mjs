/**
 * manifest 装配（`release:build` 的**纯**部分）+ 增量判据的落地（P1-25a-2）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2（`release.json` 形状 + 「变更判据 = 构建上下文
 *      目录内容 hash」）/ §10.1（增量发布：「未改动制品沿用上一份 digest」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 这里只有一个决策，但它必须只有一处
 * ─────────────────────────────────────────────────────────────────────
 * "这个制品这次要不要重建？" 的判据是 `inputsHash` 的比对（`shared#changedProducts`）：
 *   · `added`（上一份没有这个键）⇒ 重建；
 *   · `changed`（hash 不同）⇒ 重建；
 *   · `unchanged` ⇒ **沿用上一份 manifest 的 digest**，不重建（否则改一处就全量重打）。
 * 把这条散在"构建循环里随便判一下"，症状是**静默的**：某次只因 registry 变了而被判"没变"，
 * 沿用旧 digest，发布成功但新代码没上线。⇒ 决策在这里成型成显式的 `plan`，
 * `release-build.mjs` 只**执行** plan（每个计划项都打印理由），回归断言也只看 plan。
 *
 * ⚠️ 本文件零 IO。
 */

/** 「沿用」时从上一份 manifest 取 digest 的四条路径（键 = todo 名字） */
const PREVIOUS_DIGEST_PATHS = Object.freeze({
  backend: (m) => m.platform.backend,
  gateway: (m) => m.platform.gateway,
  frontend: (m) => m.platform.frontend,
  sandboxHost: (m) => m.platform.sandboxHost,
  sandboxBuilder: (m) => m.platform.sandboxBuilder,
  base: (m) => m.sandbox.base?.digest,
  toolbox: (m) => m.sandbox.toolbox?.digest,
  agent: (m) => m.sandbox.agent?.seed,
  // P1-25b-8：侧车各自独立 digest（不再沿用 `sandbox.host`）
  infraEgress: (m) => m.infra?.egress,
  infraRelay: (m) => m.infra?.relay,
  infraDockerCli: (m) => m.infra?.dockerCli,
})

/** manifest 顶点（`platform.*` / `sandbox.*` / `runtimes`）分别落在哪些 key 上 */
const ROLE_FAMILY = Object.freeze({
  backend: 'platform',
  gateway: 'platform',
  frontend: 'platform',
  sandboxHost: 'platform',
  sandboxBuilder: 'platform',
  base: 'sandbox',
  toolbox: 'sandbox',
  agent: 'sandbox',
  infraEgress: 'infra',
  infraRelay: 'infra',
  infraDockerCli: 'infra',
})

/**
 * 计算本次发布的**执行计划**。
 *
 * @param {object} input
 * @param {Record<string, string>} input.inputsHash             本次算出的 `inputsHash[role]`
 * @param {Record<string, string>} input.runtimeInputsHash      本次算出的 `runtime:<variant>` 输入 hash
 * @param {object|undefined} input.previous                     上一份 manifest（`--previous`；缺省 = 全量重建）
 * @param {string[]} input.platforms                            `--platform`
 * @param {object} input.contracts                              契约版本表（写进 manifest）
 * @param {string[]} input.variants                             基线 runtime 变体 id
 * @param {{changedProducts: Function}} input.contracts          `shared#changedProducts`（**唯一**的增量判据）
 * @returns {{products: Array<object>, runtimes: Array<object>, summary: object}}
 */
export function planRelease(input) {
  const { changedProducts } = input.contracts
  const previousInputs = input.previous?.inputsHash
  const diff = changedProducts(previousInputs, input.inputsHash)
  const products = []

  for (const role of Object.keys(input.inputsHash)) {
    const hash = input.inputsHash[role]
    const prevDigest = input.previous === undefined ? undefined : PREVIOUS_DIGEST_PATHS[role]?.(input.previous)
    const verdict = diff.changed.includes(role) ? 'changed' : diff.added.includes(role) ? 'added' : 'unchanged'
    // ⚠️ 只有"hash 相同**且**上一份确实有 digest"才能沿用；否则即便判 unchanged 也必须构建
    const reuse = verdict === 'unchanged' && typeof prevDigest === 'string'
    const reason = reuse
      ? `inputsHash 未变（${short(hash)}）⇒ 沿用上一份 digest`
      : verdict === 'unchanged'
        ? 'inputsHash 未变，但上一份 manifest 没有这个制品的 digest ⇒ 必须构建'
        : verdict === 'added'
          ? '上一份 manifest 没有这个制品 ⇒ 必须构建'
          : `inputsHash 变了（上一份 ${short(previousInputs?.[role])} → 本次 ${short(hash)}）⇒ 重建`
    products.push({
      role,
      family: ROLE_FAMILY[role],
      inputsHash: hash,
      verdict,
      action: reuse ? 'reuse' : 'build',
      reason,
      previousDigest: typeof prevDigest === 'string' ? prevDigest : undefined,
    })
  }

  // 未在登记表里的（理论上不会发生，`release:check` 会核对键集合）：当成 changed，不静默沿用
  for (const key of Object.keys(previousInputs ?? {})) {
    if (input.inputsHash[key] !== undefined) continue
    products.push({ role: key, family: 'platform', inputsHash: undefined, verdict: 'removed', action: 'skip', reason: '本批不再构建该制品，沿用上一份 manifest 里的值' })
  }

  const runtimes = input.variants.map((variant) => {
    const hash = input.runtimeInputsHash[variant]
    const prevDigest = input.previous?.runtimes?.[variant]
    const prevInput = input.previous?.build?.runtimeInputsHash?.[variant]
    const reuse = typeof prevDigest === 'string' && typeof prevInput === 'string' && prevInput === hash
    return {
      variant,
      inputsHash: hash,
      action: reuse ? 'reuse' : 'build',
      reason: reuse ? `inputsHash 未变（${short(hash)}）⇒ 沿用上一份 digest` : prevDigest === undefined ? '上一份 manifest 没有这个 runtime ⇒ 必须构建' : `inputsHash 变了（${short(prevInput)} → ${short(hash)}）⇒ 重建`,
      previousDigest: typeof prevDigest === 'string' ? prevDigest : undefined,
    }
  })

  const summary = {
    build: products.filter((item) => item.action === 'build').map((item) => item.role),
    reuse: products.filter((item) => item.action === 'reuse').map((item) => item.role),
    runtimeBuild: runtimes.filter((item) => item.action === 'build').map((item) => item.variant),
    runtimeReuse: runtimes.filter((item) => item.action === 'reuse').map((item) => item.variant),
  }
  return { products, runtimes, summary }
}

/**
 * 按 plan + 实际拿到的 digest 装配 manifest（**纯函数**：不读盘、不调 docker）。
 *
 * @param {object} input
 * @param {string} input.release                               发布标识（`--release`）
 * @param {string[]} input.platforms
 * @param {object} input.contracts                             契约版本表
 * @param {object} input.plan                                  `planRelease` 的返回值
 * @param {Map<string, string>} input.digests                  角色 / 变体 → top digest（构建与沿用都在这里）
 * @param {object} input.repos                                 `{repoByRole, repoByVariant}`（人看 / rollout 拼接）
 * @param {object} [input.signing]                             `{keyId, publicKeyPem}`（空 = 未签名，check 会拒）
 * @param {object} [input.previous]
 * @param {object} [input.extra]                               `build` 段（由调用方补齐工具版本等）
 */
export function assembleManifest(input) {
  const digests = input.digests
  const get = (role, variant) => {
    const key = variant === undefined ? role : `${role}:${variant}`
    const digest = digests.get(key)
    if (digest === undefined) throw new Error(`装配 manifest 缺 digest：${key}`)
    return digest
  }
  const manifest = {
    release: input.release,
    platforms: [...input.platforms].sort(),
    platform: {
      backend: get('backend'),
      gateway: get('gateway'),
      frontend: get('frontend'),
      sandboxHost: get('sandboxHost'),
      sandboxBuilder: get('sandboxBuilder'),
    },
    sandbox: {
      host: get('sandboxHost'),
      builder: get('sandboxBuilder'),
      base: { digest: get('base'), ...(input.repos.base === undefined ? {} : { repo: input.repos.base }) },
      toolbox: { digest: get('toolbox'), ...(input.repos.toolbox === undefined ? {} : { repo: input.repos.toolbox }) },
      agent: { version: agentVersionOf(input.previous), seed: get('agent'), tools: get('agent', 'tools') },
    },
    runtimes: Object.fromEntries(input.plan.runtimes.map((item) => [item.variant, get('runtime', item.variant)])),
    infra: {
      // P1-25b-8：三个侧车是独立制品 ⇒ 各自 digest（不再 alias `sandbox.host`）。
      // 过渡守卫仍保留在 host 侧：老 manifest 若三项还等于 `sandbox.host`，host 不拉不建并报
      // `egress-placeholder`（见 `sandbox-host/src/sidecars.ts`）。
      egress: get('infraEgress'),
      relay: get('infraRelay'),
      dockerCli: get('infraDockerCli'),
    },
    contracts: {
      agent: [...input.contracts.agent].sort((left, right) => left - right),
      sandboxSpec: input.contracts.sandboxSpec,
      hostApi: input.contracts.hostApi,
      buildApi: input.contracts.buildApi,
    },
    inputsHash: sanitizeInputsHash(input.inputsHash ?? buildInputsHashFromPlan(input.plan)),
    build: {
      tool: 'release:build',
      ...input.extra,
      plan: {
        build: input.plan.summary.build,
        reuse: input.plan.summary.reuse,
        runtimeBuild: input.plan.summary.runtimeBuild,
        runtimeReuse: input.plan.summary.runtimeReuse,
      },
      repos: input.repos,
    },
  }
  if (input.signing !== undefined && input.signing !== null) manifest.signing = { ...input.signing }
  return manifest
}

function sanitizeInputsHash(inputsHash) {
  const out = {}
  for (const [key, value] of Object.entries(inputsHash)) {
    if (typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value)) out[key] = value
  }
  return out
}

function buildInputsHashFromPlan(plan) {
  return Object.fromEntries(plan.products.filter((item) => item.inputsHash !== undefined).map((item) => [item.role, item.inputsHash]))
}

/** agent 数据版本：`--agent-version` 优先；否则沿用上一份 manifest 的值（没有就 1） */
function agentVersionOf(previous) {
  const value = previous?.sandbox?.agent?.version
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 1
}

function short(value) {
  return typeof value === 'string' && value.length > 19 ? `${value.slice(0, 19)}…` : String(value)
}

/**
 * 把 manifest 摊平成"角色 / 变体 → digest"（`release:check` 的 digest 覆盖与"沿用是否真的沿用"用）。
 */
export function digestsOfManifest(manifest) {
  return {
    backend: manifest.platform?.backend,
    gateway: manifest.platform?.gateway,
    frontend: manifest.platform?.frontend,
    sandboxHost: manifest.platform?.sandboxHost,
    sandboxBuilder: manifest.platform?.sandboxBuilder,
    base: manifest.sandbox?.base?.digest,
    toolbox: manifest.sandbox?.toolbox?.digest,
    agent: manifest.sandbox?.agent?.seed,
    agentTools: manifest.sandbox?.agent?.tools,
    runtimes: manifest.runtimes ?? {},
    infra: manifest.infra ?? {},
  }
}
