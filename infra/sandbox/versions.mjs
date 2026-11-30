/**
 * 沙箱制品的**构建输入唯一事实来源**（P1-25a-2 起；依据 `docs/子方案/沙箱制品与部署解耦.md`）
 *
 * ── 为什么要有这个文件 ────────────────────────────────────────────────
 * v2 的 base / toolbox / agent / runtime / 侧车都是**按 digest 引用**的 OCI 制品：
 *   · `release:build` 从这里读 `NODE_IMAGE` / `PI_VERSION` / 变体解析等构建输入，
 *     并把它们翻译成 buildx 的 `--build-arg`；
 *   · 产物引用（哪一份 digest）只存在于 `release.json`，**没有**任何 tag 形式的回退默认值。
 * 版本值散落三处（Dockerfile ARG / `.env` / 构建脚本 `-t`）的历史在阶段 e 已结束；
 * 现在改内容只需重跑 `pnpm release:build` 并分发新的 `release.json`。
 *
 * 消费方：
 *   ① `release/lib/sandbox-plan.mjs`（唯一构建入口 `pnpm release:build` 的参数翻译）
 *   ② `sandbox-builder`（按 `COMPONENTS` 构建 runtime，并把 profile/上下文算进幂等键）
 *
 * ⚠️ 本文件仍是**构建输入**：改它会让对应制品的 `inputsHash` 变化 ⇒ `release:build` 重建。
 *    但它不再提供任何 `<repo>:<层版本>` 的 tag（P1-25e-5 删除）。
 */

/**
 * base 层的 Node 基线。
 *
 * 为什么是 22 而不是 24：pi 的 `engines` 是 `>=22.19.0`，而本仓后端也跑在 Node 22 线
 * ⇒ 沙箱与后端同一个大版本，排障时不必在两套 Node 语义之间切换。
 * （上游 `containerization.md` 的示例用 `node:24-bookworm-slim`，那是它的默认，不是我们的约束。）
 *
 * ⚠️ 这是**「大版本线」而非「摘要级」pin** —— 想做到逐字节可复现，把这里换成
 *    `node:22-bookworm-slim@sha256:<digest>`；当前刻意不做，因为那会让每次安全基线更新
 *    都变成一次手改（收益与维护成本见 §五 1 的取舍）。
 */
export const NODE_IMAGE = 'node:22-bookworm-slim'

/** pi 的 npm 包名（上游 `bin` = `pi`，`license` = MIT，见 `子方案③` §三 1） */
export const PI_PACKAGE = '@earendil-works/pi-coding-agent'

/**
 * **pin 的 pi 版本**。这是整个 base 层里最要紧的一个数字：
 * 上游 `RPC 协议` 是官方文档化的（`docs/rpc.md`），但**没有兼容性承诺** ⇒ 版本漂移的表现会是
 * 「桥收到的事件名变了」这类**静默**故障（例如 `agent_settled` 缺席 ⇒ 这一轮永远不落库）。
 */
export const PI_VERSION = '0.87.1'

/**
 * npm registry。
 *
 * ⚠️ **本机实测（P0-3-1）：容器直连 `registry.npmjs.org` 不通** —— 症状很有欺骗性：
 *   容器能通 HTTPS（`https://deb.debian.org`、`https://www.baidu.com` 都是 200），**只有 npmjs 被拦**
 *   （`Client network socket disconnected before secure TLS connection was established`）。
 *   而 `apt-get update` 走的是**明文 HTTP**、照样成功 ⇒ 只看"apt 能装包"会得出"网络没问题"的结论，
 *   然后看着 `npm install` **挂十几分钟没有一行输出**（npm 默认 `fetch-timeout` 是 5 分钟/次、
 *   还会重试），很容易误判成"容器坏了"或"pi 包很大"。
 *
 * ⇒ 本机构建要显式换源（二选一）：
 *     pnpm release:build -- --npm-registry https://registry.npmmirror.com
 *     SANDBOX_NPM_REGISTRY=https://registry.npmmirror.com pnpm release:build
 *
 * 默认值**仍然写官方的 npmjs**（它是唯一"在任何环境都正确"的默认，CI / 海外环境直接用）；
 * 这属于**本机网络实况**，不该被烤进镜像的默认值里。base/Dockerfile 里另配了
 * `--fetch-timeout` / `--fetch-retries`，好让"源不通"在 1~3 分钟内**失败**而不是挂着。
 */
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org'

export const BASE_IMAGE_NAME = 'doubulea/sandbox-base'

