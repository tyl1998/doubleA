# bake.hcl —— `release:build` 的 buildx bake 定义（P1-25a-2）
#
# 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2「release:build 与 builder 都用 buildx 一次 push
#      manifest list」「digest 一律是 manifest list 的 top digest」。
#
# 为什么要有这份文件：`docker buildx build`（单 target）也能 push manifest list，但每加一个制品就要
# 在脚本里拼一串参数；`bake` 把"制品 → Dockerfile / 上下文 / target"固定成声明式，`release:build`
# 只 `--set <target>.tags=…` / `--set <target>.args.KEY=…` 覆盖本次的值（tag 来自 `--release` +
# `--registry`，arg 来自 `infra/sandbox/versions.mjs` 与 `--apt-mirror` 一类指针）。
#
# ⚠️ 本文件**只描述形状**，刻意不写死任何 digest / tag / 平台：
#    · `platforms` 由 CLI 统一 `--set *.platform=…`（= `release.json.platforms`；**不进 inputsHash**）；
#    · `output` 固定 `type=image,push=true`（推 manifest list；`--load` 拿不到 top digest）；
#    · 平台镜像（backend / gateway / frontend / host / builder）的 `context` = 仓库根（它们 `COPY shared/…`）；
#    · 沙箱分层制品（base / toolbox / agent / runtime）的 `context` = **各自目录**（只 `COPY` 自己目录下的文件）；
#      `dockerfile` 也写相对 context 的 `Dockerfile`（bake 把 dockerfile 拼在 context 后面）。
#
# ⚠️ 还没有真实 Dockerfile 的 target **先占住名字**：被 `--set <t>.dockerfile=…` 指向不存在的文件
#    ⇒ buildx 在 open 阶段就明确报"文件不存在"，而不是"构建成功但 digest 是空的"。
#    ✅ P1-25b-1：`base` / `toolbox` / `agent` 三个沙箱分层制品已落地
#    （toolbox 由 `infra/sandbox/toolkit` 改成 `infra/sandbox/toolbox`，agent 由占位变成两段制品）。
#    ✅ P1-25b-2：`sandboxHost` 落地（`infra/sandbox/host/Dockerfile`：Host API + 制品 pull/物化 + docker CLI）。
#    ✅ P1-25c-1：`sandboxBuilder` 落地（`infra/sandbox/builder/Dockerfile`：Build API + buildx + runtime 构建上下文）。
#
# ⚠️ 同一份 `runtime` target 要为**每个变体**各建一个 manifest list：bake 的 target 是静态的，
#    所以 `release:build` 对 runtime 走**逐变体单 target** 调用（`--set runtime.args.COMPONENTS=…`），
#    不把多个变体塞进一个 group —— 一个 group 只能产出**一个** digest。

variable "REGISTRY" {
  default = ""
}

variable "RELEASE" {
  required = true
}

# 制品 repo 名集中在这里，避免 HCL 里散落 `<repo>:<tag>` 字面量（P1-25e-5）。
variable "BASE_REPO" {
  default = "doubulea/sandbox-base"
}

group "default" {
  targets = ["backend", "gateway", "frontend", "base", "toolbox", "infraEgress", "infraRelay", "infraDockerCli"]
}

target "backend" {
  context    = "."
  dockerfile = "infra/router/Dockerfile"
  tags       = ["${REGISTRY}doubulea-backend:${RELEASE}"]
}

target "gateway" {
  context    = "."
  dockerfile = "infra/gateway/Dockerfile"
  tags       = ["${REGISTRY}doubulea-gateway:${RELEASE}"]
}

target "frontend" {
  context    = "."
  dockerfile = "infra/frontend/Dockerfile"
  tags       = ["${REGISTRY}doubulea-frontend:${RELEASE}"]
}

target "sandboxHost" {
  context    = "."
  dockerfile = "infra/sandbox/host/Dockerfile"
  tags       = ["${REGISTRY}doubulea-sandbox-host:${RELEASE}"]
}

target "sandboxBuilder" {
  context    = "."
  dockerfile = "infra/sandbox/builder/Dockerfile"
  tags       = ["${REGISTRY}doubulea-sandbox-builder:${RELEASE}"]
}

