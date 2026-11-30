# 沙箱 base 层（P0-3-1；P1-25b-1 收窄为「稳定系统层」）—— 依据 `docs/子方案/沙箱与引擎集成.md` §五 1
# 与 `docs/子方案/沙箱制品与部署解耦.md` §5.3（v2 分层语义）
#
# ⚠️ **刻意不写 `# syntax=docker/dockerfile:1`**：本文件（以及 toolbox / agent）**没有用任何 BuildKit
#    独有语法**，而那条指令会让构建先去 registry 拉一份 frontend 镜像（`docker/dockerfile:1`）。
#    P0-3-1 实测本机那次 HEAD 请求被 registry 镜像站回了 **403** ⇒
#    `failed to resolve source metadata for docker.io/docker/dockerfile:1`，一个与镜像内容无关的失败。
#    将来真要加 BuildKit 独有语法，再把指令加回来，并接受"构建依赖一个外部 frontend 镜像"这件事。
# ═══════════════════════════════════════════════════════════════════════════
# 【这一层装什么（v2）】
#   OS + Node + **pin 版本的 pi** + 稳定 entrypoint + 最小系统依赖（bash / ca-certificates / tini）
#   + 非 root 用户 + `/work`。
#
# 【P1-25b-1 把什么搬走了 —— 这一层为什么变窄】
#   设计稿 §5.3 把 base 定成**策略稳定**的系统层：改扩展 / settings / 公共工具都不该重建 runtime。
#   于是本批把两类"高频变化"的东西移出 base：
#     · **extensions / settings（pi 配置种子）→ `agent` 制品**（`/opt/pi/agent`，host 物化后挂载）；
#     · **gen-models 生成器 → `agent-tools`**（`/opt/pi-tools/gen-models.mjs`）；
#     · **公共工具（python3/pandas/jq/git/rg/ssh）→ `toolbox` 制品**（v1 在 toolkit，v2 独立）。
#   ⇒ 这里**刻意不装** python / pandas / jq / git / ripgrep / openssh-client。
#   ⚠️ 因此 `entrypoint.sh` 只调 `/opt/pi-tools/gen-models.mjs`；那份脚本**不在本镜像里**，
#      由 host 物化 agent 制品后落在该路径（阶段 b-2）。纯 base 镜像单独 run 时那一步会被跳过
#      （脚本不在 ⇒ 打一行提示，pi 照常起）—— 这是刻意的，见 entrypoint.sh。
#
# 【怎么构建 —— ⚠️ 不要手敲 docker build】
#   本文件里 `PI_VERSION` / `NODE_IMAGE` 这类值**没有**有意义的默认值，它们由
#     `pnpm sandbox:build`（= `infra/scripts/sandbox-build.mjs`）或 `pnpm release:build`
#     （= `release/lib/sandbox-plan.mjs`）从 `infra/sandbox/versions.mjs` 读出来注入。
#   手敲时缺参数会在下面第一道断言上**大声失败**（这是刻意的：唯一事实来源 + 显式失败，
#   同 `06` §六 第 27 条）。要手敲调试就照脚本打印出来的那条 `docker build …` 抄。
# ═══════════════════════════════════════════════════════════════════════════

ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}

# 构建参数（由 sandbox-build.mjs 注入；见文件头「怎么构建」）
ARG PI_PACKAGE
ARG PI_VERSION
ARG NPM_REGISTRY
# Debian 源的**主机名**（可空 = 用官方 deb.debian.org）。见 sandbox-build.mjs 的 `--apt-mirror`：
# 本机（内网）实测 `deb.debian.org` 只 ~0.4MB/s，而 `mirrors.tuna.tsinghua.edu.cn` ~6MB/s。
ARG APT_MIRROR
# apt 的网速下限（KB/s；0 = 关）。见 apt-source.sh：慢到不达标的源会被判"不可用"而不是干等。
ARG APT_MIN_BPS=32

# 换源 / IPv4 兜底 / 不通回落 —— **一份脚本三处共用**（base / toolkit / runtime，见 apt-source.sh 文件头）。
# ⚠️ 必须 COPY 在 `apt-get` 所在的 RUN **之前**（同一 RUN 里没法先 COPY 再执行）。
COPY apt-source.sh /usr/local/bin/apt-source.sh