/**
 * **运行时层**镜像名（P1-17a；`docs/子方案/Code模式工作区.md` §五之二 2 · 方案 B）。
 *
 * 一层一栈：`doubulea/sandbox-runtime`，由 builder 按 `COMPONENTS` 构建。
 *   · **运行时是有限集合 ⇒ 预烘焙**（可白名单）；**依赖是无限集合 ⇒ 运行期拉**（P1-17b）；
 *   · 每栈一份（而不是把所有语言塞进一个层）⇒ 按会话的 `runtime` 选镜像，镜像体积不随栈爆炸
 *     （`子方案` §五之二 2 定案取 B）；
 *   · 全部以 `{repo}@{baseDigest}` 为基线 ⇒ 拿到同一套 pi / 工具链 / git helper，只多一个语言运行时。
 *
 * ⚠️ **`node` = base 自身的 Node**（`node:22` 提供，npm 随 node 一起来了）——
 *    刻意**不**用 apt 的 `nodejs` 覆盖它（那是 Debian 的 v18，会把镜像里的 v22 顶掉）。
 * ⚠️ 这批镜像**只装运行时、不装任何依赖**；依赖由 P1-17b 在运行期经注册表出网拉。
 *
 * P1-25e-5：`BASE_LAYER_VERSION` / `TOOLKIT_LAYER_VERSION` / `RUNTIME_LAYER_VERSION` 等
 * v1 层号 tag 已删除 —— v2 的引用口径只有 `release.json` 的 digest，构建输入仍由本文件提供
 * （`PI_VERSION` / `NODE_IMAGE` / 变体解析，进 `inputsHash`）。
 */
export const RUNTIME_IMAGE_NAME = 'doubulea/sandbox-runtime'

// ───────────────── 侧车制品（P1-25b-8）：egress / relay / docker-cli ─────────────────
//
// 依据：`docs/子方案/沙箱制品与部署解耦-实施计划.md` P1-25b-8。三者过去是"node 镜像 + 脚本挂载"
// 或直接 alias `sandbox.host` 的占位 digest；b-8 起各自是独立 OCI 制品，`release.json.infra.*`
// 写各自 top digest，host 冷启动按各自 repo 拉取。
//
// ⚠️ buildx **不允许**依赖 `docker/buildx-bin` 的在线 mirror（本机实测 daocloud 403）：
//    docker-cli 镜像改用**固定 URL + sha256 校验**下载 buildx 二进制。sha256 由
//    `buildx-v0.17.1.linux-{amd64,arm64}` 实际字节计算得出（2026-11-25）。
export const EGRESS_IMAGE_NAME = 'doubulea/sandbox-egress'
export const RELAY_IMAGE_NAME = 'doubulea/sandbox-relay'
export const DOCKER_CLI_IMAGE_NAME = 'doubulea/sandbox-docker-cli'



/** docker-cli 制品的基线镜像（只含 docker CLI，不含 daemon；`-cli` 是官方镜像的变体 tag） */
export const DOCKER_CLI_IMAGE = 'docker:27.3.1-cli'

/** buildx 插件版本（与 builder 镜像同一 pin；`v` 前缀是上游 release tag 的一部分） */
export const BUILDX_VERSION = 'v0.17.1'

/** 固定下载 URL + sha256（不含 `docker/buildx-bin` 镜像；两条平台各自校验） */
export const BUILDX_BINARIES = Object.freeze({
  amd64: Object.freeze({
    url: `https://github.com/docker/buildx/releases/download/${BUILDX_VERSION}/buildx-${BUILDX_VERSION}.linux-amd64`,
    sha256: 'aa7a9778349e1a8ace685e4c51a1d33e7a9b0aa6925d1c625b09cb3800eba696',
  }),
  arm64: Object.freeze({
    url: `https://github.com/docker/buildx/releases/download/${BUILDX_VERSION}/buildx-${BUILDX_VERSION}.linux-arm64`,
    sha256: 'de05dccd47932eb9fd6e63781ab29d2b0b2c834bbdd19b51d7ea452b1fe378d3',
  }),
})

/**
 * **语言顺序**（变体 id 里组件的排序键；必须与 `shared/src/runtime.ts#SANDBOX_RUNTIME_LANGUAGES` 一致）。
 *
 * ⚠️ 这是本仓"同一份词汇写两遍"的一处（构建侧是 JS、后端/前端是 TS，无法直接共享）。
 *    **两处不一致的症状**：后端算出的变体 id 与构建出的 tag 对不上 ⇒"明明建了却说没有、反复重建"。
 *
 * ── 组件 id / 变体 id（2026-10-15：不再枚举版本，改为"语言 + 版本"）──────────────
 *   · **组件 id** = `语言 + 版本`（无分隔符，版本保留 `.`），如 `python3.12` / `node20` / `go1.22`；
 *     语言名之间互不为前缀 ⇒ 可由 id 反解回 `{ language, version }`（见 {@link parseComponentId}）。
 *   · **变体 id** = 组件 id 按 `RUNTIME_LANGUAGE_ORDER` 排序、用 `-` 连接（空集合 = `none`），
 *     如 `node20-python3.12`；builder 把它翻译成 `COMPONENTS=...`。
 *   · ⚠️ 版本里不能含 `-`（会与变体分隔符冲突）。
 */
const RUNTIME_LANGUAGE_ORDER = ['node', 'python', 'go', 'java', 'rust']

/**
 * `release:build` / builder 的**默认** runtime 变体（常用组合；**不是白名单**，按需构建可建任意
 * `语言=版本`）。顺序即构建顺序。`none` = 空集合。
 */
