/**
 * 制品清单的**唯一登记表**（P1-25a-2 `release:build` / `release:check` 共用）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.1（制品清单）/ §5.2（`release.json` + `inputsHash`
 *      "变更判据 = 构建上下文目录内容 hash"）/ §10.1（增量发布 + 按 digest 引用）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么"每个制品由什么组成"必须是一张表
 * ─────────────────────────────────────────────────────────────────────
 * `inputsHash[role]` 的语义是"**这个制品的构建输入**变了"。若每个制品自己散着写"我扫哪些目录"，
 * 症状是**静默**的：backend 的 Dockerfile 改了却没人把它算进 hash ⇒ `release:build` 判"没变"、
 * 沿用旧 digest ⇒ 部署了却没换代码（`versions.mjs` 文件头记的那条老账，一模一样的味道）。
 * ⇒ 一张表：`inputs`（进 hash 的目录/文件）+ `dockerfile` + `context` + `repo` + `targets`。
 *
 * ⚠️ 本文件**零 IO**：只描述"扫什么"，真读盘在 `inputs.mjs`。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 两个刻意的"不进 inputs"
 * ─────────────────────────────────────────────────────
 *   ① **`platforms` 不进**（设计稿 §5.2：平台覆盖整体变化 = 整体重建，而不是产生"同键不同平台"）；
 *   ② **产物目录不进**（`release/**` 自身、`release-dist/**`、`node_modules` / `dist` / `.env`）——
 *      否则"生成 manifest"本身会改变 manifest 的 hash，第二遍构建必判"变了"。
 */

/**
 * 构建上下文 = 仓库根（**全仓一个上下文**，与现有 `router-image.mjs` 的 `docker build … REPO_ROOT`
 * 一致）。理由：所有 Dockerfile 都 `COPY shared/` / `COPY pnpm-lock.yaml`；按子目录切上下文会让
 * `COPY shared/…` 直接构建失败。真正的"变了没变"由 `inputsHash` 判，不由上下文大小判 ——
 * 二者是两件事（上下文大只是慢，判据错才会出错制品）。
 */
export const DEFAULT_CONTEXT = '.'

/** 仓库根下的"永不算构建输入"的路径（目录前缀或文件名；`inputs.mjs` 用同一张表排除） */
export const INPUT_EXCLUDE = Object.freeze([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.kilo',
  '.workbuddy',
  '.vscode',
  '.idea',
  // 产物：manifest / 签名 / bundle 校验和 / 构建日志（写它们不能改变它们自己的 hash）
  'release-dist',
  // credentials / 私钥绝不能进 hash 之外的任何地方，也绝不进构建上下文（.dockerignore 兜底）
  'release/keys',
])

/**
 * 制品登记表。键 = `release.json.inputsHash` 的键（`artifactCatalog.ts#RELEASE_INPUTS_HASH_KEYS`
 * 逐字一致；`release:check` 会核对这张表的键集合 == 契约里的键集合）。
 *
 * 字段：
 *   · `inputs`     —— 进 `inputsHash` 的路径（相对仓库根；目录递归、文件直接取内容）
 *   · `dockerfile` —— `docker buildx build -f` 的值（相对仓库根）
 *   · `repo`       —— 「无 registry 基线」时的镜像名（`versions.mjs` 的那一套；`--registry` 时会被前缀替换）
 *   · `bakeTarget`  —— `--bake-file` 模式下要 `--set` 的 target 名（与 `release/bake.hcl` 对齐）
 *   · `variants`   —— base / runtime 类制品的构建参数（`COMPONENTS` 等），进 `--set *.args.*`
 *   · `tagSuffix`  —— 同一 digest 的多个变体镜像用不同 tag（仅人看；manifest 只记 digest）
 */