# ── 侧车制品（P1-25b-8）：各自独立上下文 / digest / repo ─────────────────────
target "infraEgress" {
  context    = "infra/sandbox/egress"
  dockerfile = "Dockerfile"
  tags       = ["${REGISTRY}doubulea-sandbox-egress:${RELEASE}"]
  args = {
    NODE_IMAGE = ""
  }
}

target "infraRelay" {
  context    = "infra/sandbox/relay"
  dockerfile = "Dockerfile"
  tags       = ["${REGISTRY}doubulea-sandbox-relay:${RELEASE}"]
  args = {
    NODE_IMAGE = ""
  }
}

target "infraDockerCli" {
  context    = "infra/sandbox/docker-cli"
  dockerfile = "Dockerfile"
  tags       = ["${REGISTRY}doubulea-sandbox-docker-cli:${RELEASE}"]
  args = {
    DOCKER_CLI_IMAGE     = ""
    BUILDX_VERSION       = ""
    BUILDX_SHA256_AMD64  = ""
    BUILDX_SHA256_ARM64  = ""
  }
}

target "base" {
  context    = "infra/sandbox/base"
  # context 不是仓库根 ⇒ dockerfile 相对 **context** 解析（buildx bake 的语义）。
  dockerfile = "Dockerfile"
  tags       = ["${REGISTRY}${BASE_REPO}:${RELEASE}"]
  # 这些 ARG 在 Dockerfile 里**没有**有意义的默认值（缺了就在第一道断言上大声失败）：
  # 全部由 CLI 从 `infra/sandbox/versions.mjs` 注入，见 `release-build.mjs#sandboxArgs`。
  args = {
    NODE_IMAGE  = ""
    PI_PACKAGE  = ""
    PI_VERSION  = ""
    NPM_REGISTRY = ""
    APT_MIRROR  = ""
  }
}

target "toolbox" {
  context    = "infra/sandbox/toolbox"
  # v2 toolbox（P1-25b-1）：工具 + git helpers → `/opt/toolbox`。v1 `toolkit` 在阶段 e 退役。
  # context 不是仓库根 ⇒ dockerfile 相对 **context** 解析。
  dockerfile = "Dockerfile"
  tags       = ["${REGISTRY}doubulea/sandbox-toolbox:${RELEASE}"]
  args = {
    # 按 digest 引用 base（设计稿 §5.2「所有制品按 digest 引用」）：
    #   `{repo}@sha256:…` —— 由 CLI 在 base 构建完成后回填（`--set toolbox.args.BASE_IMAGE=…`）。
    BASE_IMAGE = ""
    APT_MIRROR = ""
  }
}

target "agent" {
  context    = "infra/sandbox/agent"
  # agent 制品（P1-25b-1）：seed（extensions/settings）+ tools（gen-models）。
  # context 不是仓库根 ⇒ dockerfile 相对 **context** 解析。
  dockerfile = "Dockerfile"
  tags       = ["${REGISTRY}doubulea/sandbox-agent:${RELEASE}"]
  args = {
    BASE_IMAGE = ""
  }
}

target "runtime" {
  context    = "infra/sandbox/runtime"
  # context 不是仓库根 ⇒ dockerfile 相对 **context** 解析（buildx bake 的语义）。
  dockerfile = "Dockerfile"
  tags       = ["${REGISTRY}doubulea/sandbox-runtime:${RELEASE}"]
  args = {
    # `FROM base@sha256:…`（设计稿 §5.2）：runtime 直接从 **base** 派生，**不**继承 toolkit ——
    # 公共工具（python3 / pandas / jq / git / rg / ssh）在阶段 b 迁到独立 toolbox 制品，
    # runtime 只补语言运行时。⚠️ 这是 v2 的分层口径；阶段 a 的登记表已按它写（`release/lib/products.mjs`）。
    BASE_IMAGE   = ""
    COMPONENTS   = ""
    APT_MIRROR   = ""
    NODE_DIST_MIRROR = ""
    RUST_DIST_MIRROR = ""
  }
}