export const SANDBOX_RUNTIMES = [
  'none',
  'node22',
  'node20',
  'python3.11',
  'python3.12',
  'python3.10',
  'go1.22',
  'java17',
  'ruststable',
  'node22-python3.10',
  'node20-python3.12',
]

/** 组件 id（`语言+版本`）→ `{ language, version }`；认不出语言前缀 ⇒ 抛 */
export function parseComponentId(id) {
  for (const language of RUNTIME_LANGUAGE_ORDER) {
    if (!id.startsWith(language)) continue
    const version = id.slice(language.length)
    if (version !== '') return { language, version }
  }
  throw new Error(`无法识别的运行时组件 id：${id}（应为 语言+版本，如 python3.12）`)
}

/**
 * 变体 id → 给 `runtime/Dockerfile` 的 `COMPONENTS` 串（`lang=ver,…`，按语言顺序）。
 * `none` / 空 ⇒ `''`（不装语言运行时）。含无法反解的片段 ⇒ 抛（构建侧宁可红，也别烤出一个空壳）。
 */
export function variantToComponentsArg(variant) {
  if (variant === '' || variant === 'none') return ''
  const pieces = variant.split('-').filter((piece) => piece !== '')
  const components = pieces.map(parseComponentId)
  components.sort((a, b) => RUNTIME_LANGUAGE_ORDER.indexOf(a.language) - RUNTIME_LANGUAGE_ORDER.indexOf(b.language))
  return components.map((component) => `${component.language}=${component.version}`).join(',')
}



// ───────────────── 平台镜像：业务后端 / 路由网关（P1-14 · R1；2026-10-19 拆成两个）─────────────
//
// 依据：`docs/子方案/沙箱多机部署.md` §八 1/§八 2/§八 4。
//
// ★ **两个独立镜像**：
//   · `doubulea-backend:<ver>` —— 业务后端（`node dist/backend/src/index.js`）：全量依赖 + Prisma。
//   · `doubulea-gateway:<ver>` —— 路由网关（`node dist/backend/src/router/main.js`）：**只装**
//     fastify / ioredis / zod 及其运行期闭包（见 `infra/gateway/Dockerfile`）。
//
// ⚠️ 为什么拆（2026-10-19 实测）：共用平台镜像时镜像 813MB，其中 `node_modules` 一人 531MB
//   —— `@prisma/*` ~330MB、`antd` ~120MB、`vite`/`typescript` 等构建期依赖，网关一个都加载不到。
//   角色判据仍只有一处（`backend/src/sandbox/roleOverride.ts`）；⚠️ 网关容器仍要写
//   `DOUBULEA_SANDBOX_ROLE=router`（否则会抢实例名、把自己登记成上游 ⇒ 回环）。
//
// ⚠️ 兼容：R1 最初的 `doubulea-router:<ver>`（"一个镜像两个角色"）保留为**后端镜像**的旧名。

export const BACKEND_IMAGE_NAME = 'doubulea-backend'
export const GATEWAY_IMAGE_NAME = 'doubulea-gateway'
export const FRONTEND_IMAGE_NAME = 'doubulea-frontend'

/** 旧名（R1 的"一个镜像两个角色"）：**仍指业务后端镜像**，只作兼容 */
export const PLATFORM_IMAGE_NAME = 'doubulea-router'

/**
 * 平台层**内容版本**（两个镜像共用）。⚠️ 改 `infra/router/Dockerfile` / `infra/gateway/Dockerfile` /
 * `.dockerignore` / 依赖（`pnpm-lock.yaml`）时 +1。
 *
 * ⚠️ 不 +1 的症状是"部署了却没换代码"：各台机器上的旧 tag 还在，compose 只 `build` 不 `pull` 时
 *   尤其容易（无 registry 的多机形态靠 `docker save/load` 分发）。
 */
export const PLATFORM_LAYER_VERSION = '2'

/** 业务后端的启动命令（后端镜像的 CMD） */
export const BACKEND_START_COMMAND = 'node dist/backend/src/index.js'

/** 路由网关的启动命令（网关镜像的 CMD；compose 一般不必再覆盖） */
export const ROUTER_START_COMMAND = 'node dist/backend/src/router/main.js'

/** `doubulea-backend:<ver>` —— 业务后端镜像 */
export const backendImageRef = () => `${BACKEND_IMAGE_NAME}:${PLATFORM_LAYER_VERSION}`

/** `doubulea-gateway:<ver>` —— 路由网关镜像 */
export const gatewayImageRef = () => `${GATEWAY_IMAGE_NAME}:${PLATFORM_LAYER_VERSION}`

/** `doubulea-frontend:<ver>` —— 前端静态站点（nginx；局域网里反代到网关） */
export const frontendImageRef = () => `${FRONTEND_IMAGE_NAME}:${PLATFORM_LAYER_VERSION}`

/** 兼容旧名：= {@link backendImageRef}（R1 的 `BACKEND_IMAGE=doubulea-router:1` 仍可用） */
export const platformImageRef = () => `${PLATFORM_IMAGE_NAME}:${PLATFORM_LAYER_VERSION}`