export const RELEASE_PRODUCTS = Object.freeze({
  backend: {
    inputs: [
      'backend/src',
      'backend/package.json',
      'backend/tsconfig.json',
      'backend/prisma',
      'infra/router/Dockerfile',
      'shared/src',
      'shared/package.json',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'tsconfig.base.json',
    ],
    dockerfile: 'infra/router/Dockerfile',
    repo: 'doubulea-backend',
    bakeTarget: 'backend',
  },
  gateway: {
    inputs: ['backend/src/router', 'infra/gateway', 'backend/package.json', 'pnpm-lock.yaml', 'package.json'],
    dockerfile: 'infra/gateway/Dockerfile',
    repo: 'doubulea-gateway',
    bakeTarget: 'gateway',
  },
  frontend: {
    inputs: ['frontend/src', 'frontend/index.html', 'frontend/package.json', 'frontend/tsconfig.json', 'frontend/vite.config.ts', 'frontend/scripts', 'infra/frontend', 'shared/src', 'pnpm-lock.yaml', 'package.json'],
    dockerfile: 'infra/frontend/Dockerfile',
    repo: 'doubulea-frontend',
    bakeTarget: 'frontend',
  },
  sandboxHost: {
    // ✅ P1-25b-2 落地：执行面包（`sandbox-host/**`）+ 自己的镜像（`infra/sandbox/host/Dockerfile`）。
    // hash 覆盖 src（**不含** `scripts/` 与 `test/`：本批没有 test 目录，回归在 `scripts/` 里，
    // 它不进镜像、改它不该触发重建 —与 backend 的 `scripts/` 同口径）。
    inputs: ['sandbox-host/src', 'sandbox-host/package.json', 'sandbox-host/tsconfig.json', 'infra/sandbox/host', 'shared/src', 'pnpm-lock.yaml', 'package.json'],
    dockerfile: 'infra/sandbox/host/Dockerfile',
    repo: 'doubulea-sandbox-host',
    bakeTarget: 'sandboxHost',
    // ★ `sandbox.host` 只服务 host 容器本身；三个侧车（P1-25b-8）是**独立制品**，各自有 digest。
    //   C5 会核对 `infra.*` 三项互不相同且都不等于 `sandbox.host`。
    variants: [{ suffix: '', args: {} }],
  },
  sandboxBuilder: {
    inputs: ['sandbox-builder/src', 'sandbox-builder/package.json', 'sandbox-builder/tsconfig.json', 'infra/sandbox/builder', 'infra/sandbox/runtime', 'shared/src', 'pnpm-lock.yaml', 'package.json'],
    dockerfile: 'infra/sandbox/builder/Dockerfile',
    repo: 'doubulea-sandbox-builder',
    bakeTarget: 'sandboxBuilder',
  },
  base: {
    inputs: ['infra/sandbox/base', 'infra/sandbox/versions.mjs'],
    dockerfile: 'infra/sandbox/base/Dockerfile',
    // 沙箱分层制品的 Dockerfile 都 `COPY` 自己目录下的文件（`apt-source.sh` / `entrypoint.sh` / …），
    // 与平台镜像（`COPY shared/…`）相反 ⇒ 上下文必须是这一层自己的目录，不能用仓库根。
    context: 'infra/sandbox/base',
    repo: 'doubulea/sandbox-base',
    bakeTarget: 'base',
    variants: [{ suffix: '', args: {} }],
  },
  toolbox: {
    // v2 toolbox（P1-25b-1）：**工具 + git helpers**，装在 `/opt/toolbox`，host 按 digest 物化挂载。
    // ⚠️ 不再含 `infra/sandbox/toolkit`：v1 toolkit 在阶段 e 退役，且它的内容已经搬到这里
    //    （工具 + helpers）。把两边都算进 hash 会让"改 v1 的旧副本"也触发 v2 制品的重建。
    inputs: ['infra/sandbox/toolbox', 'infra/sandbox/versions.mjs'],
    dockerfile: 'infra/sandbox/toolbox/Dockerfile',
    context: 'infra/sandbox/toolbox',
    repo: 'doubulea/sandbox-toolbox',
    bakeTarget: 'toolbox',
    variants: [{ suffix: '', args: {} }],
  },
  agent: {
    // agent 制品（seed + tools 两段，P1-25b-1 落地）：一次构建产出两段的字节，manifest 里分记
    // `seed` / `tools`（见 `release-build.mjs` 的 agent:tools 处理）。
    inputs: ['infra/sandbox/agent', 'infra/sandbox/versions.mjs'],
    dockerfile: 'infra/sandbox/agent/Dockerfile',
    context: 'infra/sandbox/agent',
    repo: 'doubulea/sandbox-agent',
    bakeTarget: 'agent',
    variants: [{ suffix: '', args: {} }],
  },
  // ── 侧车制品（P1-25b-8）：各自独立 digest，不再 alias `sandbox.host` ─────────────
  // ⚠️ 输入只算**本层目录**（Dockerfile / 脚本 / selfcheck）与 `versions.mjs`：
  //    改 relay 不该触发 egress 重建，改 host 更不该触发任何侧车重建。
  infraEgress: {
    inputs: ['infra/sandbox/egress', 'infra/sandbox/versions.mjs'],
    dockerfile: 'infra/sandbox/egress/Dockerfile',
    context: 'infra/sandbox/egress',
    repo: 'doubulea-sandbox-egress',
    bakeTarget: 'infraEgress',
    variants: [{ suffix: '', args: {} }],
  },
  infraRelay: {
    inputs: ['infra/sandbox/relay', 'infra/sandbox/versions.mjs'],
    dockerfile: 'infra/sandbox/relay/Dockerfile',
    context: 'infra/sandbox/relay',
    repo: 'doubulea-sandbox-relay',
    bakeTarget: 'infraRelay',
    variants: [{ suffix: '', args: {} }],
  },
  infraDockerCli: {
    inputs: ['infra/sandbox/docker-cli', 'infra/sandbox/versions.mjs'],
    dockerfile: 'infra/sandbox/docker-cli/Dockerfile',
    context: 'infra/sandbox/docker-cli',
    repo: 'doubulea-sandbox-docker-cli',
    bakeTarget: 'infraDockerCli',
    variants: [{ suffix: '', args: {} }],
  },
})

