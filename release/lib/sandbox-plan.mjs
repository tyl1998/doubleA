/**
 * sandbox 三类制品（base / toolbox / runtime）的**构建参数**（P1-25a-2）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2（同一份 buildx 定义、全平台）/ §5.3（分层语义：
 *      base → runtime，toolbox 独立且按 digest 继承 base）/ §12（toolbox 必须与 base 同 libc/arch）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ ARG 的单一来源仍是 `infra/sandbox/versions.mjs`
 * ─────────────────────────────────────────────────────────────────────
 * `release:build` **不**自己发明 pi 版本 / Node 基线 / 镜像名：它 `import` 同一个 `versions.mjs`
 * （`sandbox:build` 用的那份）。否则"本机 `sandbox:build` 烤的是 pi 0.87.1、release 烤的是另一个"
 * 会在两个发布通道之间制造静默分叉。这里只做"把 `versions.mjs` 的值翻译成 buildx 的 `--build-arg`"。
 *
 * ✅ P1-25b-1：v2 的分层已经落地（base → runtime；toolbox / agent 独立且**按 digest 继承 base**）。
 *    `toolboxArgs` / `agentArgs` / `runtimeArgs` 都传 `BASE_IMAGE={baseRepo}@{baseDigest}`；
 *    三个 Dockerfile 的 `FROM ${BASE_IMAGE}` 不需要别的值。本文件把"传什么"集中在这里，
 *    正是为了让那样的切换只改这一处（这次切换就在这里结束）。
 *
 * ⚠️ `--apt-mirror` / `--npm-registry` 一类**构建机源配置**会改变产物 ⇒ 它们进 inputsHash 的
 *    "吗"？答案是**不进**：inputsHash 判的是"目录内容变没变"，源配置变了会产出不同 digest，但那
 *    属于"同一次发布在不同机器上重建"的场景 —— 控制面 config 里的 `SANDBOX_BUILDER_PROFILE`
 *    才是用来把"源不同的构建机"区分开的（builder 的 `profileDigest`，见 `buildApi.ts`）。
 *    这里只保证 `versions.mjs` 里的值被如实传下去。
 */
import {
  BASE_IMAGE_NAME,
  BUILDX_BINARIES,
  BUILDX_VERSION,
  DEFAULT_NPM_REGISTRY,
  DOCKER_CLI_IMAGE,
  NODE_IMAGE,
  PI_PACKAGE,
  PI_VERSION,
  RUNTIME_IMAGE_NAME,
  variantToComponentsArg,
} from '../../infra/sandbox/versions.mjs'

/**
 * 组装三类沙箱制品的构建参数。
 *
 * @param {{env?: Record<string, string|undefined>, overrides?: Record<string, unknown>}} input
 *   `overrides` = CLI 的 `--apt-mirror` / `--npm-registry` …；`env` = `SANDBOX_NPM_REGISTRY` 等。
 */
