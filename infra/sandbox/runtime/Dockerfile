# 沙箱**运行时层**（P1-17a）—— 依据 `docs/子方案/Code模式工作区.md` §五之二 2
#
# ⚠️ 同 base/toolbox/agent：**刻意不写 `# syntax=docker/dockerfile:1`**（没用 BuildKit 独有语法，
#    而那条指令会去拉一份外部 frontend 镜像，本机曾因此 403）。理由详见 base/Dockerfile 头部。
# ═══════════════════════════════════════════════════════════════════════════
# 【这一层解的是什么】
#   Code 会话要"跑项目"（`npm test` / `pytest` / `go build` / `mvn` / `cargo`）。本层按 `COMPONENTS`
#   给最终镜像**补语言运行时**（预烘焙）。
#   ★ **只装运行时、不装依赖**（依赖是无限集合、不能白名单，运行期经注册表拉，见 P1-17b）。
#   ★ **P1-25b-1 起 FROM base**（v2 分层，设计稿 §5.3）：v1 是 `FROM toolkit`（= base + 公共工具），
#     v2 的公共工具在**独立 toolbox 制品**里、按 digest 物化挂载 ⇒ 本层**不再含** python3/pandas/
#     jq/git/rg/ssh。代价与纪律：本层**不得**提供裸 `python3` / `python`（那是 toolbox 的 3.11，
#     PATH 前置 `/opt/toolbox/bin` 后由它解析），非自带版本一律带版本号（`python3.12` / `node20`）。
#
# 【COMPONENTS —— "任意组合"，2026-10-15 起版本也不再枚举】
#   本层接受一个**语言清单** `COMPONENTS=lang=ver,lang=ver,…`（如 `python=3.12,node=20`）。
#   ⇒ 后端在**用户勾了语言、填了版本后按需 `docker build`**（把同一份 Dockerfile 复用），
#     运维不必预先猜组合、也不必为每个组合/版本手改这里。
#   约定：`lang ∈ {node, python, go, java, rust}`；`ver` 是该语言的版本字符串。
#   各语言的**装法**（版本不再枚举；装法落在这几个脚本里）：
#     · node：`22` = base 自带；其余 = `install-node-version.sh`（官方发行站 tarball → `node<ver>`）；
#     · python：`3.11` = 系统自带；其余 = `install-python-version.sh`（uv 从 pypi 拉 → `python<ver>`）；
#     · go：`install-go-version.sh`（go.dev 官方 tarball → 系统 `go`）；
#     · java：`install-java-version.sh`（Adoptium/Temurin → 系统 `java`/`javac`，另装 maven）；
#     · rust：`install-rust-version.sh`（rust-lang 官方 standalone → 系统 `rustc`/`cargo`）。
#   ⚠️ node / python 受"base 自带 / toolbox 提供"两条固定版本约束（pi 用 node 22、pandas 挂
#      python 3.11）⇒ 非自带版本一律**带版本号的命令名**（`node20` / `python3.12`）；
#      go / java / rust 本层独占 ⇒ 用系统命令名。
#   ⚠️ 空 `COMPONENTS` = 不装语言运行时（只有 base），等价于 `none`。
#
# ⚠️ 不要手敲 docker build：`BASE_IMAGE` / `COMPONENTS` 由 `pnpm sandbox:build` 或后端注入；
#    缺参数会在下面第一道断言上大声失败，而不是默默烤出一个"不知道装了什么"的镜像。
# ═══════════════════════════════════════════════════════════════════════════

ARG BASE_IMAGE
FROM ${BASE_IMAGE}

# ⚠️ P1-25c-1：builder 只接受 **digest** 基线（设计稿 §5.2「所有制品按 digest 引用」）。
#    `FROM` 已经解析后才做断言，所以仍会先 pull 一次；但"传了 tag"会在这一行大声失败，而不是
#    静默烤出一个可能是别的 base 的镜像。发布流水线与 builder 都传 `{repo}@sha256:<top digest>`。
#
# ⚠️ `REQUIRE_BASE_DIGEST=1` 才强制：阶段 e 之前 `pnpm sandbox:build` 仍用 v1 tag
#    构建旧路径。builder 与 `release:build` 在 v2 路径显式传 1；v1 的沙箱 tag 已删除（P1-25e-5）。
ARG BASE_IMAGE
ARG REQUIRE_BASE_DIGEST=0
RUN set -eux; \
    if [ "${REQUIRE_BASE_DIGEST}" = "1" ]; then \
      case "${BASE_IMAGE}" in \
        *@sha256:*) echo "ok: base 按 digest 引用：${BASE_IMAGE}" ;; \
        *) echo "FATAL: BASE_IMAGE 必须形如 {repo}@sha256:<digest>（收到：${BASE_IMAGE}）" >&2; exit 1 ;; \
      esac; \
    else \
      echo "legacy 构建：允许 tag 形态的 BASE_IMAGE（阶段 e 前只有旧路径这样传）"; \
    fi