/**
 * `build.repos` 的键：制品登记键 → manifest 里的显式 repo 键。
 *
 * 侧车刻意用 `infra.<kind>`（与 `release.json.infra.*` 顶点同名），host 的 `repoFor` 只读这一套；
 * 其余制品沿用登记键（backend / toolbox / runtime:<variant> …）。放在这里是为了让
 * `release-build.mjs` 与 `release:check` 用**同一张表**，别再各写一遍。
 */
export const RELEASE_REPO_KEYS = Object.freeze({
  backend: 'backend',
  gateway: 'gateway',
  frontend: 'frontend',
  sandboxHost: 'sandboxHost',
  sandboxBuilder: 'sandboxBuilder',
  base: 'base',
  toolbox: 'toolbox',
  agent: 'agent',
  infraEgress: 'infra.egress',
  infraRelay: 'infra.relay',
  infraDockerCli: 'infra.dockerCli',
})

/** 侧车登记键（release:build 的固定构建顺序与 `--skip-sandbox` 都要它） */
export const RELEASE_INFRA_PRODUCT_KEYS = Object.freeze(['infraEgress', 'infraRelay', 'infraDockerCli'])

/** 登记的制品键（顺序稳定 = `RELEASE_INPUTS_HASH_KEYS` 的顺序） */
export const RELEASE_PRODUCT_KEYS = Object.freeze(Object.keys(RELEASE_PRODUCTS))

/**
 * 基线 runtime：变体 id → 构建参数。`release.json.runtimes` 的键集合**只由这张表决定**
 * （不读 `SANDBOX_RUNTIMES`：那是"本机默认预构建的一份清单"，不是"本次发布要发的全平台制品"；
 * 两者混用会让 `release:build` 的产出随 `versions.mjs` 的默认清单静默变化）。
 */
export const RELEASE_RUNTIME_VARIANTS = Object.freeze([
  'none',
  'node22',
  'python3.11',
  'python3.12',
  'go1.22',
  'java17',
  'ruststable',
])

/** runtime 制品的构建输入（与 base / toolbox 分开：runtime 只装语言，不含公共工具） */
export const RUNTIME_PRODUCT = Object.freeze({
  inputs: ['infra/sandbox/runtime', 'infra/sandbox/versions.mjs'],
  dockerfile: 'infra/sandbox/runtime/Dockerfile',
  context: 'infra/sandbox/runtime',
  repo: 'doubulea/sandbox-runtime',
  bakeTarget: 'runtime',
})

/**
 * 把一个制品的登记项变成**具体的镜像目标列表**（`repo` + tag 后缀 + 构建参数）。
 *
 * · `registry` 非空 ⇒ `repo` 变成 `{registry}/{repo}`（`doubulea/sandbox-base` 这种带 `/` 的
 *   保持路径结构，只加前缀）；
 * · `releaseId` 只用在 **tag** 上（`{repo}:{releaseId}`）—— **tag 不参与任何判据**，manifest 只记 digest。
 */
export function productImageTargets(input) {
  const { product, registry, releaseId } = input
  const prefix = registry === undefined || registry === '' ? '' : `${registry.replace(/\/+$/u, '')}/`
  const repo = `${prefix}${product.repo}`
  const tag = (suffix) => (suffix === '' ? releaseId : `${releaseId}-${suffix}`)
  const variants = product.variants ?? [{ suffix: '', args: {} }]
  return variants.map((variant) => ({ repo, tag: tag(variant.suffix), ref: `${repo}:${tag(variant.suffix)}`, args: variant.args }))
}

/** 基线 runtime 的具体目标（变体 id 即 tag 后缀；`none` 保持 `none` 而不是空串） */
export function runtimeImageTargets(input) {
  const { registry, releaseId } = input
  const prefix = registry === undefined || registry === '' ? '' : `${registry.replace(/\/+$/u, '')}/`
  const repo = `${prefix}${RUNTIME_PRODUCT.repo}`
  return RELEASE_RUNTIME_VARIANTS.map((variant) => ({
    variant,
    repo,
    tag: `${releaseId}-${variant}`,
    ref: `${repo}:${releaseId}-${variant}`,
  }))
}
