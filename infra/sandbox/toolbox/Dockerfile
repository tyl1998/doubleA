# 沙箱 toolbox 制品（P1-25b-1）—— 依据 `docs/子方案/沙箱制品与部署解耦.md` §5.1 / §5.3 / §12
#
# ⚠️ 同 base/runtime：**刻意不写 `# syntax=docker/dockerfile:1`**（本层用到 `--mount=type=cache`，
#    但那是 BuildKit 内置 frontend 的能力，不需要那条会去拉外部 frontend 镜像的指令）。
#    理由详见 base/Dockerfile 头部。
# ═══════════════════════════════════════════════════════════════════════════
# 【这一层与 v1 `toolkit` 的关系（v2 口径：toolkit 在阶段 e 删除）】
#   v1 toolkit 做的事 = base 之上再叠一层：① apt 工具；② git 凭据 helper；③ 自检。v2 把它拆成：
#     · **工具 + git helpers → 本制品**（`/opt/toolbox` 前缀，host 按 digest 物化后只读挂进容器）；
#     · **扩展 / settings / gen-models → `agent` 制品**；
#     · runtime 变体**只装语言**（`FROM base`，不含公共工具）；
#     · 自检：工具断言留在本制品（`selfcheck.sh`），runtime 断言归 builder 的构建。
#
# 【为什么装 /opt/toolbox 而不是系统前缀】
#   host 会把本镜像的 `/opt/toolbox` 整棵**拷到宿主**（`docker create` + `docker cp` →
#   `{toolboxRoot}/{digest}`），再用**只读 bind** 挂进容器 `/opt/toolbox`。所以：
#     · 这一层只把"可搬走的东西"放 `/opt/toolbox`；prefix 之外**只**装 apt 包的必然落点
#       （python 的 `/usr/lib/python3/…`、git 的 `/usr/lib/git-core`、ssh 的 `/usr/bin/ssh` …）——
#       设计稿 §12「toolbox 可重定位」写在明处：真正随 digest 变的是 `/opt/toolbox`
#       （helpers / 自检 / 版本信息），系统前缀里的东西由 base 的同一发行版保证（同 libc/arch）。
#     · `PATH` 由 `SandboxSpec` 注入成 `/opt/toolbox/bin:<系统 PATH>`（阶段 b-6 同批），
#       于是 git 的 `credential.helper` / `GIT_SSH_COMMAND` / SSH `ProxyCommand` 全部指向
#       `/opt/toolbox/bin/*`。**本层必须真的提供 `/opt/toolbox/bin/*` 的入口**（软链到 `.mjs`），
#       否则 env 指向的路径在容器里不存在（症状：`git clone` 认证静默失败）。
#
# 【python 3.11：真正随 /opt/toolbox 物化（P1-25b-1 修正）】
#   host 只 `docker cp /opt/toolbox`，系统 /usr 里的 apt 包**不会**进沙箱容器 ⇒ 不能靠 apt 装
#   python3 就算"toolbox 自带"。这里用 uv 的 standalone CPython 3.11 装进 /opt/toolbox/python，
#   再把 numpy/pandas/openpyxl 装进它的 site-packages；`/opt/toolbox/bin/python3` 是固定路径入口
#   （python3.11 / python 软链），随只读挂载一起进容器。
#   构建期需要 pip / uv，最终镜像与被物化的树**不保留 pip**；依赖安装仍归 python runtime 层。
#
# ⚠️ 不要手敲 docker build：`BASE_IMAGE` 由 `pnpm release:build`（`release/lib/sandbox-plan.mjs`）
#    注入为 `{baseRepo}@{baseDigest}`；缺参数会在 `FROM` 解析处大声失败。
# ═══════════════════════════════════════════════════════════════════════════

ARG BASE_IMAGE

# ── 阶段 1：python 3.11 装进 /opt/toolbox/python（可重定位的 standalone 解释器）──────────
#   这一阶段的 pip / uv 只用于构建；最终阶段只 COPY `/opt/toolbox/python` 与入口脚本。
FROM ${BASE_IMAGE} AS python-build
ARG APT_MIRROR
ARG APT_MIN_BPS=32
# 构建期包源（可在受限网络里指向内网镜像；未设置则用官方源）
ARG PIP_INDEX_URL
ARG UV_INDEX_URL
ARG UV_PYTHON_INSTALL_MIRROR
# 固定版本：toolbox 是发布制品，同一份 inputsHash 不应因上游包更新而漂出不同 digest
ARG PYTHON_VERSION=3.11.18
ARG NUMPY_VERSION=2.4.6
ARG PANDAS_VERSION=3.1.1
ARG OPENPYXL_VERSION=3.1.5
USER root
COPY apt-source.sh /usr/local/bin/apt-source.sh
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    set -eux; \
    sh /usr/local/bin/apt-source.sh "${APT_MIRROR:-}"; \
    apt-get install -y --no-install-recommends python3 python3-pip