ARG COMPONENTS
ARG APT_MIRROR
ARG APT_MIN_BPS=32
# 包源（P1-25c-1：进 builder profileDigest；只对"非 base 自带的 python"生效）。
ARG PIP_INDEX_URL
ARG UV_INDEX_URL
# Node 发行站（装非自带 node 版本时用）。默认官方；可指向镜像站（如
# `https://registry.npmmirror.com/-/binary/node`），见 `install-node-version.sh` 文件头。
ARG NODE_DIST_MIRROR
# Rust 发行站（装 rust 时用）。默认官方；官方在本机实测被限速到几十 KB/s ⇒ 建议指向镜像站
# （如 `https://mirrors.ustc.edu.cn/rust-static/dist`），见 `install-rust-version.sh` 文件头。
ARG RUST_DIST_MIRROR

# base 层结尾是 `USER agent` ⇒ 装包前必须切回 root；装完再切回去（理由同 toolbox/Dockerfile）。
USER root

# 换源 / IPv4 兜底 / 不通回落（与 base/toolkit **同一份**脚本，见 apt-source.sh 文件头）
COPY apt-source.sh /usr/local/bin/apt-source.sh

# 版本化运行时的安装脚本。
# ⚠️ 必须**先 COPY、后那条 apt RUN** —— 同一个 RUN 里没法先 COPY 再执行，故脚本单独提前 COPY。
COPY install-python-version.sh install-node-version.sh install-go-version.sh install-java-version.sh install-rust-version.sh /tmp/
RUN set -eux; chmod 0755 /tmp/install-*.sh

# 与 toolbox 同款：Debian 源可换（本机实测官方源慢十几倍），apt 体量与索引挂构建缓存。
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    set -eux; \
    sh /usr/local/bin/apt-source.sh "${APT_MIRROR:-}"; \
    if [ -z "${COMPONENTS:-}" ]; then \
      echo 'COMPONENTS 为空：不额外装语言运行时（只有 base）'; \
    else \
      for component in $(echo "${COMPONENTS}" | tr ',' ' '); do \
        lang="${component%%=*}"; \
        ver="${component#*=}"; \
        echo "=== 组件：${lang}=${ver} ==="; \
        case "${lang}" in \
          node) \
            if [ "${ver}" = "22" ]; then \
              echo "node 22 = base 自带（node:22），无需另装"; \
            else \
              NODE_DIST_MIRROR="${NODE_DIST_MIRROR:-https://nodejs.org/dist}" /tmp/install-node-version.sh "${ver}" || exit 1; \
            fi ;; \
          python) \
            apt-get install -y --no-install-recommends python3-pip python3-venv; \
            if [ "${ver}" = "3.11" ]; then \
              echo "python ${ver} = 系统自带（bookworm），无需另装"; \
            else \
              PIP_INDEX_URL="${PIP_INDEX_URL:-}" UV_INDEX_URL="${UV_INDEX_URL:-}" \
                /tmp/install-python-version.sh "${ver}" || exit 1; \
            fi ;; \
          go) \
            /tmp/install-go-version.sh "${ver}" || exit 1 ;; \
          java) \
            /tmp/install-java-version.sh "${ver}" || exit 1; \
            apt-get install -y --no-install-recommends maven ;; \
          rust) \
            RUST_DIST_MIRROR="${RUST_DIST_MIRROR:-https://static.rust-lang.org/dist}" /tmp/install-rust-version.sh "${ver}" || exit 1 ;; \
          *) \
            echo "未知的组件语言 ${lang}（应为 node/python/go/java/rust）" >&2; exit 1 ;; \
        esac; \
      done; \
    fi

# 自检脚本：与 toolbox/agent 同款 —— 出问题时能在活容器里重跑同一份（见该脚本文件头）。
# ⚠️ P1-25b-1：v2 的 runtime **不再继承公共工具层**（toolkit → toolbox 制品），所以这里只放
#    "运行时自己的断言"（语言 / 身份 / 裸命令名的负向约束）；工具断言归 toolbox 构建。
COPY selfcheck.sh /opt/sandbox-runtime-selfcheck.sh
RUN set -eux; chmod 0755 /opt/sandbox-runtime-selfcheck.sh

# ★ P1-25b-1 的裸命令名纪律（设计稿 §5.3「Python 语义保持现状」）：
#   本变体**不得**提供裸 `python3` / `python`（那是 toolbox 的 3.11），否则它会在 PATH 前置
#   `/opt/toolbox/bin` 之后与 toolbox 抢名（用户写 `python3 x.py` 会跑到 runtime 的解释器上，
#   而 pandas 等库在 toolbox 的 3.11 里 —— 症状是"明明选了 python3.12，import pandas 却失败"）。
#   同理**不得**提供裸 `node` / `npm` / `npx`？**不**：node 22 由 base 提供且 pi 依赖它（现状不变）。
#   非自带版本一律带版本号（`python3.12` / `node20`）。
RUN set -eux; \
    if [ -e /usr/local/bin/python3 ] || [ -e /usr/local/bin/python ]; then \
      echo 'FATAL: runtime 变体提供了裸 python3 / python（会与 toolbox 抢名，见设计稿 §5.3）' >&2; exit 1; \
    fi; \
    echo 'ok: runtime 不提供裸 python3 / python'

USER agent

# 末步：以 agent（非 root）身份跑运行时自检（顺带验"非 root 下这些运行时真能用"）。
RUN /opt/sandbox-runtime-selfcheck.sh "${COMPONENTS}"