# ── 1. 系统依赖 ──────────────────────────────────────────────────────────
#   bash             → pi 的 `bash` 工具要用它（slim 镜像只有 sh）
#   ca-certificates  → **必须显式装**。基础镜像不保证带它，而缺了它的症状是 pi 调模型池时
#                      抛一个 TLS 证书链错误 —— 看起来像"容器网络不通"（§四 3 的出口①），
#                      会把人引到 iptables 上去查。本文件末尾有断言把它钉死。
#   tini             → PID 1 的僵尸回收（pi 会反复起 bash 子进程）。也可以在 docker run 时
#                      加 `--init`，但那把"必需项"交给启动方记着；镜像里带更不容易漏。
# ⚠️ BuildKit **缓存挂载**（`--mount=type=cache`）：apt 的包体（`/var/cache/apt`）与索引
#    （`/var/lib/apt/lists`）留在**构建缓存**里、不进镜像层 ⇒ 这一层因上游变化而重跑时
#    不必再把同样的 deb 从网上下一遍（这是"改一个扩展文件却像全量重建"里最贵的网络段）。
#    `sharing=locked` 防并发构建互相踩。
#    ⚠️ **刻意不写 `# syntax=docker/dockerfile:1`**（见文件头）：缓存挂载**不需要**那条指令 ——
#    它是 BuildKit 内置 frontend 的能力（本机 Docker 29.4 实测可用）。代价：daemon 必须开
#    BuildKit（现代 Docker 默认开；`DOCKER_BUILDKIT=0` 会直接报错而不是静默降级）。
#    因为 `/var/lib/apt/lists` 现在挂在缓存上（不落镜像），**不再需要** `rm -rf /var/lib/apt/lists/*`
#    —— 再写那句会把缓存清掉，等于白挂。
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    set -eux; \
    sh /usr/local/bin/apt-source.sh "${APT_MIRROR:-}"; \
    apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        tini

# ── 2. Node 版本门槛（pi 的 engines 要求 >=22.19.0）─────────────────────
#   上游 `node:22-bookworm-slim` 当前远超这个下限，但**镜像标签是浮动的** ⇒ 用一条断言把
#   "Node 被降到 22.19 以下"变成构建期失败，而不是等到派活时 pi 起不来。
#   （本仓为沙箱镜像与后端选了同一个 Node 大版本线，见 versions.mjs 的注释。）
RUN set -eux; \
    node -e "const [maj, min] = process.versions.node.split('.').map(Number); \
      if (maj < 22 || (maj === 22 && min < 19)) { \
        console.error('FATAL: node ' + process.versions.node + ' 低于 pi 要求的 22.19.0'); process.exit(1); \
      }"; \
    node -p "'node ' + process.versions.node + ' OK'"

# ── 3. pi（**构建期预烘焙，运行期零安装**；§五 2 / §六 4 坑 4）──────────
#   --ignore-scripts 是上游 containerization.md 的官方写法：pi 交付的是 bundle 过的 dist，
#   不依赖生命周期脚本。（这也顺带解释了为什么本仓 pnpm 的 allowBuilds 纪律在这里不适用：
#   镜像内用 npm 装全局包，不走 pnpm。）
#   `npm cache clean` 清掉 ~/.npm —— 不清的话几百 MB 的 tarball 缓存会永久留在只读层里。
#
#   ⚠️ 装完**立刻**断言"命令在 + 版本逐字相符"。
#   不这么做的症状是「镜像 build 成功、派活时才发现 pi 不存在/是别的版本」——而那时错误只会
#   以一条含糊的引擎 stderr 出现（§六 3 最后一行：引擎 stderr 不进 SSE、只进后端日志）。
#   ⚠️ `--fetch-timeout` / `--fetch-retries` 是**为失败而不是为成功**配的：
#   源不通时 npm 默认会**静默挂着**（5 分钟/次 × 重试），看起来像"卡住了"。
#   P0-3-1 实测本机容器直连 registry.npmjs.org 不通，详见 `versions.mjs` 的注释。
# ⚠️ 同上的缓存挂载：npm 的 tarball 缓存在 `/root/.npm`（挂在构建缓存、不落镜像）⇒ 这一层
#    重跑时不再重下 pi 的 tarball。因此**去掉** `npm cache clean --force`（它会把缓存清掉）。
RUN --mount=type=cache,target=/root/.npm \
    set -eux; \
    test -n "$PI_PACKAGE" || { echo 'FATAL: 缺少 --build-arg PI_PACKAGE（详见 Dockerfile 头部「怎么构建」）'; exit 1; }; \
    test -n "$PI_VERSION"  || { echo 'FATAL: 缺少 --build-arg PI_VERSION（详见 Dockerfile 头部「怎么构建」）'; exit 1; }; \
    npm install -g --ignore-scripts \
      --fetch-timeout 90000 --fetch-retries 2 \
      --registry "${NPM_REGISTRY:-https://registry.npmjs.org}" \
      "${PI_PACKAGE}@${PI_VERSION}"; \
    pi --version | grep -qF "$PI_VERSION"; \
    pi --help > /dev/null; \
    echo "pi ${PI_VERSION} installed OK"