# uv 用来拉 standalone CPython（与 runtime/install-python-version.sh 同一套来源）。
ENV UV_PYTHON_INSTALL_DIR=/opt/toolbox/python
ENV UV_PYTHON_PREFERENCE=only-managed
RUN --mount=type=cache,target=/root/.cache/pip,sharing=locked \
    set -eux; \
    python3 -m pip install --no-cache-dir --break-system-packages uv
RUN --mount=type=cache,target=/root/.cache/uv,sharing=locked \
    set -eux; \
    uv python install "${PYTHON_VERSION}"
RUN --mount=type=cache,target=/root/.cache/pip,sharing=locked \
    set -eux; \
    pybin="$(uv python find "${PYTHON_VERSION}")"; \
    test -x "$pybin"; \
    if ! "$pybin" -m pip --version >/dev/null 2>&1; then "$pybin" -m ensurepip --upgrade; fi; \
    "$pybin" -m pip install --no-cache-dir --break-system-packages \
      "numpy==${NUMPY_VERSION}" "pandas==${PANDAS_VERSION}" "openpyxl==${OPENPYXL_VERSION}"; \
    "$pybin" -m pip uninstall -y --break-system-packages pip setuptools wheel; \
    install -d -o root -g root -m 0755 /opt/toolbox/bin; \
    printf '#!/bin/sh\nexec "%s" "$@"\n' "$pybin" > /opt/toolbox/bin/python3; \
    chmod 0755 /opt/toolbox/bin/python3; \
    chmod -R a+rX /opt/toolbox/python

# ── 阶段 2：最终 toolbox 镜像（只有这一层的 /opt/toolbox 会被 host 物化）──────────────
FROM ${BASE_IMAGE}
ARG APT_MIRROR
ARG APT_MIN_BPS=32

# base 结尾是 `USER agent` ⇒ 装包前切回 root；装完再切回去（否则容器默认以 root 跑，§四 2 静默失效）。
USER root

# 换源 / IPv4 兜底 / 不通回落（与 base **逐字相同**的一份；`sandbox:build` 会校验四份副本一致）
COPY apt-source.sh /usr/local/bin/apt-source.sh

# 非 python 工具仍走 apt（jq / git / ssh / rg）；python 已由阶段 1 自带，不再从系统前缀拿。
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    set -eux; \
    sh /usr/local/bin/apt-source.sh "${APT_MIRROR:-}"; \
    apt-get install -y --no-install-recommends \
        jq \
        git \
        openssh-client \
        ripgrep

# 把 standalone CPython + 依赖（numpy/pandas/openpyxl）搬到唯一会被物化的前缀下。
COPY --from=python-build /opt/toolbox/python /opt/toolbox/python
COPY --from=python-build /opt/toolbox/bin/python3 /opt/toolbox/bin/python3
RUN set -eux; \
    chmod 0755 /opt/toolbox/bin/python3; \
    ln -sf python3 /opt/toolbox/bin/python3.11; \
    ln -sf python3 /opt/toolbox/bin/python

# ── `/opt/toolbox`（唯一会被 host 物化挂载的目录）────────────────────────
#   结构：
#     /opt/toolbox/bin/   ← 可执行入口（git helper 的软链在这里；`PATH` 前置它）
#     /opt/toolbox/lib/   ← helper 实现（.mjs；**不用 bin/ 放实现**：物化后 bin 与 lib 都不可写，
#                            但它们在同一棵只读树里，软链随 `cp -a` 一起带走）
#     /opt/toolbox/selfcheck.sh
#     /opt/toolbox/toolbox.json ← 版本指纹（人看 + 回归断言"物化的是同一个 digest"）
#   ⚠️ 属主 root、全局可读可执行：它们本身不含任何凭据。
COPY git-credential-doubulea.mjs git-ssh-doubulea.mjs ssh-proxy-doubulea.mjs /opt/toolbox/lib/
COPY selfcheck.sh /opt/toolbox/selfcheck.sh
COPY toolbox.json /opt/toolbox/toolbox.json
RUN set -eux; \
    install -d -o root -g root -m 0755 /opt/toolbox/bin; \
    chmod 0755 /opt/toolbox/lib/*.mjs /opt/toolbox/selfcheck.sh; \
    chmod 0644 /opt/toolbox/toolbox.json; \
    for helper in git-credential-doubulea git-ssh-doubulea ssh-proxy-doubulea; do \
      ln -s "../lib/${helper}.mjs" "/opt/toolbox/bin/${helper}.mjs"; \
      test -x "/opt/toolbox/bin/${helper}.mjs"; \
    done

USER agent

# 末步：**工具自检**。以 agent（非 root）身份跑 —— 顺带把"非 root 下这些工具真能用"一起验了。
RUN /opt/toolbox/selfcheck.sh