export function buildSandboxPlan(input = {}) {
  const env = input.env ?? process.env
  const overrides = input.overrides ?? {}
  /** 字符串参数：CLI > 环境变量 > 默认值 */
  const pick = (cliKey, envKey, fallback) => {
    const fromCli = overrides[cliKey]
    if (typeof fromCli === 'string' && fromCli !== '') return fromCli
    const fromEnv = env[envKey]
    if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
    return fallback
  }

  const npmRegistry = pick('npm-registry', 'SANDBOX_NPM_REGISTRY', DEFAULT_NPM_REGISTRY)
  const aptMirror = pick('apt-mirror', 'SANDBOX_APT_MIRROR', '')
  const aptMinBps = pick('apt-min-bps', 'SANDBOX_APT_MIN_BPS', '32')
  const nodeDistMirror = pick('node-dist-mirror', 'SANDBOX_NODE_DIST_MIRROR', '')
  const rustDistMirror = pick('rust-dist-mirror', 'SANDBOX_RUST_DIST_MIRROR', '')
  const pipIndexUrl = pick('pip-index-url', 'SANDBOX_PIP_INDEX_URL', '')
  const uvIndexUrl = pick('uv-index-url', 'SANDBOX_UV_INDEX_URL', '')
  const uvPythonMirror = pick('uv-python-mirror', 'SANDBOX_UV_PYTHON_INSTALL_MIRROR', '')

  return {
    /** 这三条给人看（`release:build` 的日志里会打出来 → 排障时能对上"这台机器怎么建的"） */
    versions: {
      nodeImage: NODE_IMAGE,
      piPackage: PI_PACKAGE,
      piVersion: PI_VERSION,
      baseImageRoot: BASE_IMAGE_NAME,
      // P1-25e-5：不再提供任何 `<repo>:<层版本>` 的 v1 tag —— 引用口径只有 release.json 的 digest。
      runtimeImageName: RUNTIME_IMAGE_NAME,
    },

    /**
     * **平台制品**（backend / gateway / frontend / sandboxHost / sandboxBuilder）的源配置。
     *
     * 为什么它们也要这一项：这四个镜像的 Dockerfile 里同样是 `pnpm install`，而镜像构建**不**带
     * 仓库的 `.npmrc`（只拷清单）⇒ 默认直连 `registry.npmjs.org`。本机实测这条链路只有几十 KB/s
     * （P0-3-1：apt 明文正常、只有 npmjs 被拦），`release:build` 会挂十几分钟。
     * 与沙箱制品同一口径：`--npm-registry` > `SANDBOX_NPM_REGISTRY` > 官方源。
     */
    platformArgs: [`NPM_REGISTRY=${npmRegistry}`],

    /** `--build-arg` 列表：base 层（Node + pin 版 pi） */
    baseArgs: [
      `NODE_IMAGE=${NODE_IMAGE}`,
      `PI_PACKAGE=${PI_PACKAGE}`,
      `PI_VERSION=${PI_VERSION}`,
      `NPM_REGISTRY=${npmRegistry}`,
      `APT_MIN_BPS=${aptMinBps}`,
    ].concat(aptMirror === '' ? [] : [`APT_MIRROR=${aptMirror}`]),

    /**
     * toolbox 层：v2 口径是 **按 digest 继承 base**（设计稿 §5.2「所有制品按 digest 引用」）。
     *
     * @param {string} baseDigest 本次 base 的 top digest（reuse 时取自上一份 manifest）
     * @param {string} baseRepo   base 的 repo（拼 `{repo}@{digest}`；无 registry 时是 `doubulea/sandbox-base`）
     */
    toolboxArgs(baseDigest, baseRepo) {
      if (baseDigest === undefined) throw new Error('toolbox 需要 base 的 digest（先构建 base，或提供 --previous）')
      const args = [`BASE_IMAGE=${baseRepo ?? BASE_IMAGE_NAME}@${baseDigest}`, `APT_MIN_BPS=${aptMinBps}`]
      if (aptMirror !== '') args.push(`APT_MIRROR=${aptMirror}`)
      // toolbox 现在自带 Python / pip 包；受限网络里这三个源同样要能换（未设置 = 官方源）。
      if (pipIndexUrl !== '') args.push(`PIP_INDEX_URL=${pipIndexUrl}`)
      if (uvIndexUrl !== '') args.push(`UV_INDEX_URL=${uvIndexUrl}`)
      if (uvPythonMirror !== '') args.push(`UV_PYTHON_INSTALL_MIRROR=${uvPythonMirror}`)
      return args
    },

    /**
     * agent 制品（seed + tools）：与 toolbox 一样**按 digest 继承 base**（同 libc/arch）。
     *
     * @param {string} baseDigest 本次 base 的 top digest（reuse 时取自上一份 manifest）
     * @param {string} baseRepo   base 的 repo（拼 `{repo}@{digest}`）
     */
    agentArgs(baseDigest, baseRepo) {
      if (baseDigest === undefined) throw new Error('agent 需要 base 的 digest（先构建 base，或提供 --previous）')
      return [`BASE_IMAGE=${baseRepo ?? BASE_IMAGE_NAME}@${baseDigest}`]
    },

    /**
     * runtime 层：v2 口径是 **`FROM base@sha256`**（不继承 toolbox：公共工具在 toolbox 制品里）。
     *
     * ⚠️ `infra/sandbox/runtime/Dockerfile` 只接受 `BASE_IMAGE` 与 `COMPONENTS`（外加源配置）；
     *    v2 起它**不再**继承公共工具层（P1-25b-1），所以这里同时不再传 toolkit 时代的任何参数。
     */
    runtimeArgs(variant, baseDigest, baseRepo) {
      if (baseDigest === undefined) throw new Error(`runtime:${variant} 需要 base 的 digest`)
      // `REQUIRE_BASE_DIGEST=1`：release 路径也只认 `{repo}@sha256`（与 builder 一致）；
      // 旧 `sandbox:build` 不经过本函数，仍可传 tag（阶段 e 前不打断旧路径）。
      const args = [`BASE_IMAGE=${baseRepo ?? BASE_IMAGE_NAME}@${baseDigest}`, 'REQUIRE_BASE_DIGEST=1', `COMPONENTS=${variantToComponentsArg(variant)}`, `APT_MIN_BPS=${aptMinBps}`]
      if (aptMirror !== '') args.push(`APT_MIRROR=${aptMirror}`)
      if (nodeDistMirror !== '') args.push(`NODE_DIST_MIRROR=${nodeDistMirror}`)
      if (rustDistMirror !== '') args.push(`RUST_DIST_MIRROR=${rustDistMirror}`)
      return args
    },

    /**
     * 侧车制品（P1-25b-8）的构建参数：版本 / sha256 的唯一来源仍是 `versions.mjs`。
     *
     * @param {'infraEgress'|'infraRelay'|'infraDockerCli'} role
     */
    sidecarArgs(role) {
      if (role === 'infraEgress' || role === 'infraRelay') return [`NODE_IMAGE=${NODE_IMAGE}`]
      if (role === 'infraDockerCli') {
        return [
          `DOCKER_CLI_IMAGE=${DOCKER_CLI_IMAGE}`,
          `BUILDX_VERSION=${BUILDX_VERSION}`,
          `BUILDX_SHA256_AMD64=${BUILDX_BINARIES.amd64.sha256}`,
          `BUILDX_SHA256_ARM64=${BUILDX_BINARIES.arm64.sha256}`,
        ]
      }
      throw new Error(`不认识的侧车制品：${String(role)}`)
    },

    /** 变体 → `COMPONENTS` 串（`--dry-run` 打印 / 排障用；`none` ⇒ 空串） */
    componentsArg(variant) {
      return variantToComponentsArg(variant)
    },

  }
}