# ── 4. 非 root 用户 ─────────────────────────────────────────────────────
#   uid **固定 10001**（而不是随机的）：具名卷的属主靠它。
#   Docker 首次把**空具名卷**挂到一个已存在的目录上时，会把该目录的内容与**属主**复制进卷；
#   固定 uid 才不会出现「卷在 A 机器上是 agent 的、在 B 机器上是 root 的」这类
#   "换台机器就写不进去"的怪事（§四 2 的 work 卷）。
#   `--create-home` 是给 python/pip/工具链留一个可写的 HOME（rootfs 只读时靠 tmpfs，见 P0-3-3）。
RUN set -eux; \
    groupadd --gid 10001 agent; \
    useradd --uid 10001 --gid 10001 --create-home --shell /bin/bash agent; \
    id agent

# ── 5. entrypoint（播种 + 生成 models.json，然后 `exec pi`）────────────────
#   ⚠️ **P1-25b-1 起本层里没有种子、也没有生成器**：
#     · 种子（settings.json / extensions）→ `agent` 制品，host 物化后挂到 `/opt/pi/agent`；
#     · 生成器（gen-models.mjs）→ `agent-tools`，host 物化后放到 `/opt/pi-tools/gen-models.mjs`。
#   entrypoint 仍是**本层**的稳定部分（"怎么起 pi"属于 base 的策略，不能随扩展一起变），
#   它按 `PI_AGENT_SEED` / `PI_TOOLS_DIR` 两个 env 工作（见 entrypoint.sh 头部）。
#   这里只做**语法**检查（`bash -n`）—— 播种与 models.json 的**行为**由 `agent` 制品的 selfcheck
#   真跑一次来验（它才是最终形态；base 层单独跑时种子还没被物化，验不出什么）。
COPY entrypoint.sh /opt/pi/entrypoint.sh
RUN set -eux; \
    chmod 0755 /opt/pi/entrypoint.sh; \
    bash -n /opt/pi/entrypoint.sh; \
    test ! -e /opt/pi/agent; \
    test ! -e /opt/pi-tools

# PI_AGENT_SEED = 只读种子（由 **agent 制品**物化挂载到这里）；PI_CODING_AGENT_DIR = pi 实际使用的
# （**可写**）agent-dir。指到 `/tmp` 而不是 `/work` 是刻意的：`/work` 是产物扫描的范围（§十一），
# 而 session 文件在 §五 3 的硬约束里属于"绝不能带上 Key 的东西"。
# PI_TOOLS_DIR = **agent-tools** 的物化落点（`gen-models.mjs` 在那里；见设计稿 §5.3）。
ENV PI_AGENT_SEED=/opt/pi/agent
ENV PI_CODING_AGENT_DIR=/tmp/pi-agent
ENV PI_TOOLS_DIR=/opt/pi-tools

# ── 6. 运行期形态 ───────────────────────────────────────────────────────
#   `/work` 必须**在镜像里就存在、且属 agent**：具名卷首次挂载时继承挂载点的属主（同第 4 节）。
#   产物唯一落点就是它（§四 2），P0-3-3 再加 `--storage-opt` 配额。
RUN set -eux; install -d -o agent -g agent -m 0755 /work

USER agent
WORKDIR /work

#   入口 = `tini -- entrypoint.sh`（脚本内 `exec pi`，不残留中间进程），参数留成 CMD ⇒
#   P0-3-2 用 dockerode 建容器时**直接覆盖 Cmd**（`--mode rpc` / `--model` / `--no-session` …）
#   即可，无需绕过 ENTRYPOINT。
#   ⚠️ tini **不碰 stdout/stderr**（只透传）—— 这是硬要求：RPC 通道就是 pi 的 stdout，
#   任何给 stdout 加前缀的 init 都会把 JSONL 打坏（§六 1）。
#   ⚠️ 这里给的默认 CMD 是"手 run 一个能说话"的形态，不是最终形态：
#   P0-3-4 已把 LLM 目标（地址/Key/协议/模型名）做成环境变量 + 运行期生成的 `models.json`；
#   真正的引擎桥（`--mode rpc` + `--model <provider>/<model>`）属 **P0-3-5**，那时由
#   `backend/src/sandbox` 覆盖 Cmd 传参。
CMD ["--mode", "rpc"]
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/pi/entrypoint.sh"]
